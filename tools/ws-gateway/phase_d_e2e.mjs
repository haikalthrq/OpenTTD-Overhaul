#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createGatewayServer } from './server.mjs';
import { manifestFor, parseArgs, playwright, queryBananasCatalogViaWss, ready, runBenchmark, selectBenchmarkPresets, staticServer, tempRoot } from './benchmark_bananas_wss.mjs';

const cases = [
    ['P0_zero_newgrf_live_join', 'Empty preset joins a real server'],
    ['P1_empty_profile_and_warm_cache_2nd_visit', 'BaNaNaS install persists and joins'],
    ['P2_multi_package_dependency_and_params', 'Multiple packages and a dependency'],
    ['P3_private_manual_import_ui_recovery', 'Private local import recovery'],
    ['same_grfid_different_md5_preserves_old', 'Different version preserves the old file'],
    ['interrupted_download_partial_preservation', 'Interrupted download preserves completed package'],
    ['quota_insufficient_blocks_cleanly', 'Quota blocks before download'],
    ['world_generation_changed_mid_download', 'Changed generation blocks connection'],
    ['offline_warm_cache_zero_network', 'Warm profile reloads offline'],
];
async function reservePort() { const server = net.createServer(); await new Promise((r, j) => { server.once('error', j); server.listen(0, '127.0.0.1', r); }); const port = server.address().port; await new Promise(r => server.close(r)); return port; }
async function startGame(args, root, origin, newgrf) {
    const data = path.join(root, 'data', 'openttd'); await fs.promises.mkdir(path.join(data, 'baseset'), { recursive: true }); await fs.promises.copyFile(args.opengfx, path.join(data, 'baseset', 'opengfx-7.1.tar'));
    let config = '[network]\nserver_game_type = local\n';
    if (newgrf) { await fs.promises.mkdir(path.join(data, 'newgrf'), { recursive: true }); await fs.promises.writeFile(path.join(data, 'newgrf', newgrf.filename), newgrf.buffer); config += `\n[newgrf]\n${newgrf.item.grfid.toUpperCase()}|${newgrf.item.engine_md5.toUpperCase()}|${newgrf.localFilename} =\n`; }
    const cfg = path.join(root, 'openttd.cfg'); await fs.promises.writeFile(cfg, config); const port = await reservePort();
    const child = spawn(args.serverBin, ['-D', `127.0.0.1:${port}`, '-g', '-c', cfg, '-x'], { cwd: root, env: { ...process.env, XDG_DATA_HOME: path.join(root, 'data'), XDG_CONFIG_HOME: path.join(root, 'config') }, stdio: ['ignore', 'pipe', 'pipe'] }); let log = ''; child.stdout.on('data', b => { log = (log + b).slice(-8000); }); child.stderr.on('data', b => { log = (log + b).slice(-8000); }); child.on('error', err => { log += String(err); });
    const started = Date.now(); let listening = false;
    while (Date.now() - started < 60000 && child.exitCode === null) { listening = await new Promise(resolve => { const sock = net.connect(port, '127.0.0.1'); sock.on('connect', () => { sock.destroy(); resolve(true); }); sock.on('error', () => resolve(false)); }); if (listening) break; await new Promise(r => setTimeout(r, 200)); }
    if (!listening) { child.kill(); throw new Error(`Dedicated server failed to listen: ${log}`); }
    const gateway = createGatewayServer({ listenPort: 0, wsPath: '/ws/game', targetHost: '127.0.0.1', targetPort: port, allowedOrigins: [origin], log: null }); let info; try { info = await gateway.listen(); } catch (err) { if (child.exitCode === null) { child.kill('SIGKILL'); await new Promise(resolve => child.once('exit', resolve)); } throw err; }
    return { port, gateway: `ws://127.0.0.1:${info.port}/ws/game`, stop: async () => { await gateway.close(); if (child.exitCode === null) { child.kill('SIGTERM'); await Promise.race([new Promise(r => child.once('exit', r)), new Promise(r => setTimeout(r, 3000))]); if (child.exitCode === null) child.kill('SIGKILL'); } } };
}
async function join(page, manifest, game) {
    const outcome = await page.evaluate(async ({ manifest, port }) => { const api = window.openttdNewGRF; const plan = await api.prepareRoomJoin(manifest); const result = await api.executeRoomJoin(plan, { connectionString: `127.0.0.1:${port}`, fetchLatestManifest: async () => manifest }); return { plan, result }; }, { manifest, port: game.port });
    assert.equal(outcome.plan.totalDownloadCount, 0); assert.equal(outcome.plan.canProceed, true); assert.equal(outcome.result.ok, true, JSON.stringify(outcome.result));
    await page.waitForFunction(() => { const s = window.openttdNewGRF.getNetworkStatus(); return s.networking === true && s.game_mode === 1; }, null, { timeout: 90000 });
    return page.evaluate(() => window.openttdNewGRF.getNetworkStatus());
}
async function readIdbFiles(page, prefix) {
    return page.evaluate(async prefix => {
        const db = await new Promise((resolve, reject) => { const request = indexedDB.open('/home/web_user/.openttd'); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
        try {
            return await new Promise((resolve, reject) => {
                const entries = [], tx = db.transaction('FILE_DATA', 'readonly');
                const request = tx.objectStore('FILE_DATA').openCursor();
                request.onsuccess = () => {
                    const cursor = request.result;
                    if (!cursor) return;
                    if (typeof cursor.key === 'string' && cursor.key.startsWith(prefix) && cursor.value.contents) {
                        const bytes = new Uint8Array(cursor.value.contents); let binary = '';
                        for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
                        entries.push({ path: cursor.key, base64: btoa(binary), size: bytes.length });
                    }
                    cursor.continue();
                };
                tx.oncomplete = () => resolve(entries); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
            });
        } finally { db.close(); }
    }, prefix);
}
function makeDifferentVersionTar(tarBuffer) {
    const tar = Buffer.from(tarBuffer);
    for (let offset = 0; offset + 512 <= tar.length;) {
        const header = tar.subarray(offset, offset + 512);
        if (header.every(byte => byte === 0)) break;
        const name = header.toString('utf8', 0, 100).split('\0')[0];
        const sizeText = header.toString('ascii', 124, 136).replace(/\0.*$/, '').trim();
        if (!/^[0-7]+$/.test(sizeText)) throw new Error('Invalid tar entry size');
        const size = parseInt(sizeText, 8), start = offset + 512, end = start + size;
        if (end > tar.length) throw new Error('Truncated tar entry');
        if (/\.grf$/i.test(name)) {
            const payload = tar.subarray(start, end);
            for (const [marker, index, replacement] of [['0.4.1', 4, '0'], ['Road Vehicles', 0, 'S'], ['OpenGFX+', 7, '-']]) {
                const pos = payload.indexOf(marker);
                if (pos !== -1) {
                    payload[pos + index] = replacement.charCodeAt(0);
                    header.fill(0x20, 148, 156);
                    const checksum = header.reduce((sum, byte) => sum + byte, 0);
                    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
                    return tar;
                }
            }
        }
        offset = start + Math.ceil(size / 512) * 512;
    }
    throw new Error('No supported version or name marker found in tar NewGRF');
}
async function getTar(page, item) {
    const entries = (await readIdbFiles(page, '/home/web_user/.openttd/content_download/newgrf/')).filter(entry => /\.tar$/i.test(entry.path));
    const local = await page.evaluate(item => window.openttdNewGRF.getLocalNewGRFs().grfs.find(x => x.grfid.toLowerCase() === item.grfid.toLowerCase() && x.engine_md5.toLowerCase() === item.engine_md5.toLowerCase()), item);
    const entry = entries.find(x => x.path.toLowerCase().includes(item.grfid.toLowerCase())) || entries.find(x => local?.full_filename && (local.full_filename.includes(x.path) || x.path.includes(local.full_filename))) || entries.sort((a, b) => b.size - a.size)[0];
    if (!entry) throw new Error(`Cannot locate downloaded tar for ${item.grfid}`);
    return { filename: path.basename(entry.path), buffer: Buffer.from(entry.base64, 'base64') };
}
async function modal(page, manifest, mode = 'default') {
    await page.evaluate(({ manifest, mode }) => { const options = mode === 'quota' ? { skipBaNaNaSLookup: true } : mode === 'changed' ? { connectionString: '127.0.0.1:3979', fetchLatestManifest: async () => ({ ...manifest, world_generation: manifest.world_generation + 1 }) } : mode === 'partial' ? { skipGenerationCheck: true, maxRetries: 0, maxConcurrency: 1 } : {}; window.openttdWebShell.openNewGrfJoinDialog(manifest, options); }, { manifest, mode }); await page.waitForFunction(() => window.openttdWebShell.getNewGrfJoinState().phase === 'consent', null, { timeout: 90000 });
}
async function main() {
    const args = parseArgs(process.argv.slice(2), { stagedDir: '/mnt/openttd-build/staged-web-d3', serverBin: '/mnt/openttd-build/build-server/openttd', opengfx: '/mnt/openttd-build/staged-web/baseset/opengfx-7.1.tar' });
    const report = { startedAt: new Date().toISOString(), cases: [] }; let web, context, temp, game; let shared = {}, currentPage;
    const fixtures = new Map();
    try {
        temp = await fs.promises.mkdtemp(path.join(await tempRoot(), 'phase-d3-')); if (args.screenshotsDir) await fs.promises.mkdir(args.screenshotsDir, { recursive: true });
        web = await staticServer(args.stagedDir, (req, res) => { const item = fixtures.get(new URL(req.url, 'http://localhost').pathname); if (!item) return false; res.writeHead(item.status, { 'Content-Type': 'application/x-tar' }); res.end(item.body); return true; });
        const chromium = playwright().chromium; const profile = path.join(temp, 'profile');
        const open = async (profilePath = profile, url = `${web.origin}/openttd.html`) => { const ctx = await chromium.launchPersistentContext(profilePath, { headless: true, viewport: { width: 1280, height: 720 } }); const page = ctx.pages()[0] || await ctx.newPage(); page.setDefaultTimeout(15000); try { await ready(page, url); } catch (err) { await ctx.close().catch(() => {}); throw err; } return { ctx, page }; };
        const run = async (index, fn) => { const [id, name] = cases[index], start = Date.now(); try { const details = await fn(); report.cases.push({ id, name, ok: true, durationMs: Date.now() - start, details: details ?? {} }); } catch (error) { report.cases.push({ id, name, ok: false, durationMs: Date.now() - start, details: { error: error.stack || String(error) } }); } const result = report.cases[report.cases.length - 1]; console.error(`[e2e] CASE ${id}: ${result.ok ? 'PASS' : 'FAIL'} (${result.durationMs}ms)`); };
        await run(0, async () => { game = await startGame(args, path.join(temp, 'server0'), web.origin); const url = `${web.origin}/openttd.html?gateway=${encodeURIComponent(game.gateway)}&server=${encodeURIComponent(`127.0.0.1:${game.port}`)}`; ({ ctx: context, page: currentPage } = await open(path.join(temp, 'p0'), url)); const build = await currentPage.evaluate(() => window.OPENTTD_BUILD_ID || 'dev'); const manifest = manifestFor([], build); return { status: await join(currentPage, manifest, game) }; });
        if (context) { await context.close(); context = null; } if (game) { await game.stop(); game = null; }
        await run(1, async () => { const catalog = await queryBananasCatalogViaWss(); shared.presets = selectBenchmarkPresets(catalog.items); ({ ctx: context, page: currentPage } = await open()); const build = await currentPage.evaluate(() => window.OPENTTD_BUILD_ID || 'dev'); shared.p1 = manifestFor(shared.presets.p1, build); const result = await runBenchmark(currentPage, shared.p1); assert.equal(result.ok, true, JSON.stringify(result.result)); assert.equal(result.result.downloadedPackages.length, 1); await currentPage.evaluate(() => window.openttdNewGRF.flushStorage()); const tar = await getTar(currentPage, shared.presets.p1[0]); shared.tar = tar.buffer; const item = shared.p1.newgrfs[0]; const localFilename = await currentPage.evaluate(item => window.openttdNewGRF.getLocalNewGRFs().grfs.find(x => x.grfid.toLowerCase() === item.grfid.toLowerCase() && x.engine_md5.toLowerCase() === item.engine_md5.toLowerCase())?.filename, item); assert.ok(localFilename, 'Downloaded NewGRF filename unavailable'); await currentPage.evaluate(async () => { await Promise.race([navigator.serviceWorker.ready, new Promise((_, rej) => setTimeout(() => rej(new Error('SW ready timeout')), 20000))]); }); await context.close(); context = null; game = await startGame(args, path.join(temp, 'server1'), web.origin, { ...tar, item, localFilename }); const url = `${web.origin}/openttd.html?gateway=${encodeURIComponent(game.gateway)}&server=${encodeURIComponent(`127.0.0.1:${game.port}`)}`; ({ ctx: context, page: currentPage } = await open(profile, url)); const status = await join(currentPage, shared.p1, game); assert.ok(status.active_newgrfs.some(x => x.grfid === shared.p1.newgrfs[0].grfid && x.engine_md5 === shared.p1.newgrfs[0].engine_md5), 'Live server did not activate exact NewGRF identity'); return { downloaded: result.result.downloadedPackages, status }; });
        if (context) { await context.close(); context = null; } if (game) { await game.stop(); game = null; }
        await run(2, async () => { assert.ok(shared.presets, 'P1 catalog unavailable'); ({ ctx: context, page: currentPage } = await open(path.join(temp, 'p2'))); const build = await currentPage.evaluate(() => window.OPENTTD_BUILD_ID || 'dev'); const manifest = manifestFor(shared.presets.p2, build); manifest.newgrfs[0].params = [1, 2]; const outcome = await runBenchmark(currentPage, manifest); assert.ok(outcome.plan.dependencies.length > 0, 'No transitive dependencies'); assert.ok(outcome.plan.dependencies.every(d => d.state !== 3 && d.state !== 4 && d.state !== 5), 'Invalid dependency state'); assert.equal(outcome.ok, true, JSON.stringify(outcome.result)); assert.equal(outcome.result.verification.summary.installed, manifest.newgrfs.length); assert.deepEqual(outcome.plan.manifest.newgrfs[0].params, [1, 2]); assert.deepEqual(outcome.result.verification.items[0].params, [1, 2]); return { dependencies: outcome.plan.dependencies, result: outcome.result }; });
        if (context) { await context.close(); context = null; }
        await run(3, async () => { assert.ok(shared.tar && shared.p1, 'P1 tar unavailable'); ({ ctx: context, page: currentPage } = await open(path.join(temp, 'p3'))); const manifest = structuredClone(shared.p1); manifest.newgrfs[0].source = 'private'; let uploads = 0, wsFramesDuringImport = 0; currentPage.on('request', req => { if ((req.method() !== 'GET' && req.method() !== 'HEAD') || new URL(req.url()).search.length > 256) uploads++; }); currentPage.on('websocket', ws => ws.on('framesent', () => { wsFramesDuringImport++; })); await modal(currentPage, manifest); assert.equal(await currentPage.locator('#newgrf-confirm-btn').isDisabled(), true); if (args.screenshotsDir) await currentPage.screenshot({ path: path.join(args.screenshotsDir, 'view_01.png') }); await currentPage.locator('#newgrf-manual-import-btn').click(); await currentPage.locator('#newgrf-manual-import-section').waitFor({ state: 'visible' }); if (args.screenshotsDir) await currentPage.screenshot({ path: path.join(args.screenshotsDir, 'view_02.png') }); await currentPage.locator('#newgrf-manual-import-form').evaluate(form => form.requestSubmit()); await currentPage.locator('#newgrf-manual-file-input[aria-invalid="true"]').waitFor(); if (args.screenshotsDir) await currentPage.screenshot({ path: path.join(args.screenshotsDir, 'view_03.png') }); await currentPage.locator('#newgrf-manual-file-input').setInputFiles({ name: 'package.tar', mimeType: 'application/x-tar', buffer: shared.tar }); await currentPage.locator('#newgrf-manual-import-form').evaluate(form => form.requestSubmit()); await currentPage.locator('#newgrf-package-list [data-status="installed"]').waitFor({ timeout: 90000 }); assert.equal(await currentPage.locator('#newgrf-confirm-btn').isEnabled(), true); assert.match(await currentPage.locator('#newgrf-confirm-btn').innerText(), /Join game/); assert.equal(uploads, 0); assert.equal(wsFramesDuringImport, 0); if (args.screenshotsDir) await currentPage.screenshot({ path: path.join(args.screenshotsDir, 'view_04.png') }); return { uploads, wsFramesDuringImport }; });
        if (context) { await context.close(); context = null; }
        await run(4, async () => {
            assert.ok(shared.tar && shared.p1, 'P1 tar unavailable');
            const versionProfile = path.join(temp, 'versions');
            ({ ctx: context, page: currentPage } = await open(versionProfile));
            const item = shared.p1.newgrfs[0];
            assert.equal(item.grfid, '4f472b32');
            const oldTar = makeDifferentVersionTar(shared.tar);
            const directory = '/home/web_user/.openttd/content_download/newgrf';
            const oldPath = `${directory}/${item.grfid}-oldver.tar`;
            const oldSha = crypto.createHash('sha256').update(oldTar).digest('hex');
            const newSha = crypto.createHash('sha256').update(shared.tar).digest('hex');
            await currentPage.evaluate(async ({ directory, oldPath, bytes }) => {
                const db = await new Promise((resolve, reject) => { const req = indexedDB.open('/home/web_user/.openttd'); req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
                try { await new Promise((resolve, reject) => {
                    const tx = db.transaction('FILE_DATA', 'readwrite'), store = tx.objectStore('FILE_DATA');
                    for (const dir of [directory.slice(0, directory.lastIndexOf('/')), directory]) {
                        const request = store.get(dir);
                        request.onsuccess = () => { if (!request.result) store.put({ timestamp: new Date(), mode: 0o40755 }, dir); };
                    }
                    store.put({ timestamp: new Date(), mode: 0o100644, contents: new Uint8Array(bytes) }, oldPath);
                    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
                }); } finally { db.close(); }
            }, { directory, oldPath, bytes: [...oldTar] });
            await context.close(); context = null;
            ({ ctx: context, page: currentPage } = await open(versionProfile));
            const local = await currentPage.evaluate(() => window.openttdNewGRF.getLocalNewGRFs());
            assert.ok(local.grfs.some(x => x.grfid === item.grfid && x.engine_md5 !== item.engine_md5 && x.invalid !== true), 'Valid different version not scanned');
            const archive = `/version-${item.grfid}.tar`;
            fixtures.set(archive, { status: 200, body: shared.tar });
            const m = structuredClone(shared.p1);
            Object.assign(m.newgrfs[0], { source: 'redistributable', archive_url: archive, sha256: newSha, download_bytes: shared.tar.length });
            const plan = await currentPage.evaluate(m => window.openttdNewGRF.prepareRoomJoin(m), m);
            assert.equal(plan.items[0].status, 'different_version');
            assert.equal(plan.items[0].hasDifferentLocalVersion, true);
            const result = await currentPage.evaluate(plan => window.openttdNewGRF.executeRoomJoin(plan, { skipGenerationCheck: true, downloadTimeoutMs: 180000 }), plan);
            assert.equal(result.ok, true, JSON.stringify(result));
            const newPath = `${directory}/${item.grfid}-${item.engine_md5.slice(0, 8)}.tar`;
            const files = await readIdbFiles(currentPage, directory + '/');
            for (const [file, expected] of [[oldPath, oldSha], [newPath, newSha]]) {
                const entry = files.find(x => x.path === file);
                assert.ok(entry, `Missing ${file}`);
                assert.equal(crypto.createHash('sha256').update(Buffer.from(entry.base64, 'base64')).digest('hex'), expected);
            }
            return { oldPath, newPath, oldSha, newSha };
        });
        if (context) { await context.close(); context = null; }
        await run(5, async () => { assert.ok(shared.tar && shared.p1, 'P1 tar unavailable'); ({ ctx: context, page: currentPage } = await open(path.join(temp, 'partial'))); const m = structuredClone(shared.p1), sha = crypto.createHash('sha256').update(shared.tar).digest('hex'); Object.assign(m.newgrfs[0], { source: 'redistributable', archive_url: '/good.tar', sha256: sha, download_bytes: shared.tar.length }); m.newgrfs.push({ ...m.newgrfs[0], grfid: '12345678', archive_url: '/bad.tar' }); fixtures.set('/good.tar', { status: 200, body: shared.tar }); fixtures.set('/bad.tar', { status: 500, body: Buffer.alloc(0) }); await modal(currentPage, m, 'partial'); await currentPage.locator('#newgrf-confirm-btn').click(); await currentPage.locator('#newgrf-failure-section').waitFor({ state: 'visible', timeout: 90000 }); const state = await currentPage.evaluate(() => window.openttdWebShell.getNewGrfJoinState()); assert.equal(state.result.stage, 'download_failed'); assert.equal(state.result.downloadedPackages.length, 1); assert.equal(state.result.failedPackages.length, 1); const file = state.result.downloadedPackages[0].path; assert.equal((await readIdbFiles(currentPage, file)).find(x => x.path === file)?.size, shared.tar.length); await context.close(); context = null; ({ ctx: context, page: currentPage } = await open(path.join(temp, 'partial'))); assert.equal((await readIdbFiles(currentPage, file)).find(x => x.path === file)?.size, shared.tar.length); return { result: state.result, persistedPath: file }; });
        if (context) { await context.close(); context = null; }
        await run(6, async () => { ({ ctx: context, page: currentPage } = await open(path.join(temp, 'quota'))); const build = await currentPage.evaluate(() => window.OPENTTD_BUILD_ID || 'dev'); const m = manifestFor([{ grfid: '12345678', engine_md5: '1'.repeat(32), filesize: 20 * 1024 * 1024, name: 'Quota test' }], build, { source: 'redistributable' }); await currentPage.evaluate(() => { Object.defineProperty(navigator.storage, 'estimate', { configurable: true, value: async () => ({ usage: 190e6, quota: 200e6 }) }); }); const plan = await currentPage.evaluate(m => window.openttdNewGRF.prepareRoomJoin(m), m); assert.equal(plan.blockReason, 'quota_insufficient'); assert.equal(plan.canProceed, false); await modal(currentPage, m, 'quota'); assert.equal(await currentPage.locator('#newgrf-confirm-btn').isDisabled(), true); assert.match(await currentPage.locator('#newgrf-quota-banner').innerText(), /Insufficient browser storage/i); return { quota: plan.quota }; });
        if (context) { await context.close(); context = null; }
        await run(7, async () => { ({ ctx: context, page: currentPage } = await open(path.join(temp, 'generation'))); const build = await currentPage.evaluate(() => window.OPENTTD_BUILD_ID || 'dev'); assert.ok(shared.tar && shared.p1, 'P1 tar unavailable'); const m = structuredClone(shared.p1); m.build_id = build; Object.assign(m.newgrfs[0], { source: 'redistributable', archive_url: '/generation.tar', sha256: crypto.createHash('sha256').update(shared.tar).digest('hex'), download_bytes: shared.tar.length }); fixtures.set('/generation.tar', { status: 200, body: shared.tar }); await currentPage.evaluate(() => { window.__connectCalls = 0; window.openttdNewGRF.connectGame = async () => { window.__connectCalls++; return true; }; }); await modal(currentPage, m, 'changed'); await currentPage.locator('#newgrf-confirm-btn').click(); await currentPage.locator('#newgrf-generation-banner').waitFor({ state: 'visible' }); const state = await currentPage.evaluate(() => ({ state: window.openttdWebShell.getNewGrfJoinState(), calls: window.__connectCalls })); assert.equal(state.state.result.stage, 'world_generation_changed'); assert.equal(state.calls, 0); assert.match(await currentPage.locator('#newgrf-review-updated-btn').innerText(), /Review Updated Preset/); return state; });
        if (context) { await context.close(); context = null; }
        await run(8, async () => { assert.ok(shared.p1, 'P1 profile unavailable'); ({ ctx: context, page: currentPage } = await open(profile)); const errors = []; currentPage.on('pageerror', err => errors.push(String(err))); await currentPage.evaluate(async () => { await Promise.race([navigator.serviceWorker.ready, new Promise((_, rej) => setTimeout(() => rej(new Error('SW ready timeout')), 20000))]); }); if (!await currentPage.evaluate(() => Boolean(navigator.serviceWorker.controller))) await ready(currentPage, `${web.origin}/openttd.html`); await currentPage.evaluate(() => window.openttdWebShell.handleWarmCache()); await context.setOffline(true); await ready(currentPage, `${web.origin}/openttd.html`); const result = await currentPage.evaluate(async m => ({ local: window.openttdNewGRF.getLocalNewGRFs(), plan: await window.openttdNewGRF.prepareRoomJoin(m) }), shared.p1); assert.equal(result.local.scan_completed, true); assert.ok(result.local.grfs.some(x => x.grfid === shared.p1.newgrfs[0].grfid && x.engine_md5 === shared.p1.newgrfs[0].engine_md5)); assert.equal(result.plan.canProceed, true); assert.equal(result.plan.totalDownloadCount, 0); assert.deepEqual(errors, []); return { scanCompleted: true, totalDownloadCount: 0, pageErrors: errors }; });
        if (args.screenshotsDir) {
            const files = [1, 2, 3, 4].map(i => path.join(args.screenshotsDir, `view_0${i}.png`));
            if (files.every(file => fs.existsSync(file))) {
                const browser = await chromium.launch({ headless: true });
                try {
                    const sheet = await browser.newPage({ viewport: { width: 1280, height: 720 } });
                    const images = await Promise.all(files.map(async file => `data:image/png;base64,${(await fs.promises.readFile(file)).toString('base64')}`));
                    const jpeg = await sheet.evaluate(async images => { const canvas = document.createElement('canvas'); canvas.width = 1280; canvas.height = 720; const ctx = canvas.getContext('2d'); for (let i = 0; i < images.length; i++) { const img = new Image(); img.src = images[i]; await img.decode(); ctx.drawImage(img, (i % 2) * 640, Math.floor(i / 2) * 360, 640, 360); } return canvas.toDataURL('image/jpeg', 0.88).split(',')[1]; }, images);
                    await fs.promises.writeFile(path.join(args.screenshotsDir, 'contact_sheet.jpg'), Buffer.from(jpeg, 'base64'));
                } finally { await browser.close(); }
            }
        }
    } catch (error) { report.setupError = error.stack || String(error); for (const [id, name] of cases) if (!report.cases.some(c => c.id === id)) report.cases.push({ id, name, ok: false, durationMs: 0, details: { error: `Setup failed: ${error.message}` } }); }
    finally { if (context) await context.close(); if (game) await game.stop(); if (web) await new Promise(resolve => web.server.close(resolve)); if (temp) await fs.promises.rm(temp, { recursive: true, force: true }); }
    report.finishedAt = new Date().toISOString(); report.ok = report.cases.length === cases.length && report.cases.every(c => c.ok); if (args.outJson) await fs.promises.writeFile(args.outJson, JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report, null, 2)); if (!report.ok) process.exitCode = 1;
}
main().catch(err => { console.error(err.stack || err); process.exitCode = 1; });
