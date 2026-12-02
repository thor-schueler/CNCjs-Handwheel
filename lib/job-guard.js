'use strict';

// Keeps gcode from the pendant out of a running or paused job (see lib/guard.js for the decisions): the CNCjs workflow
// state, the Grbl state needed for the spindle stop, and what is done with a line that is not let through.

const guard = require('./guard');

/**
 * Creates the job guard.
 *
 * @param {object} ctx - the bridge context
 * @returns {{setWorkflow: function, workflow: function, activeState: function, jobGuarded: function,
 *   onControllerState: function, decide: function, apply: function}}
 */
module.exports = function createJobGuard(ctx) {
    const { cfg, health, store, log } = ctx;
    // CNCjs workflow state ('idle', 'running', 'paused'); null until CNCjs has told us.
    let workflowState = null;
    let spindleStopped = false; // the spindle was stopped with 0x9E from here and not switched on again
    let lastGuardNote = 0;

    /**
     * Records the CNCjs workflow state. When a job starts, a jog that is being held back is thrown away: it must
     * not be released into the job.
     *
     * @param {?string} state - 'idle', 'running', 'paused' or null (not known)
     * @returns {void}
     */
    function setWorkflow(state) {
        if (state === workflowState) return;
        log('workflow state:', workflowState, '->', state);
        workflowState = state;
        health.cncjs.workflow = state;
        if (state !== 'idle') ctx.jog.discardHeldJog();
        if (state === 'idle') { if (spindleStopped) ctx.status.clearSpindle(); spindleStopped = false; }
    }

    /**
     * @returns {?string} the Grbl state from the last status report, e.g. 'Hold', 'Run', 'Idle'
     */
    function activeState() {
        const st = store.controller.state && store.controller.state.status;
        return (st && st.activeState) || null;
    }

    /**
     * Tells whether the guard keeps gcode from the pendant out of the machine right now.
     *
     * @returns {boolean}
     */
    const jobGuarded = () => cfg.guard.duringJob !== false && workflowState !== 'idle';

    /**
     * To be called when a controller state report arrives: Grbl switches the spindle back on when the hold ends.
     *
     * @returns {void}
     */
    function onControllerState() {
        if (activeState() !== 'Hold') { if (spindleStopped) ctx.status.clearSpindle(); spindleStopped = false; }
    }

    /**
     * Decides what to do with a gcode line from the pendant.
     *
     * @param {string} line - the gcode line
     * @returns {object} the decision from guard.decide(); `pass` when the controller is not reachable (the normal
     *   path then answers with ERR:CNCJS_NOT_READY)
     */
    function decide(line) {
        return !ctx.cmd.cncReady() ? { action: 'pass' } : guard.decide(line, { enabled: cfg.guard.duringJob !== false,
            workflow: workflowState, activeState: activeState(), controllerType: cfg.cncjs.controllerType, spindleStopped });
    }

    /**
     * Applies the decision of the job guard to a gcode line: drops it (told to the pendant and the widget log, at most
     * once a second) or sends the real-time byte in its place. The byte is sent with `echo: false`: the CNCjs
     * Console would show it as a stray character, and a real-time byte has no reply.
     *
     * @param {string} line - the gcode line from the pendant
     * @param {object} d - the decision from guard.decide()
     * @returns {boolean} true if something was sent to the machine
     */
    function apply(line, d) {
        if (d.action === 'realtime') {
            if (!ctx.cmd.cncReady() || !ctx.socket.emit('write', cfg.cncjs.port, d.byte, { echo: false })) {
                ctx.cmd.noteDropped('write', [d.what]);
                ctx.link.send('ERR:CNCJS_NOT_READY');
                ctx.status.queueStatus();
                return false;
            }
            spindleStopped = d.spindleStopped;
            // tell the pendant now: Grbl's own accessory report can be seconds behind (a stop stays in force until the hold ends)
            if (d.spindleStopped) ctx.status.noteSpindle(false); else ctx.status.noteSpindle(true, guard.SPINDLE_HINT_MS);
            health.guard.spindle++;
            health.lastCommand = { at: Date.now(), name: 'write', args: [d.what] };
            log('pendant ->', d.what, '(real-time 0x9E) instead of', JSON.stringify(line));
            ctx.cmd.answerCommand();
            return true;
        }
        if (!d.quiet) {
            health.guard.dropped++;
            health.guard.lastAt = Date.now();
        }
        const now = Date.now();
        if (!d.quiet && now - lastGuardNote >= 1000) {
            lastGuardNote = now;
            const text = line.replace(/[\x00-\x1f\x7f]/g, '');
            console.warn('Dropped pendant gcode (' + d.reason + '): ' + text + ' [' + health.guard.dropped + ' dropped so far]');
            ctx.pendantLog.add('[' + d.reason + ', not sent] ' + text);
            ctx.link.send('ERR:JOB_ACTIVE');
            ctx.status.queueStatus();
        } else {
            log('pendant -> dropped', JSON.stringify(line), '(' + d.reason + ')');
        }
        return false;
    }

    return { setWorkflow, workflow: () => workflowState, activeState, jobGuarded, onControllerState, decide, apply };
};
