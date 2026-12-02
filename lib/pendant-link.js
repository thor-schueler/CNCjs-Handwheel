'use strict';

// The pendant's serial port: opening it, reconnecting, writing to it, and watching the modem line that says whether the
// handwheel is switched on.

const fs = require('fs');
const { SerialPort } = require('serialport');
const { detectLink } = require('./protocol');

const REAL_OUTAGE_MS = 10000;       // a link that was down this long was unplugged or switched off, not a glitch
const BAD_PATH_MS = 30000;          // a port that exists but could not be opened is not tried first again for this long
const SWITCH_DELAY_MS = 200;        // pause between closing one port and opening a better one

/**
 * Creates the pendant link. Nothing is opened until open() is called.
 *
 * @param {object} ctx - the bridge context
 * @returns {{open: function, send: function, isOpen: function, close: function, dispose: function}}
 */
module.exports = function createPendantLink(ctx) {
    const { cfg, health } = ctx;
    let pendantPort = null;
    let reconnectTimer = null;
    let downSince = null;           // when the pendant link was lost (null while it is up)

    const paths = cfg.device.paths || [cfg.device.path];   // in order of preference
    let activePath = paths[0];      // the port being opened or in use
    let switching = false;          // the port is being closed on purpose to open a better one
    let preferTimer = null;
    const badUntil = {};            // path -> when it may be tried first again
    let confirming = false;         // a Bluetooth port is open, but the handwheel has not yet said anything over it
    let waitNoted = false;          // "waiting for the handwheel" was logged for this outage already

    let powerTimer = null;
    let powerBusy = false;
    let powerRaw = null;            // last reading (true = on), not yet debounced
    let powerSince = 0;             // when powerRaw last changed

    /**
     * Records a pendant serial error in the health data and prints it.
     *
     * @param {Error} err
     * @returns {void}
     */
    function noteError(err) {
        health.pendant.errors++;
        ctx.noteEvent('errors');
        health.pendant.lastError = err.message;
        console.error('Pendant error:', err.message);
    }

    /**
     * Writes one line to the pendant's serial port.
     *
     * @param {string} text - the line, without terminator (a newline is added)
     * @param {boolean} [should_log=false] - print the line when -v is on
     * @returns {boolean} false if the pendant port is not open (or nothing may be written to the pendant)
     */
    function send(text, should_log = false) {
        if (!cfg.device.send) return false;
        const port = pendantPort;
        if (!port || !port.isOpen || confirming || health.pendant.powered === false) return false;
        if (should_log) ctx.log('cncjs -> ', 'pendant', text);
        port.write(text + '\n', (err) => {
            if (err) noteError(err);
        });
        health.pendant.lastTx = Date.now();
        health.pendant.txLines++;
        return true;
    }

    /**
     * Whether a configured port is there and has not just failed to open.
     *
     * @param {string} p - a port path
     * @returns {boolean}
     */
    function usable(p) {
        return fs.existsSync(p) && !(badUntil[p] > Date.now());
    }

    /**
     * Picks the port to open: the first configured one that exists (the udev link /dev/pendant only exists while the USB
     * adapter is plugged in; the Bluetooth binding /dev/rfcomm0 always does). A port that just failed to open is skipped,
     * so a USB port that cannot be opened does not keep the bridge from trying Bluetooth.
     *
     * @returns {string}
     */
    function choosePath() {
        return paths.find(usable) || paths.find((p) => fs.existsSync(p)) || paths[0];
    }

    /**
     * Schedules a reopen of the pendant serial port after device.reconnectMs (at most one pending).
     *
     * @param {object} [opts]
     * @param {number} [opts.delayMs] - wait this long instead of device.reconnectMs
     * @param {boolean} [opts.planned=false] - a deliberate switch of port: not counted as a reconnect, not an outage
     * @param {string} [opts.reason] - what led to it, for the log line of a counted reconnect (default 'port closed')
     * @param {boolean} [opts.quiet=false] - a port that never became a stable link: not counted, not logged, still an outage
     * @returns {void}
     */
    function scheduleReconnect(opts = {}) {
        if (ctx.shuttingDown || reconnectTimer) return;
        if (!opts.planned && downSince === null) downSince = Date.now();
        const why = opts.reason || 'port closed';
        reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (!opts.planned && !opts.quiet) {
                health.pendant.reconnects++;
                ctx.noteEvent('reconnects');
                // one line per counted reconnect, so the number in the widget can be matched with the log
                console.log('Pendant reconnect #' + health.pendant.reconnects + ' (' + why + ') on ' + (activePath || '?'));
            }
            open();
        }, opts.delayMs === undefined ? cfg.device.reconnectMs : opts.delayMs);
    }

    /**
     * While the pendant is on a port that is not the first choice, looks for a better one and switches to it when it shows
     * up (USB plugged in again). Closing the Bluetooth port also drops the Bluetooth connection, which the handwheel
     * needs: it keeps talking over Bluetooth for as long as it has a client. Nothing is switched while a job is running
     * or paused: a link change is harmless to the job, but there is no reason to risk it.
     *
     * @returns {void}
     */
    function checkBetterPath() {
        const port = pendantPort;
        if (switching || !port || !port.isOpen) return;
        const wf = ctx.jobGuard.workflow();
        if (wf === 'running' || wf === 'paused') return;
        const better = paths.slice(0, paths.indexOf(activePath)).find(usable);
        if (!better) return;
        console.log('Pendant: ' + better + ' is available again, leaving ' + activePath);
        switching = true;
        port.close();
    }

    /**
     * Starts or stops the look for a better port, depending on whether the open port is a lower choice.
     *
     * @returns {void}
     */
    function watchPaths() {
        clearInterval(preferTimer);
        preferTimer = null;
        const ms = Number(cfg.device.preferMs) || 0;
        if (ms > 0 && paths.indexOf(activePath) > 0) preferTimer = setInterval(checkBetterPath, ms);
    }

    /**
     * Stops reading the power line and forgets what it said (the state is unknown while the port is closed).
     *
     * @returns {void}
     */
    function stopPowerWatch() {
        clearInterval(powerTimer);
        powerTimer = null;
        powerBusy = false;
        powerRaw = null;
        health.pendant.powered = null;
    }

    /**
     * Records a debounced change of the handwheel's power state.
     *
     * @param {boolean} on - true if the handwheel is switched on
     * @returns {void}
     */
    function setPowered(on) {
        health.pendant.powered = on;
        ctx.input.clearBuffer();
        if (on) {
            // the ESP32 is booting: ignore its output like after opening the port
            ctx.input.ignoreFor(Number(cfg.device.settleMs || 0));
        } else {
            health.pendant.info = null; // a stale battery level is worse than none
            ctx.jog.discardHeldJog();   // switching the handwheel off must not let a held jog fire afterwards
        }
        if (!confirming) console.log('Handwheel switched ' + (on ? 'on' : 'off'));
    }

    /**
     * Reads the modem line once and applies the debounce.
     *
     * @param {SerialPort} port - the open pendant port
     * @returns {void}
     */
    function pollPower(port) {
        if (powerBusy || !port.isOpen) return;
        powerBusy = true;
        port.get((err, signals) => {
            powerBusy = false;
            if (port !== pendantPort || !port.isOpen) return;
            if (err) {
                // e.g. Bluetooth (rfcomm) has no modem lines: say so once and stop asking
                health.pendant.powerError = err.message;
                console.error('Pendant power line cannot be read, power detection is off:', err.message);
                stopPowerWatch();
                return;
            }
            const set = !!(signals && signals[cfg.device.power.line]);
            const on = cfg.device.power.poweredWhen === 'set' ? set : !set;
            const now = Date.now();
            if (on !== powerRaw) {
                powerRaw = on;
                powerSince = now;
            }
            if (health.pendant.powered !== on && now - powerSince >= Number(cfg.device.power.debounceMs || 0)) setPowered(on);
        });
    }

    /**
     * Starts polling the configured modem line of the pendant's port (nothing happens if device.power.line is null).
     *
     * @param {SerialPort} port - the open pendant port
     * @returns {void}
     */
    function startPowerWatch(port) {
        stopPowerWatch();
        health.pendant.powerError = null;
        if (!cfg.device.power.line) return;
        powerTimer = setInterval(() => pollPower(port), Math.max(50, Number(cfg.device.power.pollMs) || 250));
        pollPower(port);
    }

    /**
     * Opens the pendant's serial port and wires up its events. Failures and closes schedule a reconnect.
     * After a successful open, pendant input is ignored for device.settleMs and a status line is sent.
     *
     * @returns {void}
     */
    function open() {
        const devPath = choosePath();
        activePath = devPath;
        health.pendant.path = devPath;
        health.pendant.fallback = paths.indexOf(devPath) > 0;
        const port = new SerialPort({
            path: devPath,
            baudRate: Number(cfg.device.baudRate),
            autoOpen: false,
            dataBits: 8,
            stopBits: 1,
            parity: 'none',
            rtscts: false,
            xon: false,
            xoff: false,
            xany: false,
            hupcl: !!cfg.device.hupcl
        });
        pendantPort = port;
        port.on('data', (chunk) => {
            // The first complete line from the handwheel is the proof that the link reaches it (see the open callback)
            if (confirming && chunk.includes(10)) {
                confirming = false;
                linkUp(port, devPath);
            }
            ctx.input.onPendantData(chunk);
        });
        port.on('error', noteError);
        port.on('close', () => {
            health.pendant.connected = false;
            health.pendant.info = null; // a stale battery level is worse than none
            ctx.jog.discardHeldJog();   // a jog held back for a handwheel that is gone must not fire later
            stopPowerWatch();
            clearInterval(preferTimer);
            preferTimer = null;
            const unconfirmed = confirming;
            confirming = false;
            if (!ctx.shuttingDown && !unconfirmed) console.log('Pendant port closed');
            const planned = switching;
            switching = false;
            if (planned) scheduleReconnect({ planned: true, delayMs: SWITCH_DELAY_MS });
            else if (unconfirmed) scheduleReconnect({ quiet: true, delayMs: Math.max(Number(cfg.device.reconnectMs) || 0, Number(cfg.device.fallbackRetryMs) || 0) });
            else scheduleReconnect({});
        });
        port.open((err) => {
            if (err) {
                noteError(err);
                // a port that exists but cannot be opened is skipped for a while; a handwheel that is switched off makes
                // every Bluetooth open fail slowly, so that one is retried less often
                if (fs.existsSync(devPath)) badUntil[devPath] = Date.now() + BAD_PATH_MS;
                const lower = paths.indexOf(devPath) > 0;
                scheduleReconnect(lower ? { reason: 'open failed', delayMs: Math.max(Number(cfg.device.reconnectMs) || 0, Number(cfg.device.fallbackRetryMs) || 0) } : { reason: 'open failed' });
                return;
            }
            delete badUntil[devPath];
            ctx.input.clearBuffer();
            ctx.input.ignoreFor(Number(cfg.device.settleMs || 0));
            const lines = {};
            if (cfg.device.dtr !== null && cfg.device.dtr !== undefined) lines.dtr = !!cfg.device.dtr;
            if (cfg.device.rts !== null && cfg.device.rts !== undefined) lines.rts = !!cfg.device.rts;
            if (Object.keys(lines).length) {
                port.set(lines, (setErr) => { if (setErr) noteError(setErr); });
            }
            if (cfg.device.confirmLink !== false && detectLink(devPath) === 'bluetooth') {
                // An rfcomm port opens whether or not the handwheel is in reach, and the kernel drops it a few seconds later
                // when there is nobody there; while the handwheel walks out of range it keeps coming and going. The
                // handwheel writes to Bluetooth only while it has a client, and sends a status report within about a second
                // of a client connecting. So the link counts as up only when the first line has come in. Until then it is an
                // outage as before: no "connected", nothing written, and nothing logged or counted when the port goes again.
                confirming = true;
                watchPaths();
                if (!waitNoted) {
                    waitNoted = true;
                    console.log('Pendant: ' + devPath + ' opened, waiting for the handwheel to answer');
                }
                return;
            }
            linkUp(port, devPath);
        });
    }

    /**
     * The pendant link is up: updates the health data and sends the first status.
     *
     * @param {SerialPort} port - the open port
     * @param {string} devPath - its path
     * @returns {void}
     */
    function linkUp(port, devPath) {
        waitNoted = false;
        health.pendant.connected = true;
        // Every retry while the wheel was away counted as a reconnect and an error (hundreds after a night unplugged).
        // After a real outage they say nothing about the link, so the rolling counters start over; short drops stay counted
        // so a flapping link still shows. The totals since start are not touched.
        if (downSince !== null && Date.now() - downSince >= REAL_OUTAGE_MS) {
            ctx.clearRecent('reconnects', 'errors');
        }
        downSince = null;
        health.pendant.link = detectLink(devPath);
        health.pendant.lastError = null;
        console.log('Pendant connected on ' + devPath + (health.pendant.fallback ? ' (fallback)' : ''));
        if (!powerTimer) startPowerWatch(port);   // already running when the link was confirmed first
        watchPaths();
        ctx.status.sendStatus(true);
    }

    /**
     * Closes the port if it is open (at shutdown).
     *
     * @returns {void}
     */
    function close() {
        if (pendantPort && pendantPort.isOpen) pendantPort.close();
    }

    /**
     * Stops the timers.
     *
     * @returns {void}
     */
    function dispose() {
        clearInterval(powerTimer);
        clearInterval(preferTimer);
        clearTimeout(reconnectTimer);
    }

    return { open, send, isOpen: () => !!(pendantPort && pendantPort.isOpen), close, dispose };
};
