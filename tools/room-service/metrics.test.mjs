import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMetricsRegistry } from './metrics.mjs';
import { createUnifiedPlatformServer, resolveMetricsToken } from './server.mjs';

test('metrics registry bounds HTTP labels and renders operational samples', () => {
    const metrics = createMetricsRegistry({ startedAt: 1000 });
    metrics.recordHttpRequest('weird-secret-method', 200);
    metrics.recordHttpRequest('GET', 404);
    const output = metrics.renderPrometheus({
        now: 3500,
        storeMetrics: { rooms_by_status: { ready: 3 }, active_clients: 4, verified_snapshots: 2 },
        gatewayStats: { activeConnections: 1, inFlightConnections: 2, totalConnections: 7, rejectedUpgrades: 3, bytesClientToTarget: 99, bytesTargetToClient: 100 },
        cloudMetrics: { used_bytes: 25, global_cap_bytes: 50, revision_counts: { current: 1 }, gc_runs: 2 },
        processMemory: { rss: 123 },
    });
    assert.match(output, /openttd_rooms\{status="ready"\} 3/);
    assert.match(output, /openttd_ws_bytes_relayed_total\{direction="in"\} 99/);
    assert.match(output, /openttd_cloud_saves_bytes_used 25/);
    assert.match(output, /openttd_http_requests_total\{method="OTHER",status_class="2xx"\} 1/);
    assert.match(output, /openttd_http_requests_total\{method="GET",status_class="4xx"\} 1/);
    assert.ok(output.endsWith('\n'));
    assert.doesNotMatch(output, /secret|password|token|\/home\//i);
});

test('metrics use gauge names and sanitize non-finite samples', () => {
    const output = createMetricsRegistry().renderPrometheus({ storeMetrics: { rooms_by_status: { ready: Infinity }, active_clients: NaN, verified_snapshots: -Infinity }, gatewayStats: { bytesClientToTarget: Infinity }, cloudMetrics: { revision_counts: { current: -Infinity } } });
    assert.match(output, /openttd_rooms\{status="ready"\} 0/);
    assert.match(output, /openttd_active_clients 0/);
    assert.match(output, /openttd_snapshots_verified 0/);
    assert.match(output, /openttd_cloud_saves_revisions\{status="current"\} 0/);
    assert.doesNotMatch(output, /Infinity|NaN/);
});

test('metrics and health HTTP endpoints enforce token access and support HEAD', async (t) => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metrics-http-'));
    const platform = createUnifiedPlatformServer({ listenHost: '127.0.0.1', listenPort: 0, expectedRevision: 'jgrpp-test', dbPath: ':memory:', dataRoot, suppliedOrchestrator: {}, metricsToken: 'test-metrics-secret-123' });
    t.after(async () => { await platform.close(); fs.rmSync(dataRoot, { recursive: true, force: true }); });
    const address = await platform.listen();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    assert.equal((await fetch(`${baseUrl}/metrics`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/metrics`, { headers: { Authorization: 'Bearer wrong-token' } })).status, 403);
    const metrics = await fetch(`${baseUrl}/metrics`, { headers: { Authorization: 'Bearer test-metrics-secret-123' } });
    assert.equal(metrics.status, 200);
    assert.match(metrics.headers.get('content-type'), /text\/plain/);
    const body = await metrics.text();
    assert.match(body, /openttd_rooms\{status="ready"\}/);
    assert.match(body, /openttd_http_requests_total/);
    assert.doesNotMatch(body, /test-metrics-secret-123/);
    const head = await fetch(`${baseUrl}/metrics`, { method: 'HEAD', headers: { Authorization: 'Bearer test-metrics-secret-123' } });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    const post = await fetch(`${baseUrl}/metrics`, { method: 'POST', headers: { Authorization: 'Bearer test-metrics-secret-123' } });
    assert.equal(post.status, 405);
    assert.match(post.headers.get('allow'), /GET, HEAD/);
    const minimal = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(minimal.ok, true);
    assert.equal(minimal.rooms, undefined);
    assert.equal(minimal.cloud_saves, undefined);
    const detailedResponse = await fetch(`${baseUrl}/api/health`, { headers: { Authorization: 'Bearer test-metrics-secret-123' } });
    const detailed = await detailedResponse.json();
    assert.equal(detailedResponse.status, 200);
    assert.equal(detailed.ok, true);
    assert.equal(typeof detailed.rooms, 'object');
    assert.equal(detailed.cloud_saves.enabled, true);
});

test('loopback metrics authorization ignores forwarded headers and health stays minimal remotely', async (t) => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metrics-loopback-'));
    const platform = createUnifiedPlatformServer({ listenHost: '127.0.0.1', listenPort: 0, expectedRevision: 'jgrpp-test', dbPath: ':memory:', dataRoot, suppliedOrchestrator: {}, metricsToken: null });
    t.after(async () => { await platform.close(); fs.rmSync(dataRoot, { recursive: true, force: true }); });
    const address = await platform.listen();
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/metrics`)).status, 200);
    const fakeRequest = (url) => new Promise((resolve) => {
        const req = { method: 'GET', url, headers: { 'x-forwarded-for': '127.0.0.1' }, socket: { remoteAddress: '203.0.113.9' } };
        const res = { statusCode: 200, writeHead(code, headers = {}) { this.statusCode = code; this.headers = headers; }, end(body = '') { resolve({ status: this.statusCode, body: String(body), headers: this.headers }); } };
        platform.server.emit('request', req, res);
    });
    assert.equal((await fakeRequest('/metrics')).status, 403);
    const health = await fakeRequest('/api/health');
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).rooms, undefined);
});

test('metrics token resolution prefers an explicit token and falls back to the environment', () => {
    assert.equal(resolveMetricsToken(undefined, ' env-token '), 'env-token');
    assert.equal(resolveMetricsToken('cli-token', 'env-token'), 'cli-token');
    assert.equal(resolveMetricsToken(undefined, '  '), null);
});
