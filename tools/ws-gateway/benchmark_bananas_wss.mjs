#!/usr/bin/env node
import { uniqueIdToGrfIdHex } from '../room-manifest/manifest.mjs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const MiB = 1024 * 1024;
export function buildClientInfoListPacket(contentType = 2, vanillaVersion = '15.0', jgrppVersion = '0.74.0') {
    const strings = ['vanilla', vanillaVersion, 'jgrpp', jgrppVersion].map(s => Buffer.from(`${s}\0`, 'utf8'));
    const length = 9 + strings.reduce((n, s) => n + s.length, 0);
    if (length > 65535 || !Number.isInteger(contentType) || contentType < 0 || contentType > 255) throw new RangeError('Invalid packet length or content type');
    const packet = Buffer.alloc(length); packet.writeUInt16LE(length); packet[2] = 0; packet[3] = contentType; packet.writeUInt32LE(0xffffffff, 4); packet[8] = 2;
    let offset = 9; for (const s of strings) { s.copy(packet, offset); offset += s.length; }
    return new Uint8Array(packet);
}
export function parseServerInfoPackets(buffer) {
    const data = Buffer.from(buffer); const items = []; let offset = 0;
    while (offset + 2 <= data.length) {
        const size = data.readUInt16LE(offset);
        if (size < 3) throw new Error('Invalid BaNaNaS frame length');
        if (offset + size > data.length) break;
        const end = offset + size; let pos = offset + 2;
        const need = n => { if (pos + n > end) throw new Error('Malformed BaNaNaS ServerInfo packet'); };
        const u8 = () => { need(1); return data[pos++]; };
        const u32 = () => { need(4); const n = data.readUInt32LE(pos); pos += 4; return n; };
        const str = () => { const e = data.indexOf(0, pos); if (e < 0 || e >= end) throw new Error('Malformed BaNaNaS ServerInfo string'); const s = data.toString('utf8', pos, e); pos = e + 1; return s; };
        const type = u8();
        if (type === 4) {
            const contentType = u8(), id = u32(), filesize = u32(), name = str(), version = str(), url = str(), description = str(), unique_id = u32();
            need(16); const engine_md5 = data.subarray(pos, pos + 16).toString('hex'); pos += 16;
            const dependencies = Array.from({ length: u8() }, u32);
            const tags = Array.from({ length: u8() }, str);
            if (pos !== end) throw new Error('Unexpected trailing bytes in ServerInfo packet');
            items.push({ contentType, id, filesize, name, version, url, description, unique_id, grfid: uniqueIdToGrfIdHex(unique_id), engine_md5, dependencies, tags });
        }
        offset = end;
    }
    return { items, consumedBytes: offset };
}
export async function queryBananasCatalogViaWss({ wsUrl = 'wss://bananas-server.openttd.org/', timeoutMs = 25000, quietMs = 2000 } = {}) {
    if (typeof WebSocket !== 'function') throw new Error('Global WebSocket is unavailable; use a Node.js version with built-in WebSocket');
    return new Promise((resolve, reject) => {
        const started = performance.now(), ws = new WebSocket(wsUrl, 'binary'); ws.binaryType = 'arraybuffer';
        let pending = Buffer.alloc(0), items = [], quiet, done = false, received = false;
        const finish = error => { if (done) return; done = true; clearTimeout(deadline); clearTimeout(quiet); if (ws.readyState < 2) ws.close(); if (error) reject(error); else if (pending.length) reject(new Error(`Incomplete BaNaNaS frame (${pending.length} bytes)`)); else resolve({ items, elapsedMs: performance.now() - started }); };
        const deadline = setTimeout(() => finish(new Error('BaNaNaS catalog timed out before stream went quiet')), timeoutMs);
        ws.addEventListener('open', () => ws.send(buildClientInfoListPacket()));
        ws.addEventListener('message', event => { try { if (!(event.data instanceof ArrayBuffer)) throw new Error('Expected binary BaNaNaS frame'); received = true; pending = Buffer.concat([pending, Buffer.from(event.data)]); const parsed = parseServerInfoPackets(pending); items.push(...parsed.items); pending = pending.subarray(parsed.consumedBytes); clearTimeout(quiet); quiet = setTimeout(() => finish(), quietMs); } catch (err) { finish(err); } });
        ws.addEventListener('error', () => finish(new Error(`BaNaNaS WebSocket error: ${wsUrl}`)));
        ws.addEventListener('close', () => { if (!done) finish(received ? null : new Error('BaNaNaS WebSocket closed before catalog response')); });
    });
}
export function selectBenchmarkPresets(catalogItems) {
    const items = [...catalogItems].filter(x => x && Number.isFinite(x.filesize) && Array.isArray(x.dependencies) && /^[0-9a-f]{8}$/i.test(x.grfid || '') && /^[0-9a-f]{32}$/i.test(x.engine_md5 || ''));
    const byId = new Map(items.map(x => [x.id, x]));
    const order = (a, b) => String(a.grfid).localeCompare(String(b.grfid)) || a.id - b.id;
    const prefer = (list, ids) => [...list].sort((a, b) => { const rank = x => { const i = ids.indexOf(x.grfid.toLowerCase()); return i < 0 ? ids.length : i; }; return rank(a) - rank(b) || order(a, b); });
    const p1 = prefer(items.filter(x => !x.dependencies.length && x.filesize >= 50 * 1024 && x.filesize <= 1.5 * MiB), ['4f472b32', '4f472b31'])[0];
    const withDeps = prefer(items.filter(x => x.dependencies.length && x.dependencies.every(id => byId.has(id))), ['504a0013', '4c450006', '535a0d00']);
    const large = prefer(items.filter(x => x.filesize >= 18 * MiB && x.filesize <= 35 * MiB), ['4d490203', '4d490102']);
    let p2;
    for (const root of withDeps) {
        for (const big of large) {
            if (root.grfid === big.grfid) continue;
            const seen = new Set(), stack = [root, big]; let total = 0, complete = true;
            while (stack.length) { const item = stack.pop(); if (seen.has(item.id)) continue; seen.add(item.id); total += item.filesize; for (const id of item.dependencies) { if (!byId.has(id)) { complete = false; break; } stack.push(byId.get(id)); } if (!complete) break; }
            if (complete && total >= 20 * MiB && total <= 50 * MiB) { p2 = [root, big]; break; }
        }
        if (p2) break;
    }
    if (!p1 || !p2) throw new Error(`Catalog does not contain suitable benchmark presets (P1: ${Boolean(p1)}, P2: ${Boolean(p2)})`);
    return { p1: [p1], p2 };
}
export function evaluateHttpEmscriptenDecision(metrics) {
    const p1 = metrics.p1 || {}, p2 = metrics.p2 || {};
    const bytes1 = Number(p1.total_bytes ?? p1.totalBytes ?? 0), bytes2 = Number(p2.total_bytes ?? p2.totalBytes ?? 0);
    const sec1 = Number(p1.elapsed_sec ?? (p1.elapsedMs / 1000)) || 0, sec2 = Number(p2.elapsed_sec ?? (p2.elapsedMs / 1000)) || 0;
    const rate1 = sec1 > 0 ? bytes1 / MiB / sec1 : 0, rate2 = sec2 > 0 ? bytes2 / MiB / sec2 : 0;
    const errors = Array.isArray(p2.errors) ? p2.errors.length : Number(p2.errors ?? p2.errorCount ?? 0);
    const inRange = bytes2 >= 20 * MiB && bytes2 <= 50 * MiB;
    const keep = p2.ok === true && errors === 0 && inRange && sec2 > 0 && (sec2 <= 60 || rate2 >= 0.5);
    return { p1_mib_per_sec: rate1, p2_mib_per_sec: rate2, p2_elapsed_sec: sec2, p2_total_bytes: bytes2, recommendation: keep ? 'keep_builtin_wss' : 'implement_http_emscripten', rationale: `P2 ${p2.ok === true ? 'succeeded' : 'did not succeed'}; errors=${errors}; bytes=${bytes2} (${inRange ? 'within' : 'outside'} 20–50 MiB); elapsed=${sec2.toFixed(2)}s; throughput=${rate2.toFixed(3)} MiB/s; threshold is <=60s or >=0.5 MiB/s.` };
}
export function playwright() {
    try { return createRequire(process.env.PLAYWRIGHT_PKG || '/mnt/openttd-build/pw/package.json')('playwright'); }
    catch { return createRequire(import.meta.url)('playwright'); }
}
export function parseArgs(argv, defaults = {}) {
    const out = { ...defaults }; for (let i = 0; i < argv.length; i++) { const name = argv[i]; if (name === '--test-idle-60s') { out.testIdle60s = true; continue; } if (!/^--[a-z-]+$/.test(name) || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error(`Invalid or missing value for ${name}`); out[name.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++i]; } return out;
}
export async function staticServer(dir, extra = null) {
    const root = path.resolve(dir); await fs.promises.access(path.join(root, 'openttd.html'));
    const server = http.createServer(async (req, res) => { try { if (extra && await extra(req, res)) return; const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); const file = path.resolve(root, '.' + pathname); if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; } const data = await fs.promises.readFile(file); const ext = path.extname(file); res.writeHead(200, { 'Content-Type': ({ '.html':'text/html', '.js':'text/javascript', '.wasm':'application/wasm', '.json':'application/json', '.webmanifest':'application/manifest+json', '.tar':'application/x-tar', '.png':'image/png', '.txt':'text/plain; charset=utf-8', '.data':'application/octet-stream' })[ext] || 'application/octet-stream', 'Content-Length': data.length }); res.end(data); } catch { res.writeHead(404).end(); } });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); }); return { server, origin: `http://127.0.0.1:${server.address().port}` };
}
export function manifestFor(items, buildId, overrides = {}) { return { schema: 1, room_id: 'phase-d3', build_id: buildId, world_generation: 1, preset_revision: '1', newgrfs: items.map(item => ({ grfid: item.grfid, engine_md5: item.engine_md5, name: item.name, params: [], source: 'bananas', download_bytes: item.filesize, license_ref: 'BaNaNaS', ...overrides })) }; }
export async function ready(page, url) { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120000 }); await page.waitForFunction(() => window.openttdNewGRF && window.openttdWebShell, null, { timeout: 120000 }); await page.evaluate(() => window.openttdNewGRF.waitForInitialSync()); await page.waitForFunction(() => { try { return window.openttdNewGRF.getLocalNewGRFs().scan_completed; } catch { return false; } }, null, { timeout: 120000 }); }
export async function tempRoot() {
    try { await fs.promises.access('/mnt/openttd-build', fs.constants.W_OK); return '/mnt/openttd-build'; } catch { return os.tmpdir(); }
}
export async function runBenchmark(page, manifest, idleSec = 0) {
    return page.evaluate(async ({ manifest, idleSec }) => {
        const api = window.openttdNewGRF, start = performance.now();
        const plan = await api.prepareRoomJoin(manifest), lookupMs = performance.now() - start;
        if (idleSec > 0) await new Promise(r => setTimeout(r, idleSec * 1000));
        const preDownloadStatus = api.getContentStatus(), preIdleDisconnected = Boolean(preDownloadStatus.disconnected);
        const events = [], executeStart = performance.now();
        const result = await api.executeRoomJoin(plan, { skipGenerationCheck: true, downloadTimeoutMs: 180000, onProgress: event => events.push({ stage: event.stage, at: performance.now(), bytesDownloaded: event.bytesDownloaded }) });
        const end = performance.now(), at = stage => events.find(e => e.stage === stage)?.at;
        const span = (a, b) => a != null && b != null ? Math.max(0, b - a) : null;
        const totalBytes = Math.max(0, ...events.map(e => e.bytesDownloaded || 0));
        return { plan, result, events, lookupMs, preIdleDisconnected, downloadMs: span(at('checking_quota'), at('flushing')), flushMs: span(at('flushing'), at('rescanning')), rescanVerifyMs: span(at('rescanning'), at('connecting')), elapsedMs: end - executeStart, totalBytes, ok: result.ok, errors: result.failedPackages || [] };
    }, { manifest, idleSec });
}
async function main() {
    const args = parseArgs(process.argv.slice(2), { stagedDir: '/mnt/openttd-build/staged-web-d3' });
    const idle = args.idleWaitSec === undefined ? (args.testIdle60s ? 62 : 0) : Number(args.idleWaitSec); if (!Number.isFinite(idle) || idle < 0) throw new Error('Invalid --idle-wait-sec');
    let server, profile, context;
    try { const web = await staticServer(args.stagedDir); server = web.server; const origin = web.origin; profile = await fs.promises.mkdtemp(path.join(await tempRoot(), 'd3-benchmark-')); const catalog = await queryBananasCatalogViaWss(); const presets = selectBenchmarkPresets(catalog.items); context = await playwright().chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 1280, height: 720 } }); const page = context.pages()[0] || await context.newPage(); await ready(page, `${origin}/openttd.html`); const buildId = await page.evaluate(() => window.OPENTTD_BUILD_ID || 'dev'); const p1Manifest = manifestFor(presets.p1, buildId), p2Manifest = manifestFor(presets.p2, buildId); const p1 = await runBenchmark(page, p1Manifest); const warm = await page.evaluate(m => window.openttdNewGRF.prepareRoomJoin(m), p1Manifest); const p2 = await runBenchmark(page, p2Manifest, idle); const checks = { p1Installed: p1.ok && p1.result.verification?.summary?.installed === p1Manifest.newgrfs.length, warmNoDownloads: warm.totalDownloadCount === 0, p2Dependencies: p2.plan.dependencies.length > 0, p2Installed: p2.ok && p2.result.verification?.summary?.installed === p2Manifest.newgrfs.length }; const report = { catalog: { count: catalog.items.length, elapsedMs: catalog.elapsedMs }, presets, p1, warm, p2, checks, decision: evaluateHttpEmscriptenDecision({ p1, p2 }) }; if (Object.values(checks).some(ok => !ok)) process.exitCode = 1; if (args.outJson) await fs.promises.writeFile(args.outJson, JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify({ catalogCount: catalog.items.length, p1: { elapsedMs: p1.elapsedMs, totalBytes: p1.totalBytes }, p2: { elapsedMs: p2.elapsedMs, totalBytes: p2.totalBytes, dependencyCount: p2.plan.dependencies.length }, decision: report.decision }, null, 2));
    } finally { if (context) await context.close(); if (server) await new Promise(resolve => server.close(resolve)); if (profile) await fs.promises.rm(profile, { recursive: true, force: true }); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch(err => { console.error(err.stack || err); process.exitCode = 1; });
