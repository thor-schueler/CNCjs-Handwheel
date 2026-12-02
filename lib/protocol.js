'use strict';

// What a line from the pendant means, without any state: which lines are gcode, how a jog is turned into a Grbl jog and
// split into its parts, the pendant's own status report, and whether its port is USB or Bluetooth.

const fs = require('fs');

const PRINTABLE = /^[\x20-\x7e]+$/;
const REALTIME = { '!': 'feedhold', '~': 'cyclestart', '\x18': 'reset' };
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

// A gcode line: words (a letter and a number, a #parameter or a [expression]) with optional (comments) and spaces
// between them, a Grbl "$" command (`$J=...`, `$H`, `$X`, `$$`, `$100=250`), or a "%" line for CNCjs (`%wait`).
const GCODE_WORDS = /^(?:N\d+)?(?:[A-Z](?:[-+]?(?:\d+\.?\d*|\.\d+)|#\d+|\[[^\]]*\]))+$/;
const GRBL_SYSTEM = /^\$[\w#$=.+\-]*$/;

/**
 * Says whether a text line from the pendant can be sent to the machine as gcode.
 *
 * @param {string} line - trimmed, printable line
 * @returns {boolean}
 */
function looksLikeGcode(line) {
    if (line[0] === '%') return true; // CNCjs's own statements (%wait, %x = ...)
    const compact = line.replace(/\([^)]*\)/g, '').replace(/\s+/g, '').toUpperCase(); // comments and blanks do not count
    if (!compact) return true; // only a comment: harmless
    return GRBL_SYSTEM.test(compact) || GCODE_WORDS.test(compact);
}

// Only modal words (G20/G21/G90/G91), axis words and a feed, no G0/G1/G2/G3 -> this is a jog.
const JOG_RE = /^(?:G(?:20|21|90|91))+(?:[XYZABC][-+]?\d*\.?\d+|F\d*\.?\d+)+$/;

/**
 * Turns a pendant jog such as `G21G91X+10F2000` into a Grbl jog command (`$J=G21G91X+10F2000`).
 * Lines that are not pure jogs (no axis word, or containing G0/G1/G2/G3 etc.) are returned unchanged.
 *
 * @param {string} line - gcode line from the pendant
 * @returns {string} the jog command, or the original line
 */
function toJog(line) {
    const compact = line.replace(/\s+/g, '').toUpperCase();
    return JOG_RE.test(compact) && /[XYZABC]/.test(compact) ? '$J=' + compact : line;
}

const JOG_PARTS = /^\$J=((?:G(?:20|21|90|91))+)([XYZABC])([-+]?\d*\.?\d+)F(\d*\.?\d+)$/;

/**
 * Splits a single-axis relative Grbl jog (`$J=G21G91Y-0.1F2000`) into its parts.
 *
 * @param {string} line - gcode line, already translated by toJog()
 * @returns {?{raw: string, prefix: string, axis: string, dist: number, feed: string}} null if the line
 *   is not a jog that can be merged with others
 */
function parseJog(line) {
    const m = JOG_PARTS.exec(line);
    if (!m) return null;
    const words = m[1].match(/G\d+/g);
    if (!words.includes('G91') || words.includes('G90')) return null;
    return { raw: line, prefix: m[1], axis: m[2], dist: Number(m[3]), feed: m[4] };
}

/**
 * Formats a signed jog distance without floating point noise, e.g. -0.1, +0.3, +10.
 *
 * @param {number} d - distance
 * @returns {string}
 */
function fmtDist(d) {
    const s = Math.abs(d).toFixed(4).replace(/\.?0+$/, '');
    return (d < 0 ? '-' : '+') + (s || '0');
}

/**
 * Parses the pendant's own status report. Two spellings are accepted:
 * `[HW:bat=74,chg=0,eta=13200,st=ok]` and the same wrapped in a gcode message comment,
 * `(MSG, [HW:bat=74,...])`, which a controller reached directly ignores (and may echo as a message).
 * Keys (integers only): bat 0-100 (%), chg 1 while charging, eta seconds to full (charging) or empty,
 * st ok|warn|err, heap free heap memory in bytes, stk number of tasks close to using up their stack.
 * All are optional and unknown keys are ignored, so the firmware can grow.
 *
 * @param {string} line - trimmed line from the pendant
 * @param {number} now - Date.now(), stored as `at`
 * @returns {?object} the report (each one replaces the last: a key that is left out is unknown, not unchanged),
 *   or null if the line is not a pendant status report
 */
function parsePendantReport(line, now) {
    const m = /^\[HW:([^\]]*)\]$/.exec(line) || /^\(\s*MSG\s*,\s*\[HW:([^\]]*)\]\s*\)$/i.exec(line);
    if (!m) return null;
    const info = {};
    m[1].split(',').forEach((pair) => {
        const [k, v] = pair.split('=').map((x) => x.trim());
        const num = /^\d+$/.test(v) ? Number(v) : null;
        if (k === 'bat' && num !== null && num <= 100) info.bat = num;
        else if (k === 'chg' && (v === '0' || v === '1')) info.chg = v === '1';
        else if (k === 'eta' && num !== null) info.eta = num;
        else if (k === 'st' && /^(ok|warn|err)$/.test(v)) info.st = v;
        else if (k === 'heap' && num !== null) info.heap = num;
        else if (k === 'stk' && num !== null) info.stk = num;
    });
    info.at = now;
    return info;
}

/**
 * Works out whether the pendant port is USB or Bluetooth (rfcomm), looking through the udev symlink
 * (/dev/pendant) at the real device node.
 *
 * @param {string} devPath - configured pendant port
 * @returns {?string} 'bluetooth', 'usb' or null if it cannot be told
 */
function detectLink(devPath) {
    let real = devPath;
    try { real = fs.realpathSync(devPath); } catch (err) { /* keep the configured path */ }
    if (/rfcomm/i.test(real)) return 'bluetooth';
    if (/tty(USB|ACM)/i.test(real) || /usb/i.test(real)) return 'usb';
    return null;
}

module.exports = { PRINTABLE, REALTIME, ANSI, looksLikeGcode, toJog, parseJog, fmtDist, parsePendantReport, detectLink };
