'use strict';

// The health endpoint: GET /status (link health, counters, last command, machine status) and GET /log?since=<id>.

const http = require('http');

/**
 * Builds the JSON served at GET /status: link health of the pendant and CNCjs, the last command
 * sent, and the current machine status.
 *
 * @param {object} ctx - the bridge context
 * @returns {object}
 */
function healthReport(ctx) {
    const { cfg, health } = ctx;
    const now = Date.now();
    const age = (t) => (t ? now - t : null);
    return {
        ok: health.pendant.connected && health.pendant.powered !== false && ctx.cmd.cncReady(),
        version: ctx.pkg.version,
        uptimeMs: now - health.startedAt,
        pendant: Object.assign({}, health.pendant, { sendEnabled: !!cfg.device.send, powerDetect: !!cfg.device.power.line,
            lastRxAgeMs: age(health.pendant.lastRx),
            lastTxAgeMs: age(health.pendant.lastTx),
            info: health.pendant.info && Object.assign({}, health.pendant.info, { ageMs: age(health.pendant.info.at) }) }),
        cncjs: health.cncjs,
        // The same counters over the last windowMs only (they age out by themselves); the totals above count since the bridge started.
        recent: {
            windowMs: ctx.windowMs(),
            reconnects: ctx.recentCount('reconnects'),
            errors: ctx.recentCount('errors'),
            garbageLines: ctx.recentCount('garbageLines'),
            droppedCommands: ctx.recentCount('droppedCommands'),
            lastError: ctx.recentCount('errors') > 0 ? health.pendant.lastError : null
        },
        jog: Object.assign({}, health.jog, { lastAgeMs: age(health.jog.lastAt) }),
        // gcode from the pendant kept out of the machine during a job; spindle = real-time spindle toggles sent instead of M3 / M5
        guard: Object.assign({}, health.guard, { enabled: cfg.guard.duringJob !== false, lastAgeMs: age(health.guard.lastAt) }),
        // gaps between two status lines written to the pendant (ms); slow = longer than SLOW_STATUS_MS
        statusGap: ctx.status.gapReport(age),
        lastCommand: health.lastCommand,
        status: ctx.status.snapshot()
    };
}

/**
 * Starts the health endpoint if http.enabled is on.
 *
 * @param {object} ctx - the bridge context
 * @returns {?object} the HTTP server, or null when the endpoint is switched off
 */
function startHttp(ctx) {
    const { cfg } = ctx;
    if (!cfg.http.enabled) return null;
    const httpServer = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://localhost');
        const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
        if (url.pathname === '/' || url.pathname === '/status') {
            res.writeHead(200, headers);
            res.end(JSON.stringify(healthReport(ctx)));
        } else if (url.pathname === '/log') {
            // GET /log?since=<id> -> entries with id > since (poll with the last id you saw)
            const since = Number(url.searchParams.get('since')) || 0;
            res.writeHead(200, headers);
            res.end(JSON.stringify({ last: ctx.pendantLog.last(), entries: ctx.pendantLog.entries(since) }));
        } else {
            res.writeHead(404);
            res.end();
        }
    });
    httpServer.on('error', (err) => console.error('Health endpoint error:', err.message));
    httpServer.listen(cfg.http.port, cfg.http.host, () =>
        console.log('Health endpoint on http://' + cfg.http.host + ':' + cfg.http.port + '/status'));
    return httpServer;
}

module.exports = { healthReport, startHttp };
