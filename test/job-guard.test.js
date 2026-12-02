'use strict';
const test = require('node:test');
const assert = require('node:assert');
const createJobGuard = require('../lib/job-guard');

test('the real-time spindle byte is sent with echo: false so the CNCjs Console does not show it', () => {
    const emits = [];
    const ctx = {
        cfg: { guard: { duringJob: true }, cncjs: { port: '/dev/ttyUSB0', controllerType: 'Grbl' } },
        health: { cncjs: {}, guard: { spindle: 0, dropped: 0 } },
        store: { controller: { state: { status: { activeState: 'Hold' } } } },
        log: () => {},
        cmd: { cncReady: () => true, noteDropped() {}, answerCommand() {} },
        socket: { emit: (...a) => { emits.push(a); return true; } },
        link: { send() {} }, status: { queueStatus() {} }, pendantLog: { add() {} }, jog: { discardHeldJog() {} }
    };
    const g = createJobGuard(ctx);
    g.setWorkflow('paused');
    const line = 'M5; Stop the spindle';
    const d = g.decide(line);
    assert.strictEqual(d.action, 'realtime');
    assert.strictEqual(g.apply(line, d), true);
    assert.deepStrictEqual(emits, [['write', '/dev/ttyUSB0', '\x9e', { echo: false }]]);
});
