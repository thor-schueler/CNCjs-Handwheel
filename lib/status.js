'use strict';

// The machine status as the pendant gets it: positions (machine and work), the snapshot of the CNCjs state, and the
// status line. No state of its own.

/**
 * Converts a value to a number, treating anything non-numeric as 0.
 *
 * @param {*} v
 * @returns {number}
 */
const num = (v) => Number(v) || 0;
/**
 * Subtracts two {x, y, z} positions (a - b).
 *
 * @param {{x: (number|string), y: (number|string), z: (number|string)}} a
 * @param {{x: (number|string), y: (number|string), z: (number|string)}} b
 * @returns {{x: number, y: number, z: number}}
 */
const sub = (a, b) => ({ x: num(a.x) - num(b.x), y: num(a.y) - num(b.y), z: num(a.z) - num(b.z) });
/**
 * Adds two {x, y, z} positions (a + b).
 *
 * @param {{x: (number|string), y: (number|string), z: (number|string)}} a
 * @param {{x: (number|string), y: (number|string), z: (number|string)}} b
 * @returns {{x: number, y: number, z: number}}
 */
const add = (a, b) => ({ x: num(a.x) + num(b.x), y: num(a.y) + num(b.y), z: num(a.z) + num(b.z) });

/**
 * Returns machine and work position. Grbl 1.1 reports only one of them plus the work coordinate
 * offset (WCO) now and then, so the missing one is derived: WPos = MPos - WCO.
 *
 * @param {object} st - the `status` object of the CNCjs controller state
 * @param {?object} lastWco - the last work coordinate offset seen, used when `st` has none
 * @returns {{mpos: ?object, wpos: ?object}} positions, null where they cannot be determined yet
 */
function positions(st, lastWco) {
    const wco = st.wco || lastWco;
    let mpos = st.mpos || null;
    let wpos = st.wpos || null;
    if (!wpos && mpos && wco) wpos = sub(mpos, wco);
    if (!mpos && wpos && wco) mpos = add(wpos, wco);
    return { mpos, wpos };
}

/**
 * Grbl reports the accessory state only every 10 to 20 status reports, so for several seconds after the bridge has switched
 * the spindle (a real-time 0x9E during a hold, an M3 or M5 from the pendant) the last report still shows the old state. The
 * bridge knows better, so what it just did overrides the spindle letters of the report.
 *
 * @param {?string} accessory - the letters of the last report ('' none, null not known)
 * @param {?{on: boolean}} hint - what the bridge did to the spindle, or null
 * @returns {?string} the letters with S (clockwise) set or the spindle letters (S, C) removed as the hint says
 */
function withSpindle(accessory, hint) {
    if (!hint) return accessory;
    const rest = (accessory || '').replace(/[SC]/g, '');
    return hint.on ? 'S' + rest : rest;
}

/**
 * Builds the current machine status from the latest CNCjs controller and sender state.
 *
 * @param {object} src
 * @param {boolean} src.connected - whether commands can reach the controller
 * @param {object} [src.controllerState] - the last `<Type>:state` payload of CNCjs
 * @param {object} [src.senderStatus] - the last `sender:status` payload of CNCjs
 * @param {?object} [src.lastWco] - the last work coordinate offset seen
 * @param {?{on: boolean}} [src.spindleHint] - what the bridge itself just did to the spindle (see withSpindle)
 * @returns {{connected: boolean, state: string, mpos: ?object, wpos: ?object, feed: ?number,
 *   spindle: ?number, accessory: ?string, sender: object}}
 */
function snapshot({ connected, controllerState, senderStatus, lastWco, spindleHint }) {
    const st = (controllerState && controllerState.status) || {};
    const pos = positions(st, lastWco);
    const snd = senderStatus || {};
    return {
        connected,
        state: connected ? (st.activeState || 'Unknown') : 'Disconnected',
        mpos: pos.mpos,
        wpos: pos.wpos,
        feed: st.feedrate !== undefined ? st.feedrate : null,
        spindle: st.spindle !== undefined ? st.spindle : null,
        // accessory letters of the machine: S spindle clockwise, C counter clockwise, F flood, M mist; '' none, null unknown
        accessory: withSpindle(typeof st.accessoryState === 'string' ? st.accessoryState : null, spindleHint),
        sender: { name: snd.name || null, total: snd.total || 0, sent: snd.sent || 0,
            received: snd.received || 0, hold: !!snd.hold }
    };
}

/**
 * Formats a status snapshot as the line sent to the pendant, either Grbl style
 * (`<Idle|MPos:x,y,z|WPos:x,y,z|FS:feed,spindle|A:SCFM>`) or JSON, depending on status.format.
 *
 * @param {object} s - snapshot from snapshot()
 * @param {{format: string, decimals: number}} statusCfg - the `status` section of the config
 * @returns {string} the status line without terminator
 */
function formatStatus(s, statusCfg) {
    if (statusCfg.format === 'json') {
        return JSON.stringify(Object.assign({ t: 'status' }, s));
    }
    const d = statusCfg.decimals;
    const pos = (p) => [p.x, p.y, p.z].map((n) => (Number(n) || 0).toFixed(d)).join(',');
    const parts = [s.state];
    if (s.connected) {
        if (s.mpos) parts.push('MPos:' + pos(s.mpos));
        if (s.wpos) parts.push('WPos:' + pos(s.wpos));
        if (s.feed !== null) parts.push('FS:' + (Number(s.feed) || 0) + ',' + (Number(s.spindle) || 0));
        // always written once known, so the pendant can tell "nothing on" from "not known"
        if (s.accessory !== null && s.accessory !== undefined) parts.push('A:' + s.accessory);
    }
    return '<' + parts.join('|') + '>';
}

module.exports = { positions, snapshot, formatStatus, withSpindle };
