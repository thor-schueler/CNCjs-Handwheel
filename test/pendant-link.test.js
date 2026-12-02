'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

// A serial port that opens or fails on command, instead of the real thing.
const opened = [];
let failPaths = new Set();
let signals = {};
class FakePort extends EventEmitter {
    constructor(opts) {
        super();
        this.path = opts.path;
        this.isOpen = false;
        this.writes = [];
        opened.push(this);
    }
    open(cb) {
        setImmediate(() => {
            if (failPaths.has(this.path)) return cb(new Error('cannot open ' + this.path));
            this.isOpen = true;
            cb(null);
        });
    }
    close() { this.isOpen = false; setImmediate(() => this.emit('close')); }
    get(cb) { cb(null, signals); }
    set(l, cb) { cb(null); }
    write(t, cb) { this.writes.push(t); cb && cb(null); }
}
const Module = require('module');
const realLoad = Module._load;
Module._load = function (request, ...rest) {
    return request === 'serialport' ? { SerialPort: FakePort } : realLoad.call(this, request, ...rest);
};
const createPendantLink = require('../lib/pendant-link');
const createHealth = require('../lib/health');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-'));
const usb = path.join(tmp, 'pendant');
const bt = path.join(tmp, 'rfcomm0');
fs.writeFileSync(bt, '');

// stops a link for good: without shuttingDown, closing the port would schedule a reconnect
function stop(ctx, link) { ctx.shuttingDown = true; link.dispose(); link.close(); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function make(extra = {}, workflow = 'idle') {
    opened.length = 0;
    failPaths = new Set();
    signals = {};
    const cfg = { cncjs: { port: '/dev/x', controllerType: 'Grbl' }, device: Object.assign({ path: usb, paths: [usb, bt], baudRate: 115200, reconnectMs: 20, fallbackRetryMs: 80,
        preferMs: 30, confirmLink: false, settleMs: 0, send: true, power: { line: null } }, extra) };
    const h = createHealth(cfg, () => {});
    const ctx = {
        cfg, health: h.health, shuttingDown: false, noteEvent: h.noteEvent, clearRecent: h.clearRecent,
        input: { clearBuffer() {}, ignoreFor() {}, onPendantData() {} },
        jog: { discardHeldJog() {} }, status: { sendStatus() {} },
        jobGuard: { workflow: () => ctx.wf }, wf: workflow
    };
    return { ctx, link: createPendantLink(ctx), h };
}

test('opens the first configured port that exists', async () => {
    const { ctx, link, h } = make();
    link.open();
    await sleep(30);
    assert.strictEqual(opened[0].path, bt);
    assert.strictEqual(h.health.pendant.path, bt);
    assert.strictEqual(h.health.pendant.fallback, true);
    assert.strictEqual(h.health.pendant.link, 'bluetooth');
    stop(ctx, link);
    fs.writeFileSync(usb, '');
    const b = make();
    b.link.open();
    await sleep(30);
    assert.strictEqual(opened[0].path, usb);
    assert.strictEqual(b.h.health.pendant.fallback, false);
    stop(b.ctx, b.link);
    fs.unlinkSync(usb);
});

test('switches back to the first choice when it shows up, without counting a reconnect', async () => {
    const { ctx, link, h } = make();
    link.open();
    await sleep(30);
    assert.strictEqual(h.health.pendant.path, bt);
    fs.writeFileSync(usb, '');
    await sleep(450);
    assert.strictEqual(opened[0].isOpen, false, 'the Bluetooth port is closed');
    assert.strictEqual(opened[opened.length - 1].path, usb);
    assert.strictEqual(h.health.pendant.path, usb);
    assert.strictEqual(h.health.pendant.fallback, false);
    assert.strictEqual(h.health.pendant.reconnects, 0);
    assert.strictEqual(ctx.shuttingDown, false);
    stop(ctx, link);
    fs.unlinkSync(usb);
});

test('does not switch during a running or paused job', async () => {
    for (const wf of ['running', 'paused']) {
        const { ctx, link, h } = make({}, wf);
        link.open();
        await sleep(30);
        fs.writeFileSync(usb, '');
        await sleep(120);
        assert.strictEqual(h.health.pendant.path, bt, wf);
        assert.strictEqual(opened.length, 1, wf);
        stop(ctx, link);
        fs.unlinkSync(usb);
    }
});

test('falls back to Bluetooth when USB goes away, and retries a failed Bluetooth open less often', async () => {
    fs.writeFileSync(usb, '');
    const { ctx, link, h } = make();
    link.open();
    await sleep(30);
    assert.strictEqual(h.health.pendant.path, usb);
    fs.unlinkSync(usb);
    opened[0].isOpen = false;
    opened[0].emit('close');
    await sleep(60);
    assert.strictEqual(h.health.pendant.path, bt);
    assert.strictEqual(h.health.pendant.reconnects, 1);
    // the handwheel is off: Bluetooth opens fail, and are retried every fallbackRetryMs (80), not every reconnectMs (20)
    failPaths.add(bt);
    opened[opened.length - 1].isOpen = false;
    opened[opened.length - 1].emit('close');
    const n = opened.length;
    await sleep(300);
    assert.ok(opened.length - n >= 2 && opened.length - n <= 5, 'retries: ' + (opened.length - n));
    stop(ctx, link);
});

test('a first choice that exists but cannot be opened does not keep the bridge from the fallback', async () => {
    fs.writeFileSync(usb, '');
    const { ctx, link, h } = make({ preferMs: 0 });
    failPaths.add(usb);
    link.open();
    await sleep(120);
    assert.strictEqual(h.health.pendant.path, bt);
    assert.strictEqual(h.health.pendant.connected, true);
    stop(ctx, link);
    fs.unlinkSync(usb);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('a Bluetooth port that comes and goes without the handwheel saying anything is neither announced nor counted', async () => {
    const { ctx, link, h } = make({ preferMs: 0, confirmLink: true });
    link.open();
    for (let i = 0; i < 4; i++) {
        await sleep(60);
        assert.strictEqual(h.health.pendant.connected, false, 'not connected while nothing has come in');
        assert.strictEqual(link.send('x'), false, 'nothing is written to a link that has not answered');
        opened[opened.length - 1].isOpen = false;
        opened[opened.length - 1].emit('close');
        await sleep(100);
    }
    assert.ok(opened.length >= 3, 'it keeps trying: ' + opened.length);
    assert.strictEqual(h.health.pendant.reconnects, 0);
    assert.strictEqual(h.health.pendant.errors, 0);
    stop(ctx, link);
});

test('the first line from the handwheel confirms a Bluetooth link; a drop after that is counted', async () => {
    const got = [];
    const { ctx, link, h } = make({ preferMs: 0, confirmLink: true });
    ctx.input.onPendantData = (d) => got.push(String(d));
    link.open();
    await sleep(50);
    assert.strictEqual(h.health.pendant.connected, false);
    opened[0].emit('data', Buffer.from('[HW:bat=90'));           // half a line says nothing yet
    assert.strictEqual(h.health.pendant.connected, false);
    opened[0].emit('data', Buffer.from(',st=ok]\n'));
    assert.strictEqual(h.health.pendant.connected, true);
    assert.strictEqual(link.send('x'), true);
    assert.strictEqual(got.length, 2, 'the data still reaches the input handler');
    opened[0].isOpen = false;
    opened[0].emit('close');
    await sleep(80);
    assert.strictEqual(h.health.pendant.reconnects, 1);
    stop(ctx, link);
});

test('a Bluetooth first choice is held to the same rule; USB and confirmLink: false are announced at once', async () => {
    const b = make({ paths: [bt], preferMs: 0, confirmLink: true });
    b.link.open();
    await sleep(40);
    assert.strictEqual(b.h.health.pendant.connected, false);
    stop(b.ctx, b.link);
    const c = make({ paths: [bt], preferMs: 0, confirmLink: false });
    c.link.open();
    await sleep(40);
    assert.strictEqual(c.h.health.pendant.connected, true);
    stop(c.ctx, c.link);
    fs.writeFileSync(usb, '');
    const u = make({ preferMs: 0, confirmLink: true });
    u.link.open();
    await sleep(40);
    assert.strictEqual(u.h.health.pendant.connected, true);
    stop(u.ctx, u.link);
    fs.unlinkSync(usb);
});
