'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { DEFAULTS, deepMerge, loadConfig } = require('../lib/config');

const NO_FILE = { defaultFile: null }; // the tests must not read the config file of whoever runs them

test('deepMerge merges objects key by key, replaces arrays and does not change its arguments', () => {
    const base = { a: { b: 1, c: [1] }, d: 1 };
    const out = deepMerge(base, { a: { b: 2, c: [2, 3] } });
    assert.deepStrictEqual(out, { a: { b: 2, c: [2, 3] }, d: 1 });
    assert.deepStrictEqual(base, { a: { b: 1, c: [1] }, d: 1 });
});

test('changing a merged result does not change the defaults', () => {
    const { cfg } = loadConfig({ port: '/dev/ttyUSB9' }, null, NO_FILE);
    assert.strictEqual(cfg.cncjs.port, '/dev/ttyUSB9');
    assert.strictEqual(DEFAULTS.cncjs.port, null);
});

test('loadConfig applies command line options over the file and checks required values', () => {
    assert.throws(() => loadConfig({ config: __filename.replace('config.test.js', 'no-such-file.json') }, null, NO_FILE), /Cannot read config file/);
    assert.throws(() => loadConfig({ port: null }, { device: { path: '' } }, NO_FILE), /Missing/);
    const { cfg } = loadConfig({ port: '/dev/x', pendantPort: '/dev/p', pendantSend: false, jogTranslate: false, verbose: true }, null, NO_FILE);
    assert.strictEqual(cfg.device.path, '/dev/p');
    assert.strictEqual(cfg.device.send, false);
    assert.strictEqual(cfg.jog.translate, false);
    assert.strictEqual(cfg.verbose, true);
});

test('loadConfig validates the power line settings', () => {
    assert.throws(() => loadConfig({ port: '/dev/x' }, { device: { power: { line: 'ri' } } }, NO_FILE), /must be "cts"/);
    assert.throws(() => loadConfig({ port: '/dev/x' }, { device: { power: { line: 'CTS', poweredWhen: 'x' } } }, NO_FILE), /poweredWhen/);
    assert.strictEqual(loadConfig({ port: '/dev/x' }, { device: { power: { line: 'CTS' } } }, NO_FILE).cfg.device.power.line, 'cts');
});

test('device.path may be a list in order of preference, or comma separated on the command line', () => {
    let { cfg } = loadConfig({ port: '/dev/x' }, null, NO_FILE);
    assert.deepStrictEqual(cfg.device.paths, ['/dev/pendant']);
    ({ cfg } = loadConfig({ port: '/dev/x' }, { device: { path: ['/dev/pendant', '/dev/rfcomm0'] } }, NO_FILE));
    assert.strictEqual(cfg.device.path, '/dev/pendant');
    ({ cfg } = loadConfig({ port: '/dev/x', pendantPort: '/dev/a, /dev/b' }, null, NO_FILE));
    assert.deepStrictEqual(cfg.device.paths, ['/dev/a', '/dev/b']);
    assert.throws(() => loadConfig({ port: '/dev/x', pendantPort: ' , ' }, null, NO_FILE), /Missing pendant port/);
});
