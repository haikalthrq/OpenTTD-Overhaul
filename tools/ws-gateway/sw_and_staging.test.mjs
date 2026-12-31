import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto, { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
    MANIFEST_CORE_ASSET_FILES,
    PINNED_OPENGFX_SHA256,
    PINNED_OPENGFX_SOURCE_URL,
    REQUIRED_CORE_FILES,
    stageWebBundle,
} from '../stage-web-bundle.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SW_PATH = path.join(REPO_ROOT, 'os/emscripten/sw.js');
const SW_SOURCE = fs.readFileSync(SW_PATH, 'utf8');
const STAGE_CLI_PATH = path.join(REPO_ROOT, 'tools/stage-web-bundle.mjs');

function sha256Hex(data) {
    return crypto.createHash('sha256').update(data).digest('hex');
}

function toBytes(body) {
    if (body instanceof Uint8Array) return body.slice();
    if (body instanceof ArrayBuffer) return new Uint8Array(body.slice(0));
    if (typeof body === 'string') return new TextEncoder().encode(body);
    return new Uint8Array(body);
}

/* Makes a synthetic build dir look like a compile of `commit`: rev.cpp plus embedded strings. */
function writeReleaseEvidence(buildDir, commit, { modified = 0, revision = '20261227-test-g0123456789' } = {}) {
    fs.mkdirSync(path.join(buildDir, 'generated'), { recursive: true });
    fs.writeFileSync(path.join(buildDir, 'generated/rev.cpp'), [
        `const char _openttd_revision[] = "${revision}";`,
        `const char _openttd_revision_hash[] = "${commit}";`,
        `const uint8_t _openttd_revision_modified = ${modified};`,
        '',
    ].join('\n'));
    fs.appendFileSync(path.join(buildDir, 'openttd.wasm'), `\0${revision}\0${commit}\0`);
}

function makeMockResponse(body, {
    status = 200,
    type = 'basic',
    headers = {},
    redirected = false,
    url = '',
} = {}) {
    const bytes = toBytes(body);
    const headerMap = new Map(
        Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])
    );
    const makeRes = () => ({
        status,
        ok: status >= 200 && status < 300,
        type,
        redirected,
        url,
        headers: {
            get: (k) => headerMap.get(String(k).toLowerCase()) ?? null,
            has: (k) => headerMap.has(String(k).toLowerCase()),
        },
        clone: () => makeRes(),
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        json: async () => JSON.parse(new TextDecoder('utf-8').decode(bytes)),
        text: async () => new TextDecoder('utf-8').decode(bytes),
    });
    return makeRes();
}

class MockResponse {
    constructor(body, init = {}) {
        return makeMockResponse(body, {
            status: init.status ?? 200,
            type: init.type ?? 'basic',
            headers: init.headers ?? {},
            redirected: init.redirected ?? false,
            url: init.url ?? '',
        });
    }
}

function computeScopeId(scope) {
    const url = new URL(scope);
    let scopePath = url.pathname;
    if (!scopePath.endsWith('/')) {
        const idx = scopePath.lastIndexOf('/');
        scopePath = idx >= 0 ? scopePath.slice(0, idx + 1) : '/';
        url.pathname = scopePath;
    }
    url.search = '';
    url.hash = '';
    const input = url.href;
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < input.length; i++) {
        const c = input.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    }
    h1 = (h1 ^ (h1 >>> 16)) >>> 0;
    h2 = (h2 ^ (h2 >>> 13)) >>> 0;
    return ('00000000' + h1.toString(16)).slice(-8) + ('0000' + (h2 & 0xffff).toString(16)).slice(-4);
}

function createMockCacheStorage(initialCaches = {}, { onPut = null, onDelete = null, onMatch = null, onKeys = null } = {}) {
    const opened = [];
    const store = new Map();
    const deleted = [];
    const putOrder = [];
    for (const [name, entries] of Object.entries(initialCaches)) {
        const m = new Map();
        for (const [url, res] of Object.entries(entries)) {
            m.set(url, res);
        }
        store.set(name, m);
    }

    function openCache(name) {
        if (!store.has(name)) store.set(name, new Map());
        const m = store.get(name);
        return {
            async put(reqOrUrl, res) {
                const key = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
                if (onPut) {
                    await onPut({ cacheName: name, key, res });
                }
                putOrder.push({ cacheName: name, key });
                m.set(key, res.clone());
            },
            async match(reqOrUrl) {
                const key = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
                const hit = m.get(key);
                return hit ? hit.clone() : undefined;
            },
            async delete(reqOrUrl) {
                const key = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
                return m.delete(key);
            },
            async keys() {
                return Array.from(m.keys());
            },
        };
    }

    return {
        store,
        deleted,
        putOrder,
        opened,
        caches: {
            async open(name) {
                opened.push(name);
                return openCache(name);
            },
            async match(reqOrUrl, { cacheName } = {}) {
                const key = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
                if (onMatch) await onMatch({ cacheName, key, store });
                return store.get(cacheName)?.get(key)?.clone();
            },
            async keys() {
                if (onKeys) await onKeys();
                return Array.from(store.keys());
            },
            async delete(name) {
                const forced = onDelete ? await onDelete(name) : undefined;
                if (forced === false) return false;
                deleted.push(name);
                return store.delete(name);
            },
            async has(name) {
                return store.has(name);
            },
        },
    };
}

function loadServiceWorker({
    source = SW_SOURCE,
    scope = 'https://game.example.com/',
    omitRegistration = false,
    initialCaches = {},
    onPut = null,
    onDelete = null,
    onMatch = null,
    onKeys = null,
    navigatorImpl = undefined,
    fetchImpl = async () => makeMockResponse('not found', { status: 404 }),
    cryptoImpl = webcrypto,
    responseImpl = MockResponse,
} = {}) {
    const listeners = new Map();
    const fetchCalls = [];
    const cacheEnv = createMockCacheStorage(initialCaches, { onPut, onDelete, onMatch, onKeys });
    let claimCount = 0;
    let skipWaitingCount = 0;
    let indexedDbTouched = 0;

    const self = {
        location: { href: scope + 'sw.js' },
        clients: {
            claim: async () => {
                claimCount += 1;
            },
        },
        skipWaiting: async () => { skipWaitingCount += 1; },
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        },
    };
    if (!omitRegistration) {
        self.registration = { scope };
    }

    const sandbox = {
        self,
        caches: cacheEnv.caches,
        Response: responseImpl,
        fetch: async (url, init) => {
            const urlStr = typeof url === 'string' ? url : url.url;
            fetchCalls.push({ url: urlStr, init });
            return fetchImpl(url, init);
        },
        URL,
        TextDecoder,
        console: { log() {}, warn() {}, error() {} },
        indexedDB: {
            open() {
                indexedDbTouched += 1;
                throw new Error('SW must never touch IndexedDB');
            },
            deleteDatabase() {
                indexedDbTouched += 1;
                throw new Error('SW must never touch IndexedDB');
            },
        },
    };
    if (cryptoImpl !== null) sandbox.crypto = cryptoImpl;
    if (navigatorImpl !== undefined) sandbox.navigator = navigatorImpl;
    sandbox.globalThis = sandbox;

    vm.runInContext(source, vm.createContext(sandbox), { filename: SW_PATH });

    async function dispatchLifecycle(type) {
        const waits = [];
        for (const fn of listeners.get(type) || []) {
            fn({ waitUntil: (p) => waits.push(Promise.resolve(p)) });
        }
        await Promise.all(waits);
    }

    async function dispatchFetch(request) {
        let responded = false;
        let responsePromise = null;
        for (const fn of listeners.get('fetch') || []) {
            fn({
                request,
                respondWith: (p) => {
                    responded = true;
                    responsePromise = Promise.resolve(p);
                },
            });
        }
        return {
            responded,
            response: responded ? await responsePromise : null,
        };
    }

    async function sendMessage(data) {
        const replies = [];
        const waits = [];
        for (const fn of listeners.get('message') || []) {
            fn({
                data,
                ports: [{ postMessage: (msg) => replies.push(msg) }],
                waitUntil: (p) => waits.push(Promise.resolve(p)),
            });
        }
        await Promise.all(waits);
        return replies[0];
    }

    return {
        cacheEnv,
        fetchCalls,
        get skipWaitingCalls() { return skipWaitingCount; },
        getClaimCount: () => claimCount,
        getIndexedDbTouched: () => indexedDbTouched,
        self,
        dispatchLifecycle,
        dispatchFetch,
        sendMessage,
    };
}

function makeMockRequest(url, { method = 'GET', mode = 'cors', headers = {} } = {}) {
    const headerMap = new Map(
        Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])
    );
    return {
        url,
        method,
        mode,
        headers: {
            has: (k) => headerMap.has(String(k).toLowerCase()),
            get: (k) => headerMap.get(String(k).toLowerCase()) ?? null,
        },
    };
}

function makeStampedSw(buildId, manifest = makeCanonicalBundle({ buildId }).manifest) {
    return SW_SOURCE.replace(
        /^const\s+BUILD_MANIFEST_VERSION\s*=\s*'[^']*';/m,
        `const BUILD_MANIFEST_VERSION = '${buildId}';`
    ).replace(
        /^const\s+BUILD_MANIFEST_SHA256\s*=\s*'[^']*';/m,
        `const BUILD_MANIFEST_SHA256 = '${sha256Hex(JSON.stringify(manifest))}';`
    );
}

const CANONICAL_CONTENTS = {
    'openttd.html': { bytes: toBytes('<html>ok</html>'), contentType: 'text/html; charset=utf-8' },
    'openttd.js': { bytes: toBytes('// openttd js'), contentType: 'application/javascript' },
    'openttd.wasm': { bytes: new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]), contentType: 'application/wasm' },
    'openttd.data': { bytes: new Uint8Array([1, 2, 3, 4]), contentType: 'application/octet-stream' },
    'web_shell.js': { bytes: toBytes('// shell'), contentType: 'application/javascript' },
    'manifest.webmanifest': { bytes: toBytes('{"name":"OpenTTD","start_url":"./openttd.html"}'), contentType: 'application/manifest+json' },
    'icons/openttd-128.png': { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]), contentType: 'image/png' },
    'icons/openttd-256.png': { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2]), contentType: 'image/png' },
    'icons/openttd-512.png': { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 3]), contentType: 'image/png' },
    'THIRD_PARTY_NOTICES.txt': { bytes: toBytes('GPLv2 + BSD-3-Clause notices'), contentType: 'text/plain; charset=utf-8' },
};

const GRF_KEYS = ['base', 'logos', 'arctic', 'tropical', 'toyland', 'extra'];

function makeUstarTar(entries) {
    const blocks = [];
    for (const [name, body] of entries) {
        const data = toBytes(body);
        const header = new Uint8Array(512);
        header.set(toBytes(name), 0);
        header.set(toBytes(data.byteLength.toString(8).padStart(11, '0') + '\0'), 124);
        header[156] = 48;
        header.set(toBytes('ustar\0'), 257);
        header.fill(32, 148, 156);
        const checksum = header.reduce((sum, byte) => sum + byte, 0);
        header.set(toBytes(checksum.toString(8).padStart(6, '0') + '\0 '), 148);
        const payload = new Uint8Array(Math.ceil(data.byteLength / 512) * 512);
        payload.set(data);
        blocks.push(header, payload);
    }
    blocks.push(new Uint8Array(1024));
    return new Uint8Array(Buffer.concat(blocks));
}

function makeBasesetTar({ description = 'test set', grfNames = GRF_KEYS.map((key) => `ogfx_${key}.grf`), omit = [] } = {}) {
    const obg = [
        '[metadata]', 'name = OpenGFX', 'shortname = OGFX', 'version = 7.1', `description = ${description}`,
        '[files]', ...GRF_KEYS.map((key, i) => `${key} = ${grfNames[i]}`),
        '[md5s]', ...grfNames.map((grf) => `${grf} = ${'0'.repeat(32)}`), '',
    ].join('\n');
    const grfs = [...new Set(grfNames)].filter((grf) => !omit.includes(grf));
    return makeUstarTar([['gfx/opengfx.obg', obg], ...grfs.map((grf) => [`gfx/${grf}`, 'grf-data'])]);
}

const BASESET_BYTES = makeBasesetTar();
const BASESET_SHA = sha256Hex(BASESET_BYTES);

function makeCanonicalBundle({
    scope = 'https://game.example.com/',
    buildId = 'b1',
    baseset = true,
    manifestMutator = null,
    overrideBodies = {},
} = {}) {
    const coreAssets = Object.entries(CANONICAL_CONTENTS).map(([rel, info]) => ({
        path: rel,
        size_bytes: info.bytes.byteLength,
        sha256: sha256Hex(info.bytes),
    }));
    const manifest = {
        schema: 1,
        build_id: buildId,
        core_assets: coreAssets,
        baseset: baseset
            ? {
                id: 'opengfx-7.1',
                path: 'baseset/opengfx-7.1.tar',
                size_bytes: BASESET_BYTES.byteLength,
                sha256: BASESET_SHA,
            }
            : null,
    };
    if (manifestMutator) manifestMutator(manifest);

    const map = new Map();
    map.set(
        scope + 'build-manifest.json',
        () => makeMockResponse(JSON.stringify(manifest), {
            headers: { 'content-type': 'application/json' },
            url: scope + 'build-manifest.json',
        })
    );
    for (const [rel, info] of Object.entries(CANONICAL_CONTENTS)) {
        const url = scope + rel;
        map.set(url, () => makeMockResponse(info.bytes, {
            headers: { 'content-type': info.contentType },
            url,
        }));
    }
    if (baseset) {
        const bUrl = scope + 'baseset/opengfx-7.1.tar';
        map.set(bUrl, () => makeMockResponse(BASESET_BYTES, {
            headers: { 'content-type': 'application/x-tar' },
            url: bUrl,
        }));
    }
    for (const [rel, factory] of Object.entries(overrideBodies)) {
        map.set(scope + rel, factory);
    }

    return { manifest, map, scopeId: computeScopeId(scope) };
}

function makeCompleteEngineCacheEntries(scope, scopeId, buildId, manifest, completedAt = '2026-12-27T10:00:00.000Z') {
    const entries = {
        [scope + 'build-manifest.json']: makeMockResponse(JSON.stringify(manifest), {
            headers: { 'content-type': 'application/json' },
            url: scope + 'build-manifest.json',
        }),
        [scope + '__openttd_engine_complete__']: makeMockResponse(JSON.stringify({
            schema: 1,
            build_id: buildId,
            manifest_sha256: sha256Hex(JSON.stringify(manifest)),
            scope_id: scopeId,
            completed_at: completedAt,
        }), {
            headers: { 'content-type': 'application/json' },
        }),
    };
    for (const [rel, info] of Object.entries(CANONICAL_CONTENTS)) {
        entries[scope + rel] = makeMockResponse(info.bytes, {
            headers: { 'content-type': info.contentType },
            url: scope + rel,
        });
    }
    return entries;
}

describe('os/emscripten/sw.js atomic caching, integrity, and scope isolation (Phase C3 Round 2)', () => {
    const ORIGIN = 'https://game.example.com/';

    test('Phase L: install precaches only the lightweight shell; WARM_CACHE promotes atomically', async () => {
        const { manifest, map, scopeId } = makeCanonicalBundle({ scope: ORIGIN, buildId: 'b1' });
        const sw = loadServiceWorker({
            source: makeStampedSw('b1'),
            scope: ORIGIN,
            fetchImpl: async (url) => (map.get(String(url)) ? map.get(String(url))() : makeMockResponse('missing', { status: 404 })),
        });

        await sw.dispatchLifecycle('install');

        assert.deepEqual(sw.fetchCalls.map((call) => new URL(call.url).pathname.slice(1)).sort(), [
            'THIRD_PARTY_NOTICES.txt', 'build-manifest.json', 'manifest.webmanifest', 'openttd.html', 'web_shell.js',
            'icons/openttd-128.png', 'icons/openttd-256.png', 'icons/openttd-512.png',
        ].sort());
        assert.equal(sw.skipWaitingCalls, 1);
        assert.equal(Array.from(sw.cacheEnv.store.keys()).some((k) => k.startsWith(`openttd-engine-${scopeId}-`)), false);
        const warmCache = sw.cacheEnv.store.get(`openttd-warm-${scopeId}`);
        assert.equal(warmCache.size, 8);
        assert.equal(warmCache.has(ORIGIN + 'openttd.wasm'), false);

        const warmStart = sw.fetchCalls.length;
        const warmed = await sw.sendMessage({ type: 'WARM_CACHE' });
        assert.equal(warmed.ok, true, warmed.error);
        // Verify fetchStrict options on every request.
        assert.ok(sw.fetchCalls.length >= 12);
        for (const call of sw.fetchCalls.slice(0, warmStart)) {
            assert.equal(call.init.cache, 'no-store');
            assert.equal(call.init.redirect, 'error');
            assert.equal(call.init.credentials, 'same-origin');
        }
        for (const call of sw.fetchCalls.slice(warmStart)) {
            const rel = new URL(call.url).pathname.slice(1);
            assert.equal(call.init.cache, rel === 'build-manifest.json' ? 'no-store' : 'default');
            assert.equal(call.init.redirect, 'error');
            assert.equal(call.init.credentials, 'same-origin');
        }

        const engineKeys = Array.from(sw.cacheEnv.store.keys()).filter((k) => k.startsWith(`openttd-engine-${scopeId}-b1-gen-`));
        assert.equal(engineKeys.length, 1);
        const engineCacheName = engineKeys[0];
        const basesetCacheName = `openttd-baseset-${scopeId}-opengfx-7.1-${BASESET_SHA.slice(0, 16)}`;
        assert.equal(sw.cacheEnv.store.has(basesetCacheName), true);
        assert.equal(sw.cacheEnv.store.get(engineCacheName).size, 12); // 10 core + manifest + marker

        // Completion marker MUST be the very last write into the candidate cache.
        const lastPut = sw.cacheEnv.putOrder[sw.cacheEnv.putOrder.length - 1];
        assert.equal(lastPut.cacheName, engineCacheName);
        assert.equal(lastPut.key, ORIGIN + '__openttd_engine_complete__');

        const marker = await sw.cacheEnv.store.get(engineCacheName).get(ORIGIN + '__openttd_engine_complete__').json();
        assert.deepEqual(Object.keys(marker).sort(), ['build_id', 'completed_at', 'generation_id', 'manifest_sha256', 'schema', 'scope_id']);
        assert.equal(marker.schema, 1);
        assert.equal(marker.build_id, 'b1');
        assert.equal(marker.scope_id, scopeId);
        assert.ok(Number.isFinite(Date.parse(marker.completed_at)));

        const status = await sw.sendMessage({ type: 'GET_OFFLINE_STATUS' });
        assert.equal(status.ok, true);
        assert.equal(status.buildId, 'b1');
        assert.equal(status.swActive, true);
        assert.equal(status.engineReady, true);
        assert.equal(status.basesetReady, true);
        assert.deepEqual(Array.from(status.missingCoreAssets), []);
        assert.equal(status.engineCacheName, engineCacheName);
        assert.equal(status.basesetCacheName, basesetCacheName);
        assert.equal(manifest.core_assets.length, 10);
    });

    test('M1: background WARM_CACHE returns an already verified complete status without fetches or writes', async () => {
        const bundle = makeCanonicalBundle({ scope: ORIGIN, buildId: 'b1' });
        const engineName = `openttd-engine-${bundle.scopeId}-b1-gen-existing`;
        const basesetName = `openttd-baseset-${bundle.scopeId}-opengfx-7.1-${BASESET_SHA.slice(0, 16)}`;
        const sw = loadServiceWorker({
            source: makeStampedSw('b1'), scope: ORIGIN,
            initialCaches: {
                [engineName]: makeCompleteEngineCacheEntries(ORIGIN, bundle.scopeId, 'b1', bundle.manifest),
                [basesetName]: { [ORIGIN + 'baseset/opengfx-7.1.tar']: makeMockResponse(BASESET_BYTES, { headers: { 'content-type': 'application/x-tar' }, url: ORIGIN + 'baseset/opengfx-7.1.tar' }) },
            },
            fetchImpl: async () => makeMockResponse('unexpected network', { status: 404 }),
        });
        const beforeWrites = sw.cacheEnv.putOrder.length;
        const status = await sw.sendMessage({ type: 'WARM_CACHE', background: true });
        assert.equal(status.ok, true);
        assert.equal(status.engineReady, true);
        assert.equal(status.basesetReady, true);
        assert.equal(status.missingCoreAssets.length, 0);
        assert.equal(sw.fetchCalls.length, 0);
        assert.equal(sw.cacheEnv.putOrder.length, beforeWrites);
    });

    test('M2: a fetch completing after CLEAR_CACHE does not recreate warmCache', async () => {
        const bundle = makeCanonicalBundle({ scope: ORIGIN, buildId: 'b1' });
        let reached;
        let release;
        const reachedPromise = new Promise((resolve) => { reached = resolve; });
        const blocked = new Promise((resolve) => { release = resolve; });
        const openmsx = makeUstarTar([['music/test', 'data']]);
        const sw = loadServiceWorker({
            source: makeStampedSw('b1'), scope: ORIGIN,
            initialCaches: {
                [`openttd-engine-${bundle.scopeId}-b1-gen-existing`]: makeCompleteEngineCacheEntries(ORIGIN, bundle.scopeId, 'b1', bundle.manifest),
                [`openttd-baseset-${bundle.scopeId}-opengfx-7.1-${BASESET_SHA.slice(0, 16)}`]: { [ORIGIN + 'baseset/opengfx-7.1.tar']: makeMockResponse(BASESET_BYTES, { headers: { 'content-type': 'application/x-tar' }, url: ORIGIN + 'baseset/opengfx-7.1.tar' }) },
            },
            fetchImpl: async (url) => {
                if (String(url).endsWith('openmsx-0.4.2.tar')) {
                    reached(); await blocked;
                    return makeMockResponse(openmsx, { headers: { 'content-type': 'application/x-tar' }, url: String(url) });
                }
                return bundle.map.get(String(url))?.() ?? makeMockResponse('404', { status: 404, url: String(url) });
            },
        });
        const pendingFetch = sw.dispatchFetch(makeMockRequest(ORIGIN + 'baseset/openmsx-0.4.2.tar'));
        await reachedPromise;
        await sw.sendMessage({ type: 'CLEAR_CACHE' });
        assert.equal(sw.cacheEnv.store.has(`openttd-warm-${bundle.scopeId}`), false);
        release();
        assert.equal((await pendingFetch).response.status, 200);
        assert.equal(sw.cacheEnv.store.has(`openttd-warm-${bundle.scopeId}`), false);
    });

    test('M4: HTTP cached WARM_CACHE bytes retry once with no-store after integrity failure', async () => {
        const bundle = makeCanonicalBundle({ scope: ORIGIN, buildId: 'b1' });
        let jsCalls = 0;
        const sw = loadServiceWorker({
            source: makeStampedSw('b1'), scope: ORIGIN,
            fetchImpl: async (url) => {
                const key = String(url);
                if (key === ORIGIN + 'openttd.js' && jsCalls++ === 0) return makeMockResponse('// bad cached body', { headers: { 'content-type': 'application/javascript' }, url: key });
                return bundle.map.get(key)?.() ?? makeMockResponse('404', { status: 404, url: key });
            },
        });
        const warmed = await sw.sendMessage({ type: 'WARM_CACHE' });
        assert.equal(warmed.ok, true, warmed.error);
        const jsCallsMade = sw.fetchCalls.filter((call) => call.url === ORIGIN + 'openttd.js');
        assert.deepEqual(jsCallsMade.map((call) => call.init.cache), ['default', 'no-store']);
        assert.ok(sw.fetchCalls.some((call) => call.url === ORIGIN + 'baseset/opengfx-7.1.tar' && call.init.cache === 'default'));
    });

    test('Phase L: page fetches and WARM_CACHE share one download per heavy asset', async () => {
        const bundle = makeCanonicalBundle({ scope: ORIGIN, buildId: 'b1' });
        const counts = new Map();
        const sw = loadServiceWorker({
            source: makeStampedSw('b1'),
            scope: ORIGIN,
            fetchImpl: async (url) => {
                const key = String(url);
                counts.set(key, (counts.get(key) || 0) + 1);
                return bundle.map.get(key)?.() ?? makeMockResponse('404', { status: 404, url: key });
            },
        });
        await sw.dispatchLifecycle('install');
        for (const rel of ['openttd.wasm', 'openttd.data', 'openttd.js', 'baseset/opengfx-7.1.tar']) {
            assert.equal(counts.get(ORIGIN + rel) || 0, 0, `${rel} is deferred from install`);
        }
        const concurrent = await Promise.all([
            sw.dispatchFetch(makeMockRequest(ORIGIN + 'openttd.wasm')),
            sw.dispatchFetch(makeMockRequest(ORIGIN + 'baseset/opengfx-7.1.tar')),
            sw.sendMessage({ type: 'WARM_CACHE' }),
        ]);
        assert.equal(concurrent[2].ok, true);
        assert.equal(counts.get(ORIGIN + 'openttd.wasm'), 1);
        assert.equal(counts.get(ORIGIN + 'baseset/opengfx-7.1.tar'), 1);
        const complete = Array.from(sw.cacheEnv.store.keys()).find((name) => name.startsWith(`openttd-engine-${bundle.scopeId}-b1-gen-`));
        assert.ok(complete);
        assert.ok(sw.cacheEnv.store.get(complete).has(ORIGIN + '__openttd_engine_complete__'));
        await sw.dispatchFetch(makeMockRequest(ORIGIN + 'openttd.wasm'));
        await sw.dispatchFetch(makeMockRequest(ORIGIN + 'baseset/opengfx-7.1.tar'));
        assert.equal(counts.get(ORIGIN + 'openttd.wasm'), 1);
        assert.equal(counts.get(ORIGIN + 'baseset/opengfx-7.1.tar'), 1);
    });

    test('H5: failed Wasm cache write during install and WARM_CACHE leaves active complete cache untouched', async () => {
        const b1 = makeCanonicalBundle({ scope: ORIGIN, buildId: 'b1' });
        const b1CacheName = `openttd-engine-${b1.scopeId}-b1-gen-active1`;
        const b1Entries = makeCompleteEngineCacheEntries(ORIGIN, b1.scopeId, 'b1', b1.manifest);
        const basesetCacheName = `openttd-baseset-${b1.scopeId}-opengfx-7.1-${BASESET_SHA.slice(0, 16)}`;
        const basesetEntries = {
            [ORIGIN + 'baseset/opengfx-7.1.tar']: makeMockResponse(BASESET_BYTES, { headers: { 'content-type': 'application/x-tar' } }),
        };

        // Case 1: a bad shell update fails without mutating the prior complete generation.
        const b2 = makeCanonicalBundle({ scope: ORIGIN, buildId: 'b2' });
        const swInstall = loadServiceWorker({
            source: makeStampedSw('b2'),
            scope: ORIGIN,
            initialCaches: {
                [b1CacheName]: b1Entries,
                [basesetCacheName]: basesetEntries,
            },
            onPut: async ({ key }) => {
                if (key.endsWith('openttd.wasm')) {
                    throw new Error('QuotaExceededError while writing openttd.wasm');
                }
            },
            fetchImpl: async (url) => (b2.map.get(String(url)) ? b2.map.get(String(url))() : makeMockResponse('404', { status: 404 })),
        });
        await swInstall.dispatchLifecycle('install');
        assert.equal(swInstall.cacheEnv.store.has(b1CacheName), true);
        const badInstallWarm = await swInstall.sendMessage({ type: 'WARM_CACHE' });
        assert.equal(badInstallWarm.ok, false);
        assert.equal(swInstall.cacheEnv.store.has(b1CacheName), true);
        assert.equal(swInstall.cacheEnv.store.get(b1CacheName).size, 12);
        const leftoverB2 = Array.from(swInstall.cacheEnv.store.keys()).filter((k) => k.includes('-b2-gen-'));
        assert.deepEqual(leftoverB2, []);

        // Case 2: WARM_CACHE fails mid-write on openttd.wasm -> candidate deleted, active complete b1 stays healthy!
        const swWarm = loadServiceWorker({
            source: makeStampedSw('b1'),
            scope: ORIGIN,
            initialCaches: {
                [b1CacheName]: b1Entries,
                [basesetCacheName]: basesetEntries,
            },
            onPut: async ({ key }) => {
                if (key.endsWith('openttd.wasm')) {
                    throw new Error('DiskError while writing openttd.wasm');
                }
            },
            fetchImpl: async (url) => (b1.map.get(String(url)) ? b1.map.get(String(url))() : makeMockResponse('404', { status: 404 })),
        });
        const warmRes = await swWarm.sendMessage({ type: 'WARM_CACHE' });
        assert.equal(warmRes.ok, false);
        assert.match(warmRes.error, /DiskError/);
        assert.equal(warmRes.engineReady, true);
        assert.equal(warmRes.basesetReady, true);
        assert.equal(warmRes.engineCacheName, b1CacheName);
        const b1Keys = Array.from(swWarm.cacheEnv.store.keys()).filter((k) => k.startsWith(`openttd-engine-${b1.scopeId}-`));
        assert.deepEqual(b1Keys, [b1CacheName]);
    });

    test('H5: mismatched BUILD_MANIFEST_VERSION vs manifest.build_id aborts install and WARM_CACHE cleanly', async () => {
        const { manifest, map, scopeId } = makeCanonicalBundle({ scope: ORIGIN, buildId: 'wrong-build' });
        const sw = loadServiceWorker({
            source: makeStampedSw('expected-build', manifest),
            scope: ORIGIN,
            fetchImpl: async (url) => (map.get(String(url)) ? map.get(String(url))() : makeMockResponse('404', { status: 404 })),
        });

        await assert.rejects(() => sw.dispatchLifecycle('install'), /build_id mismatch/i);
        assert.equal(Array.from(sw.cacheEnv.store.keys()).filter((k) => k.startsWith(`openttd-engine-${scopeId}-`)).length, 0);

        const warmRes = await sw.sendMessage({ type: 'WARM_CACHE' });
        assert.equal(warmRes.ok, false);
        assert.match(warmRes.error, /build_id mismatch/i);
        assert.equal(warmRes.engineReady, false);
        assert.equal(Array.from(sw.cacheEnv.store.keys()).filter((k) => k.startsWith(`openttd-engine-${scopeId}-`)).length, 0);
    });

    test('H5: incomplete engine cache without completion marker is ignored by fetch and GET_OFFLINE_STATUS', async () => {
        const { manifest, scopeId } = makeCanonicalBundle({ scope: ORIGIN, buildId: 'b1' });
        const completeName = `openttd-engine-${scopeId}-b1-gen-good`;
        const incompleteName = `openttd-engine-${scopeId}-b1-gen-zz-incomplete`;
        const completeEntries = makeCompleteEngineCacheEntries(ORIGIN, scopeId, 'b1', manifest);
        const incompleteEntries = {
            ...makeCompleteEngineCacheEntries(ORIGIN, scopeId, 'b1', manifest),
            [ORIGIN + 'openttd.html']: makeMockResponse('<html>CORRUPT-INCOMPLETE</html>', { headers: { 'content-type': 'text/html' } }),
        };
        delete incompleteEntries[ORIGIN + '__openttd_engine_complete__'];

        const sw = loadServiceWorker({
            source: makeStampedSw('b1'),
            scope: ORIGIN,
            initialCaches: {
                [completeName]: completeEntries,
                [incompleteName]: incompleteEntries,
            },
        });

        const status = await sw.sendMessage({ type: 'GET_OFFLINE_STATUS' });
        assert.equal(status.engineCacheName, completeName);
        assert.equal(status.engineReady, true);

        const nav = await sw.dispatchFetch(makeMockRequest(ORIGIN + 'openttd.html?offline=1', { mode: 'navigate' }));
        assert.equal(nav.responded, true);
        assert.equal(await nav.response.text(), '<html>ok</html>');

        await sw.dispatchLifecycle('activate');
        assert.equal(sw.cacheEnv.store.has(completeName), true);
        assert.equal(sw.cacheEnv.store.has(incompleteName), true, 'may be another worker in progress');
    });

    test('H6/M6: rejects /api/ entry, missing required core files, missing hash/size, HTML-for-wasm/js, bad magic, and redirected fetches', async () => {
        const cases = [
            {
                name: 'disallowed /api/ entry in manifest',
                bundleOpts: {
                    manifestMutator: (m) => {
                        m.core_assets.push({ path: 'api/rooms', size_bytes: 10, sha256: 'a'.repeat(64) });
                    },
                },
                re: /disallowed core asset/i,
            },
            {
                name: 'disallowed extra non-canonical file in manifest',
                bundleOpts: {
                    manifestMutator: (m) => {
                        m.core_assets.push({ path: 'extra.js', size_bytes: 10, sha256: 'a'.repeat(64) });
                    },
                },
                re: /disallowed core asset/i,
            },
            {
                name: 'manifest missing THIRD_PARTY_NOTICES.txt',
                bundleOpts: {
                    manifestMutator: (m) => {
                        m.core_assets = m.core_assets.filter((a) => a.path !== 'THIRD_PARTY_NOTICES.txt');
                    },
                },
                re: /missing required core asset.*THIRD_PARTY_NOTICES\.txt/i,
            },
            {
                name: 'manifest missing sha256 on core asset',
                bundleOpts: {
                    manifestMutator: (m) => {
                        delete m.core_assets[0].sha256;
                    },
                },
                re: /missing sha256/i,
            },
            {
                name: 'manifest missing size_bytes on baseset',
                bundleOpts: {
                    manifestMutator: (m) => {
                        delete m.baseset.size_bytes;
                    },
                },
                re: /size_bytes/i,
            },
            {
                name: 'HTML 200 for openttd.wasm',
                bundleOpts: {
                    overrideBodies: {
                        'openttd.wasm': () => makeMockResponse(CANONICAL_CONTENTS['openttd.wasm'].bytes, {
                            headers: { 'content-type': 'text/html; charset=utf-8' },
                            url: ORIGIN + 'openttd.wasm',
                        }),
                    },
                },
                re: /HTML Content-Type/i,
            },
            {
                name: 'XHTML 200 for openttd.js',
                bundleOpts: {
                    overrideBodies: {
                        'openttd.js': () => makeMockResponse(CANONICAL_CONTENTS['openttd.js'].bytes, {
                            headers: { 'content-type': 'application/xhtml+xml' },
                            url: ORIGIN + 'openttd.js',
                        }),
                    },
                },
                re: /HTML Content-Type/i,
            },
            {
                name: 'invalid Wasm magic even when size and SHA-256 match',
                bundleOpts: {
                    manifestMutator: (m) => {
                        const bad = toBytes('NOTWASM!');
                        const entry = m.core_assets.find((a) => a.path === 'openttd.wasm');
                        entry.size_bytes = bad.byteLength;
                        entry.sha256 = sha256Hex(bad);
                    },
                    overrideBodies: {
                        'openttd.wasm': () => makeMockResponse(toBytes('NOTWASM!'), {
                            headers: { 'content-type': 'application/wasm' },
                            url: ORIGIN + 'openttd.wasm',
                        }),
                    },
                },
                re: /magic bytes/i,
            },
            {
                name: 'redirected response rejected',
                bundleOpts: {
                    overrideBodies: {
                        'openttd.js': () => makeMockResponse(CANONICAL_CONTENTS['openttd.js'].bytes, {
                            redirected: true,
                            url: ORIGIN + 'openttd.js',
                        }),
                    },
                },
                re: /redirected/i,
            },
            {
                name: 'unexpected final response URL rejected',
                bundleOpts: {
                    overrideBodies: {
                        'openttd.js': () => makeMockResponse(CANONICAL_CONTENTS['openttd.js'].bytes, {
                            url: ORIGIN + 'login.html',
                        }),
                    },
                },
                re: /unexpected response URL/i,
            },
            {
                name: 'opaque response rejected',
                bundleOpts: {
                    overrideBodies: {
                        'openttd.wasm': () => makeMockResponse('', { type: 'opaque', status: 200 }),
                    },
                },
                re: /opaque/i,
            },
            {
                name: 'core asset SHA-256 mismatch rejected',
                bundleOpts: {
                    manifestMutator: (m) => {
                        const entry = m.core_assets.find((a) => a.path === 'web_shell.js');
                        entry.sha256 = '0'.repeat(64);
                    },
                },
                re: /SHA-256 mismatch/i,
            },
        ];

        for (const tc of cases) {
            const { manifest, map, scopeId } = makeCanonicalBundle({ scope: ORIGIN, buildId: 'b1', ...tc.bundleOpts });
            const sw = loadServiceWorker({
                source: makeStampedSw('b1', manifest),
                scope: ORIGIN,
                fetchImpl: async (url) => (map.get(String(url)) ? map.get(String(url))() : makeMockResponse('404', { status: 404 })),
            });
            await assert.rejects(async () => {
                await sw.dispatchLifecycle('install');
                const warmed = await sw.sendMessage({ type: 'WARM_CACHE' });
                if (!warmed.ok) throw new Error(warmed.error);
            }, tc.re, tc.name);
            assert.equal(
                Array.from(sw.cacheEnv.store.keys()).filter((k) => k.startsWith(`openttd-engine-${scopeId}-`)).length,
                0,
                `Expected no engine cache left behind for: ${tc.name}`
            );
        }
    });

    test('H6/M6: missing or failing crypto.subtle fails closed across install, baseset reuse, and GET_OFFLINE_STATUS', async () => {
        const { manifest, map, scopeId } = makeCanonicalBundle({ scope: ORIGIN, buildId: 'b1' });
        const engineCacheName = `openttd-engine-${scopeId}-b1-gen-1`;
        const basesetCacheName = `openttd-baseset-${scopeId}-opengfx-7.1-${BASESET_SHA.slice(0, 16)}`;
        const initialCaches = {
            [engineCacheName]: makeCompleteEngineCacheEntries(ORIGIN, scopeId, 'b1', manifest),
            [basesetCacheName]: {
                [ORIGIN + 'baseset/opengfx-7.1.tar']: makeMockResponse(BASESET_BYTES, { headers: { 'content-type': 'application/x-tar' } }),
            },
        };

        // Missing crypto.subtle (null omits crypto from sandbox).
        const swNoCrypto = loadServiceWorker({
            source: makeStampedSw('b1'),
            scope: ORIGIN,
            cryptoImpl: null,
            initialCaches,
            fetchImpl: async (url) => (map.get(String(url)) ? map.get(String(url))() : makeMockResponse('404', { status: 404 })),
        });
        await assert.rejects(() => swNoCrypto.dispatchLifecycle('install'), /unavailable|fail-closed/i);
        assert.equal(
            swNoCrypto.fetchCalls.some((c) => c.url === ORIGIN + 'baseset/opengfx-7.1.tar'),
            false,
            'Expected missing crypto.subtle to fail closed on cached baseset without bypassing or refetching'
        );
        const statusNoCrypto = await swNoCrypto.sendMessage({ type: 'GET_OFFLINE_STATUS' });
        assert.equal(statusNoCrypto.engineReady, false);
        assert.equal(statusNoCrypto.basesetReady, false);
        assert.equal(statusNoCrypto.missingCoreAssets.length, 10);

        // Also test crypto object present without subtle (e.g. insecure context).
        const swNoSubtle = loadServiceWorker({
            source: makeStampedSw('b1'),
            scope: ORIGIN,
            cryptoImpl: {},
            initialCaches,
            fetchImpl: async (url) => (map.get(String(url)) ? map.get(String(url))() : makeMockResponse('404', { status: 404 })),
        });
        await assert.rejects(() => swNoSubtle.dispatchLifecycle('install'), /unavailable|fail-closed/i);
        const statusNoSubtle = await swNoSubtle.sendMessage({ type: 'GET_OFFLINE_STATUS' });
        assert.equal(statusNoSubtle.engineReady, false);
        assert.equal(statusNoSubtle.basesetReady, false);

        // Rejecting crypto.subtle.digest().
        const failingCrypto = {
            subtle: {
                digest: async () => {
                    throw new Error('subtle boom');
                },
            },
        };
        const swFailCrypto = loadServiceWorker({
            source: makeStampedSw('b1'),
            scope: ORIGIN,
            cryptoImpl: failingCrypto,
            initialCaches,
            fetchImpl: async (url) => (map.get(String(url)) ? map.get(String(url))() : makeMockResponse('404', { status: 404 })),
        });
        await assert.rejects(() => swFailCrypto.dispatchLifecycle('install'), /subtle boom|digest rejected/i);
        const statusFailCrypto = await swFailCrypto.sendMessage({ type: 'GET_OFFLINE_STATUS' });
        assert.equal(statusFailCrypto.engineReady, false);
        assert.equal(statusFailCrypto.basesetReady, false);
    });

    test('H6/M6: tampered cached baseset and core entries fail GET_OFFLINE_STATUS and reuse validation', async () => {
        const { manifest, map, scopeId } = makeCanonicalBundle({ scope: ORIGIN, buildId: 'b1' });
        const engineCacheName = `openttd-engine-${scopeId}-b1-gen-1`;
        const basesetCacheName = `openttd-baseset-${scopeId}-opengfx-7.1-${BASESET_SHA.slice(0, 16)}`;

        const tamperedEngineEntries = makeCompleteEngineCacheEntries(ORIGIN, scopeId, 'b1', manifest);
        tamperedEngineEntries[ORIGIN + 'openttd.js'] = makeMockResponse('// tampered js', { headers: { 'content-type': 'application/javascript' } });

        const sw = loadServiceWorker({
            source: makeStampedSw('b1'),
            scope: ORIGIN,
            initialCaches: {
                [engineCacheName]: tamperedEngineEntries,
                [basesetCacheName]: {
                    [ORIGIN + 'baseset/opengfx-7.1.tar']: makeMockResponse('tampered-tar-same-length!!', { headers: { 'content-type': 'application/x-tar' } }),
                },
            },
            fetchImpl: async (url) => (map.get(String(url)) ? map.get(String(url))() : makeMockResponse('404', { status: 404 })),
        });

        const before = await sw.sendMessage({ type: 'GET_OFFLINE_STATUS' });
        assert.equal(before.engineReady, false);
        assert.deepEqual(Array.from(before.missingCoreAssets), ['openttd.js']);
        assert.equal(before.basesetReady, false);

        // WARM_CACHE must NOT trust tampered cached baseset — must re-fetch, verify, and replace atomically!
        const warmed = await sw.sendMessage({ type: 'WARM_CACHE' });
        assert.equal(warmed.ok, true);
        assert.equal(warmed.engineReady, true);
        assert.equal(warmed.basesetReady, true);
        assert.deepEqual(Array.from(warmed.missingCoreAssets), []);
        assert.equal(
            sw.fetchCalls.some((c) => c.url === ORIGIN + 'baseset/opengfx-7.1.tar'),
            true,
            'Expected tampered cached baseset to be re-fetched'
        );
        assert.notEqual(warmed.engineCacheName, engineCacheName);
        assert.equal(sw.cacheEnv.store.has(engineCacheName), false, 'Expected older gen cleaned up after promotion');
    });

    test('M8: sibling scope caches on same origin survive activate, WARM_CACHE cleanup, and CLEAR_CACHE', async () => {
        const scopeA = 'https://game.example.com/app-a/';
        const scopeB = 'https://game.example.com/app-b/';
        const bundleA = makeCanonicalBundle({ scope: scopeA, buildId: 'a2' });
        const scopeIdB = computeScopeId(scopeB);
        const siblingEngine = `openttd-engine-${scopeIdB}-b1-gen-keep`;
        const siblingBaseset = `openttd-baseset-${scopeIdB}-opengfx-7.1-sibling`;
        const oldEngineA = `openttd-engine-${bundleA.scopeId}-a1-gen-old`;
        const oldBasesetA = `openttd-baseset-${bundleA.scopeId}-opengfx-7.0`;
        const unrelated = 'unrelated-app-cache';

        const swA = loadServiceWorker({
            source: makeStampedSw('a2'),
            scope: scopeA,
            initialCaches: {
                [oldEngineA]: makeCompleteEngineCacheEntries(scopeA, bundleA.scopeId, 'a1', makeCanonicalBundle({ scope: scopeA, buildId: 'a1' }).manifest),
                [oldBasesetA]: { [scopeA + 'baseset/opengfx-7.0.tar']: makeMockResponse('old') },
                [siblingEngine]: { [scopeB + 'openttd.html']: makeMockResponse('<html>B</html>') },
                [siblingBaseset]: { [scopeB + 'baseset/opengfx-7.1.tar']: makeMockResponse('tar-B') },
                [unrelated]: { [scopeA + 'foo']: makeMockResponse('keep') },
            },
            fetchImpl: async (url) => (bundleA.map.get(String(url)) ? bundleA.map.get(String(url))() : makeMockResponse('404', { status: 404 })),
        });

        await swA.dispatchLifecycle('install');
        await swA.sendMessage({ type: 'WARM_CACHE' });
        await swA.dispatchLifecycle('activate');

        assert.equal(swA.cacheEnv.store.has(oldEngineA), false);
        assert.equal(swA.cacheEnv.store.has(oldBasesetA), false);
        assert.equal(swA.cacheEnv.store.has(siblingEngine), true);
        assert.equal(swA.cacheEnv.store.has(siblingBaseset), true);
        assert.equal(swA.cacheEnv.store.has(unrelated), true);

        const cleared = await swA.sendMessage({ type: 'CLEAR_CACHE' });
        assert.equal(cleared.ok, true);
        assert.equal(cleared.deletedCaches.every((n) => n.includes(bundleA.scopeId)), true);
        assert.equal(swA.cacheEnv.store.has(siblingEngine), true);
        assert.equal(swA.cacheEnv.store.has(siblingBaseset), true);
        assert.equal(swA.cacheEnv.store.has(unrelated), true);
        assert.equal(swA.getIndexedDbTouched(), 0);
    });

    test('M8/H6: fetch enforces shared allowlist/denylist, bypasses internal/unknown paths, and defaults absent registration to root', async () => {
        const scope = 'https://game.example.com/play/';
        const { manifest, scopeId } = makeCanonicalBundle({ scope, buildId: 'b1' });
        const engineName = `openttd-engine-${scopeId}-b1-gen-1`;
        const basesetName = `openttd-baseset-${scopeId}-opengfx-7.1-${BASESET_SHA.slice(0, 16)}`;
        const engineEntries = makeCompleteEngineCacheEntries(scope, scopeId, 'b1', manifest);
        engineEntries[scope + 'THIRD_PARTY_NOTICES.txt'] = undefined;
        delete engineEntries[scope + 'THIRD_PARTY_NOTICES.txt'];

        const sw = loadServiceWorker({
            source: makeStampedSw('b1'),
            scope,
            initialCaches: {
                [engineName]: engineEntries,
                [basesetName]: {
                    [scope + 'baseset/opengfx-7.1.tar']: makeMockResponse(BASESET_BYTES, { headers: { 'content-type': 'application/x-tar' } }),
                },
            },
            fetchImpl: async (url) => makeMockResponse(CANONICAL_CONTENTS['THIRD_PARTY_NOTICES.txt'].bytes, {
                status: 200,
                headers: { 'content-type': 'text/plain' },
                url: String(url),
            }),
        });

        // Navigation ignores query string and serves cached openttd.html.
        const nav = await sw.dispatchFetch(makeMockRequest(scope + 'openttd.html?offline=1&join=1', { mode: 'navigate' }));
        assert.equal(nav.responded, true);
        assert.equal(await nav.response.text(), '<html>ok</html>');

        // Cached allowlisted core & baseset served cache-first.
        const jsRes = await sw.dispatchFetch(makeMockRequest(scope + 'openttd.js'));
        assert.equal(jsRes.responded, true);
        assert.equal(await jsRes.response.text(), '// openttd js');

        const tarRes = await sw.dispatchFetch(makeMockRequest(scope + 'baseset/opengfx-7.1.tar'));
        assert.equal(tarRes.responded, true);
        assert.deepEqual(Buffer.from(await tarRes.response.arrayBuffer()), Buffer.from(BASESET_BYTES));

        // Bypassed non-allowlisted, internal, and private paths.
        const bypassed = [
            makeMockRequest(scope + 'openttd.js', { method: 'POST' }),
            makeMockRequest('https://other.example.com/play/openttd.js'),
            makeMockRequest(scope + 'openttd.js', { headers: { Authorization: 'Bearer secret' } }),
            makeMockRequest(scope + 'api/rooms'),
            makeMockRequest('https://game.example.com/api/health'),
            makeMockRequest(scope + 'ws'),
            makeMockRequest(scope + 'rooms/abc'),
            makeMockRequest(scope + 'auth/login'),
            makeMockRequest(scope + 'sessions/123'),
            makeMockRequest(scope + 'cloud/saves'),
            makeMockRequest(scope + 'saves/mine.sav'),
            makeMockRequest(scope + 'sw.js'),
            makeMockRequest(scope + '__openttd_engine_complete__'),
            makeMockRequest(scope + 'extra.txt'),
        ];
        for (const req of bypassed) {
            const out = await sw.dispatchFetch(req);
            assert.equal(out.responded, false, `Expected bypass for ${req.method} ${req.url}`);
        }

        // Uncached allowlisted GET falls back to network without dynamically caching.
        const uncached = await sw.dispatchFetch(makeMockRequest(scope + 'THIRD_PARTY_NOTICES.txt'));
        assert.equal(uncached.responded, true);
        assert.equal(await uncached.response.text(), 'GPLv2 + BSD-3-Clause notices');
        assert.equal(sw.cacheEnv.store.get(engineName).has(scope + 'THIRD_PARTY_NOTICES.txt'), false);

        // Absent self.registration defaults scopeId to 'root'.
        const rootBundle = makeCanonicalBundle({ scope: ORIGIN, buildId: 'r1' });
        const swRoot = loadServiceWorker({
            source: makeStampedSw('r1'),
            scope: ORIGIN,
            omitRegistration: true,
            fetchImpl: async (url) => (rootBundle.map.get(String(url)) ? rootBundle.map.get(String(url))() : makeMockResponse('404', { status: 404 })),
        });
        await swRoot.dispatchLifecycle('install');
        await swRoot.sendMessage({ type: 'WARM_CACHE' });
        assert.equal(
            Array.from(swRoot.cacheEnv.store.keys()).some((k) => k.startsWith('openttd-engine-root-r1-gen-')),
            true
        );
    });
});

describe('tools/stage-web-bundle.mjs hardening and compliance (Phase C3 Round 2)', () => {
    function createFakeBuildDir(root) {
        const buildDir = path.join(root, 'build');
        fs.mkdirSync(path.join(buildDir, 'icons'), { recursive: true });
        for (const rel of REQUIRED_CORE_FILES) {
            const full = path.join(buildDir, rel);
            if (rel === 'sw.js') {
                fs.writeFileSync(full, SW_SOURCE, 'utf8');
            } else {
                const markers = rel === 'THIRD_PARTY_NOTICES.txt'
                    ? '\n__CORRESPONDING_SOURCE_COMMIT__\n__CORRESPONDING_SOURCE_URL__\n'
                    : '';
                fs.writeFileSync(full, `content-for-${rel}${markers}`, 'utf8');
            }
        }
        return buildDir;
    }

    test('stages all 10 core assets including THIRD_PARTY_NOTICES.txt with pinned OpenGFX 7.1 URL', async () => {
        assert.equal(PINNED_OPENGFX_SOURCE_URL, 'https://www.openttd.org/downloads/opengfx-releases/7.1');
        assert.ok(MANIFEST_CORE_ASSET_FILES.includes('THIRD_PARTY_NOTICES.txt'));
        assert.equal(MANIFEST_CORE_ASSET_FILES.length, 10);

        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ottd-stage-test-'));
        try {
            const buildDir = createFakeBuildDir(tmp);
            const outDir = path.join(tmp, 'out');
            const outDir2 = path.join(tmp, 'out2');
            const fakeTar = path.join(tmp, 'opengfx-7.1.tar');
            fs.writeFileSync(fakeTar, 'synthetic-opengfx-tar-for-test');

            const res = await stageWebBundle({
                allowDirty: true,
                buildDir,
                outDir,
                opengfx: fakeTar,
                buildId: 'release-0.1.0',
                allowCustomOpengfx: true,
            });

            const manifest = JSON.parse(fs.readFileSync(res.manifestPath, 'utf8'));
            assert.equal(manifest.schema, 1);
            assert.equal(manifest.build_id, 'release-0.1.0');
            assert.deepEqual(
                manifest.core_assets.map((a) => a.path),
                [...MANIFEST_CORE_ASSET_FILES].sort()
            );
            for (const asset of manifest.core_assets) {
                const fileBytes = fs.readFileSync(path.join(outDir, asset.path));
                assert.equal(asset.size_bytes, fileBytes.byteLength);
                assert.equal(asset.sha256, sha256Hex(fileBytes));
            }
            assert.equal(manifest.baseset.source_url, 'https://www.openttd.org/downloads/opengfx-releases/7.1');
            assert.equal(manifest.baseset.license, 'GPL-2.0-only');
            assert.equal(manifest.baseset.sha256, sha256Hex('synthetic-opengfx-tar-for-test'));
            assert.match(fs.readFileSync(path.join(outDir, 'sw.js'), 'utf8'), /^const BUILD_MANIFEST_VERSION = 'release-0\.1\.0';/m);

            // Re-staging into a separate directory updates stamped version cleanly.
            await stageWebBundle({ allowDirty: true, buildDir: outDir, outDir: outDir2, buildId: 'release-0.2.0' });
            assert.match(fs.readFileSync(path.join(outDir2, 'sw.js'), 'utf8'), /^const BUILD_MANIFEST_VERSION = 'release-0\.2\.0';/m);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    test('M9/M10: rejects symlinks, missing --out-dir, and overlapping --build-dir/--out-dir', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ottd-stage-sec-'));
        try {
            const buildDir = createFakeBuildDir(tmp);
            const realOut = path.join(tmp, 'real-out');
            fs.mkdirSync(realOut);

            // Missing --out-dir rejected.
            await assert.rejects(() => stageWebBundle({ allowDirty: true, buildDir }), /--out-dir is required/);
            assert.throws(() => {
                execFileSync(process.execPath, [STAGE_CLI_PATH, '--build-dir', buildDir], { stdio: 'pipe' });
            }, (err) => err.status === 1 && /--out-dir is required/.test(String(err.stderr)));

            // Overlapping --build-dir and --out-dir rejected.
            await assert.rejects(
                () => stageWebBundle({ allowDirty: true, buildDir, outDir: buildDir }),
                /strictly separate/
            );
            await assert.rejects(
                () => stageWebBundle({ allowDirty: true, buildDir, outDir: path.join(buildDir, 'sub-out') }),
                /strictly separate/
            );
            await assert.rejects(
                () => stageWebBundle({ allowDirty: true, buildDir, outDir: tmp }),
                /strictly separate/
            );

            // Symlinked --out-dir rejected.
            const symlinkOut = path.join(tmp, 'symlink-out');
            fs.symlinkSync(realOut, symlinkOut);
            await assert.rejects(
                () => stageWebBundle({ allowDirty: true, buildDir, outDir: symlinkOut }),
                /Refusing symlink/
            );

            // Symlinked ancestor of --out-dir rejected.
            await assert.rejects(
                () => stageWebBundle({ allowDirty: true, buildDir, outDir: path.join(symlinkOut, 'child') }),
                /Refusing symlink/
            );

            // Symlinked --build-dir rejected.
            const symlinkBuild = path.join(tmp, 'symlink-build');
            fs.symlinkSync(buildDir, symlinkBuild);
            await assert.rejects(
                () => stageWebBundle({ allowDirty: true, buildDir: symlinkBuild, outDir: path.join(tmp, 'out-a') }),
                /Refusing symlink/
            );

            // Symlinked --opengfx rejected.
            const realTar = path.join(tmp, 'real.tar');
            fs.writeFileSync(realTar, 'x');
            const symlinkTar = path.join(tmp, 'link.tar');
            fs.symlinkSync(realTar, symlinkTar);
            await assert.rejects(
                () => stageWebBundle({ allowDirty: true, buildDir, outDir: path.join(tmp, 'out-b'), opengfx: symlinkTar, allowCustomOpengfx: true }),
                /Refusing symlink/
            );

            // Symlinked source file inside --build-dir rejected.
            const secretFile = path.join(tmp, 'secret.txt');
            fs.writeFileSync(secretFile, 'secret');
            const noticePath = path.join(buildDir, 'THIRD_PARTY_NOTICES.txt');
            const origNotice = fs.readFileSync(noticePath);
            fs.unlinkSync(noticePath);
            fs.symlinkSync(secretFile, noticePath);
            await assert.rejects(
                () => stageWebBundle({ allowDirty: true, buildDir, outDir: path.join(tmp, 'out-c') }),
                /Refusing symlink/
            );
            fs.unlinkSync(noticePath);
            fs.writeFileSync(noticePath, origNotice);

            // Symlinked destination subdir inside existing --out-dir rejected.
            const outWithLinkSub = path.join(tmp, 'out-link-sub');
            const escapeTarget = path.join(tmp, 'escape');
            fs.mkdirSync(outWithLinkSub);
            fs.mkdirSync(escapeTarget);
            fs.symlinkSync(escapeTarget, path.join(outWithLinkSub, 'icons'));
            await assert.rejects(
                () => stageWebBundle({ allowDirty: true, buildDir, outDir: outWithLinkSub }),
                /Refusing symlink/
            );
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    test('L2: rejects __DEV__, duplicate/missing BUILD_MANIFEST_VERSION, and hashes all core assets for auto build-id', async () => {
        assert.equal(PINNED_OPENGFX_SHA256, '87b287d4e9cad5f04e4f7c78ab6016a50f7a19c3b4c4bd8cc00aa273b15d60be');
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ottd-stage-ver-'));
        try {
            const buildDir = createFakeBuildDir(tmp);
            const out1 = path.join(tmp, 'out1');
            const out2 = path.join(tmp, 'out2');

            // Reserved __DEV__ (case-insensitive) rejected.
            await assert.rejects(
                () => stageWebBundle({ allowDirty: true, buildDir, outDir: out1, buildId: '__DEV__' }),
                /reserved placeholder/i
            );
            await assert.rejects(
                () => stageWebBundle({ allowDirty: true, buildDir, outDir: out1, buildId: '__dev__' }),
                /reserved placeholder/i
            );

            // Leading punctuation / unsafe characters rejected.
            await assert.rejects(
                () => stageWebBundle({ allowDirty: true, buildDir, outDir: out1, buildId: '-bad' }),
                /Invalid --build-id/
            );
            await assert.rejects(
                () => stageWebBundle({ allowDirty: true, buildDir, outDir: out1, buildId: "bad';alert(1)//" }),
                /Invalid --build-id/
            );

            // OpenGFX mismatch exits 1 and does not create outDir.
            const badTar = path.join(tmp, 'bad.tar');
            fs.writeFileSync(badTar, 'not-the-pinned-opengfx');
            assert.throws(() => {
                execFileSync(process.execPath, [
                    STAGE_CLI_PATH,
                    '--build-dir', buildDir,
                    '--out-dir', out1,
                    '--allow-dirty',
                    '--opengfx', badTar,
                ], { stdio: 'pipe' });
            }, (err) => err.status === 1 && /SHA-256 mismatch/i.test(String(err.stderr)));
            assert.equal(fs.existsSync(out1), false);

            // Auto build_id changes when web_shell.js changes (even with identical openttd.wasm).
            const res1 = await stageWebBundle({ allowDirty: true, buildDir, outDir: out1 });
            fs.writeFileSync(path.join(buildDir, 'web_shell.js'), 'updated-shell-content', 'utf8');
            const res2 = await stageWebBundle({ allowDirty: true, buildDir, outDir: out2 });
            assert.ok(res1.manifest.build_id.startsWith('bundle-'));
            assert.notEqual(res1.manifest.build_id, res2.manifest.build_id);

            // Duplicate BUILD_MANIFEST_VERSION declaration rejected.
            const swPath = path.join(buildDir, 'sw.js');
            fs.writeFileSync(swPath, SW_SOURCE + "\nvar BUILD_MANIFEST_VERSION = 'dup';\n", 'utf8');
            await assert.rejects(
                () => stageWebBundle({ allowDirty: true, buildDir, outDir: path.join(tmp, 'out-dup'), buildId: 'ok-1' }),
                /Expected exactly 1 var BUILD_MANIFEST_VERSION/
            );

            // Zero BUILD_MANIFEST_VERSION declarations rejected.
            fs.writeFileSync(swPath, '// no version declaration\n', 'utf8');
            await assert.rejects(
                () => stageWebBundle({ allowDirty: true, buildDir, outDir: path.join(tmp, 'out-zero'), buildId: 'ok-1' }),
                /Expected exactly 1 var BUILD_MANIFEST_VERSION/
            );

            // Missing required THIRD_PARTY_NOTICES.txt rejected.
            fs.writeFileSync(swPath, SW_SOURCE, 'utf8');
            fs.unlinkSync(path.join(buildDir, 'THIRD_PARTY_NOTICES.txt'));
            await assert.rejects(
                () => stageWebBundle({ allowDirty: true, buildDir, outDir: path.join(tmp, 'out-miss') }),
                /Missing required path.*THIRD_PARTY_NOTICES\.txt/
            );
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});

describe('Round 3 service worker regression gates', () => {
    const ORIGIN = 'https://game.example.com/';
    const HTML_TYPE = { 'content-type': 'text/html' };

    const fromMap = (getMap) => async (url) => {
        const key = typeof url === 'string' ? url : url.url;
        return getMap().has(key) ? getMap().get(key)() : makeMockResponse('404', { status: 404 });
    };

    async function installed(options = {}) {
        const bundle = makeCanonicalBundle({ scope: ORIGIN, buildId: 'b1' });
        const state = { map: bundle.map };
        const sw = loadServiceWorker({
            source: makeStampedSw('b1'),
            scope: ORIGIN,
            fetchImpl: fromMap(() => state.map),
            ...options,
        });
        await sw.dispatchLifecycle('install');
        assert.equal((await sw.sendMessage({ type: 'WARM_CACHE' })).ok, true);
        const engine = () => Array.from(sw.cacheEnv.store.keys()).filter((k) => k.startsWith('openttd-engine-'));
        const basesets = () => Array.from(sw.cacheEnv.store.keys()).filter((k) => k.startsWith('openttd-baseset-'));
        return { sw, state, bundle, engine, basesets };
    }

    test('H-R2-3: corrupted cached HTML, JS, WASM and baseset are never served', async () => {
        const assets = ['openttd.html', 'openttd.js', 'openttd.wasm', 'baseset/opengfx-7.1.tar'];
        for (const rel of assets) {
            const { sw, state, bundle, engine, basesets } = await installed();
            const cacheName = rel.startsWith('baseset/') ? basesets()[0] : engine()[0];
            const good = await bundle.map.get(ORIGIN + rel)().text();
            const corrupt = () => sw.cacheEnv.store.get(cacheName).set(
                ORIGIN + rel,
                makeMockResponse('corrupted', { headers: HTML_TYPE, url: ORIGIN + rel })
            );
            const request = makeMockRequest(ORIGIN + rel, { mode: rel.endsWith('.html') ? 'navigate' : 'cors' });

            corrupt();
            const recovered = await sw.dispatchFetch(request);
            assert.equal(await recovered.response.text(), good, `${rel}: verified network copy`);

            corrupt();
            for (const networkRes of [
                () => makeMockResponse('404', { status: 404 }),
                () => makeMockResponse('corrupted', { headers: HTML_TYPE, url: ORIGIN + rel }),
            ]) {
                state.map = new Map([[ORIGIN + rel, networkRes]]);
                const failed = await sw.dispatchFetch(request);
                assert.equal(failed.response.status, 503, rel);
                assert.notEqual(await failed.response.text(), 'corrupted', rel);
            }
        }
    });

    test('M-R2-6: each asset class requires its own MIME type and magic', async () => {
        const wrong = {
            'openttd.js': 'image/png',
            'openttd.data': 'application/json',
            'openttd.wasm': 'application/octet-stream',
            'manifest.webmanifest': 'text/plain',
            'THIRD_PARTY_NOTICES.txt': 'application/javascript',
            'icons/openttd-128.png': 'application/octet-stream',
        };
        for (const [rel, contentType] of Object.entries(wrong)) {
            const bundle = makeCanonicalBundle({
                scope: ORIGIN,
                buildId: 'b1',
                overrideBodies: {
                    [rel]: () => makeMockResponse(CANONICAL_CONTENTS[rel].bytes, {
                        headers: { 'content-type': contentType },
                        url: ORIGIN + rel,
                    }),
                },
            });
            const sw = loadServiceWorker({ source: makeStampedSw('b1'), scope: ORIGIN, fetchImpl: fromMap(() => bundle.map) });
            if (['openttd.js', 'openttd.data', 'openttd.wasm'].includes(rel)) {
                await sw.dispatchLifecycle('install');
                const warmed = await sw.sendMessage({ type: 'WARM_CACHE' });
                assert.equal(warmed.ok, false, rel);
                assert.match(warmed.error, /Content-Type/, rel);
            } else {
                await assert.rejects(() => sw.dispatchLifecycle('install'), /Content-Type/, rel);
            }
        }
    });

    test('M-R2-1: overlapping WARM_CACHE and install keep one complete newest generation', async () => {
        const lockNames = [];
        let tail = Promise.resolve();
        const navigatorImpl = {
            locks: {
                request(name, cb) {
                    lockNames.push(name);
                    const run = tail.then(() => cb({ name }));
                    tail = run.catch(() => {});
                    return run;
                },
            },
        };
        const { sw, bundle, engine } = await installed({ navigatorImpl });
        const [a, b] = await Promise.all([
            sw.sendMessage({ type: 'WARM_CACHE' }),
            sw.sendMessage({ type: 'WARM_CACHE' }),
            sw.dispatchLifecycle('install'),
        ]);
        assert.equal(a.ok, true);
        assert.equal(b.ok, true);
        assert.ok(lockNames.every((n) => n === `openttd-sw-cache-${bundle.scopeId}`));
        assert.ok(lockNames.length >= 4);

        const status = await sw.sendMessage({ type: 'GET_OFFLINE_STATUS' });
        assert.equal(status.engineReady, true);
        assert.equal(status.basesetReady, true);
        const generations = await Promise.all(engine().map(async (name) => (
            await sw.cacheEnv.store.get(name).get(ORIGIN + '__openttd_engine_complete__').json()
        ).generation_id));
        const newest = await sw.cacheEnv.store.get(status.engineCacheName).get(ORIGIN + '__openttd_engine_complete__').json();
        assert.equal(newest.generation_id, Math.max(...generations));
    });

    test('M-R2-2: a failed cleanup keeps the promoted cache and reports a warning', async () => {
        const failing = new Set();
        const { sw, engine } = await installed({
            onDelete: async (name) => {
                if (failing.has(name)) throw new Error('delete failed');
            },
        });
        const old = engine()[0];
        failing.add(old);
        const res = await sw.sendMessage({ type: 'WARM_CACHE' });
        assert.equal(res.ok, true);
        assert.match(res.cleanupWarning, /delete failed/);
        assert.equal(res.engineReady, true);
        assert.notEqual(res.engineCacheName, old);
        assert.equal(sw.cacheEnv.store.has(res.engineCacheName), true);
    });

    test('M-R2-1: cleanup spares another build while its worker is waiting', async () => {
        const { sw, scopeId } = await installed().then((env) => ({ ...env, scopeId: env.bundle.scopeId }));
        const next = makeCanonicalBundle({ scope: ORIGIN, buildId: 'b2' });
        const waitingName = `openttd-engine-${scopeId}-b2-gen-waiting`;
        sw.cacheEnv.store.set(waitingName, new Map(Object.entries(
            makeCompleteEngineCacheEntries(ORIGIN, scopeId, 'b2', next.manifest)
        )));
        sw.self.registration.waiting = {};
        const res = await sw.sendMessage({ type: 'WARM_CACHE' });
        assert.equal(res.ok, true);
        assert.equal(sw.cacheEnv.store.has(waitingName), true);
    });

    test('M-R2-3: baseset replacement is committed only with the engine marker', async () => {
        let failMarker = false;
        const { sw, state, basesets } = await installed({
            source: SW_SOURCE,
            onPut: async ({ key }) => {
                if (failMarker && key.endsWith('__openttd_engine_complete__')) throw new Error('marker failed');
            },
        });
        const oldBaseset = basesets();
        assert.equal(oldBaseset.length, 1);

        const newBytes = makeBasesetTar({ description: 'replacement' });
        const next = makeCanonicalBundle({
            scope: ORIGIN,
            buildId: 'b1',
            manifestMutator: (m) => {
                m.baseset.size_bytes = newBytes.byteLength;
                m.baseset.sha256 = sha256Hex(newBytes);
            },
            overrideBodies: {
                'baseset/opengfx-7.1.tar': () => makeMockResponse(newBytes, {
                    headers: { 'content-type': 'application/x-tar' },
                    url: ORIGIN + 'baseset/opengfx-7.1.tar',
                }),
            },
        });
        state.map = next.map;

        failMarker = true;
        const failed = await sw.sendMessage({ type: 'WARM_CACHE' });
        assert.equal(failed.ok, false);
        assert.equal(failed.basesetReady, true, 'previous generation stays usable');
        assert.deepEqual(basesets(), oldBaseset);

        failMarker = false;
        const ok = await sw.sendMessage({ type: 'WARM_CACHE' });
        assert.equal(ok.ok, true);
        assert.equal(ok.basesetReady, true);
        // Different manifest bytes make a different build: WARM_CACHE keeps it, activate removes it.
        assert.equal(basesets().length, 2);
        await sw.dispatchLifecycle('activate');
        assert.equal(basesets().length, 1);
        assert.ok(basesets()[0].endsWith(sha256Hex(newBytes).slice(0, 16)));
    });
});

describe('Round 3 staging regression gates', () => {
    const COMMIT = 'b'.repeat(40);

    function fixture() {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ottd-stage-r3-'));
        const buildDir = path.join(tmp, 'build');
        fs.mkdirSync(path.join(buildDir, 'icons'), { recursive: true });
        for (const rel of REQUIRED_CORE_FILES) {
            let body = `content-for-${rel}`;
            if (rel === 'sw.js') body = SW_SOURCE;
            if (rel === 'THIRD_PARTY_NOTICES.txt') {
                body = fs.readFileSync(path.join(REPO_ROOT, 'os/emscripten/THIRD_PARTY_NOTICES.txt'), 'utf8');
            }
            fs.writeFileSync(path.join(buildDir, rel), body);
        }
        writeReleaseEvidence(buildDir, COMMIT);
        const stage = (name, extra = {}) => stageWebBundle({
            buildDir,
            outDir: path.join(tmp, name),
            sourceCommit: COMMIT,
            repoRoot: tmp,
            ...extra,
        });
        return { tmp, buildDir, stage, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
    }

    test('M-R2-7: hard-linked destinations are refused and left untouched', async () => {
        const { tmp, stage, cleanup } = fixture();
        try {
            const victim = path.join(tmp, 'victim.txt');
            fs.writeFileSync(victim, 'keep me');
            fs.mkdirSync(path.join(tmp, 'out'));
            fs.linkSync(victim, path.join(tmp, 'out', 'openttd.js'));
            await assert.rejects(() => stage('out'), /hard-linked/);
            assert.equal(fs.readFileSync(victim, 'utf8'), 'keep me');
            assert.deepEqual(fs.readdirSync(path.join(tmp, 'out')).filter((n) => n.endsWith('.tmp')), []);
        } finally {
            cleanup();
        }
    });

    test('L-R2-1: a "..stage" child of --build-dir is still nested', async () => {
        const { buildDir, stage, cleanup } = fixture();
        try {
            await assert.rejects(() => stage('unused', { outDir: path.join(buildDir, '..stage') }), /strictly separate/);
        } finally {
            cleanup();
        }
    });

    test('L-R2-3: comments and strings cannot stand in for the version declaration', async () => {
        const { tmp, buildDir, stage, cleanup } = fixture();
        const swPath = path.join(buildDir, 'sw.js');
        const decl = "var BUILD_MANIFEST_VERSION = '__DEV__';";
        const shaDecl = "var BUILD_MANIFEST_SHA256 = '__DEV__';";
        try {
            const hidden = [
                `/* ${decl} */`,
                `// ${decl}`,
                `var s = "${decl}";`,
            ];
            for (const [i, source] of hidden.entries()) {
                fs.writeFileSync(swPath, source);
                await assert.rejects(() => stage(`h${i}`), /Expected exactly 1/, source);
            }
            for (const [i, extra] of ['var BUILD_MANIFEST_VERSION;', 'var a, BUILD_MANIFEST_VERSION;'].entries()) {
                fs.writeFileSync(swPath, `${decl}\n${shaDecl}\n${extra}\n`);
                await assert.rejects(() => stage(`d${i}`), /Expected exactly 1/, extra);
            }
            fs.writeFileSync(swPath, `// ${decl}\nvar re = /['/*]/;\n${decl}\n${shaDecl}\n`);
            await stage('ok', { buildId: 'v1' });
            const manifestSha = sha256Hex(fs.readFileSync(path.join(tmp, 'ok', 'build-manifest.json')));
            assert.equal(
                fs.readFileSync(path.join(tmp, 'ok', 'sw.js'), 'utf8'),
                `// ${decl}\nvar re = /['/*]/;\nvar BUILD_MANIFEST_VERSION = 'v1';\nvar BUILD_MANIFEST_SHA256 = '${manifestSha}';\n`
            );
        } finally {
            cleanup();
        }
    });

    test('L-R2-2: automatic build id covers the baseset and source commit', async () => {
        const { tmp, stage, cleanup } = fixture();
        try {
            const tar = path.join(tmp, 'gfx.tar');
            fs.writeFileSync(tar, 'synthetic');
            const ids = [
                await stage('a'),
                await stage('b', { opengfx: tar, allowCustomOpengfx: true }),
                // Same artifacts under another commit: only reachable as a development build.
                await stage('c', { sourceCommit: 'c'.repeat(40), allowDirty: true }),
            ].map((r) => r.manifest.build_id);
            assert.equal(new Set(ids).size, 3);
        } finally {
            cleanup();
        }
    });

    test('M-R2-9: immutable source is recorded and stamped into hashed notices', async () => {
        const { tmp, stage, cleanup } = fixture();
        try {
            const url = `https://github.com/haikalthrq/OpenTTD-Overhaul/archive/${COMMIT}.tar.gz`;
            const res = await stage('out');
            assert.deepEqual(res.manifest.corresponding_source, { commit: COMMIT, url, license: 'GPL-2.0-only' });
            const notices = fs.readFileSync(path.join(tmp, 'out', 'THIRD_PARTY_NOTICES.txt'));
            assert.ok(notices.includes(url));
            assert.ok(notices.includes(COMMIT));
            assert.ok(!notices.includes('__CORRESPONDING_SOURCE_'));
            const entry = res.manifest.core_assets.find((a) => a.path === 'THIRD_PARTY_NOTICES.txt');
            assert.equal(entry.sha256, sha256Hex(notices));
            assert.equal(entry.size_bytes, notices.byteLength);

            const moving = [
                'https://github.com/haikalthrq/OpenTTD-Overhaul',
                'https://github.com/haikalthrq/OpenTTD-Overhaul/tree/main',
                'https://github.com/haikalthrq/OpenTTD-Overhaul/archive/refs/heads/main.tar.gz',
                'https://github.com/haikalthrq/OpenTTD-Overhaul/archive/main.tar.gz',
                `http://example.com/${COMMIT}.tar.gz`,
                `https://example.com/${'d'.repeat(40)}.tar.gz`,
            ];
            for (const [i, sourceUrl] of moving.entries()) {
                await assert.rejects(() => stage(`m${i}`, { sourceUrl }), /source-url/, sourceUrl);
            }
            await assert.rejects(
                () => stage('nogit', { sourceCommit: null, repoRoot: tmp }),
                /corresponding source/
            );
        } finally {
            cleanup();
        }
    });

    test('M-R2-8: preview workflow derives a SHA-bound build id and source link', () => {
        const workflow = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/preview-build.yml'), 'utf8');
        assert.match(workflow, /SHORT_SHA="\$\(git rev-parse --short=12 HEAD\)"/);
        assert.match(workflow, /--build-id "pr-\$\{\{ github\.event\.pull_request\.number \}\}-\$\{SHORT_SHA\}"/);
        assert.match(workflow, /--source-commit "\$\{\{ github\.event\.pull_request\.head\.sha \}\}"/);
        assert.match(workflow, /--source-url "https:\/\/github\.com\/\$\{\{ github\.repository \}\}\/archive\/\$\{\{ github\.event\.pull_request\.head\.sha \}\}\.tar\.gz"/);
    });
});

describe('Round 4 service worker regression gates', () => {
    const ORIGIN = 'https://game.example.com/';
    const serve = (state) => async (url) => {
        if (state.offline) throw new Error('offline');
        const factory = state.map.get(String(url));
        return factory ? factory() : makeMockResponse('404', { status: 404 });
    };

    async function installed(options = {}) {
        const bundle = makeCanonicalBundle({ scope: ORIGIN, buildId: 'b1' });
        const state = { map: bundle.map, offline: false };
        const sw = loadServiceWorker({
            source: makeStampedSw('b1'),
            scope: ORIGIN,
            fetchImpl: serve(state),
            ...options,
        });
        await sw.dispatchLifecycle('install');
        assert.equal((await sw.sendMessage({ type: 'WARM_CACHE' })).ok, true);
        const names = (prefix) => Array.from(sw.cacheEnv.store.keys()).filter((k) => k.startsWith(prefix));
        return { sw, state, bundle, engine: names('openttd-engine-')[0], baseset: names('openttd-baseset-')[0] };
    }

    const get = (sw, rel) => sw.dispatchFetch(makeMockRequest(ORIGIN + rel));
    const MANAGED = ['build-manifest.json', 'openttd.html', 'openttd.js', 'openttd.wasm', 'baseset/opengfx-7.1.tar'];

    test('H-R3-1: a tampered cached manifest cannot vouch for tampered assets', async () => {
        const { sw, state, bundle, engine } = await installed();
        const evil = '// evil';
        const forged = structuredClone(bundle.manifest);
        const entry = forged.core_assets.find((a) => a.path === 'openttd.js');
        entry.size_bytes = evil.length;
        entry.sha256 = sha256Hex(evil);
        const cache = sw.cacheEnv.store.get(engine);
        cache.set(ORIGIN + 'build-manifest.json', makeMockResponse(JSON.stringify(forged), { headers: { 'content-type': 'application/json' } }));
        cache.set(ORIGIN + 'openttd.js', makeMockResponse(evil, { headers: { 'content-type': 'application/javascript' } }));

        assert.equal((await sw.sendMessage({ type: 'GET_OFFLINE_STATUS' })).engineReady, false);
        assert.equal(await (await get(sw, 'openttd.js')).response.text(), '// openttd js');
        assert.equal(await (await get(sw, 'build-manifest.json')).response.text(), JSON.stringify(bundle.manifest));
        state.offline = true;
        for (const rel of MANAGED) {
            assert.equal((await get(sw, rel)).response.status, 503, rel);
        }
    });

    test('H-R3-1: after CLEAR_CACHE nothing unverified is served, online or offline', async () => {
        const { sw, state, bundle } = await installed();
        assert.equal((await sw.sendMessage({ type: 'CLEAR_CACHE' })).ok, true);
        assert.equal(await (await get(sw, 'openttd.js')).response.text(), '// openttd js');

        state.map = new Map(bundle.map);
        state.map.set(ORIGIN + 'build-manifest.json', () => makeMockResponse(JSON.stringify({ ...bundle.manifest, extra: 1 }), {
            headers: { 'content-type': 'application/json' },
            url: ORIGIN + 'build-manifest.json',
        }));
        for (const rel of MANAGED) {
            assert.equal((await get(sw, rel)).response.status, 503, `tampered network: ${rel}`);
        }
        state.offline = true;
        for (const rel of MANAGED) {
            assert.equal((await get(sw, rel)).response.status, 503, `offline: ${rel}`);
        }
        assert.equal(sw.cacheEnv.store.size, 0);
    });

    test('H-R3-1: undeclared baseset paths and query variants never bypass verification', async () => {
        const { sw, state } = await installed();
        const before = sw.fetchCalls.length;
        for (const rel of ['baseset/other.tar', 'baseset/_odd.tar', 'baseset/x%20y.tar']) {
            const out = await get(sw, rel);
            assert.equal(out.responded, true, rel);
            assert.equal(out.response.status, 503, rel);
        }
        assert.equal(sw.fetchCalls.length, before);
        state.offline = true;
        const query = await get(sw, 'openttd.js?v=2');
        assert.equal(query.responded, true);
        assert.equal(await query.response.text(), '// openttd js');
    });

    test('H-R3-1: a stamped worker without a valid digest fails closed', async () => {
        const bundle = makeCanonicalBundle({ scope: ORIGIN, buildId: 'b1' });
        const source = makeStampedSw('b1').replace(/const BUILD_MANIFEST_SHA256 = '[^']*';/, "const BUILD_MANIFEST_SHA256 = '__DEV__';");
        const sw = loadServiceWorker({ source, scope: ORIGIN, fetchImpl: serve({ map: bundle.map }) });
        await assert.rejects(() => sw.dispatchLifecycle('install'), /BUILD_MANIFEST_SHA256/);
        assert.equal((await get(sw, 'openttd.js')).response.status, 503);
    });

    test('M-R3-2: CLEAR_CACHE replies only after every deletion has settled', async () => {
        const order = [];
        let release;
        const slow = new Promise((resolve) => { release = resolve; });
        let mode = null;
        const { sw, engine, baseset } = await installed({
            onDelete: async (name) => {
                if (!mode) return undefined;
                if (name === mode.failing) throw new Error('delete boom');
                await slow;
                order.push('slow-done');
                return mode.falsy ? false : undefined;
            },
        });
        mode = { failing: engine };
        const pending = sw.sendMessage({ type: 'CLEAR_CACHE' }).then((res) => { order.push('reply'); return res; });
        await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(order, []);
        release();
        const res = await pending;
        assert.deepEqual(order, ['slow-done', 'reply']);
        assert.equal(res.ok, false);
        assert.match(res.error, /delete boom/);
        assert.deepEqual(Array.from(res.deletedCaches), [baseset]);

        mode = { failing: null, falsy: true };
        const falsy = await sw.sendMessage({ type: 'CLEAR_CACHE' });
        assert.equal(falsy.ok, false);
        assert.match(falsy.error, /returned false/);
    });

    test('M-R3-3: without Web Locks, another worker\'s unmarked candidate and basesets survive', async () => {
        const { sw, engine, bundle } = await installed();
        const foreign = `openttd-engine-${bundle.scopeId}-b1-gen-foreign`;
        const foreignBaseset = `openttd-baseset-${bundle.scopeId}-opengfx-7.1-foreign`;
        sw.cacheEnv.store.set(foreign, new Map());
        sw.cacheEnv.store.set(foreignBaseset, new Map());
        const res = await sw.sendMessage({ type: 'WARM_CACHE' });
        assert.equal(res.ok, true);
        await sw.dispatchLifecycle('activate');
        assert.equal(sw.cacheEnv.store.has(foreign), true);
        assert.equal(sw.cacheEnv.store.has(foreignBaseset), true);
        assert.equal(sw.cacheEnv.store.has(engine), false, 'superseded completed generation is removed');
    });

    test('M-R3-4: a marker read error or keys() failure aborts generation allocation', async () => {
        const fail = { marker: false, keys: false };
        const { sw } = await installed({
            onMatch: async ({ key }) => {
                if (fail.marker && key.endsWith('__openttd_engine_complete__')) throw new Error('disk read');
            },
            onKeys: async () => {
                if (fail.keys) throw new Error('keys boom');
            },
        });
        const snapshot = Array.from(sw.cacheEnv.store.keys());
        fail.marker = true;
        const marker = await sw.sendMessage({ type: 'WARM_CACHE' });
        assert.equal(marker.ok, false);
        assert.match(marker.error, /generation.*disk read/);
        fail.marker = false;
        fail.keys = true;
        const keys = await sw.sendMessage({ type: 'WARM_CACHE' });
        assert.equal(keys.ok, false);
        assert.match(keys.error, /keys boom/);
        assert.deepEqual(Array.from(sw.cacheEnv.store.keys()), snapshot);
    });

    test('M-R3-5: format checks reject bad content even when size and digest match', async () => {
        const duplicate = GRF_KEYS.map((key) => `ogfx_${key}.grf`);
        duplicate[5] = duplicate[0];
        const badChecksum = BASESET_BYTES.slice();
        badChecksum[0] ^= 1;
        const html = '<!DOCTYPE html><html>error</html>';
        const cases = [
            ['manifest.webmanifest', html, /invalid JSON/],
            ['manifest.webmanifest', '{"name":"x"}', /web app manifest/],
            ['openttd.html', 'plain text', /invalid HTML/],
            ['openttd.js', `\n  ${html}`, /HTML body/],
            ['THIRD_PARTY_NOTICES.txt', '<html>404</html>', /HTML body/],
            ['baseset/opengfx-7.1.tar', 'x'.repeat(2048), /tar structure/],
            ['baseset/opengfx-7.1.tar', badChecksum, /tar structure/],
            ['baseset/opengfx-7.1.tar', makeBasesetTar({ grfNames: duplicate }), /tar structure/],
            ['baseset/opengfx-7.1.tar', makeBasesetTar({ omit: ['ogfx_extra.grf'] }), /tar structure/],
        ];
        for (const [rel, body, expected] of cases) {
            const bytes = toBytes(body);
            const type = rel.endsWith('.tar') ? 'application/x-tar' : CANONICAL_CONTENTS[rel].contentType;
            const bundle = makeCanonicalBundle({
                scope: ORIGIN,
                buildId: 'b1',
                manifestMutator: (m) => {
                    const entry = rel.endsWith('.tar') ? m.baseset : m.core_assets.find((a) => a.path === rel);
                    entry.size_bytes = bytes.byteLength;
                    entry.sha256 = sha256Hex(bytes);
                },
                overrideBodies: {
                    [rel]: () => makeMockResponse(bytes, { headers: { 'content-type': type }, url: ORIGIN + rel }),
                },
            });
            const sw = loadServiceWorker({
                source: makeStampedSw('b1', bundle.manifest),
                scope: ORIGIN,
                fetchImpl: serve({ map: bundle.map }),
            });
            const shellAsset = ['manifest.webmanifest', 'openttd.html', 'THIRD_PARTY_NOTICES.txt'].includes(rel);
            if (shellAsset) {
                await assert.rejects(() => sw.dispatchLifecycle('install'), expected, `${rel} ${expected}`);
            } else {
                await sw.dispatchLifecycle('install');
                const res = await sw.sendMessage({ type: 'WARM_CACHE' });
                assert.equal(res.ok, false, `${rel} should fail WARM_CACHE`);
                assert.match(res.error, expected, `${rel} ${expected}`);
            }
        }
    });

    test('L-R3-1: a cache deleted mid-read is never recreated', async () => {
        let drop = false;
        const { sw, engine, baseset } = await installed({
            onMatch: async ({ cacheName, store }) => {
                if (drop) store.delete(cacheName);
            },
        });
        const openedBefore = sw.cacheEnv.opened.length;
        drop = true;
        await sw.sendMessage({ type: 'GET_OFFLINE_STATUS' });
        await get(sw, 'openttd.js');
        await get(sw, 'baseset/opengfx-7.1.tar');
        assert.equal(sw.cacheEnv.opened.length, openedBefore);
        assert.equal(sw.cacheEnv.store.has(engine), false);
        assert.equal(sw.cacheEnv.store.has(baseset), false);
    });
});

describe('Round 4 staging regression gates', () => {
    const COMMIT = 'e'.repeat(40);

    function fixture() {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ottd-stage-r4-'));
        const buildDir = path.join(tmp, 'build');
        fs.mkdirSync(path.join(buildDir, 'icons'), { recursive: true });
        for (const [rel, info] of Object.entries(CANONICAL_CONTENTS)) {
            fs.writeFileSync(path.join(buildDir, rel), info.bytes);
        }
        fs.copyFileSync(path.join(REPO_ROOT, 'os/emscripten/THIRD_PARTY_NOTICES.txt'), path.join(buildDir, 'THIRD_PARTY_NOTICES.txt'));
        fs.writeFileSync(path.join(buildDir, 'sw.js'), SW_SOURCE);
        writeReleaseEvidence(buildDir, COMMIT);
        const stage = (name, extra = {}) => stageWebBundle({
            buildDir,
            outDir: path.join(tmp, name),
            sourceCommit: COMMIT,
            repoRoot: tmp,
            ...extra,
        });
        return { tmp, buildDir, stage, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
    }

    test('H-R3-1: the staged sw.js pins the manifest digest and installs the staged bundle', async () => {
        const { tmp, stage, cleanup } = fixture();
        try {
            const tar = path.join(tmp, 'gfx.tar');
            fs.writeFileSync(tar, BASESET_BYTES);
            await stage('out', { opengfx: tar, allowCustomOpengfx: true, buildId: 'e2e' });
            const out = path.join(tmp, 'out');
            const stagedSw = fs.readFileSync(path.join(out, 'sw.js'), 'utf8');
            const manifestSha = sha256Hex(fs.readFileSync(path.join(out, 'build-manifest.json')));
            assert.ok(stagedSw.includes(`const BUILD_MANIFEST_SHA256 = '${manifestSha}';`));

            const types = { ...Object.fromEntries(Object.entries(CANONICAL_CONTENTS).map(([k, v]) => [k, v.contentType])), 'build-manifest.json': 'application/json' };
            const sw = loadServiceWorker({
                source: stagedSw,
                scope: 'https://game.example.com/',
                fetchImpl: async (url) => {
                    const rel = String(url).slice('https://game.example.com/'.length);
                    return makeMockResponse(fs.readFileSync(path.join(out, rel)), {
                        headers: { 'content-type': types[rel] || 'application/x-tar' },
                        url: String(url),
                    });
                },
            });
            await sw.dispatchLifecycle('install');
            await sw.sendMessage({ type: 'WARM_CACHE' });
            const status = await sw.sendMessage({ type: 'GET_OFFLINE_STATUS' });
            assert.equal(status.engineReady, true);
            assert.equal(status.basesetReady, true);
        } finally {
            cleanup();
        }
    });

    test('Phase L: staging writes compressed sidecars without changing manifest assets or raw hashes', async () => {
        const { tmp, stage, buildDir, cleanup } = fixture();
        try {
            const raw = Buffer.from('compressible OpenTTD asset '.repeat(400));
            fs.writeFileSync(path.join(buildDir, 'openttd.js'), raw);
            const tar = path.join(tmp, 'gfx.tar');
            fs.writeFileSync(tar, BASESET_BYTES);
            await stage('out', { opengfx: tar, allowCustomOpengfx: true, buildId: 'sidecars' });
            const out = path.join(tmp, 'out');
            assert.ok(fs.statSync(path.join(out, 'openttd.js.br')).size > 0);
            assert.ok(fs.statSync(path.join(out, 'openttd.js.gz')).size > 0);
            const manifest = JSON.parse(fs.readFileSync(path.join(out, 'build-manifest.json'), 'utf8'));
            assert.equal(manifest.core_assets.some((asset) => /\.(br|gz)$/.test(asset.path)), false);
            assert.equal(manifest.core_assets.find((asset) => asset.path === 'openttd.js').sha256, sha256Hex(raw));
        } finally {
            cleanup();
        }
    });

    test('M-R3-7: only source archives naming the exact commit are accepted', async () => {
        const { stage, cleanup } = fixture();
        try {
            const repo = 'https://github.com/haikalthrq/OpenTTD-Overhaul';
            const rejected = [
                `${repo}/archive/refs/tags/v1.tar.gz`,
                `${repo}/archive/refs/tags/${COMMIT}.tar.gz`,
                `${repo}/releases/download/v1/source.tar.gz`,
                `${repo}/releases/download/${COMMIT}/setup.exe`,
                `${repo}/releases/download/${COMMIT}/game.dmg`,
                `${repo}/archive/${COMMIT}.tar.bz2`,
                `${repo}/archive/${COMMIT}.tar.gz#frag`,
                `https://user:pw@example.com/${COMMIT}.tar.gz`,
                `https://example.com/${COMMIT}0.tar.gz`,
                `https://example.com/${COMMIT.toUpperCase()}.tar.gz`,
                `https://example.com/src.tar.gz?c=${COMMIT}`,
            ];
            for (const [i, sourceUrl] of rejected.entries()) {
                await assert.rejects(() => stage(`r${i}`, { sourceUrl }), /source-url/, sourceUrl);
            }
            for (const [i, ext] of ['tar.gz', 'tgz', 'tar.xz', 'zip'].entries()) {
                await stage(`ok${i}`, { sourceUrl: `${repo}/archive/${COMMIT}.${ext}` });
            }
        } finally {
            cleanup();
        }
    });

    test('L-R3-2: both stamps must be single, top-level and never mutated', async () => {
        const { buildDir, stage, cleanup } = fixture();
        const swPath = path.join(buildDir, 'sw.js');
        const v = "var BUILD_MANIFEST_VERSION = '__DEV__';";
        const h = "var BUILD_MANIFEST_SHA256 = '__DEV__';";
        try {
            const sources = [
                v,
                h,
                `function f() { ${v} }\n${h}`,
                `${v}\n{ ${h} }`,
                `${v}\nif (x) ${h}`,
                `${v}\n${h}\n${h}`,
            ];
            for (const name of ['BUILD_MANIFEST_VERSION', 'BUILD_MANIFEST_SHA256']) {
                for (const op of ['=', '+=', '-=', '*=', '/=', '%=', '|=', '&=', '^=', '??=', '||=', '&&=']) {
                    sources.push(`${v}\n${h}\nfunction f() { ${name} ${op} 1; }`);
                }
                sources.push(`${v}\n${h}\n${name}++;`, `${v}\n${h}\n--${name};`);
                sources.push(`${v}\n${h}\n[${name}] = [1];`, `${v}\n${h}\nvar t = \`\${${name} = 1}\`;`);
            }
            for (const [i, source] of sources.entries()) {
                fs.writeFileSync(swPath, source);
                await assert.rejects(() => stage(`s${i}`), /Expected exactly 1/, source);
            }
            fs.writeFileSync(swPath, `${v}\n${h}\nif (BUILD_MANIFEST_VERSION === '{') { var s = "BUILD_MANIFEST_SHA256++ }"; }\n`);
            await stage('ok');
        } finally {
            cleanup();
        }
    });
});

describe('Round 5 service worker regression gates', () => {
    const ORIGIN = 'https://game.example.com/';
    const TAR_REL = 'baseset/opengfx-7.1.tar';
    const serve = (state) => async (url) => {
        if (state.offline) throw new Error('offline');
        const factory = state.map.get(String(url));
        return factory ? factory() : makeMockResponse('404', { status: 404 });
    };

    async function installed(options = {}) {
        const bundle = makeCanonicalBundle({ scope: ORIGIN, buildId: 'b1' });
        const state = { map: bundle.map, offline: false };
        const sw = loadServiceWorker({
            source: makeStampedSw('b1'),
            scope: ORIGIN,
            fetchImpl: serve(state),
            ...options,
        });
        await sw.dispatchLifecycle('install');
        assert.equal((await sw.sendMessage({ type: 'WARM_CACHE' })).ok, true);
        const names = (prefix) => Array.from(sw.cacheEnv.store.keys()).filter((k) => k.startsWith(prefix));
        return { sw, state, bundle, engine: names('openttd-engine-')[0], baseset: names('openttd-baseset-')[0] };
    }

    const get = (sw, rel) => sw.dispatchFetch(makeMockRequest(ORIGIN + rel));
    const ALIASES = ['%6fpenttd.js', 'openttd%2Ewasm', 'build%2Dmanifest.json', 'baseset/opengfx-7.1%2Etar', '%62aseset/opengfx-7.1.tar'];

    /* A bundle whose baseset (and therefore manifest and every digest) is the given bytes. */
    function bundleWith(rel, bytes, contentType) {
        return makeCanonicalBundle({
            scope: ORIGIN,
            buildId: 'b1',
            manifestMutator: (m) => {
                const entry = rel === TAR_REL ? m.baseset : m.core_assets.find((a) => a.path === rel);
                entry.size_bytes = bytes.byteLength;
                entry.sha256 = sha256Hex(bytes);
            },
            overrideBodies: {
                [rel]: () => makeMockResponse(bytes, { headers: { 'content-type': contentType }, url: ORIGIN + rel }),
            },
        });
    }

    function installBundle(bundle) {
        const sw = loadServiceWorker({
            source: makeStampedSw('b1', bundle.manifest),
            scope: ORIGIN,
            fetchImpl: serve({ map: bundle.map }),
        });
        return sw.dispatchLifecycle('install').then(function() {
            return sw.sendMessage({ type: 'WARM_CACHE' }).then(function(status) {
                if (!status.ok) throw new Error(status.error || 'WARM_CACHE failed');
                return status;
            });
        });
    }

    test('M-R4-1: encoded aliases of managed assets are verified, never passed through', async () => {
        const { sw, state } = await installed();
        const before = sw.fetchCalls.length;
        state.offline = true;
        for (const rel of ALIASES) {
            const out = await get(sw, rel);
            assert.equal(out.responded, true, rel);
            assert.equal(out.response.status, 200, rel);
        }
        assert.equal(sw.fetchCalls.length, before);
        for (const rel of ['baseset%2fopengfx-7.1.tar', 'baseset%5Copengfx-7.1.tar', 'openttd.js%00', 'openttd%zz.js', '%ff']) {
            const out = await get(sw, rel);
            assert.equal(out.responded, true, rel);
            assert.equal(out.response.status, 503, rel);
        }
        for (const rel of ['%61pi/rooms', 's%77.js']) {
            assert.equal((await get(sw, rel)).responded, false, rel);
        }
        assert.equal((await sw.sendMessage({ type: 'CLEAR_CACHE' })).ok, true);
        for (const rel of ALIASES) {
            assert.equal((await get(sw, rel)).response.status, 503, rel);
        }

        const dev = loadServiceWorker({ scope: ORIGIN });
        assert.equal((await get(dev, 'baseset%2fopengfx-7.1.tar')).responded, false);
    });

    test('M-R4-2: a waiting worker with the same build_id but another manifest keeps its caches', async () => {
        const { sw, bundle } = await installed();
        const other = makeCanonicalBundle({
            scope: ORIGIN,
            buildId: 'b1',
            manifestMutator: (m) => { m.baseset.sha256 = 'f'.repeat(64); },
        });
        const engine = `openttd-engine-${bundle.scopeId}-b1-gen-waiting`;
        const baseset = `openttd-baseset-${bundle.scopeId}-opengfx-7.1-${'f'.repeat(16)}`;
        sw.cacheEnv.store.set(engine, new Map(Object.entries(
            makeCompleteEngineCacheEntries(ORIGIN, bundle.scopeId, 'b1', other.manifest)
        )));
        sw.cacheEnv.store.set(baseset, new Map());
        sw.self.registration.waiting = {};
        await sw.dispatchLifecycle('activate');
        assert.equal(sw.cacheEnv.store.has(engine), true);
        assert.equal(sw.cacheEnv.store.has(baseset), true);
    });

    test('M-R4-2: a candidate created after the snapshot preserves every baseset', async () => {
        let late = null;
        let env = null;
        env = await installed({
            onDelete: async () => {
                if (late) env.sw.cacheEnv.store.set(late, new Map());
            },
        });
        const { sw, bundle, engine } = env;
        const stale = `openttd-baseset-${bundle.scopeId}-opengfx-7.0-stale`;
        sw.cacheEnv.store.set(stale, new Map());
        late = `openttd-engine-${bundle.scopeId}-b1-gen-late`;
        assert.equal((await sw.sendMessage({ type: 'WARM_CACHE' })).ok, true);
        assert.equal(sw.cacheEnv.store.has(engine), false);
        assert.equal(sw.cacheEnv.store.has(stale), true);
    });

    test('M-R4-3: tar identity is case-insensitive like native OpenTTD', async () => {
        const colliding = ['one.grf', 'ONE.GRF', 'a.grf', 'b.grf', 'c.grf', 'd.grf'];
        const names = GRF_KEYS.map((key) => `ogfx_${key}.grf`);
        const obg = [
            '[metadata]', 'name = OpenGFX', 'shortname = OGFX', 'version = 7.1', 'description = x',
            '[files]', ...GRF_KEYS.map((key, i) => `${key} = ${names[i]}`),
            '[md5s]', ...names.map((n) => `${n} = ${'0'.repeat(32)}`), '',
        ].join('\n');
        const members = [['gfx/opengfx.obg', obg], ...names.map((n) => [`gfx/${n}`, 'grf'])];
        for (const bytes of [
            makeBasesetTar({ grfNames: colliding }),
            makeUstarTar([...members, ['GFX/OGFX_BASE.GRF', 'grf']]),
        ]) {
            await assert.rejects(() => installBundle(bundleWith(TAR_REL, bytes, 'application/x-tar')), /tar structure/);
        }
        const upper = makeUstarTar([members[0], ...names.map((n) => [`GFX/${n.toUpperCase()}`, 'grf'])]);
        await installBundle(bundleWith(TAR_REL, upper, 'application/x-tar'));
    });

    test('L-R4-1: integrity errors are real HTTP 503 responses with the native Response', async () => {
        const sw = loadServiceWorker({ source: makeStampedSw('b1'), scope: ORIGIN, responseImpl: globalThis.Response });
        const { response } = await get(sw, 'openttd.js');
        assert.equal(response.status, 503);
        assert.equal(response.statusText, 'Service Unavailable');
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.equal(await response.text(), 'Integrity verification failed');
    });

    test('L-R4-3: HTML behind leading comments and manifests without schema 1 are rejected', async () => {
        for (const body of [
            '\uFEFF <!-- a --> <!DOCTYPE html><p>error</p>',
            `<!--${'x'.repeat(9000)}-->\n<!-- b -->\n<body>error</body>`,
            '<!----><title>404</title>',
        ]) {
            const bundle = bundleWith('openttd.js', toBytes(body), 'application/javascript');
            await assert.rejects(() => installBundle(bundle), /HTML body/, body.slice(0, 40));
        }
        await installBundle(bundleWith('openttd.js', toBytes('<!-- c -->\nvar a = 1;'), 'application/javascript'));
        for (const schema of [999, '1', undefined]) {
            const bundle = makeCanonicalBundle({ scope: ORIGIN, buildId: 'b1', manifestMutator: (m) => { m.schema = schema; } });
            await assert.rejects(() => installBundle(bundle), /schema/, String(schema));
        }
    });

    const MARKER = ORIGIN + '__openttd_engine_complete__';
    const MANIFEST = ORIGIN + 'build-manifest.json';

    /* Adds another worker's complete generation (and its baseset) plus an unreferenced baseset. */
    function addWaitingWorker(env) {
        const { sw, bundle } = env;
        const other = makeCanonicalBundle({
            scope: ORIGIN,
            buildId: 'b2',
            manifestMutator: (m) => { m.baseset.sha256 = 'f'.repeat(64); },
        });
        const engine = `openttd-engine-${bundle.scopeId}-b2-gen-waiting`;
        const baseset = `openttd-baseset-${bundle.scopeId}-opengfx-7.1-${'f'.repeat(16)}`;
        const stale = `openttd-baseset-${bundle.scopeId}-opengfx-7.0-stale`;
        sw.cacheEnv.store.set(engine, new Map(Object.entries(
            makeCompleteEngineCacheEntries(ORIGIN, bundle.scopeId, 'b2', other.manifest)
        )));
        sw.cacheEnv.store.set(baseset, new Map());
        sw.cacheEnv.store.set(stale, new Map());
        sw.self.registration.waiting = {};
        return { engine, baseset, stale, other };
    }

    test('M-R5-1: a transient marker read error preserves the waiting worker and all basesets', async () => {
        // Reads of the waiting marker during activate: resolve, first pass, ownership, baseset scan.
        for (const failingRead of [2, 3, 4]) {
            const fail = { cacheName: null, reads: 0 };
            const env = await installed({
                onMatch: async ({ cacheName, key }) => {
                    if (cacheName === fail.cacheName && key === MARKER && ++fail.reads === failingRead) {
                        throw new Error('transient');
                    }
                },
            });
            const waiting = addWaitingWorker(env);
            fail.cacheName = waiting.engine;
            await env.sw.dispatchLifecycle('activate');
            assert.ok(fail.reads >= failingRead, `read ${failingRead} never happened`);
            for (const name of [waiting.engine, waiting.baseset, waiting.stale]) {
                assert.equal(env.sw.cacheEnv.store.has(name), true, `${failingRead} ${name}`);
            }
        }
    });

    test('M-R5-1: a deferred cleanup is reported as a warning', async () => {
        const fail = { cacheName: null, reads: 0 };
        const env = await installed({
            onMatch: async ({ cacheName, key }) => {
                if (cacheName === fail.cacheName && key === MARKER && ++fail.reads === 2) throw new Error('transient');
            },
        });
        const waiting = addWaitingWorker(env);
        fail.cacheName = waiting.engine;
        const res = await env.sw.sendMessage({ type: 'WARM_CACHE' });
        assert.equal(res.ok, true);
        assert.match(res.cleanupWarning, /deferred.*transient/);
        assert.equal(env.sw.cacheEnv.store.has(waiting.engine), true);
        assert.equal(env.sw.cacheEnv.store.has(waiting.stale), true);
    });

    test('M-R5-1: a manifest that disagrees with its marker digest preserves every baseset', async () => {
        const env = await installed();
        const waiting = addWaitingWorker(env);
        const altered = { ...waiting.other.manifest, baseset: null };
        env.sw.cacheEnv.store.get(waiting.engine).set(MANIFEST, makeMockResponse(JSON.stringify(altered), {
            headers: { 'content-type': 'application/json' },
            url: MANIFEST,
        }));
        const res = await env.sw.sendMessage({ type: 'WARM_CACHE' });
        assert.equal(res.ok, true);
        assert.match(res.cleanupWarning, /does not match its marker/);
        for (const name of [waiting.engine, waiting.baseset, waiting.stale]) {
            assert.equal(env.sw.cacheEnv.store.has(name), true, name);
        }
    });

    test('M-R5-1: rollback keeps a shared baseset when another manifest is unreadable', async () => {
        let failMarkerWrite = false;
        const env = await installed({
            onPut: async ({ key }) => {
                if (failMarkerWrite && key === MARKER) throw new Error('quota');
            },
        });
        env.sw.cacheEnv.store.delete(env.baseset);
        env.sw.cacheEnv.store.get(env.engine).delete(MANIFEST);
        failMarkerWrite = true;
        const res = await env.sw.sendMessage({ type: 'WARM_CACHE' });
        assert.equal(res.ok, false);
        assert.match(res.error, /quota/);
        assert.equal(env.sw.cacheEnv.store.has(env.baseset), true);
    });

    test('L-R5-1: data after the zero block and more than 4096 headers are rejected', async () => {
        const names = GRF_KEYS.map((key) => `ogfx_${key}.grf`);
        const obg = [
            '[metadata]', 'name = OpenGFX', 'shortname = OGFX', 'version = 7.1', 'description = x',
            '[files]', ...GRF_KEYS.map((key, i) => `${key} = ${names[i]}`),
            '[md5s]', ...names.map((n) => `${n} = ${'0'.repeat(32)}`), '',
        ].join('\n');
        const members = [['gfx/opengfx.obg', obg], ...names.map((n) => [`gfx/${n}`, 'grf'])];
        const fill = (total) => makeUstarTar([
            ...members,
            ...Array.from({ length: total - members.length }, (_, i) => [`f${i}`, '']),
        ]);
        const install = (bytes) => installBundle(bundleWith(TAR_REL, bytes, 'application/x-tar'));
        const hidden = makeUstarTar([...members, ['gfx/hidden', 'x']]);
        // Blank the last header so that a nonzero payload follows an all-zero block.
        hidden.fill(0, hidden.byteLength - 2048, hidden.byteLength - 1536);
        await assert.rejects(() => install(hidden), /tar structure/);
        await assert.rejects(() => install(fill(4097)), /tar structure/);
        await install(fill(4096));
    });

    test('L-R5-6: a storage read failure is reported, unlike an absent cache', async () => {
        const fail = { suffix: null };
        const env = await installed({
            onMatch: async ({ key }) => {
                if (fail.suffix && key.endsWith(fail.suffix)) throw new Error('disk read');
            },
        });
        for (const suffix of ['__openttd_engine_complete__', 'build-manifest.json', 'openttd.js', '.tar']) {
            fail.suffix = suffix;
            const res = await env.sw.sendMessage({ type: 'GET_OFFLINE_STATUS' });
            assert.equal(res.ok, false, suffix);
            assert.equal(res.swActive, true, suffix);
            assert.equal(res.engineReady, false, suffix);
            assert.equal(res.basesetReady, false, suffix);
            assert.match(res.error, /disk read/, suffix);
        }
        fail.suffix = null;
        env.sw.cacheEnv.store.clear();
        const absent = await env.sw.sendMessage({ type: 'GET_OFFLINE_STATUS' });
        assert.equal(absent.ok, true);
        assert.equal(absent.engineReady, false);
    });

    test('M-R6-1: WARM_CACHE without a waiting worker keeps older generations of other builds', async () => {
        for (const [buildId, sameId] of [['b0', false], ['b1', true]]) {
            const { sw, bundle, engine } = await installed();
            const other = makeCanonicalBundle({
                scope: ORIGIN,
                buildId,
                manifestMutator: (m) => { m.baseset.sha256 = 'f'.repeat(64); },
            });
            const older = `openttd-engine-${bundle.scopeId}-${buildId}-gen-older`;
            const baseset = `openttd-baseset-${bundle.scopeId}-opengfx-7.1-${'f'.repeat(16)}`;
            sw.cacheEnv.store.set(older, new Map(Object.entries(
                makeCompleteEngineCacheEntries(ORIGIN, bundle.scopeId, buildId, other.manifest)
            )));
            sw.cacheEnv.store.set(baseset, new Map());
            assert.equal(Boolean(sw.self.registration.waiting || sw.self.registration.installing), false);
            assert.equal((await sw.sendMessage({ type: 'WARM_CACHE' })).ok, true);
            assert.equal(sw.cacheEnv.store.has(older), true, `engine, same id: ${sameId}`);
            assert.equal(sw.cacheEnv.store.has(baseset), true, `baseset, same id: ${sameId}`);
            assert.equal(sw.cacheEnv.store.has(engine), false, 'same-build older generation is still cleaned');
        }
    });

    test('L-R4-6: an exhausted generation counter aborts instead of overflowing', async () => {
        const { sw, engine, bundle } = await installed();
        const markerUrl = ORIGIN + '__openttd_engine_complete__';
        const marker = await sw.cacheEnv.store.get(engine).get(markerUrl).json();
        assert.equal(marker.manifest_sha256, sha256Hex(JSON.stringify(bundle.manifest)));
        marker.generation_id = Number.MAX_SAFE_INTEGER;
        sw.cacheEnv.store.get(engine).set(markerUrl, makeMockResponse(JSON.stringify(marker), {
            headers: { 'content-type': 'application/json' },
        }));
        const snapshot = Array.from(sw.cacheEnv.store.keys());
        const res = await sw.sendMessage({ type: 'WARM_CACHE' });
        assert.equal(res.ok, false);
        assert.match(res.error, /Generation counter exhausted/);
        assert.deepEqual(Array.from(sw.cacheEnv.store.keys()), snapshot);
    });

    test('L-R4-7: GET_OFFLINE_STATUS replies with a structured error when storage rejects', async () => {
        const sw = loadServiceWorker({
            scope: ORIGIN,
            onKeys: async () => { throw new Error('storage gone'); },
        });
        const res = await sw.sendMessage({ type: 'GET_OFFLINE_STATUS' });
        assert.deepEqual(JSON.parse(JSON.stringify(res)), {
            ok: false,
            swActive: true,
            engineReady: false,
            basesetReady: false,
            missingCoreAssets: [],
            error: 'storage gone',
        });
    });
});

describe('Cloud save service worker bypass', () => {
    test('passes cloud save API and revision downloads through without cache reads or writes', async () => {
        let cacheReads = 0;
        let cacheWrites = 0;
        const sw = loadServiceWorker({
            scope: 'https://game.example.com/',
            onMatch: async () => { cacheReads++; },
            onPut: async () => { cacheWrites++; },
            fetchImpl: async (url) => makeMockResponse('network', { url: String(url) }),
        });
        const urls = [
            'https://game.example.com/api/cloud-saves',
            'https://game.example.com/api/cloud-saves/slots/1/revisions/csr_123/download',
        ];
        for (const url of urls) {
            const result = await sw.dispatchFetch(makeMockRequest(url, { headers: { authorization: 'Bearer cloud-token' } }));
            assert.equal(result.responded, false, url);
            assert.equal(result.response, null, url);
        }
        assert.equal(cacheReads, 0);
        assert.equal(cacheWrites, 0);
        assert.equal(sw.cacheEnv.putOrder.length, 0);
        assert.equal(sw.fetchCalls.length, 0);
    });
});

describe('Round 5 staging regression gates', () => {
    const COMMIT = 'a1'.repeat(20);
    const BANNER = '[DEVELOPMENT BUILD — DIRTY WORKING TREE]';

    function fixture() {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ottd-stage-r5-'));
        const buildDir = path.join(tmp, 'build');
        const repoRoot = path.join(tmp, 'repo');
        fs.mkdirSync(path.join(buildDir, 'icons'), { recursive: true });
        fs.mkdirSync(repoRoot);
        for (const [rel, info] of Object.entries(CANONICAL_CONTENTS)) {
            fs.writeFileSync(path.join(buildDir, rel), info.bytes);
        }
        fs.copyFileSync(path.join(REPO_ROOT, 'os/emscripten/THIRD_PARTY_NOTICES.txt'), path.join(buildDir, 'THIRD_PARTY_NOTICES.txt'));
        fs.writeFileSync(path.join(buildDir, 'sw.js'), SW_SOURCE);
        writeReleaseEvidence(buildDir, COMMIT);
        const stage = (name, extra = {}) => stageWebBundle({
            buildDir, outDir: path.join(tmp, name), sourceCommit: COMMIT, repoRoot, ...extra,
        });
        return { tmp, buildDir, repoRoot, stage, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
    }

    test('M-R4-4: the commit token cannot be part of a longer mixed-case hex run', async () => {
        const { stage, cleanup } = fixture();
        try {
            for (const [i, token] of [`${COMMIT}A`, `F${COMMIT}`].entries()) {
                const sourceUrl = `https://example.com/${token}.tar.gz`;
                await assert.rejects(() => stage(`u${i}`, { sourceUrl }), /source-url/, sourceUrl);
                await assert.rejects(() => stage(`x${i}`, { sourceUrl, sourceCommit: null }), /corresponding source/, sourceUrl);
            }
        } finally {
            cleanup();
        }
    });

    test('M-R4-5: a dirty tree fails closed unless --allow-dirty marks the build', async () => {
        const { tmp, buildDir, repoRoot, stage, cleanup } = fixture();
        const notices = (name) => fs.readFileSync(path.join(tmp, name, 'THIRD_PARTY_NOTICES.txt'), 'utf8');
        try {
            execFileSync('git', ['init', '-q'], { cwd: repoRoot });
            const clean = await stage('clean', { allowDirty: true });
            assert.equal('dirty_working_tree' in clean.manifest.corresponding_source, false);
            assert.ok(!notices('clean').includes(BANNER));
            assert.match(notices('clean'), /for this exact build:/);

            fs.writeFileSync(path.join(repoRoot, 'untracked.txt'), 'x');
            await assert.rejects(() => stage('refused'), /uncommitted or untracked/);
            assert.equal(fs.existsSync(path.join(tmp, 'refused')), false);

            const dirty = await stage('dirty', { allowDirty: true });
            assert.equal(dirty.manifest.corresponding_source.dirty_working_tree, true);
            assert.ok(notices('dirty').startsWith(BANNER));
            assert.doesNotMatch(notices('dirty'), /for this exact build:/);
            assert.match(dirty.sourceWarning, /DEVELOPMENT BUILD/);

            // The CLI runs against this checkout; only the flag parsing is asserted on a clean one.
            const cliArgs = [STAGE_CLI_PATH, '--build-dir', buildDir, '--out-dir', path.join(tmp, 'cli'), '--source-commit', COMMIT];
            const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: REPO_ROOT, encoding: 'utf8' });
            if (status.trim()) {
                assert.throws(
                    () => execFileSync(process.execPath, cliArgs, { stdio: 'pipe' }),
                    (err) => err.status === 1 && /--allow-dirty/.test(String(err.stderr))
                );
            }
            execFileSync(process.execPath, [...cliArgs, '--allow-dirty'], { stdio: 'pipe' });
        } finally {
            cleanup();
        }
    });

    test('M-R5-2: release staging requires artifacts compiled from the source commit', async () => {
        const { tmp, buildDir, stage, cleanup } = fixture();
        const wasmPath = path.join(buildDir, 'openttd.wasm');
        const revPath = path.join(buildDir, 'generated/rev.cpp');
        const reset = (commit = COMMIT, options = {}) => {
            fs.writeFileSync(wasmPath, CANONICAL_CONTENTS['openttd.wasm'].bytes);
            writeReleaseEvidence(buildDir, commit, options);
        };
        const refuse = async (name, pattern, extra = {}) => {
            await assert.rejects(() => stage(name, extra), pattern, name);
            assert.equal(fs.existsSync(path.join(tmp, name)), false, name);
        };
        try {
            const ok = await stage('ok');
            assert.equal('dirty_working_tree' in ok.manifest.corresponding_source, false);

            await refuse('conflict', /not source commit/, { sourceCommit: 'b2'.repeat(20) });
            reset('b2'.repeat(20));
            await refuse('stale-dir', /not source commit/);
            reset(COMMIT, { modified: 2 });
            await refuse('modified', /_openttd_revision_modified = 2/);

            reset();
            fs.writeFileSync(wasmPath, CANONICAL_CONTENTS['openttd.wasm'].bytes);
            await refuse('stale-wasm', /stale or modified binary/);

            // A dirty binary's "<revision>-m" must not pass as a prefix match of "<revision>".
            const revision = '20261227-test-g0123456789';
            reset();
            fs.writeFileSync(wasmPath, CANONICAL_CONTENTS['openttd.wasm'].bytes);
            fs.appendFileSync(wasmPath, `\0${revision}-m\0${COMMIT}\0`);
            await refuse('dirty-wasm', /NUL-terminated.*stale or modified binary/);

            reset();
            fs.renameSync(revPath, revPath + '.real');
            await refuse('missing', /cannot read generated\/rev\.cpp/);
            fs.symlinkSync(revPath + '.real', revPath);
            await refuse('symlink', /symlink/);

            const dev = await stage('dev', { allowDirty: true });
            assert.equal(dev.manifest.corresponding_source.dirty_working_tree, true);
            assert.match(dev.sourceWarning, /DEVELOPMENT BUILD.*rev\.cpp/);
            assert.ok(fs.readFileSync(path.join(tmp, 'dev', 'THIRD_PARTY_NOTICES.txt'), 'utf8').startsWith(BANNER));
        } finally {
            cleanup();
        }
    });

    test('L-R4-5: const stamps, wrapped assignments and comma declarators', async () => {
        const { tmp, buildDir, stage, cleanup } = fixture();
        const swPath = path.join(buildDir, 'sw.js');
        const v = "const BUILD_MANIFEST_VERSION = '__DEV__';";
        const h = "const BUILD_MANIFEST_SHA256 = '__DEV__';";
        try {
            assert.ok(SW_SOURCE.includes(v) && SW_SOURCE.includes(h));
            const rejected = [
                `${v}\n${h}\n(BUILD_MANIFEST_VERSION) = '__DEV__';`,
                `${v}\n${h}\n((BUILD_MANIFEST_SHA256)) += 'x';`,
                `${v}\n${h}\n(BUILD_MANIFEST_VERSION)++;`,
                `${v}\n${h}\n++(BUILD_MANIFEST_VERSION);`,
                `${v}\nvar aux = 1, BUILD_MANIFEST_SHA256;`,
                `${v}\nvar aux = Date.now(), BUILD_MANIFEST_SHA256;`,
                `${v}\n${h}\nvar aux = { a: 1 }, BUILD_MANIFEST_VERSION;`,
                `${v}\nconst BUILD_MANIFEST_SHA256 = '__DEV__', aux = 1;`,
                `${v}\nlet BUILD_MANIFEST_SHA256 = '__DEV__';`,
            ];
            for (const [i, source] of rejected.entries()) {
                fs.writeFileSync(swPath, source);
                await assert.rejects(() => stage(`s${i}`), /BUILD_MANIFEST_(VERSION|SHA256)/, source);
            }
            fs.writeFileSync(swPath, `${v}\n${h}\nfoo(a, BUILD_MANIFEST_VERSION); var z = BUILD_MANIFEST_SHA256, y = [1, BUILD_MANIFEST_VERSION];\n`);
            await stage('ok', { buildId: 'v9' });
            assert.match(fs.readFileSync(path.join(tmp, 'ok', 'sw.js'), 'utf8'), /^const BUILD_MANIFEST_VERSION = 'v9';/);
        } finally {
            cleanup();
        }
    });
});

describe('Phase F1 OpenSFX staging and service-worker caching', () => {
    const opensfxPath = 'baseset/opensfx-1.0.3.tar';

    function createCliStageFixture() {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ottd-opensfx-stage-'));
        const buildDir = path.join(tmp, 'build');
        fs.mkdirSync(path.join(buildDir, 'icons'), { recursive: true });
        for (const rel of REQUIRED_CORE_FILES) {
            const content = rel === 'sw.js'
                ? SW_SOURCE
                : rel === 'THIRD_PARTY_NOTICES.txt'
                    ? '\n__CORRESPONDING_SOURCE_COMMIT__\n__CORRESPONDING_SOURCE_URL__\n'
                    : `test build asset: ${rel}\n`;
            fs.writeFileSync(path.join(buildDir, rel), content);
        }
        const opensfxTar = makeUstarTar([['opensfx/sound.dat', 'sound-data']]);
        const opensfxFile = path.join(tmp, 'opensfx-1.0.3.tar');
        fs.writeFileSync(opensfxFile, opensfxTar);
        return { tmp, buildDir, opensfxFile, opensfxTar, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
    }

    test('CLI refuses a custom OpenSFX SHA-256 without --allow-custom-opensfx', () => {
        const { tmp, buildDir, opensfxFile, cleanup } = createCliStageFixture();
        const outDir = path.join(tmp, 'out-rejected');
        try {
            assert.throws(
                () => execFileSync(process.execPath, [
                    STAGE_CLI_PATH,
                    '--build-dir', buildDir,
                    '--out-dir', outDir,
                    '--opensfx', opensfxFile,
                    '--build-id', 'f1-opensfx-reject',
                    '--allow-dirty',
                ], { encoding: 'utf8', stdio: 'pipe' }),
                (err) => err.status === 1 && /OpenSFX 1\.0\.3 SHA-256 mismatch/.test(String(err.stderr))
            );
            assert.equal(fs.existsSync(outDir), false);
        } finally {
            cleanup();
        }
    });

    test('CLI stages OpenSFX as an optional asset outside core_assets when custom SHA is allowed', () => {
        const { tmp, buildDir, opensfxFile, opensfxTar, cleanup } = createCliStageFixture();
        const outDir = path.join(tmp, 'out-staged');
        try {
            const result = JSON.parse(execFileSync(process.execPath, [
                STAGE_CLI_PATH,
                '--build-dir', buildDir,
                '--out-dir', outDir,
                '--opensfx', opensfxFile,
                '--build-id', 'f1-opensfx-custom',
                '--allow-dirty',
                '--allow-custom-opensfx',
            ], { encoding: 'utf8', stdio: 'pipe' }));
            const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'build-manifest.json'), 'utf8'));
            const stagedPath = path.join(outDir, opensfxPath);
            assert.equal(result.ok, true);
            assert.deepEqual(fs.readFileSync(stagedPath), Buffer.from(opensfxTar));
            assert.deepEqual(manifest.optional_assets.opensfx, {
                id: 'opensfx-1.0.3',
                path: opensfxPath,
                sha256: sha256Hex(opensfxTar),
                bytes: opensfxTar.byteLength,
                license: 'CC-BY-SA-3.0 / GPL-2.0-or-later / CDDL-1.1',
                source_url: 'https://www.openttd.org/downloads/opensfx-releases/1.0.3',
            });
            assert.equal(manifest.core_assets.some((asset) => asset.path === opensfxPath), false);
        } finally {
            cleanup();
        }
    });

    test('service worker verifies, caches, and serves OpenSFX offline from WARM_CACHE', async () => {
        const scope = 'https://game.example.com/';
        const opensfxBytes = makeUstarTar([['opensfx/sound.dat', 'sound-data']]);
        const opensfxUrl = scope + opensfxPath;
        const { manifest, map, scopeId } = makeCanonicalBundle({
            scope,
            buildId: 'f1-opensfx-cache',
            manifestMutator: (value) => {
                value.optional_assets = {
                    opensfx: {
                        id: 'opensfx-1.0.3',
                        path: opensfxPath,
                        bytes: opensfxBytes.byteLength,
                        sha256: sha256Hex(opensfxBytes),
                    },
                };
            },
        });
        let online = true;
        let opensfxFetches = 0;
        const sw = loadServiceWorker({
            source: makeStampedSw('f1-opensfx-cache', manifest),
            scope,
            fetchImpl: async (url) => {
                const urlString = String(url);
                if (urlString === opensfxUrl) {
                    opensfxFetches += 1;
                    if (!online) throw new Error('offline');
                    return makeMockResponse(opensfxBytes, {
                        headers: { 'content-type': 'application/x-tar' },
                        url: opensfxUrl,
                    });
                }
                return map.get(urlString)?.() ?? makeMockResponse('missing', { status: 404, url: urlString });
            },
        });

        await sw.dispatchLifecycle('install');
        const first = await sw.dispatchFetch(makeMockRequest(opensfxUrl));
        assert.equal(first.responded, true);
        assert.equal(first.response.status, 200);
        assert.deepEqual(Buffer.from(await first.response.arrayBuffer()), Buffer.from(opensfxBytes));
        assert.equal(manifest.optional_assets.opensfx.sha256, sha256Hex(opensfxBytes));
        const warmCache = sw.cacheEnv.store.get(`openttd-warm-${scopeId}`);
        assert.ok(warmCache?.has(opensfxUrl));

        online = false;
        const offline = await sw.dispatchFetch(makeMockRequest(opensfxUrl));
        assert.equal(offline.response.status, 200);
        assert.deepEqual(Buffer.from(await offline.response.arrayBuffer()), Buffer.from(opensfxBytes));
        assert.equal(opensfxFetches, 1);
    });

    test('returns verified OpenSFX when warm-cache storage is full', async () => {
        const scope = 'https://game.example.com/';
        const opensfxBytes = makeUstarTar([['opensfx/sound.dat', 'sound-data']]);
        const opensfxUrl = scope + opensfxPath;
        const { manifest, map, scopeId } = makeCanonicalBundle({
            scope,
            buildId: 'f1-opensfx-quota',
            manifestMutator: (value) => {
                value.optional_assets = {
                    opensfx: {
                        id: 'opensfx-1.0.3',
                        path: opensfxPath,
                        bytes: opensfxBytes.byteLength,
                        sha256: sha256Hex(opensfxBytes),
                    },
                };
            },
        });
        const warmCacheName = `openttd-warm-${scopeId}`;
        const sw = loadServiceWorker({
            source: makeStampedSw('f1-opensfx-quota', manifest),
            scope,
            onPut: async ({ cacheName, key }) => {
                if (cacheName === warmCacheName && key === opensfxUrl) {
                    const error = new Error('optional cache quota exceeded');
                    error.name = 'QuotaExceededError';
                    throw error;
                }
            },
            fetchImpl: async (url) => {
                const urlString = String(url);
                if (urlString === opensfxUrl) {
                    return makeMockResponse(opensfxBytes, {
                        headers: { 'content-type': 'application/x-tar' },
                        url: opensfxUrl,
                    });
                }
                return map.get(urlString)?.() ?? makeMockResponse('missing', { status: 404, url: urlString });
            },
        });

        await sw.dispatchLifecycle('install');
        const result = await sw.dispatchFetch(makeMockRequest(opensfxUrl));
        assert.equal(result.responded, true);
        assert.equal(result.response.status, 200);
        assert.deepEqual(Buffer.from(await result.response.arrayBuffer()), Buffer.from(opensfxBytes));
        assert.equal(sw.cacheEnv.store.get(warmCacheName)?.has(opensfxUrl), false);
    });

    test('service worker rejects OpenSFX bytes that do not match optional_assets.opensfx.sha256', async () => {
        const scope = 'https://game.example.com/';
        const opensfxBytes = makeUstarTar([['opensfx/sound.dat', 'sound-data']]);
        const tampered = opensfxBytes.slice();
        tampered[512] ^= 1;
        const opensfxUrl = scope + opensfxPath;
        const { manifest, map, scopeId } = makeCanonicalBundle({
            scope,
            buildId: 'f1-opensfx-tampered',
            manifestMutator: (value) => {
                value.optional_assets = {
                    opensfx: {
                        id: 'opensfx-1.0.3',
                        path: opensfxPath,
                        bytes: opensfxBytes.byteLength,
                        sha256: sha256Hex(opensfxBytes),
                    },
                };
            },
        });
        const sw = loadServiceWorker({
            source: makeStampedSw('f1-opensfx-tampered', manifest),
            scope,
            fetchImpl: async (url) => {
                const urlString = String(url);
                if (urlString === opensfxUrl) {
                    return makeMockResponse(tampered, {
                        headers: { 'content-type': 'application/x-tar' },
                        url: opensfxUrl,
                    });
                }
                return map.get(urlString)?.() ?? makeMockResponse('missing', { status: 404, url: urlString });
            },
        });

        assert.notEqual(sha256Hex(tampered), manifest.optional_assets.opensfx.sha256);
        const rejected = await sw.dispatchFetch(makeMockRequest(opensfxUrl));
        assert.equal(rejected.response.status, 503);
        assert.match(await rejected.response.text(), /Integrity verification failed/);
        assert.equal(sw.cacheEnv.store.has(`openttd-warm-${scopeId}`), false);
    });
});

describe('Phase J OpenMSX bundle staging', () => {
    const openmsxPath = 'baseset/openmsx-0.4.2.tar';
    function fixture() {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ottd-openmsx-stage-'));
        const buildDir = path.join(tmp, 'build');
        fs.mkdirSync(path.join(buildDir, 'icons'), { recursive: true });
        for (const rel of REQUIRED_CORE_FILES) {
            const content = rel === 'sw.js' ? SW_SOURCE : rel === 'THIRD_PARTY_NOTICES.txt'
                ? '\n__CORRESPONDING_SOURCE_COMMIT__\n__CORRESPONDING_SOURCE_URL__\n' : `asset ${rel}\n`;
            fs.writeFileSync(path.join(buildDir, rel), content);
        }
        const openmsxTar = makeUstarTar([['openmsx/theme.mid', 'midi-theme']]);
        const openmsxFile = path.join(tmp, 'openmsx.tar');
        fs.writeFileSync(openmsxFile, openmsxTar);
        const tracks = path.join(tmp, 'tracks');
        fs.mkdirSync(tracks);
        const mp3 = Buffer.from('pre-rendered theme');
        fs.writeFileSync(path.join(tracks, 'theme.mp3'), mp3);
        return { tmp, buildDir, openmsxFile, openmsxTar, tracks, mp3, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
    }
    const cli = (f, outDir, extra = []) => execFileSync(process.execPath, [
        STAGE_CLI_PATH, '--build-dir', f.buildDir, '--out-dir', outDir,
        '--allow-dirty', '--build-id', 'j-openmsx', ...extra,
    ], { encoding: 'utf8', stdio: 'pipe' });

    test('stages OpenMSX tracks and coexists with OpenSFX', () => {
        const f = fixture();
        const opensfxTar = makeUstarTar([['opensfx/sound.dat', 'sound-data']]);
        const opensfxFile = path.join(f.tmp, 'opensfx.tar');
        fs.writeFileSync(opensfxFile, opensfxTar);
        const outDir = path.join(f.tmp, 'out');
        try {
            const result = JSON.parse(cli(f, outDir, [
                '--openmsx', f.openmsxFile, '--openmsx-tracks', f.tracks, '--allow-custom-openmsx',
                '--opensfx', opensfxFile, '--allow-custom-opensfx',
            ]));
            const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'build-manifest.json'), 'utf8'));
            const trackPath = 'music/openmsx-0.4.2/theme.mp3';
            assert.deepEqual(fs.readFileSync(path.join(outDir, openmsxPath)), Buffer.from(f.openmsxTar));
            assert.deepEqual(fs.readFileSync(path.join(outDir, trackPath)), Buffer.from(f.mp3));
            assert.deepEqual(manifest.optional_assets.openmsx.tracks, {
                'theme.mid': { path: trackPath, bytes: f.mp3.byteLength, sha256: sha256Hex(f.mp3) },
            });
            assert.equal(manifest.optional_assets.openmsx.id, 'openmsx-0.4.2');
            assert.equal(manifest.optional_assets.opensfx.path, 'baseset/opensfx-1.0.3.tar');
            assert.equal(result.openmsx.id, 'openmsx-0.4.2');
        } finally { f.cleanup(); }
    });

    test('requires OpenMSX tar and tracks together', () => {
        const f = fixture();
        try {
            for (const extra of [['--openmsx', f.openmsxFile], ['--openmsx-tracks', f.tracks]]) {
                assert.throws(() => cli(f, path.join(f.tmp, `out-${extra[0]}`), extra), (err) =>
                    /--openmsx(?:-tracks)? requires --openmsx(?:-tracks)?/.test(String(err.stderr)));
            }
        } finally { f.cleanup(); }
    });

    test('rejects uppercase MP3 filenames', () => {
        const f = fixture();
        try {
            fs.renameSync(path.join(f.tracks, 'theme.mp3'), path.join(f.tracks, 'theme.MP3'));
            assert.throws(() => cli(f, path.join(f.tmp, 'out-uppercase'), [
                '--openmsx', f.openmsxFile, '--openmsx-tracks', f.tracks, '--allow-custom-openmsx',
            ]), (err) => /Invalid OpenMSX track filename: theme\.MP3/.test(String(err.stderr)));
        } finally { f.cleanup(); }
    });

    test('rejects tracks directories missing an OpenMSX MIDI composition', () => {
        const f = fixture();
        try {
            fs.writeFileSync(f.openmsxFile, makeUstarTar([
                ['openmsx/theme.mid', 'midi-theme'],
                ['openmsx/intro.mid', 'midi-intro'],
            ]));
            assert.throws(() => cli(f, path.join(f.tmp, 'out-missing-track'), [
                '--openmsx', f.openmsxFile, '--openmsx-tracks', f.tracks, '--allow-custom-openmsx',
            ]), (err) => /Missing OpenMSX MP3 tracks for MIDI compositions: intro\.mp3/.test(String(err.stderr)));
        } finally { f.cleanup(); }
    });

    test('rejects track symlinks and an unpinned OpenMSX hash', () => {
        const f = fixture();
        try {
            fs.symlinkSync(path.join(f.tracks, 'theme.mp3'), path.join(f.tracks, 'other.mp3'));
            assert.throws(() => cli(f, path.join(f.tmp, 'out-link'), [
                '--openmsx', f.openmsxFile, '--openmsx-tracks', f.tracks, '--allow-custom-openmsx',
            ]), (err) => /symlink/.test(String(err.stderr)));
            fs.unlinkSync(path.join(f.tracks, 'other.mp3'));
            assert.throws(() => cli(f, path.join(f.tmp, 'out-hash'), [
                '--openmsx', f.openmsxFile, '--openmsx-tracks', f.tracks,
            ]), (err) => /OpenMSX 0\.4\.2 SHA-256 mismatch/.test(String(err.stderr)));
        } finally { f.cleanup(); }
    });
});

describe('M3 stamped OpenMSX MP3 cache', () => {
    const scope = 'https://game.example.com/';
    const trackPath = 'music/openmsx-0.4.2/theme.mp3';
    const trackBytes = toBytes('verified title track bytes');
    const openmsxPath = 'baseset/openmsx-0.4.2.tar';
    const openmsxBytes = makeUstarTar([['openmsx/theme.mid', 'theme']]);
    function fixture({ tampered = false } = {}) {
        const bundle = makeCanonicalBundle({
            scope,
            buildId: 'm3-openmsx',
            manifestMutator(manifest) {
                manifest.optional_assets = { openmsx: { id: 'openmsx-0.4.2', bytes: openmsxBytes.byteLength, sha256: sha256Hex(openmsxBytes), tracks: {
                    'theme.mid': { path: trackPath, bytes: trackBytes.byteLength, sha256: sha256Hex(trackBytes) },
                } } };
            },
            overrideBodies: {
                [trackPath]: () => makeMockResponse(tampered ? toBytes('tampered track') : trackBytes, { headers: { 'content-type': 'audio/mpeg' }, url: scope + trackPath }),
                [openmsxPath]: () => makeMockResponse(openmsxBytes, { headers: { 'content-type': 'application/x-tar' }, url: scope + openmsxPath }),
            },
        });
        return { ...bundle, source: makeStampedSw('m3-openmsx', bundle.manifest) };
    }

    test('verifies and caches declared MP3, rejects undeclared and tampered tracks, passes Range through, and clears cache', async () => {
        const f = fixture();
        const sw = loadServiceWorker({ source: f.source, fetchImpl: (url) => f.map.get(String(url))?.() ?? makeMockResponse('missing', { status: 404 }) });
        const url = scope + trackPath;
        const first = await sw.dispatchFetch(makeMockRequest(url));
        assert.equal(first.response.status, 200);
        assert.deepEqual([...toBytes(await first.response.arrayBuffer())], [...trackBytes]);
        const second = await sw.dispatchFetch(makeMockRequest(url));
        assert.equal(second.response.status, 200);
        assert.equal(sw.fetchCalls.filter((call) => call.url === url).length, 1);
        assert.equal(sw.cacheEnv.store.has(`openttd-warm-${f.scopeId}`), true);

        const undeclared = await sw.dispatchFetch(makeMockRequest(scope + 'music/openmsx-0.4.2/unknown.mp3'));
        assert.equal(undeclared.response.status, 503);
        const range = await sw.dispatchFetch(makeMockRequest(url, { headers: { range: 'bytes=0-5' } }));
        assert.equal(range.responded, false);
        assert.equal((await sw.sendMessage({ type: 'CLEAR_CACHE' })).ok, true);
        assert.equal(sw.cacheEnv.store.has(`openttd-warm-${f.scopeId}`), false);

        const bad = fixture({ tampered: true });
        const badSw = loadServiceWorker({ source: bad.source, fetchImpl: (requestUrl) => bad.map.get(String(requestUrl))?.() ?? makeMockResponse('missing', { status: 404 }) });
        const rejected = await badSw.dispatchFetch(makeMockRequest(scope + trackPath));
        assert.equal(rejected.response.status, 503);
        assert.match(await rejected.response.text(), /Integrity verification failed/);
    });

    test('deduplicates concurrent track fetches and does not recreate warm cache after clear', async () => {
        const f = fixture();
        let release;
        const url = scope + trackPath;
        const sw = loadServiceWorker({ source: f.source, fetchImpl: (requestUrl) => String(requestUrl) === url ? new Promise((resolve) => { release = () => resolve(makeMockResponse(trackBytes, { headers: { 'content-type': 'audio/mpeg' }, url: scope + trackPath })); }) : f.map.get(String(requestUrl))?.() ?? makeMockResponse('missing', { status: 404 }) });
        const first = sw.dispatchFetch(makeMockRequest(url));
        const second = sw.dispatchFetch(makeMockRequest(url));
        await new Promise((resolve) => setTimeout(resolve, 0));
        while (!release) await new Promise((r) => setTimeout(r, 5));
        assert.equal(sw.fetchCalls.filter((call) => call.url === url).length, 1);
        const clearing = sw.sendMessage({ type: 'CLEAR_CACHE' });
        release();
        assert.equal((await (await first).response).status, 200);
        assert.equal((await (await second).response).status, 200);
        assert.equal((await clearing).ok, true);
        assert.equal(sw.cacheEnv.store.has(`openttd-warm-${f.scopeId}`), false);
    });

    test('serves verified bytes when cache writes fail and falls back after cache read errors', async () => {
        const f = fixture();
        const url = scope + trackPath;
        let failRead = false;
        const sw = loadServiceWorker({ source: f.source, onPut: async ({ cacheName }) => { if (cacheName.startsWith('openttd-warm-')) { const err = new Error('full'); err.name = 'QuotaExceededError'; throw err; } }, onMatch: async ({ cacheName, request }) => { if (failRead && cacheName.startsWith('openttd-warm-') && String(request) === url) throw new Error('transient read'); }, fetchImpl: (requestUrl) => f.map.get(String(requestUrl))?.() ?? makeMockResponse('missing', { status: 404 }) });
        const first = await sw.dispatchFetch(makeMockRequest(url));
        assert.equal(first.response.status, 200);
        assert.deepEqual([...toBytes(await first.response.arrayBuffer())], [...trackBytes]);
        failRead = true;
        const fallback = await sw.dispatchFetch(makeMockRequest(url));
        assert.equal(fallback.response.status, 200);
        assert.deepEqual([...toBytes(await fallback.response.arrayBuffer())], [...trackBytes]);
    });

    test('rejects and replaces a corrupt warm-cached OpenMSX tar', async () => {
        const f = fixture();
        const url = scope + openmsxPath;
        const warmName = `openttd-warm-${f.scopeId}`;
        const sw = loadServiceWorker({ source: f.source, initialCaches: { [warmName]: { [url]: makeMockResponse(makeUstarTar([['bad', 'corrupt']]), { headers: { 'content-type': 'application/x-tar' }, url }) } }, fetchImpl: (requestUrl) => f.map.get(String(requestUrl))?.() ?? makeMockResponse('missing', { status: 404 }) });
        const result = await sw.dispatchFetch(makeMockRequest(url));
        assert.equal(result.response.status, 200);
        assert.deepEqual([...toBytes(await result.response.arrayBuffer())], [...openmsxBytes]);
        assert.equal(sw.fetchCalls.filter((call) => call.url === url).length, 1);
        const cached = await sw.cacheEnv.store.get(warmName).get(url).arrayBuffer();
        assert.deepEqual([...toBytes(cached)], [...openmsxBytes]);
    });
});
