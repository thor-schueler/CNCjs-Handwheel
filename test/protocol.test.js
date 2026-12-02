'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { looksLikeGcode, toJog, parseJog, fmtDist, parsePendantReport, detectLink } = require('../lib/protocol');

test('looksLikeGcode accepts gcode, $ commands, % lines and comment-only lines', () => {
    ['G21G91X+10F2000', 'G0 X1.5 Y-2', 'M3 S6000', '$J=G21G91Y-0.1F100', '$H', '$$', '$100=250', '%wait', '(just a comment)', 'G1 X[#5+1] F100']
        .forEach((l) => assert.ok(looksLikeGcode(l), l));
});

test('looksLikeGcode rejects log fragments', () => {
    ['Position now follows the status', 'ready', 'bat=74', 'G', 'X'].forEach((l) => assert.ok(!looksLikeGcode(l), l));
});

test('toJog turns a pure relative jog into $J= and leaves other lines alone', () => {
    assert.strictEqual(toJog('G21G91X+10F2000'), '$J=G21G91X+10F2000');
    assert.strictEqual(toJog('G21 G91 X+10 F2000'), '$J=G21G91X+10F2000');
    assert.strictEqual(toJog('G0X10'), 'G0X10');
    assert.strictEqual(toJog('G21G91F100'), 'G21G91F100');   // no axis word
});

test('parseJog splits a single-axis relative jog and refuses absolute or other lines', () => {
    assert.deepStrictEqual(parseJog('$J=G21G91Y-0.1F2000'), { raw: '$J=G21G91Y-0.1F2000', prefix: 'G21G91', axis: 'Y', dist: -0.1, feed: '2000' });
    assert.strictEqual(parseJog('$J=G21G90Y-0.1F2000'), null);
    assert.strictEqual(parseJog('$J=G21Y-0.1F2000'), null);
    assert.strictEqual(parseJog('G1X1'), null);
});

test('fmtDist has no floating point noise', () => {
    assert.strictEqual(fmtDist(-0.1), '-0.1');
    assert.strictEqual(fmtDist(0.1 + 0.2), '+0.3');
    assert.strictEqual(fmtDist(10), '+10');
    assert.strictEqual(fmtDist(0), '+0');
});

test('parsePendantReport reads both spellings and ignores bad or unknown values', () => {
    assert.deepStrictEqual(parsePendantReport('[HW:bat=74,chg=1,eta=600,st=ok,heap=1000,stk=0,x=1]', 5),
        { bat: 74, chg: true, eta: 600, st: 'ok', heap: 1000, stk: 0, at: 5 });
    assert.deepStrictEqual(parsePendantReport('(MSG, [HW:bat=50])', 5), { bat: 50, at: 5 });
    assert.deepStrictEqual(parsePendantReport('[HW:bat=101,st=bad,chg=2]', 5), { at: 5 });
    assert.strictEqual(parsePendantReport('G0X1', 5), null);
});

test('detectLink tells rfcomm from USB serial by name and gives up on unknown paths', () => {
    assert.strictEqual(detectLink('/dev/rfcomm0'), 'bluetooth');
    assert.strictEqual(detectLink('/dev/ttyUSB3'), 'usb');
    assert.strictEqual(detectLink('/dev/ttyACM0'), 'usb');
    assert.strictEqual(detectLink('/nonexistent/thing'), null);
});
