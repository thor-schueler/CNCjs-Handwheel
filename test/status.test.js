'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { positions, snapshot, formatStatus, withSpindle } = require('../lib/status');

const cfg = { format: 'grbl', decimals: 3 };

test('positions derives the missing one from the work offset', () => {
    assert.deepStrictEqual(positions({ mpos: { x: 10, y: 20, z: 5 }, wco: { x: 1, y: 2, z: 3 } }, null).wpos, { x: 9, y: 18, z: 2 });
    assert.deepStrictEqual(positions({ wpos: { x: 9, y: 18, z: 2 } }, { x: 1, y: 2, z: 3 }).mpos, { x: 10, y: 20, z: 5 });
    assert.deepStrictEqual(positions({ mpos: { x: 1, y: 1, z: 1 } }, null), { mpos: { x: 1, y: 1, z: 1 }, wpos: null });
});

test('snapshot of a disconnected bridge says Disconnected', () => {
    const s = snapshot({ connected: false, controllerState: { status: { activeState: 'Idle' } }, senderStatus: {} });
    assert.strictEqual(s.state, 'Disconnected');
    assert.strictEqual(s.feed, null);
});

test('formatStatus writes the Grbl style line with the configured decimals', () => {
    const s = snapshot({ connected: true, controllerState: { status: { activeState: 'Run', mpos: { x: 1, y: 2, z: 3 },
        wpos: { x: 0.5, y: 0, z: -1 }, feedrate: 100, spindle: 6000 } }, senderStatus: {} });
    assert.strictEqual(formatStatus(s, cfg), '<Run|MPos:1.000,2.000,3.000|WPos:0.500,0.000,-1.000|FS:100,6000>');
    assert.strictEqual(formatStatus(s, { format: 'grbl', decimals: 1 }), '<Run|MPos:1.0,2.0,3.0|WPos:0.5,0.0,-1.0|FS:100,6000>');
});

test('formatStatus leaves positions out while disconnected and writes JSON on request', () => {
    const off = snapshot({ connected: false, controllerState: {}, senderStatus: {} });
    assert.strictEqual(formatStatus(off, cfg), '<Disconnected>');
    const j = JSON.parse(formatStatus(off, { format: 'json', decimals: 3 }));
    assert.strictEqual(j.t, 'status');
    assert.strictEqual(j.connected, false);
});

test('the accessory state is in the snapshot and in the Grbl line once known', () => {
    const mk = (acc) => snapshot({ connected: true, controllerState: { status: { activeState: 'Idle', mpos: { x: 0, y: 0, z: 0 },
        wpos: { x: 0, y: 0, z: 0 }, feedrate: 0, spindle: 0, accessoryState: acc } }, senderStatus: {} });
    assert.strictEqual(mk(undefined).accessory, null);
    assert.ok(!formatStatus(mk(undefined), cfg).includes('A:'));
    assert.ok(formatStatus(mk('SF'), cfg).endsWith('|FS:0,0|A:SF>'));
    assert.ok(formatStatus(mk(''), cfg).endsWith('|FS:0,0|A:>'));
    assert.strictEqual(JSON.parse(formatStatus(mk('C'), { format: 'json', decimals: 3 })).accessory, 'C');
});

test('what the bridge did to the spindle overrides the last accessory report', () => {
    assert.strictEqual(withSpindle('SF', null), 'SF');
    assert.strictEqual(withSpindle('SF', { on: false }), 'F');
    assert.strictEqual(withSpindle('C', { on: false }), '');
    assert.strictEqual(withSpindle('F', { on: true }), 'SF');
    assert.strictEqual(withSpindle('C', { on: true }), 'S');
    assert.strictEqual(withSpindle(null, { on: true }), 'S');
    assert.strictEqual(withSpindle(null, { on: false }), '');
    assert.strictEqual(withSpindle(null, null), null);
    const s = snapshot({ connected: true, controllerState: { status: { activeState: 'Hold', accessoryState: 'S' } }, senderStatus: {}, spindleHint: { on: false } });
    assert.strictEqual(s.accessory, '');
});

test('the status sender: a timed hint runs out, one without a time stays until it is cleared', async () => {
    const createStatusSender = require('../lib/status-sender');
    const sent = [];
    const ctx = {
        cfg: { device: { send: true }, status: { format: 'grbl', decimals: 3, minGapMs: 10, intervalMs: 100000 } }, health: {},
        store: { controller: { state: { status: { activeState: 'Hold', mpos: { x: 0, y: 0, z: 0 }, wpos: { x: 0, y: 0, z: 0 }, feedrate: 0, spindle: 0, accessoryState: 'S' } } }, sender: { status: {} }, lastWco: null },
        cmd: { cncReady: () => true }, link: { send: (t) => { sent.push(t); return true; } }, maxRecentEvents: 10, windowMs: () => 60000, pendantLog: { add() {} }
    };
    const st = createStatusSender(ctx);
    assert.strictEqual(st.snapshot().accessory, 'S');
    st.noteSpindle(false, 30);
    assert.strictEqual(st.snapshot().accessory, '');
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(st.snapshot().accessory, 'S', 'timed hint over');
    st.noteSpindle(false);
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(st.snapshot().accessory, '', 'stays');
    st.clearSpindle();
    assert.strictEqual(st.snapshot().accessory, 'S');
    st.noteSpindle(true, 5000);
    st.clearSpindle();
    assert.strictEqual(st.snapshot().accessory, 'S', 'a timed hint is not cleared by clearSpindle');
    st.dispose();
});
