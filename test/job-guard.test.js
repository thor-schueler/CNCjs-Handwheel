'use strict';
const test = require('node:test');
const assert = require('node:assert');
const createJobGuard = require('../lib/job-guard');

test('the real-time spindle byte is sent with echo: false so the CNCjs Console does not show it', () => {
    const emits = [];
    const noted = [];
    const ctx = {
        cfg: { guard: { duringJob: true }, cncjs: { port: '/dev/ttyUSB0', controllerType: 'Grbl' } },
        health: { cncjs: {}, guard: { spindle: 0, dropped: 0 } },
        store: { controller: { state: { status: { activeState: 'Hold' } } } },
        log: () => {},
        cmd: { cncReady: () => true, noteDropped() {}, answerCommand() {} },
        socket: { emit: (...a) => { emits.push(a); return true; } },
        link: { send() {} }, status: { queueStatus() {}, noteSpindle: (...a) => noted.push(a), clearSpindle: () => noted.push(['clear']) }, pendantLog: { add() {} }, jog: { discardHeldJog() {} }
    };
    const g = createJobGuard(ctx);
    g.setWorkflow('paused');
    const line = 'M5; Stop the spindle';
    const d = g.decide(line);
    assert.strictEqual(d.action, 'realtime');
    assert.strictEqual(g.apply(line, d), true);
    assert.deepStrictEqual(emits, [['write', '/dev/ttyUSB0', '\x9e', { echo: false }]]);
    assert.deepStrictEqual(noted, [[false]], 'the status says "spindle off" at once, until the stop is over');
    // the spindle comes on again: a timed hint instead
    const start = g.decide('M3 S6000');
    assert.strictEqual(start.action, 'realtime');
    g.apply('M3 S6000', start);
    assert.deepStrictEqual(noted[1], [true, 8000]);
    // the hold ends: nothing to clear (the stop was undone), and a new stop is cleared when the hold ends
    const stop = g.decide('M5');
    g.apply('M5', stop);
    ctx.store.controller.state.status.activeState = 'Run';
    g.onControllerState();
    assert.deepStrictEqual(noted[noted.length - 1], ['clear']);
});
