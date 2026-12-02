'use strict';

// CNCjs -> pendant: when a status line goes to the pendant, and how evenly it does.

const { snapshot, formatStatus } = require('./status');

// How evenly the status lines reach the pendant. The pendant treats a status older than about 1.5 s as lost, so a gap
// that long is worth knowing about, and whether it comes from here (timer late, write refused) or from further down.
const SLOW_STATUS_MS = 1000;        // a gap between two status lines longer than this is counted as slow

/**
 * Creates the status sender. Its timer starts at once; call dispose() to stop it.
 *
 * @param {object} ctx - the bridge context
 * @returns {{snapshot: function, sendStatus: function, queueStatus: function, noteSpindle: function,
 *   clearSpindle: function, gapReport: function, dispose: function}}
 */
module.exports = function createStatusSender(ctx) {
    const { cfg, health, store } = ctx;
    let lastLine = '';
    let lastStatusAt = 0;
    let statusQueued = false;
    const statusGap = { lastSentAt: null, lastMs: null, maxMs: 0, slow: 0, lastSlowAt: null, warnedAt: 0 };
    const slowStatusEvents = [];
    let spindleHint = null;         // {on, until}: what the bridge itself did to the spindle; until = Infinity: until it is cleared

    /**
     * Builds the current machine status from the latest CNCjs controller and sender state.
     *
     * @returns {object} see status.snapshot()
     */
    function currentSnapshot() {
        if (spindleHint && Date.now() > spindleHint.until) spindleHint = null;
        return snapshot({
            spindleHint,
            connected: ctx.cmd.cncReady(),
            controllerState: store.controller.state,
            senderStatus: store.sender.status,
            lastWco: store.lastWco
        });
    }

    /**
     * Remembers that the bridge has just switched the spindle, so the status says so at once instead of after Grbl's next
     * accessory report.
     *
     * @param {boolean} on - the spindle is now running (true) or stopped (false)
     * @param {number} [ttlMs] - how long the hint holds; 0 or none: until clearSpindle()
     * @returns {void}
     */
    function noteSpindle(on, ttlMs) {
        spindleHint = { on: !!on, until: ttlMs > 0 ? Date.now() + ttlMs : Infinity };
        queueStatus();
    }

    /**
     * Drops a hint without a time limit (the spindle stop of the job guard ended).
     *
     * @returns {void}
     */
    function clearSpindle() {
        if (spindleHint && spindleHint.until === Infinity) spindleHint = null;
    }

    /**
     * Records the time since the previous status line that went to the pendant. A gap only counts between two lines that
     * were both written: a refused write (port closed, wheel off) starts the measurement over.
     *
     * @param {boolean} sent - whether the status line was written now
     * @param {number} now - Date.now()
     * @returns {void}
     */
    function noteStatusSent(sent, now) {
        if (!sent) { statusGap.lastSentAt = null; return; }
        if (statusGap.lastSentAt !== null) {
            const gap = now - statusGap.lastSentAt;
            statusGap.lastMs = gap;
            if (gap > statusGap.maxMs) statusGap.maxMs = gap;
            if (gap > SLOW_STATUS_MS) {
                statusGap.slow++;
                statusGap.lastSlowAt = now;
                slowStatusEvents.push(now);
                if (slowStatusEvents.length > ctx.maxRecentEvents) slowStatusEvents.shift();
                if (now - statusGap.warnedAt >= 5000) {   // at most one line per 5 s
                    statusGap.warnedAt = now;
                    const text = 'status to the pendant went out ' + gap + ' ms after the previous one';
                    console.warn('Handwheel: ' + text);
                    ctx.pendantLog.add('[bridge] ' + text);
                }
            }
        }
        statusGap.lastSentAt = now;
    }

    /**
     * Sends the current status to the pendant if one is due: forced, at least every status.intervalMs,
     * when the values changed and status.minGapMs has passed, or when one was queued with queueStatus().
     *
     * @param {boolean} [force=false] - send regardless of timing
     * @returns {void}
     */
    function sendStatus(force) {
        if (!cfg.device.send) return;
        const line = formatStatus(currentSnapshot(), cfg.status);
        const now = Date.now();
        const gapOk = now - lastStatusAt >= cfg.status.minGapMs;
        const due = now - lastStatusAt >= cfg.status.intervalMs;
        const changed = line !== lastLine && gapOk;
        if (force || due || changed || (statusQueued && gapOk)) {
            const sent = ctx.link.send(line, changed);
            noteStatusSent(sent, now);
            if (sent) {
                lastLine = line;
                lastStatusAt = now;
                statusQueued = false;
            }
        }
    }

    /**
     * Asks for a status line to go to the pendant soon: now if status.minGapMs has passed since the last
     * one, otherwise as soon as it has (the periodic timer sends it). Many requests in a row cost one line.
     *
     * @returns {void}
     */
    function queueStatus() {
        statusQueued = true;
        sendStatus(false);
    }

    /**
     * Gaps between two status lines written to the pendant (ms), for /status; slow = longer than SLOW_STATUS_MS.
     *
     * @param {function} age - maps a timestamp to its age in ms (null stays null)
     * @returns {object}
     */
    function gapReport(age) {
        return {
            lastMs: statusGap.lastMs,
            maxMs: statusGap.maxMs,
            slow: statusGap.slow,
            recentSlow: slowStatusEvents.filter((t) => t >= Date.now() - ctx.windowMs()).length,
            lastSlowAgeMs: age(statusGap.lastSlowAt)
        };
    }

    const statusTimer = setInterval(() => sendStatus(false), Math.max(10, Math.min(100, cfg.status.minGapMs, cfg.status.intervalMs)));

    /**
     * Stops the timer.
     *
     * @returns {void}
     */
    function dispose() {
        clearInterval(statusTimer);
    }

    return { snapshot: currentSnapshot, sendStatus, queueStatus, noteSpindle, clearSpindle, gapReport, dispose };
};
