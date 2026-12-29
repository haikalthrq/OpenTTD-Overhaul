import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildClientInfoListPacket, parseServerInfoPackets, selectBenchmarkPresets, evaluateHttpEmscriptenDecision } from './benchmark_bananas_wss.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { staticServer, queryBananasCatalogViaWss } from './benchmark_bananas_wss.mjs';
import { grfIdHexToUniqueId } from '../room-manifest/manifest.mjs';

function frame({ id, grfid, deps = [], tags = [] }) {
    const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
    const string = s => Buffer.from(`${s}\0`);
    const body = Buffer.concat([Buffer.from([4, 2]), u32(id), u32(123456), string('Name'), string('1.0'), string('https://example.org'), string('Description'), u32(grfIdHexToUniqueId(grfid)), Buffer.from('0123456789abcdef0123456789abcdef', 'hex'), Buffer.from([deps.length]), ...deps.map(u32), Buffer.from([tags.length]), ...tags.map(string)]);
    const len = Buffer.alloc(2); len.writeUInt16LE(body.length + 2); return Buffer.concat([len, body]);
}
test('client request has exact protocol bytes and length', () => {
    const packet = Buffer.from(buildClientInfoListPacket());
    assert.equal(packet.readUInt16LE(0), packet.length);
    assert.deepEqual(packet, Buffer.concat([Buffer.from([35, 0, 0, 2, 255, 255, 255, 255, 2]), Buffer.from('vanilla\0' + '15.0\0' + 'jgrpp\0' + '0.74.0\0')]));
    const other = Buffer.from(buildClientInfoListPacket(3, 'a', 'b')); assert.equal(other[3], 3); assert.equal(other.readUInt16LE(), other.length);
});
test('ServerInfo stream preserves identities, dependencies, tags, and partial framing', () => {
    const a = frame({ id: 10, grfid: '4f472b32', deps: [20, 30], tags: ['gpl', 'road'] }), b = frame({ id: 20, grfid: '504a0013' });
    const first = parseServerInfoPackets(Buffer.concat([a, b.subarray(0, 10)]));
    assert.equal(first.consumedBytes, a.length); assert.equal(first.items.length, 1);
    assert.equal(first.items[0].contentType, 2); assert.equal(first.items[0].grfid, '4f472b32'); assert.equal(first.items[0].unique_id, 0x4f472b32); assert.equal(first.items[0].engine_md5, '0123456789abcdef0123456789abcdef'); assert.deepEqual(first.items[0].dependencies, [20, 30]); assert.deepEqual(first.items[0].tags, ['gpl', 'road']);
    const all = parseServerInfoPackets(Buffer.concat([a, b])); assert.equal(all.consumedBytes, a.length + b.length); assert.equal(all.items[1].grfid, '504a0013');
    assert.deepEqual(parseServerInfoPackets(b.subarray(0, 1)), { items: [], consumedBytes: 0 });
    assert.throws(() => parseServerInfoPackets(Buffer.from([2, 0])), /length/);
});
test('presets choose preferred packages and include resolved transitive sizes', () => {
    const mk = (id, grfid, filesize, dependencies = []) => ({ id, grfid, filesize, dependencies, engine_md5: '1'.repeat(32) }); const m = 1024 * 1024;
    const catalog = [mk(1, '4f472b32', 100000), mk(2, '504a0013', 2*m, [3]), mk(3, '10000003', m, [4]), mk(4, '10000004', m), mk(5, '4d490203', 22*m)];
    const { p1, p2 } = selectBenchmarkPresets(catalog.reverse()); assert.equal(p1[0].id, 1); assert.deepEqual(p2.map(i => i.id), [2, 5]);
    assert.throws(() => selectBenchmarkPresets(catalog.filter(i => i.id !== 4)), /suitable benchmark presets/);
});
test('decision requires successful error-free P2 within size and time or rate threshold', () => {
    const m = 1024 * 1024, p1 = { totalBytes: m, elapsedMs: 1000 };
    const decision = p2 => evaluateHttpEmscriptenDecision({ p1, p2 });
    assert.equal(decision({ ok: true, totalBytes: 25*m, elapsedMs: 50000, errors: [] }).recommendation, 'keep_builtin_wss');
    assert.equal(decision({ ok: true, totalBytes: 40*m, elapsedMs: 70000, errors: [] }).recommendation, 'keep_builtin_wss');
    assert.equal(decision({ ok: true, totalBytes: 20*m, elapsedMs: 70000, errors: [] }).recommendation, 'implement_http_emscripten');
    assert.equal(decision({ ok: true, totalBytes: 25*m, elapsedMs: 1000, errors: ['error'] }).recommendation, 'implement_http_emscripten');
    assert.equal(decision({ ok: false, totalBytes: 25*m, elapsedMs: 1000 }).recommendation, 'implement_http_emscripten');
    assert.equal(decision({ ok: true, totalBytes: m, elapsedMs: 1000 }).recommendation, 'implement_http_emscripten');
    assert.equal(decision({ ok: true, totalBytes: 25*m, elapsedMs: 50000 }).p1_mib_per_sec, 1);
});

test('static server blocks traversal and serves image and text content types', async () => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'd3-static-test-'));
    let server;
    try {
        const root = path.join(temp, 'web'); await fs.mkdir(root);
        await Promise.all([fs.writeFile(path.join(root, 'openttd.html'), ''), fs.writeFile(path.join(root, 'image.png'), 'png'), fs.writeFile(path.join(root, 'note.txt'), 'text'), fs.writeFile(path.join(temp, 'package.json'), 'secret-parent-file')]);
        const web = await staticServer(root); server = web.server;
        const request = requestPath => new Promise((resolve, reject) => {
            http.get({ hostname: '127.0.0.1', port: server.address().port, path: requestPath }, res => { const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body: Buffer.concat(chunks).toString() })); }).on('error', reject);
        });
        const traversal = await request('/..%2fpackage.json');
        assert.equal(traversal.status, 403);
        assert.equal((await request('/image.png')).type, 'image/png');
        assert.match((await request('/note.txt')).type, /^text\/plain(?:;|$)/);
    } finally { if (server) await new Promise(resolve => server.close(resolve)); await fs.rm(temp, { recursive: true, force: true }); }
});

test('catalog deadline rejects even after a complete frame was received', async () => {
    const original = globalThis.WebSocket;
    class MockWebSocket extends EventTarget {
        constructor() { super(); this.readyState = 1; queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
        send() { const data = frame({ id: 10, grfid: '4f472b32' }); const copy = Uint8Array.from(data); this.dispatchEvent(new MessageEvent('message', { data: copy.buffer })); }
        close() { this.readyState = 3; }
    }
    globalThis.WebSocket = MockWebSocket;
    try { await assert.rejects(queryBananasCatalogViaWss({ wsUrl: 'ws://mock', timeoutMs: 20, quietMs: 100 }), /BaNaNaS catalog timed out before stream went quiet/); }
    finally { globalThis.WebSocket = original; }
});
