'use strict';

// The pendant's serial port: opening it, reconnecting, writing to it, and watching the modem line that says whether the
// handwheel is switched on.

const { SerialPort } = require('serialport');
const { detectLink } = require('./protocol');

const REAL_OUTAGE_MS = 10000;       // a link that was down this long was unplugged or switched off, not a glitch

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
        if (!port || !port.isOpen || health.pendant.powered === false) return false;
        if (should_log) ctx.log('cncjs -> ', 'pendant', text);
        port.write(text + '\n', (err) => {
            if (err) noteError(err);
        });
        health.pendant.lastTx = Date.now();
        health.pendant.txLines++;
        return true;
    }

    /**
     * Schedules a reopen of the pendant serial port after device.reconnectMs (at most one pending).
     *
     * @returns {void}
     */
    function scheduleReconnect() {
        if (ctx.shuttingDown || reconnectTimer) return;
        if (downSince === null) downSince = Date.now();
        reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            health.pendant.reconnects++;
            ctx.noteEvent('reconnects');
            open();
        }, cfg.device.reconnectMs);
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
        console.log('Handwheel switched ' + (on ? 'on' : 'off'));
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
        const port = new SerialPort({
            path: cfg.device.path,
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
        port.on('data', ctx.input.onPendantData);
        port.on('error', noteError);
        port.on('close', () => {
            health.pendant.connected = false;
            health.pendant.info = null; // a stale battery level is worse than none
            ctx.jog.discardHeldJog();   // a jog held back for a handwheel that is gone must not fire later
            stopPowerWatch();
            if (!ctx.shuttingDown) console.log('Pendant port closed');
            scheduleReconnect();
        });
        port.open((err) => {
            if (err) {
                noteError(err);
                scheduleReconnect();
                return;
            }
            ctx.input.clearBuffer();
            ctx.input.ignoreFor(Number(cfg.device.settleMs || 0));
            const lines = {};
            if (cfg.device.dtr !== null && cfg.device.dtr !== undefined) lines.dtr = !!cfg.device.dtr;
            if (cfg.device.rts !== null && cfg.device.rts !== undefined) lines.rts = !!cfg.device.rts;
            if (Object.keys(lines).length) {
                port.set(lines, (setErr) => { if (setErr) noteError(setErr); });
            }
            health.pendant.connected = true;
            // Every retry while the wheel was away counted as a reconnect and an error (hundreds after a night unplugged).
            // After a real outage they say nothing about the link, so the rolling counters start over; short drops stay counted
            // so a flapping link still shows. The totals since start are not touched.
            if (downSince !== null && Date.now() - downSince >= REAL_OUTAGE_MS) {
                ctx.clearRecent('reconnects', 'errors');
            }
            downSince = null;
            health.pendant.link = detectLink(cfg.device.path);
            health.pendant.lastError = null;
            console.log('Pendant connected on ' + cfg.device.path);
            startPowerWatch(port);
            ctx.status.sendStatus(true);
        });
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
        clearTimeout(reconnectTimer);
    }

    return { open, send, isOpen: () => !!(pendantPort && pendantPort.isOpen), close, dispose };
};
