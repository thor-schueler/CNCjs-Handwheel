'use strict';
const test = require('node:test');
const assert = require('node:assert');
const createHealth = require('../lib/health');
const { DEFAULTS, deepMerge } = require('../lib/config');

const mk = (extra) => createHealth(deepMerge(deepMerge(DEFAULTS, { cncjs: { port: '/dev/x' } }), extra || {}), () => {});

test('rolling counters count events inside the window and clearRecent forgets them', () => {
    const h = mk();
    h.noteEvent('errors'); h.noteEvent('errors'); h.noteEvent('reconnects');
    assert.strictEqual(h.recentCount('errors'), 2);
    assert.strictEqual(h.recentCount('reconnects'), 1);
    h.clearRecent('errors');
    assert.strictEqual(h.recentCount('errors'), 0);
    assert.strictEqual(h.recentCount('reconnects'), 1);
});

test('the window is at least one minute and defaults to 15', () => {
    assert.strictEqual(mk().windowMs(), 900000);
    assert.strictEqual(mk({ health: { windowMs: 1000 } }).windowMs(), 60000);
});

test('a flood of events cannot grow the list past the cap', () => {
    const h = mk();
    for (let i = 0; i < h.maxRecentEvents + 500; i++) h.noteEvent('garbageLines');
    assert.strictEqual(h.recentCount('garbageLines'), h.maxRecentEvents);
});

test('the pendant log keeps log.max entries, numbered, and serves the newer ones', () => {
    const h = mk({ log: { max: 3 } });
    ['a', 'b', 'c', 'd'].forEach((t) => h.pendantLog.add(t));
    assert.strictEqual(h.pendantLog.last(), 4);
    assert.deepStrictEqual(h.pendantLog.entries(0).map((e) => e.text), ['b', 'c', 'd']);
    assert.deepStrictEqual(h.pendantLog.entries(3).map((e) => e.text), ['d']);
    assert.strictEqual(h.health.pendant.logLines, 4);
});
