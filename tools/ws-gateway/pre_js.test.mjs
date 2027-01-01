import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PRE_JS_PATH = path.join(REPO_ROOT, 'os/emscripten/pre.js');
const PRE_JS_SOURCE = fs.readFileSync(PRE_JS_PATH, 'utf8');
const SHELL_HTML_PATH = path.join(REPO_ROOT, 'os/emscripten/shell.html');
const SHELL_HTML_SOURCE = fs.readFileSync(SHELL_HTML_PATH, 'utf8');

function createMockLockManager() {
    const held = new Set();
    return {
        held,
        request(name, opts, cb) {
            if (opts && opts.ifAvailable && held.has(name)) {
                try {
                    return Promise.resolve(cb(null));
                } catch (err) {
                    return Promise.reject(err);
                }
            }
            held.add(name);
            let result;
            try {
                result = cb({ name, mode: (opts && opts.mode) || 'exclusive' });
            } catch (err) {
                held.delete(name);
                return Promise.reject(err);
            }
            return Promise.resolve(result).finally(() => {
                held.delete(name);
            });
        },
    };
}

const GRF_KEYS = ['base', 'logos', 'arctic', 'tropical', 'toyland', 'extra'];
const GRF_NAMES = GRF_KEYS.map((key) => `ogfx_${key}.grf`);

function makeObgBytes(shortname = 'OGX1', name = 'OpenGFX Test') {
    return new TextEncoder().encode([
        '[metadata]', `name = ${name}`, `shortname = ${shortname}`, 'version = 7.1', 'description = test set',
        '[files]', ...GRF_KEYS.map((key, i) => `${key} = ${GRF_NAMES[i]}`),
        '[md5s]', ...GRF_NAMES.map((grf) => `${grf} = ${'0'.repeat(32)}`),
        '',
    ].join('\n'));
}

function makeGraphicsDir(dir, { omit = [], empty = [] } = {}) {
    const files = { [`${dir}/opengfx.obg`]: { bytes: makeObgBytes() } };
    for (const grf of GRF_NAMES) {
        if (omit.includes(grf)) continue;
        files[`${dir}/${grf}`] = { bytes: new Uint8Array(empty.includes(grf) ? 0 : 4).fill(1) };
    }
    return files;
}

function makeGraphicsTarEntries(dir, { omit = [] } = {}) {
    return [
        { name: `${dir}/opengfx.obg`, bytes: makeObgBytes() },
        ...GRF_NAMES.filter((grf) => !omit.includes(grf)).map((grf) => ({ name: `${dir}/${grf}`, bytes: 'grf' })),
    ];
}

function makeUstarTarBytes(entries) {
    const blocks = [];
    for (const entry of entries) {
        const data = entry.bytes instanceof Uint8Array ? entry.bytes : new TextEncoder().encode(entry.bytes);
        const header = new Uint8Array(512);
        const enc = new TextEncoder();
        const nameBytes = enc.encode(entry.name);
        header.set(nameBytes.subarray(0, 100), 0);
        // Octal size at offset 124..135.
        const sizeStr = data.byteLength.toString(8).padStart(11, '0') + '\0';
        header.set(enc.encode(sizeStr), 124);
        header[156] = entry.typeFlag !== undefined ? entry.typeFlag : 48; // '0' regular file
        const magic = entry.magic !== undefined ? entry.magic : 'ustar\0';
        header.set(enc.encode(magic), 257);
        if (entry.prefix) {
            header.set(enc.encode(entry.prefix).subarray(0, 155), 345);
        }
        header.fill(32, 148, 156);
        const checksum = header.reduce((acc, byte) => acc + byte, 0);
        header.set(enc.encode(checksum.toString(8).padStart(6, '0') + '\0 '), 148);
        blocks.push(header);
        const paddedLen = Math.ceil(data.byteLength / 512) * 512;
        if (paddedLen > 0) {
            const payload = new Uint8Array(paddedLen);
            payload.set(data, 0);
            blocks.push(payload);
        }
    }
    // End-of-archive zero blocks.
    blocks.push(new Uint8Array(1024));
    const total = blocks.reduce((acc, b) => acc + b.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const b of blocks) {
        out.set(b, offset);
        offset += b.byteLength;
    }
    return out;
}

function createMockMemFs(initialFiles = {}, initialLinks = new Set()) {
    const dirs = new Set(['/', '/home', '/home/web_user']);
    const files = new Map();
    const links = new Set(initialLinks);

    function ensureParentDirs(p) {
        const parts = p.split('/').filter(Boolean);
        let cur = '';
        for (let i = 0; i < parts.length - 1; i++) {
            cur += '/' + parts[i];
            dirs.add(cur);
        }
    }

    let nextInitialIno = 100;
    for (const [p, entry] of Object.entries(initialFiles)) {
        ensureParentDirs(p);
        const data = typeof entry === 'string'
            ? new TextEncoder().encode(entry)
            : (entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes || entry));
        files.set(p, {
            ino: nextInitialIno++,
            bytes: data,
            mtime: entry && entry.mtime !== undefined ? entry.mtime : new Date('2026-12-27T10:00:00Z'),
        });
    }
    for (const lp of links) {
        ensureParentDirs(lp);
    }

    const MODE_FILE = 0o100644;
    const MODE_DIR = 0o040755;
    const MODE_LINK = 0o120777;
    let nextIno = 1000;
    function inodeOf(entry) {
        if (entry.ino === undefined) entry.ino = nextIno++;
        return entry.ino;
    }

    function enoent(p) {
        const err = new Error('ENOENT: ' + p);
        err.code = 'ENOENT';
        err.errno = 44;
        return err;
    }

    function eexist(p) {
        const err = new Error('EEXIST: ' + p);
        err.code = 'EEXIST';
        err.errno = 20;
        return err;
    }

    function makeStat(p) {
        if (links.has(p)) {
            return { mode: MODE_LINK, size: 0, mtime: new Date('2026-12-27T10:00:00Z') };
        }
        if (files.has(p)) {
            const f = files.get(p);
            return { mode: MODE_FILE, size: f.bytes.byteLength, mtime: f.mtime, ino: inodeOf(f) };
        }
        if (dirs.has(p)) {
            return { mode: MODE_DIR, size: 0, mtime: new Date('2026-12-27T10:00:00Z') };
        }
        throw enoent(p);
    }

    const fds = new Map();
    let nextFd = 10;

    return {
        dirs,
        files,
        links,
        FS: {
            mkdir(p) {
                if (files.has(p)) {
                    throw eexist(p);
                }
                dirs.add(p);
            },
            mount() {},
            stat: makeStat,
            lstat: makeStat,
            isLink: (mode) => (mode & 0o170000) === 0o120000,
            isFile: (mode) => (mode & 0o170000) === 0o100000,
            isDir: (mode) => (mode & 0o170000) === 0o040000,
            readdir(p) {
                if (!dirs.has(p)) throw enoent(p);
                const prefix = p === '/' ? '/' : p + '/';
                const names = new Set();
                for (const d of dirs) {
                    if (d.startsWith(prefix) && d !== p) {
                        const rest = d.slice(prefix.length);
                        names.add(rest.split('/')[0]);
                    }
                }
                for (const f of files.keys()) {
                    if (f.startsWith(prefix)) {
                        const rest = f.slice(prefix.length);
                        names.add(rest.split('/')[0]);
                    }
                }
                for (const l of links) {
                    if (l.startsWith(prefix)) {
                        const rest = l.slice(prefix.length);
                        names.add(rest.split('/')[0]);
                    }
                }
                return ['.', '..', ...names];
            },
            readFile(p, opts) {
                if (!files.has(p)) throw enoent(p);
                const bytes = files.get(p).bytes;
                if (opts && opts.encoding === 'utf8') {
                    return new TextDecoder('utf-8').decode(bytes);
                }
                return bytes.slice();
            },
            writeFile(p, data) {
                ensureParentDirs(p);
                const bytes = data instanceof Uint8Array ? data.slice() : new Uint8Array(data);
                files.set(p, { bytes, mtime: new Date('2026-12-27T10:30:00Z'), ino: files.get(p)?.ino ?? nextIno++ });
            },
            unlink(p) {
                if (!files.has(p)) throw enoent(p);
                files.delete(p);
            },
            open(p, flags = 'r') {
                // Mirror Emscripten FS_modeStringToFlags: string 'wx' is unsupported; numeric flags (O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW) are required.
                if (typeof flags === 'string') {
                    if (flags !== 'r' && flags !== 'r+' && flags !== 'w' && flags !== 'w+' && flags !== 'a' && flags !== 'a+') {
                        throw new Error('Unknown file open mode: ' + flags);
                    }
                    if (!files.has(p)) throw enoent(p);
                    const fd = nextFd++;
                    fds.set(fd, { path: p, writable: false });
                    return fd;
                }
                const isCreat = (flags & 64) !== 0;
                const isExcl = (flags & 128) !== 0;
                if (isCreat && isExcl) {
                    if (files.has(p) || dirs.has(p) || links.has(p)) {
                        throw eexist(p);
                    }
                    ensureParentDirs(p);
                    files.set(p, { bytes: new Uint8Array(0), mtime: new Date('2026-12-27T10:30:00Z'), ino: nextIno++ });
                    const fd = nextFd++;
                    fds.set(fd, { path: p, writable: true });
                    return fd;
                }
                if (!files.has(p)) throw enoent(p);
                const fd = nextFd++;
                fds.set(fd, { path: p, writable: false });
                return fd;
            },
            read(fd, buffer, offset, length, position) {
                const entry = fds.get(fd);
                if (!entry || !files.has(entry.path)) throw new Error('EBADF');
                const src = files.get(entry.path).bytes;
                const start = position || 0;
                const count = Math.max(0, Math.min(length, src.byteLength - start));
                for (let i = 0; i < count; i++) {
                    buffer[offset + i] = src[start + i];
                }
                return count;
            },
            write(fd, buffer, offset, length, position) {
                const entry = fds.get(fd);
                if (!entry || !entry.writable || !files.has(entry.path)) throw new Error('EBADF');
                const existing = files.get(entry.path).bytes;
                const start = position || 0;
                const end = start + length;
                const next = end > existing.byteLength ? new Uint8Array(end) : existing.slice();
                if (end > existing.byteLength) next.set(existing, 0);
                for (let i = 0; i < length; i++) {
                    next[start + i] = buffer[offset + i];
                }
                files.set(entry.path, { bytes: next, mtime: new Date('2026-12-27T10:30:00Z'), ino: files.get(entry.path).ino });
                return length;
            },
            close(fd) {
                fds.delete(fd);
            },
        },
    };
}

function makeFakeSave(magic, payload = 'payload-bytes') {
    const body = new TextEncoder().encode(magic + payload);
    return body;
}

function loadPreJs({
    protocol = 'http:',
    search = '',
    config = undefined,
    buildId = undefined,
    hydrationTimeoutMs = undefined,
    lockTimeoutMs = undefined,
    onSyncFsError = undefined,
    onSyncFsStatus = undefined,
    syncfsImpl = null,
    createPeerImpl = null,
    setTimeoutImpl = null,
    clearTimeoutImpl = null,
    onReload = null,
    onBootstrapFailed = null,
    onBootstrapReload = null,
    navigatorImpl = undefined,
    BroadcastChannelImpl = undefined,
    cryptoImpl = undefined,
    fetchImpl = undefined,
    memFs = null,
    bridgeExports = {},
    documentBaseUri = undefined,
    openttdWebShell = undefined,
} = {}) {
    const logs = { log: [], warn: [], error: [] };
    const addedServers = [];
    const runDeps = new Map();
    const syncfsCalls = [];
    const cwrapCalls = [];
    const windowListeners = new Map();
    const windowListenerOptions = new Map();
    const documentListeners = new Map();
    let documentHidden = false;
    let sandboxAudio = null;
    let audioElCount = 0;
    let musicContext = null;
    let warningFsCount = 0;
    let inFlight = 0;
    let maxInFlight = 0;

    const defaultSyncfs = (populate, cb) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const call = { populate, cb, done: false };
        call.finish = (err) => {
            if (call.done) return;
            call.done = true;
            inFlight -= 1;
            cb(err);
        };
        syncfsCalls.push(call);
        if (syncfsImpl) {
            syncfsImpl(call, syncfsCalls.length - 1);
        }
    };

    const Module = {
        arguments: [],
        preRun: [],
        postRun: [],
        addRunDependency(id) {
            runDeps.set(id, (runDeps.get(id) || 0) + 1);
        },
        removeRunDependency(id) {
            runDeps.set(id, (runDeps.get(id) || 0) - 1);
        },
        cwrap(name, _ret, _args) {
            cwrapCalls.push({ name, resultType: _ret, argTypes: _args });
            if (name === 'em_openttd_add_server') return (serverStr) => addedServers.push(serverStr);
            if (typeof bridgeExports[name] === 'function') return bridgeExports[name];
            throw new Error('Unexpected cwrap: ' + name);
        },
        onWarningFs() {
            warningFsCount += 1;
        },
        onExit() {},
        onAbort() {},
        onBootstrap() {},
        onBootstrapFailed(reason) {
            if (onBootstrapFailed) onBootstrapFailed(reason);
        },
        onBootstrapReload() {
            if (onBootstrapReload) onBootstrapReload();
        },
    };
    Object.keys(bridgeExports).forEach((name) => { Module['_' + name] = bridgeExports[name]; });
    if (onSyncFsError) Module.onSyncFsError = onSyncFsError;
    if (onSyncFsStatus) Module.onSyncFsStatus = onSyncFsStatus;

    const createPeerArgs = [];
    const SOCKFS = {
        websocket_sock_ops: {
            createPeer(sock, addr, port) {
                createPeerArgs.push({
                    url: Module.websocket.url,
                    addr,
                    port,
                    type: sock.type,
                });
                if (createPeerImpl) {
                    return createPeerImpl(sock, addr, port);
                }
                return { ok: true };
            },
        },
    };

    const fsObj = memFs ? { ...memFs.FS, syncfs: defaultSyncfs } : {
        mkdir() {},
        mount() {},
        syncfs: defaultSyncfs,
    };

    const sandbox = {
        Module,
        cwrapCalls,
        FS: fsObj,
        IDBFS: {},
        SOCKFS,
        UTF8ToString: () => '',
        document: {
            ...(documentBaseUri ? { baseURI: documentBaseUri } : {}),
            hidden: false,
            addEventListener(type, fn) { if (!documentListeners.has(type)) documentListeners.set(type, []); documentListeners.get(type).push(fn); },
            removeEventListener() {},
        },
        addEventListener(type, fn) {
            if (!windowListeners.has(type)) windowListeners.set(type, []);
            windowListeners.get(type).push(fn);
            windowListenerOptions.set(type, arguments[2]);
        },
        removeEventListener(type, fn) {
            const arr = windowListeners.get(type);
            if (!arr) return;
            const idx = arr.indexOf(fn);
            if (idx !== -1) arr.splice(idx, 1);
        },
        location: {
            protocol,
            search,
            href: `${protocol}//localhost/openttd.html${search}`,
            reload() {
                if (onReload) onReload();
            },
        },
        console: {
            log: (...args) => logs.log.push(args),
            warn: (...args) => logs.warn.push(args),
            error: (...args) => logs.error.push(args),
        },
        URL,
        URLSearchParams,
        TextEncoder,
        TextDecoder,
        Audio: class {
            constructor() { audioElCount += 1; this.paused = true; this.ended = false; this.src = ''; this.volume = 1; this.currentTime = 0; this.loop = false; this.listeners = new Map(); sandboxAudio = this; }
            addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
            dispatchEvent(event) { for (const fn of this.listeners.get(event.type) || []) fn(event); }
            play() { this.playCalls = (this.playCalls || 0) + 1; this.paused = false; return Promise.reject(new Error('autoplay blocked')); }
            pause() { this.paused = true; }
        },
        AudioContext: class {
            constructor() { this.state = 'suspended'; this.destination = {}; this.sources = []; this.gains = []; musicContext = this; }
            createGain() { const gain = { gain: { value: 1 }, connect() {} }; this.gains.push(gain); return gain; }
            createBufferSource() { const source = { buffer: null, loop: false, onended: null, started: false, connect() {}, disconnect() {}, start() { this.started = true; }, stop() { this.stopped = true; } }; this.sources.push(source); return source; }
            decodeAudioData(_bytes, success) { const decoded = { decoded: true }; if (success) success(decoded); return Promise.resolve(decoded); }
            resume() { this.state = 'running'; return Promise.resolve(); }
            suspend() { this.state = 'suspended'; return Promise.resolve(); }
        },
        MouseEvent: class { constructor(type, opts = {}) { this.type = type; Object.assign(this, opts); } },
        WheelEvent: class { constructor(type, opts = {}) { this.type = type; Object.assign(this, opts); } },
        setTimeout: setTimeoutImpl || setTimeout,
        clearTimeout: clearTimeoutImpl || clearTimeout,
        open() {},
    };
    if (navigatorImpl !== undefined) {
        sandbox.navigator = navigatorImpl;
    } else {
        sandbox.navigator = { locks: createMockLockManager() };
    }
    if (BroadcastChannelImpl !== undefined) sandbox.BroadcastChannel = BroadcastChannelImpl;
    if (cryptoImpl !== undefined) sandbox.crypto = cryptoImpl;
    if (fetchImpl !== undefined) {
        sandbox.fetch = async (url, opts) => {
            const res = await fetchImpl(url, opts);
            if (res && res.url === undefined) res.url = new URL(url, sandbox.document.baseURI || sandbox.location.href).href;
            return res;
        };
    }
    if (lockTimeoutMs !== undefined) sandbox.OPENTTD_LOCK_TIMEOUT_MS = lockTimeoutMs;
    if (buildId !== undefined) sandbox.OPENTTD_BUILD_ID = buildId;
    if (hydrationTimeoutMs !== undefined) sandbox.OPENTTD_HYDRATION_TIMEOUT_MS = hydrationTimeoutMs;
    sandbox.AbortController = AbortController;
    sandbox.window = sandbox;
    if (openttdWebShell !== undefined) sandbox.openttdWebShell = openttdWebShell;
    if (config !== undefined) {
        sandbox.OPENTTD_CONFIG = config;
    }

    const context = vm.createContext(sandbox);
    vm.runInContext(PRE_JS_SOURCE, context, { filename: PRE_JS_PATH });

    function runPreRun() {
        for (const fn of Module.preRun) fn();
    }

    function runPostRun() {
        for (const fn of Module.postRun) fn();
    }

    function dispatchWindowEvent(type, ev = {}) {
        const arr = windowListeners.get(type) || [];
        for (const fn of arr) fn(ev);
    }
    function dispatchDocumentEvent(type, hidden = documentHidden) {
        documentHidden = Boolean(hidden);
        sandbox.document.hidden = documentHidden;
        for (const fn of documentListeners.get(type) || []) fn({ type });
    }

    return {
        window: sandbox,
        Module,
        SOCKFS,
        logs,
        addedServers,
        runDeps,
        syncfsCalls,
        createPeerArgs,
        getWarningFsCount: () => warningFsCount,
        getMaxInFlight: () => maxInFlight,
        getInFlight: () => inFlight,
        runPreRun,
        runPostRun,
        dispatchWindowEvent,
        windowListenerOptions,
        getAudioEl: () => sandboxAudio,
        getAudioElCount: () => audioElCount,
        getMusicContext: () => musicContext,
        dispatchDocumentEvent,
        memFs,
    };
}

describe('os/emscripten/pre.js solo behavior', () => {
    test('preserves solo defaults when no gateway or config is supplied', () => {
        const env = loadPreJs({ protocol: 'http:', search: '' });
        assert.deepEqual(env.Module.arguments, ['-vsdl']);
        assert.equal(
            env.Module.websocket.url('content.openttd.org', 3978, 'tcp'),
            'wss://bananas-server.openttd.org/'
        );
        assert.equal(env.Module.websocket.url('127.0.0.1', 3979, 'tcp'), null);
        assert.equal(env.logs.log.length, 0);

        env.runPreRun();
        env.window.openttd_server_list();
        assert.deepEqual(env.addedServers, []);

        const envHttps = loadPreJs({ protocol: 'https:', search: '' });
        assert.equal(envHttps.Module.websocket.url('127.0.0.1', 3979, 'tcp'), 'wss://');
    });
});

describe('os/emscripten/pre.js gateway routing and config validation', () => {
    test('preserves BaNaNaS routing even when gateway matches same host:port', () => {
        const env = loadPreJs({
            protocol: 'https:',
            search: '?gateway=wss://gw.example.com/ws/test&server=content.openttd.org:3978',
        });
        assert.equal(
            env.Module.websocket.url('content.openttd.org', 3978, 'tcp'),
            'wss://bananas-server.openttd.org/'
        );
    });

    test('routes configured logical server over gateway (default 127.0.0.1:3979 and IPv6)', () => {
        const gw = 'wss://gw.example.com/ws/test';
        const env = loadPreJs({
            protocol: 'https:',
            search: `?gateway=${encodeURIComponent(gw)}&join=1&debug=net=3,desync=1`,
        });
        assert.deepEqual(env.Module.arguments, [
            '-vsdl',
            '-n',
            '127.0.0.1:3979',
            '-d',
            'net=3,desync=1',
        ]);
        assert.equal(env.Module.websocket.url('127.0.0.1', 3979, 'tcp'), gw);
        assert.equal(env.Module.websocket.url('localhost', 3979, 'tcp'), gw);
        assert.equal(env.Module.websocket.url('LOCALHOST', '3979', 'tcp'), gw);
        assert.equal(env.Module.websocket.url('127.0.0.1', 3979, 'udp'), 'wss://');
        assert.equal(env.Module.websocket.url('127.0.0.1', 3980, 'tcp'), 'wss://');
        assert.equal(env.Module.websocket.url('other.example.com', 3979, 'tcp'), 'wss://');
        assert.ok(env.logs.log.length >= 6);
        assert.deepEqual(env.logs.log[0], ['[openttd-ws]', '127.0.0.1', 3979, 'tcp']);

        env.runPreRun();
        env.window.openttd_server_list();
        assert.deepEqual(env.addedServers, ['127.0.0.1:3979']);

        // Verify createPeer polyfill integration and restoration of Module.websocket.url.
        const origUrlFn = env.Module.websocket.url;
        env.SOCKFS.websocket_sock_ops.createPeer({ type: 1 }, '127.0.0.1', 3979);
        env.SOCKFS.websocket_sock_ops.createPeer({ type: 2 }, '127.0.0.1', 3979);
        assert.equal(env.createPeerArgs[0].url, gw);
        assert.equal(env.createPeerArgs[1].url, 'wss://');
        assert.equal(env.Module.websocket.url, origUrlFn);

        // Bracketed IPv6 server matching.
        const envV6 = loadPreJs({
            protocol: 'https:',
            search: `?gateway=${encodeURIComponent(gw)}&server=${encodeURIComponent('[::1]:3979')}&join=true`,
        });
        assert.deepEqual(envV6.Module.arguments, ['-vsdl', '-n', '[::1]:3979']);
        assert.equal(envV6.Module.websocket.url('[::1]', 3979, 'tcp'), gw);
        assert.equal(envV6.Module.websocket.url('::1', 3979, 'tcp'), gw);
        assert.equal(envV6.Module.websocket.url('0:0:0:0:0:0:0:1', 3979, 'tcp'), gw);
        assert.equal(envV6.Module.websocket.url('::2', 3979, 'tcp'), 'wss://');
        envV6.runPreRun();
        envV6.window.openttd_server_list();
        assert.deepEqual(envV6.addedServers, ['[::1]:3979']);
    });

    test('supports window.OPENTTD_CONFIG and query param override', () => {
        const env = loadPreJs({
            protocol: 'http:',
            config: {
                gateway: 'ws://127.0.0.1:18082/ws/test',
                server: 'play.example.com:4000',
                join: 'play.example.com:4000#2',
                debug: 'net=2',
            },
            search: '?server=override.example.com:4001',
        });
        assert.equal(
            env.Module.websocket.url('OVERRIDE.EXAMPLE.COM', 4001, 'tcp'),
            'ws://127.0.0.1:18082/ws/test'
        );
        assert.equal(env.Module.websocket.url('play.example.com', 4000, 'tcp'), null);
        assert.deepEqual(env.Module.arguments, [
            '-vsdl',
            '-n',
            'play.example.com:4000#2',
            '-d',
            'net=2',
        ]);
    });

    test('enforces strict validation on gateway, server, join, and debug', () => {
        const badGateways = [
            'http://127.0.0.1:18082/ws',
            'javascript:alert(1)',
            'wss://user:pass@example.com/ws',
            'wss://example.com/ws with spaces',
            'wss://example.com/ws#frag',
            'wss://example.com/ws#',
            'ws://127.0.0.1:18082/ws#section',
        ];
        for (const bad of badGateways) {
            const env = loadPreJs({ protocol: 'http:', search: `?gateway=${encodeURIComponent(bad)}` });
            assert.equal(env.Module.websocket.url('127.0.0.1', 3979, 'tcp'), null, bad);
            env.runPreRun();
            env.window.openttd_server_list();
            assert.deepEqual(env.addedServers, [], bad);
        }

        // On https:, reject non-loopback ws:// but allow loopback ws://.
        for (const blocked of ['ws://example.com:18082/ws', 'ws://127.0.0.1.evil.com:18082/ws']) {
            const env = loadPreJs({ protocol: 'https:', search: `?gateway=${encodeURIComponent(blocked)}` });
            assert.equal(env.Module.websocket.url('127.0.0.1', 3979, 'tcp'), 'wss://', blocked);
        }
        for (const allowed of [
            'ws://127.0.0.1:18082/ws',
            'ws://localhost:18082/ws',
            'ws://[::1]:18082/ws',
        ]) {
            const env = loadPreJs({ protocol: 'https:', search: `?gateway=${encodeURIComponent(allowed)}` });
            assert.equal(
                env.Module.websocket.url('127.0.0.1', 3979, 'tcp'),
                new URL(allowed).toString(),
                allowed
            );
        }

        // Invalid server disables gateway route & add_server (including non-canonical IPv4 spellings, L-R2-5 / L-R3-5).
        for (const badServer of [
            'bad!!',
            '127.0.0.1:0',
            '127.0.0.1:99999',
            '::1:3979',
            '999.0.0.1:3979',
            '127.0.0.1',
            '127.000.000.001:3979',
            '127.0.0.01:3979',
            '01.2.3.4:3979',
            '00.0.0.1:3979',
            '0x7f.0.0.1:3979',
            '0X7F.0.0.1:3979',
            '0x7f000001:3979',
            '127.0.0.0x1:3979',
            '0x.0.0.1:3979',
            '0177.0.0.1:3979',
            '127.1:3979',
            '127.0.1:3979',
            '2130706433:3979',
            '017700000001:3979',
            '127.0.0.0.1:3979',
        ]) {
            const env = loadPreJs({
                protocol: 'http:',
                search: `?gateway=ws://127.0.0.1:18082/ws&server=${encodeURIComponent(badServer)}&join=1`,
            });
            assert.equal(env.Module.websocket.url('127.0.0.1', 3979, 'tcp'), null, badServer);
            assert.deepEqual(env.Module.arguments, ['-vsdl'], badServer);
            env.runPreRun();
            env.window.openttd_server_list();
            assert.deepEqual(env.addedServers, [], badServer);
        }

        // Canonical IPv4, IPv6, and DNS hostnames remain accepted.
        for (const goodServer of [
            '0.0.0.0:3979',
            '127.0.0.1:3979',
            'play.example.com:4000',
            '0x-node.example.com:3979',
            '123.example.com:3979',
            '[::1]:3979',
        ]) {
            const env = loadPreJs({
                protocol: 'http:',
                search: `?gateway=ws://127.0.0.1:18082/ws&server=${encodeURIComponent(goodServer)}&join=1`,
            });
            assert.deepEqual(env.Module.arguments, ['-vsdl', '-n', goodServer], goodServer);
            assert.equal(env.logs.warn.length, 0, goodServer);
        }

        // Invalid join & debug rejected; join=1 without gateway ignored.
        const badArgs = loadPreJs({
            protocol: 'http:',
            search: `?join=${encodeURIComponent('127.0.0.1:3979;rm')}&debug=${encodeURIComponent('NET=3')}`,
        });
        assert.deepEqual(badArgs.Module.arguments, ['-vsdl']);

        const flagLikeJoin = loadPreJs({
            protocol: 'http:',
            search: `?join=${encodeURIComponent('-f')}&debug=${encodeURIComponent('a'.repeat(65))}`,
        });
        assert.deepEqual(flagLikeJoin.Module.arguments, ['-vsdl']);

        const joinWithoutGateway = loadPreJs({ protocol: 'http:', search: '?join=1' });
        assert.deepEqual(joinWithoutGateway.Module.arguments, ['-vsdl']);
    });

    test('validates debug strictly against canonical JGRPP categories and levels 0..9 (H-R2-1)', () => {
        const rejected = [
            'unknown=1',
            'net=3,unknown=1',
            'net=99',
            'net=10',
            '10',
            'net=',
            '=3',
            'net=3,',
            ',net=3',
            'net=3,,grf=1',
            '3,net=1',
            'random=1',
            'statecsum=1',
            'toString=1',
            'constructor=1',
            'net=3,grf=2,map=1,misc=1,sprite=1,yapf=1,script=1,sl=1,sound=1,a=1',
        ];
        for (const dbg of rejected) {
            const env = loadPreJs({
                protocol: 'http:',
                search: `?debug=${encodeURIComponent(dbg)}`,
            });
            assert.deepEqual(env.Module.arguments, ['-vsdl'], dbg);
            assert.ok(env.logs.warn.length >= 1, `Expected warning for rejected debug=${dbg}`);
        }

        const accepted = [
            '0',
            '3',
            '9',
            'driver=1,grf=2,map=3,misc=4,net=5,sprite=6',
            'oldloader=0,yapf=1,fontcache=2,script=3,sl=4,gamelog=5',
            'desync=6,yapfdesync=7,console=8,linkgraph=9,sound=0,command=1',
        ];
        for (const dbg of accepted) {
            const env = loadPreJs({
                protocol: 'http:',
                search: `?debug=${encodeURIComponent(dbg)}`,
            });
            assert.deepEqual(env.Module.arguments, ['-vsdl', '-d', dbg], dbg);
            assert.equal(env.logs.warn.length, 0, `Unexpected warning for valid debug=${dbg}`);
        }
    });

    test('treats join=false, join=0, and numeric 0 as disabled (L1)', () => {
        for (const search of ['?join=false', '?join=0']) {
            const env = loadPreJs({
                protocol: 'http:',
                search: `?gateway=ws://127.0.0.1:18082/ws&${search.slice(1)}`,
            });
            assert.deepEqual(env.Module.arguments, ['-vsdl'], search);
            assert.equal(env.logs.warn.length, 0, search);
        }
        for (const joinVal of [false, 0, 'false', '0']) {
            const env = loadPreJs({
                protocol: 'http:',
                config: {
                    gateway: 'ws://127.0.0.1:18082/ws',
                    join: joinVal,
                },
            });
            assert.deepEqual(env.Module.arguments, ['-vsdl'], String(joinVal));
            assert.equal(env.logs.warn.length, 0, String(joinVal));
        }
    });

    test('allows bracketed IPv6 literal in join parameter (L2)', () => {
        const env = loadPreJs({
            protocol: 'https:',
            search: `?gateway=${encodeURIComponent('wss://gw.example.com/ws/test')}&join=${encodeURIComponent('[::1]:3979')}`,
        });
        assert.deepEqual(env.Module.arguments, ['-vsdl', '-n', '[::1]:3979']);
        assert.equal(env.logs.warn.length, 0);
    });

    test('restores Module.websocket.url in finally when createPeer_ throws (M1)', () => {
        const gw = 'wss://gw.example.com/ws/test';
        const boom = new SyntaxError('invalid WebSocket URL');
        let shouldThrow = true;
        const env = loadPreJs({
            protocol: 'https:',
            search: `?gateway=${encodeURIComponent(gw)}`,
            createPeerImpl: () => {
                if (shouldThrow) throw boom;
                return { ok: true };
            },
        });
        env.runPreRun();
        const origUrlFn = env.Module.websocket.url;
        assert.equal(typeof origUrlFn, 'function');

        assert.throws(
            () => env.SOCKFS.websocket_sock_ops.createPeer({ type: 1 }, '127.0.0.1', 3979),
            (err) => err === boom
        );
        assert.equal(env.Module.websocket.url, origUrlFn);
        assert.equal(env.createPeerArgs[0].url, gw);

        // Subsequent sockets (e.g. BaNaNaS) still route properly through the restored function.
        shouldThrow = false;
        const result = env.SOCKFS.websocket_sock_ops.createPeer({ type: 1 }, 'content.openttd.org', 3978);
        assert.deepEqual(result, { ok: true });
        assert.equal(env.createPeerArgs[1].url, 'wss://bananas-server.openttd.org/');
        assert.equal(env.Module.websocket.url, origUrlFn);
    });
});

describe('os/emscripten/pre.js self-healing storage', () => {
    test('evicts and reopens cached IDBFS database handles after close and versionchange', async () => {
        for (const eventName of ['onclose', 'onversionchange']) {
            const env = loadPreJs();
            const opened = [];
            env.window.IDBFS.dbs = {};
            env.window.IDBFS.getDB = function(name, callback) {
                if (!this.dbs[name]) {
                    const db = { closeCalls: 0, close() { this.closeCalls++; } };
                    this.dbs[name] = db;
                    opened.push(db);
                }
                callback(null, this.dbs[name]);
            };
            env.runPreRun();
            const get = () => new Promise((resolve, reject) => env.window.IDBFS.getDB('save-db', (err, db) => err ? reject(err) : resolve(db)));
            const first = await get();
            first[eventName]({ type: eventName.slice(2) });
            assert.equal(env.window.IDBFS.dbs['save-db'], undefined, eventName);
            const second = await get();
            assert.notEqual(second, first, eventName);
            assert.equal(opened.length, 2, eventName);
            if (eventName === 'onversionchange') assert.equal(first.closeCalls, 1);
        }
    });

    test('classifies quota and connection errors without confusing their UI reason', () => {
        const env = loadPreJs();
        env.runPreRun();
        assert.equal(env.window.openttdStorage.classifyError(Object.assign(new Error('closed'), { name: 'InvalidStateError' })).kind, 'connection');
        assert.equal(env.window.openttdStorage.classifyError(Object.assign(new Error('full'), { name: 'QuotaExceededError' })).kind, 'quota');
    });

    test('retries a recoverable write failure after evicting cached IDBFS handles', async () => {
        const env = loadPreJs();
        env.runPreRun();
        env.syncfsCalls[0].finish(null);
        env.window.OPENTTD_IDBFS_RETRY_DELAY_MS = 0;
        const db = { closeCalls: 0, close() { this.closeCalls++; } };
        env.window.IDBFS.dbs = { '/x': db };
        const errors = [];
        env.window.openttd_syncfs(err => errors.push(err));
        env.syncfsCalls[1].finish(Object.assign(new Error('The database connection is closing'), { name: 'InvalidStateError' }));
        await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(db.closeCalls, 1);
        assert.equal(env.window.IDBFS.dbs['/x'], undefined);
        assert.equal(env.syncfsCalls.length, 3);
        env.syncfsCalls[2].finish(null);
        assert.deepEqual(errors, [null]);
    });
});

describe('os/emscripten/pre.js FS.syncfs serialization and error protection', () => {
    test('never overwrites IndexedDB after initial FS.syncfs(true) failure', () => {
        const reported = [];
        const loadErr = new Error('IDB quota/corrupt');
        const env = loadPreJs({
            onSyncFsError: (err, phase) => reported.push({ err, phase }),
        });
        env.runPreRun();

        assert.equal(env.syncfsCalls.length, 1);
        assert.equal(env.syncfsCalls[0].populate, true);
        assert.equal(env.runDeps.get('syncfs'), 1);

        // Queue a flush while initial load is in flight.
        const queuedErrs = [];
        env.window.openttd_syncfs((err) => queuedErrs.push(err));
        assert.equal(env.syncfsCalls.length, 1);

        env.syncfsCalls[0].finish(loadErr);

        assert.equal(env.window.openttd_fs_load_failed, true);
        assert.equal(env.runDeps.get('syncfs'), 0);
        assert.equal(reported.length, 1);
        assert.equal(reported[0].phase, 'load');
        assert.equal(reported[0].err, loadErr);
        assert.equal(env.logs.error.length, 1);
        assert.deepEqual(queuedErrs, [loadErr]);
        assert.equal(env.syncfsCalls.length, 1);

        // Subsequent write calls are also skipped.
        let laterErr = null;
        env.window.openttd_syncfs((err) => {
            laterErr = err;
        });
        assert.equal(laterErr, loadErr);
        assert.equal(env.syncfsCalls.length, 1);
    });

    test('serializes concurrent flushes, coalesces overlaps, and surfaces save errors', () => {
        const reported = [];
        const env = loadPreJs({
            onSyncFsError: (err, phase) => reported.push({ err, phase }),
        });
        env.runPreRun();

        // Complete initial read cleanly.
        assert.equal(env.syncfsCalls.length, 1);
        env.syncfsCalls[0].finish(null);
        assert.equal(env.window.openttd_fs_load_failed, false);
        assert.equal(env.runDeps.get('syncfs'), 0);

        const events = [];
        env.window.openttd_syncfs((err) => events.push(['A', err]));
        env.window.openttd_syncfs((err) => events.push(['B', err]));
        env.window.openttd_syncfs((err) => events.push(['C', err]));

        // Only 1 write flush in flight while B and C wait coalesced.
        assert.equal(env.syncfsCalls.length, 2);
        assert.equal(env.syncfsCalls[1].populate, false);
        assert.equal(env.getMaxInFlight(), 1);

        // Fail flush A: warning flag must remain false, error surfaced, B+C coalesced into 1 follow-up flush.
        const saveErr = new Error('disk full');
        env.syncfsCalls[1].finish(saveErr);
        assert.deepEqual(events, [['A', saveErr]]);
        assert.equal(reported.length, 1);
        assert.equal(reported[0].phase, 'save');
        assert.equal(env.window.openttd_syncfs_shown_warning, false);
        assert.equal(env.getWarningFsCount(), 0);
        assert.equal(env.syncfsCalls.length, 3);
        assert.equal(env.getMaxInFlight(), 1);

        // Succeed coalesced flush for B+C: triggers onWarningFs once.
        env.syncfsCalls[2].finish(null);
        assert.deepEqual(events, [
            ['A', saveErr],
            ['B', null],
            ['C', null],
        ]);
        assert.equal(env.window.openttd_syncfs_shown_warning, true);
        assert.equal(env.getWarningFsCount(), 1);

        // Next flush does not trigger onWarningFs a second time.
        env.window.openttd_syncfs((err) => events.push(['D', err]));
        assert.equal(env.syncfsCalls.length, 4);
        env.syncfsCalls[3].finish(null);
        assert.equal(env.getWarningFsCount(), 1);
        assert.equal(env.getInFlight(), 0);
    });

    test('handles synchronous throw from initial FS.syncfs without leaving runDependency stuck', () => {
        const boom = new Error('sync throw');
        const env = loadPreJs({
            syncfsImpl: () => {
                throw boom;
            },
        });
        env.runPreRun();
        assert.equal(env.window.openttd_fs_load_failed, true);
        assert.equal(env.runDeps.get('syncfs'), 0);
        assert.equal(env.logs.error.length, 1);
    });

    test('openttd_bootstrap_reload calls onBootstrapFailed("storage") and does not reload on syncfs error (M2/L-R2-6)', () => {
        for (const phase of ['load', 'save']) {
            const failedReasons = [];
            let reloadHookCount = 0;
            let locationReloadCount = 0;
            const timers = [];
            const env = loadPreJs({
                onBootstrapFailed: (reason) => {
                    failedReasons.push(reason);
                },
                onBootstrapReload: () => {
                    reloadHookCount += 1;
                },
                onReload: () => {
                    locationReloadCount += 1;
                },
                setTimeoutImpl: (fn, ms) => {
                    timers.push({ fn, ms });
                    return timers.length;
                },
            });
            env.runPreRun();

            if (phase === 'load') {
                env.syncfsCalls[0].finish(new Error('load failed'));
                env.window.openttd_bootstrap_reload();
            } else {
                env.syncfsCalls[0].finish(null);
                env.window.openttd_bootstrap_reload();
                assert.equal(env.syncfsCalls.length, 2);
                env.syncfsCalls[1].finish(new Error('save failed'));
            }

            assert.deepEqual(failedReasons, ['storage'], phase);
            assert.equal(reloadHookCount, 0, phase);
            assert.equal(locationReloadCount, 0, phase);
            assert.equal(timers.length, 0, phase);
        }

        // Happy path calls onBootstrapReload and schedules location.reload().
        let okFailed = 0;
        let okReloadHook = 0;
        let okLocationReload = 0;
        const okTimers = [];
        const envOk = loadPreJs({
            onBootstrapFailed: () => {
                okFailed += 1;
            },
            onBootstrapReload: () => {
                okReloadHook += 1;
            },
            onReload: () => {
                okLocationReload += 1;
            },
            setTimeoutImpl: (fn, ms) => {
                okTimers.push({ fn, ms });
                return okTimers.length;
            },
        });
        envOk.runPreRun();
        envOk.syncfsCalls[0].finish(null);
        envOk.window.openttd_bootstrap_reload();
        envOk.syncfsCalls[1].finish(null);
        assert.equal(okFailed, 0);
        assert.equal(okReloadHook, 1);
        assert.equal(okTimers.length, 1);
        assert.equal(okTimers[0].ms, 1000);
        okTimers[0].fn();
        assert.equal(okLocationReload, 1);
    });
});

describe('os/emscripten/shell.html persistent onSyncFsError handler (M3)', () => {
    test('defines persistent #syncfs-error alert and distinguishes load vs save failures', () => {
        assert.match(SHELL_HTML_SOURCE, /<div[^>]*id="syncfs-error"[^>]*role="alert"/);
        const scriptMatch = /<script type='text\/javascript'>([\s\S]*?)<\/script>/.exec(SHELL_HTML_SOURCE);
        assert.ok(scriptMatch, 'Expected inline Module script in shell.html');

        const elements = new Map();
        const getEl = (id) => {
            if (!elements.has(id)) {
                elements.set(id, {
                    id,
                    style: { display: '' },
                    dataset: {},
                    textContent: '',
                    innerHTML: '',
                    className: '',
                    addEventListener() {},
                });
            }
            return elements.get(id);
        };
        const timers = [];
        const sandbox = {
            document: { getElementById: getEl },
            console: { log() {}, error() {} },
            alert() {},
            setTimeout: (fn, ms) => {
                timers.push({ fn, ms });
                return timers.length;
            },
        };
        sandbox.window = sandbox;
        vm.runInContext(scriptMatch[1], vm.createContext(sandbox), { filename: SHELL_HTML_PATH });

        assert.equal(typeof sandbox.Module.onSyncFsError, 'function');
        const errEl = getEl('syncfs-error');

        // Save error shows quota/export guidance and schedules no auto-hide timer.
        sandbox.Module.onSyncFsError(new Error('quota'), 'save');
        assert.equal(errEl.style.display, 'inline-block');
        assert.equal(errEl.dataset.phase, 'save');
        assert.match(errEl.textContent, /persist save/i);
        assert.match(errEl.textContent, /export|storage quota/i);
        assert.equal(timers.length, 0);

        // Load error shows saving-disabled warning and stays sticky over later save errors.
        sandbox.Module.onSyncFsError(new Error('corrupt'), 'load');
        assert.equal(errEl.style.display, 'inline-block');
        assert.equal(errEl.dataset.phase, 'load');
        assert.match(errEl.textContent, /Failed to load browser storage/i);
        assert.match(errEl.textContent, /saving is disabled/i);
        assert.equal(timers.length, 0);

        sandbox.Module.onSyncFsError(new Error('late save'), 'save');
        assert.equal(errEl.dataset.phase, 'load');
        assert.match(errEl.textContent, /saving is disabled/i);
        assert.equal(errEl.style.display, 'inline-block');
        assert.equal(timers.length, 0);

        // Storage bootstrap failure shows storage-specific recovery guidance (L-R2-6).
        const msgEl = getEl('message');
        sandbox.Module.onBootstrapFailed('storage');
        assert.match(msgEl.textContent, /browser storage/i);
        assert.doesNotMatch(msgEl.textContent, /Internet connection/i);

        // Download bootstrap failure retains connectivity guidance.
        sandbox.Module.onBootstrapFailed();
        assert.match(msgEl.textContent, /Internet connection/i);
    });
});

describe('os/emscripten/pre.js cross-tab lock and status lifecycle (Phase C1)', () => {
    function createBroadcastChannelBus() {
        const channels = [];
        class MockBroadcastChannel {
            constructor(name) {
                this.name = name;
                this.onmessage = null;
                this.sent = [];
                channels.push(this);
            }
            postMessage(data) {
                this.sent.push(data);
                for (const ch of channels) {
                    if (ch !== this && ch.name === this.name && typeof ch.onmessage === 'function') {
                        ch.onmessage({ data });
                    }
                }
            }
            close() {}
        }
        return { channels, MockBroadcastChannel };
    }

    test('emits honest onSyncFsStatus transitions and never reports saved on failure', () => {
        const statuses = [];
        const env = loadPreJs({
            onSyncFsStatus: (st) => statuses.push({ ...st }),
        });
        env.runPreRun();

        assert.equal(statuses[0].state, 'loading');
        assert.equal(statuses[0].phase, 'load');
        assert.equal(statuses[0].tabLocked, false);
        assert.equal(statuses[0].loadFailed, false);
        assert.equal(statuses[0].lastSavedAt, null);
        assert.ok('persisted' in statuses[0]);
        assert.ok('usageBytes' in statuses[0]);
        assert.ok('quotaBytes' in statuses[0]);

        env.syncfsCalls[0].finish(null);
        assert.equal(statuses.at(-1).state, 'ready');

        env.window.openttd_syncfs(() => {});
        assert.equal(statuses.at(-1).state, 'saving');
        assert.equal(statuses.at(-1).lastSavedAt, null);

        env.syncfsCalls[1].finish(new Error('quota hit'));
        assert.equal(statuses.at(-1).state, 'error');
        assert.equal(statuses.at(-1).lastSavedAt, null);
        assert.ok(!statuses.some((s) => s.state === 'saved'));

        env.window.openttd_syncfs(() => {});
        assert.equal(statuses.at(-1).state, 'saving');
        env.syncfsCalls[2].finish(null);
        assert.equal(statuses.at(-1).state, 'saved');
        assert.ok(typeof statuses.at(-1).lastSavedAt === 'string');
    });

    test('Web Locks exclusive owner allows writes, keeps lock on beforeunload, and broadcasts release on pagehide/unload', async () => {
        const bus = createBroadcastChannelBus();
        const statuses = [];
        let lockOptions = null;
        let lockName = null;
        let lockPromiseResolved = false;

        const env = loadPreJs({
            BroadcastChannelImpl: bus.MockBroadcastChannel,
            onSyncFsStatus: (st) => statuses.push({ ...st }),
            navigatorImpl: {
                locks: {
                    request(name, opts, cb) {
                        lockName = name;
                        lockOptions = opts;
                        return Promise.resolve().then(() => {
                            const held = cb({ name });
                            return Promise.resolve(held).then(() => {
                                lockPromiseResolved = true;
                            });
                        });
                    },
                },
            },
        });
        env.runPreRun();
        await new Promise((r) => setTimeout(r, 0));
        env.syncfsCalls[0].finish(null);
        await new Promise((r) => setTimeout(r, 10));

        assert.equal(lockName, 'openttd-overhaul-save-writer');
        assert.deepEqual({ ...lockOptions }, { ifAvailable: true });
        assert.equal(env.window.openttd_fs_tab_locked, false);
        assert.equal(statuses.at(-1).state, 'ready');
        assert.equal(lockPromiseResolved, false);

        // Cancelable beforeunload must NOT release the writer lock (H1).
        env.dispatchWindowEvent('beforeunload');
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(lockPromiseResolved, false);
        assert.equal(env.window.openttd_fs_tab_locked, false);
        assert.equal(bus.channels[0].sent.some((m) => m.type === 'lock-released'), false);

        // Writes proceed normally.
        let saveErr = 'unset';
        env.window.openttd_syncfs((err) => { saveErr = err; });
        assert.equal(env.syncfsCalls.length, 2);
        env.syncfsCalls[1].finish(null);
        assert.equal(saveErr, null);

        // Release on pagehide notifies sibling channel, closes write admission synchronously, and releases Web Lock.
        env.dispatchWindowEvent('pagehide');
        assert.equal(env.window.openttd_fs_tab_locked, true);
        let postHideErr = null;
        env.window.openttd_syncfs((err) => { postHideErr = err; });
        assert.match(postHideErr?.message || '', /lock|read-only/i);
        assert.equal(env.syncfsCalls.length, 2);
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(lockPromiseResolved, true);
        assert.ok(bus.channels[0].sent.some((m) => m.type === 'lock-released'));

        // unload also releases writer lock when pagehide did not fire.
        const bus2 = createBroadcastChannelBus();
        let unloadResolved = false;
        const envUnload = loadPreJs({
            BroadcastChannelImpl: bus2.MockBroadcastChannel,
            navigatorImpl: {
                locks: {
                    request(name, _opts, cb) {
                        return Promise.resolve().then(() => Promise.resolve(cb({ name })).then(() => {
                            unloadResolved = true;
                        }));
                    },
                },
            },
        });
        envUnload.runPreRun();
await new Promise((r) => setTimeout(r, 0));
        envUnload.syncfsCalls[0].finish(null);
        await new Promise((r) => setTimeout(r, 10));
        envUnload.dispatchWindowEvent('pagehide');
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(unloadResolved, true);
        assert.equal(envUnload.window.openttd_fs_tab_locked, true);
    });

    test('H1: pagehide during in-flight write closes admission immediately, blocks follow-up flush, and waits to release Web Lock', async () => {
        const bus = createBroadcastChannelBus();
        let lockReleased = false;
        const env = loadPreJs({
            BroadcastChannelImpl: bus.MockBroadcastChannel,
            navigatorImpl: {
                locks: {
                    request(name, _opts, cb) {
                        return Promise.resolve().then(() => Promise.resolve(cb({ name })).then(() => {
                            lockReleased = true;
                        }));
                    },
                },
            },
        });
        env.runPreRun();
        await new Promise((r) => setTimeout(r, 0));
        env.syncfsCalls[0].finish(null);
        await new Promise((r) => setTimeout(r, 10));

        const results = [];
        env.window.openttd_syncfs((err) => results.push(['w1', err]));
        env.window.openttd_syncfs((err) => results.push(['w2', err]));
        assert.equal(env.syncfsCalls.length, 2);

        // pagehide fires while w1 is still in flight and w2 is queued.
        env.dispatchWindowEvent('pagehide');
        assert.equal(env.window.openttd_fs_tab_locked, true);
        assert.equal(lockReleased, false); // Wait for in-flight write before freeing Web Lock!
        assert.equal(results.length, 1);
        assert.equal(results[0][0], 'w2');
        assert.match(results[0][1]?.message || '', /lock|read-only/i);
        assert.equal(bus.channels[0].sent.some((m) => m.type === 'lock-released'), false);

        // New write after pagehide is rejected synchronously.
        let afterErr = null;
        env.window.openttd_syncfs((err) => { afterErr = err; });
        assert.match(afterErr?.message || '', /lock|read-only/i);

        // Finishing w1 must NOT start a follow-up flush and NOW releases the Web Lock + broadcasts lock-released.
        env.syncfsCalls[1].finish(null);
        assert.equal(env.syncfsCalls.length, 2);
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(lockReleased, true);
        assert.ok(bus.channels[0].sent.some((m) => m.type === 'lock-released'));
        assert.equal(env.window.openttd_fs_tab_locked, true);
    });

    test('Web Locks denied puts tab in read-only mode, blocks FS.syncfs(false), and detects owner release', async () => {
        const bus = createBroadcastChannelBus();
        const peer = new bus.MockBroadcastChannel('openttd-overhaul-storage');
        const statuses = [];
        const errors = [];

        const env = loadPreJs({
            BroadcastChannelImpl: bus.MockBroadcastChannel,
            onSyncFsStatus: (st) => statuses.push({ ...st }),
            onSyncFsError: (err, phase) => errors.push({ err, phase }),
            navigatorImpl: {
                locks: {
                    request(_name, _opts, cb) {
                        return Promise.resolve().then(() => cb(null));
                    },
                },
            },
        });
        env.runPreRun();

        // Queue a write while lock acquisition is pending.
        const queuedErrs = [];
        env.window.openttd_syncfs((err) => queuedErrs.push(err));
        await new Promise((r) => setTimeout(r, 0));
        env.syncfsCalls[0].finish(null);
        await new Promise((r) => setTimeout(r, 10));

        assert.equal(env.window.openttd_fs_tab_locked, true);
        assert.equal(env.syncfsCalls.length, 1); // Only initial read, zero writes.
        assert.equal(queuedErrs.length, 1);
        assert.match(queuedErrs[0].message, /read-only|lock/i);
        assert.equal(errors.at(-1).phase, 'lock');
        assert.equal(statuses.at(-1).state, 'locked');
        assert.equal(statuses.at(-1).tabLocked, true);
        assert.equal(statuses.at(-1).lockOwnerReleased, false);

        // Subsequent write attempt is immediately refused.
        let refusedErr = null;
        env.window.openttd_syncfs((err) => { refusedErr = err; });
        assert.equal(env.syncfsCalls.length, 1);
        assert.match(refusedErr.message, /read-only|lock/i);

        // Sibling tab releases lock -> read-only tab surfaces lockOwnerReleased.
        peer.postMessage({ type: 'lock-released', tabId: 'owner-tab' });
        assert.equal(statuses.at(-1).state, 'locked');
        assert.equal(statuses.at(-1).lockOwnerReleased, true);
    });

    test('H2: fails closed into read-only mode when navigator.locks is unavailable, rejects, or throws', async () => {
        const bus = createBroadcastChannelBus();
        const statuses = [];
        const envMissing = loadPreJs({
            BroadcastChannelImpl: bus.MockBroadcastChannel,
            navigatorImpl: {},
            onSyncFsStatus: (st) => statuses.push({ ...st }),
        });
        envMissing.runPreRun();
        envMissing.syncfsCalls[0].finish(null);

        assert.equal(envMissing.window.openttd_fs_tab_locked, true);
        assert.equal(statuses.at(-1).state, 'locked');
        let err = null;
        envMissing.window.openttd_syncfs((e) => { err = e; });
        assert.equal(err?.name, 'Error');
        assert.match(err.message, /unavailable|read-only|lock/i);
        assert.equal(envMissing.syncfsCalls.length, 1);

        // Rejecting navigator.locks.request also fails closed.
        const envReject = loadPreJs({
            BroadcastChannelImpl: bus.MockBroadcastChannel,
            navigatorImpl: {
                locks: {
                    request: () => Promise.reject(new Error('SecurityError')),
                },
            },
        });
        envReject.runPreRun();
await new Promise((r) => setTimeout(r, 0));
        envReject.syncfsCalls[0].finish(null);
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(envReject.window.openttd_fs_tab_locked, true);
        let rejErr = null;
        envReject.window.openttd_syncfs((e) => { rejErr = e; });
        assert.match(rejErr?.message || '', /failed|read-only|lock/i);
        assert.equal(envReject.syncfsCalls.length, 1);

        // Throwing navigator.locks.request also fails closed.
        const envThrow = loadPreJs({
            navigatorImpl: {
                locks: {
                    request: () => { throw new Error('blocked'); },
                },
            },
        });
        envThrow.runPreRun();
        envThrow.syncfsCalls[0].finish(null);
        assert.equal(envThrow.window.openttd_fs_tab_locked, true);
        let throwErr = null;
        envThrow.window.openttd_syncfs((e) => { throwErr = e; });
        assert.match(throwErr?.message || '', /unavailable|read-only|lock/i);
        assert.equal(envThrow.syncfsCalls.length, 1);

        // Two tabs sharing one LockManager enforce strict mutual exclusion.
        const sharedLocks = createMockLockManager();
        const busPair = createBroadcastChannelBus();
        const tab1 = loadPreJs({
            BroadcastChannelImpl: busPair.MockBroadcastChannel,
            navigatorImpl: { locks: sharedLocks },
        });
        const tab2 = loadPreJs({
            BroadcastChannelImpl: busPair.MockBroadcastChannel,
            navigatorImpl: { locks: sharedLocks },
        });
        tab1.runPreRun();
        tab1.syncfsCalls[0].finish(null);
        tab2.runPreRun();
        tab2.syncfsCalls[0].finish(null);
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(tab1.window.openttd_fs_tab_locked, false);
        assert.equal(tab2.window.openttd_fs_tab_locked, true);
        tab1.dispatchWindowEvent('pagehide');
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(tab2.window.openttdStorage.getStatus().lockOwnerReleased, true);
    });

    test('bfcache pageshow restore after lock release keeps tab locked read-only (H1)', async () => {
        const bus = createBroadcastChannelBus();
        const env = loadPreJs({
            BroadcastChannelImpl: bus.MockBroadcastChannel,
            navigatorImpl: {
                locks: {
                    request(_name, _opts, cb) {
                        return Promise.resolve().then(() => new Promise((resolve) => {
                            const held = cb({ name: 'lock' });
                            Promise.resolve(held).then(resolve);
                        }));
                    },
                },
            },
        });
        env.runPreRun();
        await new Promise((r) => setTimeout(r, 0));
        env.syncfsCalls[0].finish(null);
        await new Promise((r) => setTimeout(r, 10));

        env.dispatchWindowEvent('pagehide');
        assert.equal(env.window.openttd_fs_tab_locked, true);
        env.dispatchWindowEvent('pageshow', { persisted: true });
        assert.equal(env.window.openttd_fs_tab_locked, true);
        let writeErr = null;
        env.window.openttd_syncfs((e) => { writeErr = e; });
        assert.equal(writeErr?.name, 'Error');
        assert.match(writeErr.message, /read-only|lock/i);
        assert.equal(env.syncfsCalls.length, 1);
    });

    test('M1: pagehide while lock acquisition is pending settles waiters without deadlock and rejects late grant', async () => {
        const bus = createBroadcastChannelBus();
        let grantLock = null;
        let lockHeldCallbackResolved = false;
        const env = loadPreJs({
            memFs: createMockMemFs(),
            BroadcastChannelImpl: bus.MockBroadcastChannel,
            navigatorImpl: {
                locks: {
                    request(_name, _opts, cb) {
                        return new Promise((resolve) => {
                            grantLock = () => {
                                const held = cb({ name: 'late-lock' });
                                Promise.resolve(held).then(() => {
                                    lockHeldCallbackResolved = true;
                                    resolve();
                                });
                            };
                        });
                    },
                },
            },
        });
        env.runPreRun();
        assert.equal(env.syncfsCalls.length, 0, 'population must wait for the lock probe');

        // Start an import while lock acquisition is still pending.
        const importPromise = env.window.openttdStorage.importSave('pending.sav', makeFakeSave('OTTS', 'payload-ok'));

        // pagehide fires before Web Lock callback resolves.
        env.dispatchWindowEvent('pagehide');
        assert.equal(env.window.openttd_fs_tab_locked, true);
        await new Promise((r) => setTimeout(r, 0));
        env.syncfsCalls[0].finish(null);

        const importRes = await importPromise;
        assert.equal(importRes.ok, false);
        assert.match(importRes.error, /writer lock|read-only/i);

        // Simulate bfcache restoration + late Web Lock grant callback: must release immediately without setting lockHeld.
        env.dispatchWindowEvent('pageshow', { persisted: true });
        assert.ok(grantLock);
        grantLock();
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(lockHeldCallbackResolved, true);
        assert.equal(env.window.openttd_fs_tab_locked, true);
        assert.equal(bus.channels[0].sent.some((m) => m.type === 'lock-released'), false);
        let writeErr = null;
        env.window.openttd_syncfs((e) => { writeErr = e; });
        assert.match(writeErr?.message || '', /read-only|lock/i);
        assert.equal(env.syncfsCalls.length, 1);
    });

    test('M2: initial FS.syncfs(true) failure releases writer ownership immediately and rejects late Web Lock grant', async () => {
        const bus = createBroadcastChannelBus();
        const sharedLocks = createMockLockManager();
        const tab1 = loadPreJs({
            BroadcastChannelImpl: bus.MockBroadcastChannel,
            navigatorImpl: { locks: sharedLocks },
        });
        tab1.runPreRun();
        assert.equal(sharedLocks.held.has('openttd-overhaul-save-writer'), true);

        // Initial load fails -> lock must be released and broadcast lock-released so tab2 can own writes!
        tab1.syncfsCalls[0].finish(new Error('corrupt IDB'));
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(tab1.window.openttd_fs_load_failed, true);
        assert.equal(sharedLocks.held.has('openttd-overhaul-save-writer'), false);
        assert.ok(bus.channels[0].sent.some((m) => m.type === 'lock-released'));

        const tab2 = loadPreJs({
            BroadcastChannelImpl: bus.MockBroadcastChannel,
            navigatorImpl: { locks: sharedLocks },
        });
        tab2.runPreRun();
        tab2.syncfsCalls[0].finish(null);
        assert.equal(tab2.window.openttd_fs_tab_locked, false);
        tab2.window.openttd_syncfs(() => {});
        assert.equal(tab2.syncfsCalls.length, 2);
        tab2.syncfsCalls[1].finish(null);

        // Late Web Lock callback arriving after load_failed releases immediately without retaining lock.
        let grantLate = null;
        let lateResolved = false;
        const tabLate = loadPreJs({
            lockTimeoutMs: 5,
            navigatorImpl: {
                locks: {
                    request(_name, _opts, cb) {
                        return new Promise((resolve) => {
                            grantLate = () => {
                                Promise.resolve(cb({ name: 'late' })).then(() => {
                                    lateResolved = true;
                                    resolve();
                                });
                            };
                        });
                    },
                },
            },
        });
        tabLate.runPreRun();
        await new Promise((r) => setTimeout(r, 20));
        tabLate.syncfsCalls[0].finish(new Error('IDB failed'));
        grantLate();
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(lateResolved, true);
        assert.equal(tabLate.window.openttd_fs_load_failed, true);
    });
});

describe('os/emscripten/pre.js window.openttdStorage API (Phase C1)', () => {
    test('getStatus and requestPersistence reflect buildId, persistence, and quota', async () => {
        const statuses = [];
        const env = loadPreJs({
            buildId: 'jgrpp-0.74.0-wasm-1',
            onSyncFsStatus: (st) => statuses.push({ ...st }),
            navigatorImpl: {
                locks: createMockLockManager(),
                storage: {
                    persisted: async () => false,
                    persist: async () => true,
                    estimate: async () => ({ usage: 4096, quota: 104857600 }),
                },
            },
        });
        env.runPreRun();
        env.syncfsCalls[0].finish(null);
        await new Promise((r) => setTimeout(r, 10));

        const before = env.window.openttdStorage.getStatus();
        assert.equal(before.buildId, 'jgrpp-0.74.0-wasm-1');
        assert.equal(before.persisted, false);
        assert.equal(before.usageBytes, 4096);
        assert.equal(before.quotaBytes, 104857600);

        const after = await env.window.openttdStorage.requestPersistence();
        assert.equal(after.persisted, true);
        assert.equal(statuses.at(-1).persisted, true);
    });

    test('listSaves detects codecs, skips symlinks/non-.sav, and sorts newest-first', () => {
        const memFs = createMockMemFs(
            {
                '/home/web_user/.openttd/save/alpha.sav': { bytes: makeFakeSave('OTTS', 'z'), mtime: new Date('2026-12-20T00:00:00Z') },
                '/home/web_user/.openttd/save/beta.sav': { bytes: makeFakeSave('OTTX', 'x'), mtime: new Date('2026-12-25T00:00:00Z') },
                '/home/web_user/.openttd/save/gamma.sav': { bytes: makeFakeSave('OTTZ', 'zl'), mtime: new Date('2026-12-22T00:00:00Z') },
                '/home/web_user/.openttd/save/delta.sav': { bytes: makeFakeSave('OTTN', 'n'), mtime: new Date('2026-12-21T00:00:00Z') },
                '/home/web_user/.openttd/save/legacy.sav': { bytes: makeFakeSave('OTTD', 'lzo'), mtime: new Date('2026-12-19T00:00:00Z') },
                '/home/web_user/.openttd/save/bad.sav': { bytes: makeFakeSave('NOPE', '?'), mtime: new Date('2026-12-18T00:00:00Z') },
                '/home/web_user/.openttd/save/notes.txt': { bytes: new TextEncoder().encode('hi'), mtime: new Date('2026-12-26T00:00:00Z') },
                '/home/web_user/.openttd/save/autosave/auto0.sav': { bytes: makeFakeSave('OTTS', 'a'), mtime: new Date('2026-12-27T00:00:00Z') },
            },
            new Set(['/home/web_user/.openttd/save/link.sav'])
        );
        const env = loadPreJs({ memFs });
        env.runPreRun();
        env.syncfsCalls[0].finish(null);

        const saves = env.window.openttdStorage.listSaves();
        assert.deepEqual(
            Array.from(saves, (s) => [s.folder, s.name, s.codec, s.magic]),
            [
                ['autosave', 'auto0.sav', 'zstd', 'OTTS'],
                ['save', 'beta.sav', 'lzma', 'OTTX'],
                ['save', 'gamma.sav', 'zlib', 'OTTZ'],
                ['save', 'delta.sav', 'none', 'OTTN'],
                ['save', 'alpha.sav', 'zstd', 'OTTS'],
                ['save', 'legacy.sav', 'lzo', 'OTTD'],
                ['save', 'bad.sav', 'unknown', 'NOPE'],
            ]
        );

        // Missing directories return [].
        const envEmpty = loadPreJs({ memFs: createMockMemFs() });
        envEmpty.runPreRun();
        envEmpty.syncfsCalls[0].finish(null);
        assert.deepEqual(Array.from(envEmpty.window.openttdStorage.listSaves()), []);
    });

    test('exportSave validates path strictly, parses first [newgrf] section, and computes SHA-256', async () => {
        const saveBytes = makeFakeSave('OTTS', 'world-data');
        const cfg = [
            '[misc]',
            'resolution = 1280,720',
            '[newgrf-static]',
            'STATIC|1234|static.grf = 0',
            '[newgrf]',
            '# comment line',
            'AABBCCDD|00112233445566778899AABBCCDDEEFF|trains.grf = 1 2',
            '; another comment',
            '11223344|FFEEDDCCBBAA99887766554433221100|stations.grf =',
            '[newgrf]',
            'DUPLICATE|DEADBEEF|must-ignore.grf = 9',
            '[network]',
            'client_name = test',
        ].join('\n');

        const memFs = createMockMemFs(
            {
                '/home/web_user/.openttd/openttd.cfg': cfg,
                '/home/web_user/.openttd/save/my_world.sav': { bytes: saveBytes },
                '/home/web_user/.openttd/save/autosave/auto1.sav': { bytes: makeFakeSave('OTTX', 'auto') },
            },
            new Set([
                '/home/web_user/.openttd/save/evil_link.sav',
                '/home/web_user/.openttd/save/linkdir',
            ])
        );
        const env = loadPreJs({
            memFs,
            buildId: 'test-build-42',
            cryptoImpl: webcrypto,
        });
        env.runPreRun();
        env.syncfsCalls[0].finish(null);

        const exported = await env.window.openttdStorage.exportSave('/home/web_user/.openttd/save/./my_world.sav');
        assert.equal(exported.filename, 'my_world.sav');
        assert.deepEqual(Array.from(exported.bytes), Array.from(saveBytes));
        assert.equal(exported.metadata.schema, 1);
        assert.equal(exported.metadata.build_id, 'test-build-42');
        assert.equal(exported.metadata.codec, 'zstd');
        assert.equal(exported.metadata.magic, 'OTTS');
        assert.equal(exported.metadata.size_bytes, saveBytes.byteLength);
        assert.match(exported.metadata.sha256, /^[0-9a-f]{64}$/);
        assert.equal(exported.metadata.newgrfs_source, 'openttd.cfg');
        assert.deepEqual(Array.from(exported.metadata.newgrfs), [
            'AABBCCDD|00112233445566778899AABBCCDDEEFF|trains.grf = 1 2',
            '11223344|FFEEDDCCBBAA99887766554433221100|stations.grf =',
        ]);

        const digestBuf = await webcrypto.subtle.digest('SHA-256', saveBytes);
        const expectedHex = Buffer.from(digestBuf).toString('hex');
        assert.equal(exported.metadata.sha256, expectedHex);

        // Autosave export works too.
        const autoExp = await env.window.openttdStorage.exportSave('/home/web_user/.openttd/save/autosave/auto1.sav');
        assert.equal(autoExp.metadata.codec, 'lzma');

        // Without crypto.subtle, sha256 falls back to null.
        const envNoCrypto = loadPreJs({ memFs });
        envNoCrypto.runPreRun();
        envNoCrypto.syncfsCalls[0].finish(null);
        const noCryptoExp = await envNoCrypto.window.openttdStorage.exportSave('/home/web_user/.openttd/save/my_world.sav');
        assert.equal(noCryptoExp.metadata.sha256, null);

        // Traversal, outside save/, non-.sav, symlink escapes are all rejected.
        for (const badPath of [
            '',
            'my_world.sav',
            '/home/web_user/.openttd/openttd.cfg',
            '/home/web_user/.openttd/save/../openttd.cfg',
            '/home/web_user/.openttd/save/sub/../../openttd.cfg',
            '/home/web_user/.openttd/save2/my_world.sav',
            '/home/web_user/.openttd/save/my_world.txt',
            '/home/web_user/.openttd/save/my_world.sav\0.txt',
            '\\home\\web_user\\.openttd\\save\\my_world.sav',
            '/home/web_user/.openttd/save/evil_link.sav',
            '/home/web_user/.openttd/save/linkdir/escape.sav',
        ]) {
            await assert.rejects(() => env.window.openttdStorage.exportSave(badPath), badPath);
        }
    });

    test('importSave enforces invariants, zero-overwrite slots, metadata warnings, and syncfs rollback', async () => {
        const digestInputs = [];
        const spyCrypto = {
            subtle: {
                digest(alg, data) {
                    digestInputs.push(data);
                    return webcrypto.subtle.digest(alg, data);
                },
            },
        };
        const memFs = createMockMemFs({
            '/home/web_user/.openttd/save/City.sav': { bytes: makeFakeSave('OTTS', 'orig-data') },
        });
        let failNextSync = false;
        const env = loadPreJs({
            memFs,
            buildId: 'build-a',
            cryptoImpl: spyCrypto,
            navigatorImpl: {
                locks: createMockLockManager(),
                storage: {
                    estimate: async () => ({ usage: 1000, quota: 20 * 1024 * 1024 }),
                },
            },
            syncfsImpl: (call, idx) => {
                if (idx === 0) return; // Manual finish for initial load.
                if (failNextSync) {
                    failNextSync = false;
                    call.finish(new Error('IDB write failed'));
                } else {
                    call.finish(null);
                }
            },
        });
        env.runPreRun();
        env.syncfsCalls[0].finish(null);

        // Supported codecs: OTTS, OTTX, OTTZ, OTTN.
        for (const [magic, codec] of [['OTTS', 'zstd'], ['OTTX', 'lzma'], ['OTTZ', 'zlib'], ['OTTN', 'none']]) {
            const payload = makeFakeSave(magic, 'ok-bytes');
            const res = await env.window.openttdStorage.importSave(`map_${codec}.sav`, payload);
            assert.equal(res.ok, true, codec);
            assert.equal(res.codec, codec);
        }
        // M4: whole-buffer Uint8Array passed directly to subtle.digest without copying.
        assert.ok(digestInputs.length >= 4);
        assert.equal(Object.prototype.toString.call(digestInputs[0]), '[object Uint8Array]');

        // LZO (OTTD) explicitly rejected with clear message.
        const lzoRes = await env.window.openttdStorage.importSave('old.sav', makeFakeSave('OTTD', 'lzo-data'));
        assert.equal(lzoRes.ok, false);
        assert.match(lzoRes.error, /lzo/i);

        // L3: Rejects 4-byte and 7-byte save stubs (< 8 bytes).
        const stub4 = await env.window.openttdStorage.importSave('stub4.sav', new TextEncoder().encode('OTTS'));
        assert.equal(stub4.ok, false);
        assert.match(stub4.error, /too small|8 bytes/i);
        const stub7 = await env.window.openttdStorage.importSave('stub7.sav', new TextEncoder().encode('OTTS123'));
        assert.equal(stub7.ok, false);
        assert.match(stub7.error, /too small|8 bytes/i);

        // Invalid magic, empty, non-Uint8Array, bad filenames rejected.
        assert.equal((await env.window.openttdStorage.importSave('x.sav', makeFakeSave('XXXX', 'bad-data'))).ok, false);
        assert.equal((await env.window.openttdStorage.importSave('x.sav', new Uint8Array(0))).ok, false);
        assert.equal((await env.window.openttdStorage.importSave('x.sav', [79, 84, 84, 83, 1, 2, 3, 4])).ok, false);
        assert.equal((await env.window.openttdStorage.importSave('..', makeFakeSave('OTTS', 'ok-bytes'))).ok, false);
        assert.equal((await env.window.openttdStorage.importSave('.sav', makeFakeSave('OTTS', 'ok-bytes'))).ok, false);

        // Zero-overwrite slot naming (including case-insensitive collision and path sanitization).
        const s1 = await env.window.openttdStorage.importSave('../../city.sav', makeFakeSave('OTTS', 'v1-bytes'));
        assert.equal(s1.ok, true);
        assert.equal(s1.filename, 'city_imported_1.sav');
        const s2 = await env.window.openttdStorage.importSave('city\u0007.sav', makeFakeSave('OTTS', 'v2-bytes'));
        assert.equal(s2.ok, true);
        assert.equal(s2.filename, 'city_imported_2.sav');
        assert.equal(
            new TextDecoder().decode(memFs.files.get('/home/web_user/.openttd/save/City.sav').bytes),
            'OTTSorig-data'
        );

        // Optional metadata warnings (build_id mismatch, sha256 mismatch, newgrfs listed).
        const metaRes = await env.window.openttdStorage.importSave(
            'meta_test',
            makeFakeSave('OTTX', 'meta-ok!'),
            JSON.stringify({
                schema: 1,
                build_id: 'build-other',
                sha256: '0'.repeat(64),
                newgrfs: ['grf1', 'grf2'],
            })
        );
        assert.equal(metaRes.ok, true);
        assert.equal(metaRes.filename, 'meta_test.sav');
        assert.ok(metaRes.warnings.some((w) => /build_id/i.test(w)));
        assert.ok(metaRes.warnings.some((w) => /sha-256/i.test(w)));
        assert.ok(metaRes.warnings.some((w) => /2 NewGRF/i.test(w)));

        // L3: null-prototype schema object never throws TypeError.
        const nullProtoMeta = { __proto__: null, schema: Object.create(null) };
        const nullProtoRes = await env.window.openttdStorage.importSave('nullproto.sav', makeFakeSave('OTTS', 'np-bytes'), nullProtoMeta);
        assert.equal(nullProtoRes.ok, true);
        assert.ok(nullProtoRes.warnings.some((w) => /\[non-primitive\]/.test(w)));

        // Malformed metadata JSON warns without blocking import.
        const badMeta = await env.window.openttdStorage.importSave('badmeta.sav', makeFakeSave('OTTZ', 'm-bytes!'), '{nope');
        assert.equal(badMeta.ok, true);
        assert.ok(badMeta.warnings.some((w) => /metadata json/i.test(w)));

        // syncfs failure rolls back (unlinks) newly written file and leaves existing saves intact.
        failNextSync = true;
        const rollback = await env.window.openttdStorage.importSave('rollback.sav', makeFakeSave('OTTS', 'rb-bytes'));
        assert.equal(rollback.ok, false);
        assert.match(rollback.error, /IDB write failed/);
        assert.equal(memFs.files.has('/home/web_user/.openttd/save/rollback.sav'), false);
        assert.equal(memFs.files.has('/home/web_user/.openttd/save/City.sav'), true);

        // Insufficient quota rejected cleanly without touching MEMFS (including quota === 0 for L3).
        for (const est of [
            { usage: 900000, quota: 1000000 },
            { usage: 0, quota: 0 },
        ]) {
            const tightEnv = loadPreJs({
                memFs: createMockMemFs(),
                navigatorImpl: {
                    locks: createMockLockManager(),
                    storage: {
                        estimate: async () => est,
                    },
                },
            });
            tightEnv.runPreRun();
            tightEnv.syncfsCalls[0].finish(null);
            const quotaRes = await tightEnv.window.openttdStorage.importSave('big.sav', makeFakeSave('OTTS', 'tiny-ok!'));
            assert.equal(quotaRes.ok, false, JSON.stringify(est));
            assert.match(quotaRes.error, /quota/i, JSON.stringify(est));
        }

        // Refuses when tabLocked or loadFailed.
        env.window.openttd_fs_tab_locked = true;
        const lockedRes = await env.window.openttdStorage.importSave('locked.sav', makeFakeSave('OTTS', 'l-bytes!'));
        assert.equal(lockedRes.ok, false);
        assert.match(lockedRes.error, /lock|read-only/i);
        assert.equal(memFs.files.has('/home/web_user/.openttd/save/locked.sav'), false);

        env.window.openttd_fs_tab_locked = false;
        env.window.openttd_fs_load_failed = true;
        const failedRes = await env.window.openttdStorage.importSave('failed.sav', makeFakeSave('OTTS', 'f-bytes!'));
        assert.equal(failedRes.ok, false);
        assert.match(failedRes.error, /load failed/i);
        assert.equal(memFs.files.has('/home/web_user/.openttd/save/failed.sav'), false);
    });

    test('H3, H4, M3, M4: import gating, symlink rejection, exclusive create, sync rollback ordering, and export size cap', async () => {
        // H3: importSave waits for initial FS.syncfs(true) even when writer lock is already held.
        const memH3 = createMockMemFs();
        const envH3 = loadPreJs({ memFs: memH3 });
        envH3.runPreRun();
        const pendingImport = envH3.window.openttdStorage.importSave('early.sav', makeFakeSave('OTTS', 'early-ok'));
        await new Promise((r) => setImmediate(r));
        assert.equal(memH3.files.size, 0);
        // Existing save discovered during initial syncfs(true) must NOT be overwritten!
        memH3.FS.writeFile('/home/web_user/.openttd/save/early.sav', makeFakeSave('OTTS', 'pre-existing'));
        envH3.syncfsCalls[0].finish(null);
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(envH3.syncfsCalls.length, 2);
        envH3.syncfsCalls[1].finish(null);
        const h3Res = await pendingImport;
        assert.equal(h3Res.ok, true);
        assert.equal(h3Res.filename, 'early_imported_1.sav');
        assert.equal(new TextDecoder().decode(memH3.files.get('/home/web_user/.openttd/save/early.sav').bytes), 'OTTSpre-existing');

        // H4: Rejects symlinked .openttd, save, and autosave directories.
        for (const linkPath of [
            '/home/web_user/.openttd',
            '/home/web_user/.openttd/save',
            '/home/web_user/.openttd/save/autosave',
        ]) {
            const memLink = createMockMemFs({}, new Set([linkPath]));
            const envLink = loadPreJs({ memFs: memLink });
            envLink.runPreRun();
            envLink.syncfsCalls[0].finish(null);
            assert.deepEqual(Array.from(envLink.window.openttdStorage.listSaves()), [], linkPath);
            const impLink = await envLink.window.openttdStorage.importSave('x.sav', makeFakeSave('OTTS', 'safe-ok!'));
            assert.equal(impLink.ok, false, linkPath);
            assert.match(impLink.error, /symlink/i, linkPath);
        }

        // H4: Non-ENOENT readdir error aborts slot allocation immediately instead of treating dir as empty.
        const memErr = createMockMemFs({
            '/home/web_user/.openttd/save/exist.sav': { bytes: makeFakeSave('OTTS', 'keep-me!') },
        });
        const origReaddir = memErr.FS.readdir;
        memErr.FS.readdir = (p) => {
            if (p === '/home/web_user/.openttd/save') {
                const eio = new Error('EIO');
                eio.code = 'EIO';
                eio.errno = 29;
                throw eio;
            }
            return origReaddir(p);
        };
        const envErr = loadPreJs({ memFs: memErr });
        envErr.runPreRun();
        envErr.syncfsCalls[0].finish(null);
        const readdirFailRes = await envErr.window.openttdStorage.importSave('exist.sav', makeFakeSave('OTTS', 'new-data'));
        assert.equal(readdirFailRes.ok, false);
        assert.match(readdirFailRes.error, /EIO/);
        assert.equal(new TextDecoder().decode(memErr.files.get('/home/web_user/.openttd/save/exist.sav').bytes), 'OTTSkeep-me!');

        // H4: Non-ENOENT lstat error during slot check aborts immediately.
        const memStatErr = createMockMemFs();
        const origLstatErr = memStatErr.FS.lstat;
        memStatErr.FS.lstat = (p) => {
            if (p === '/home/web_user/.openttd/save/staterr.sav') {
                const eacces = new Error('EACCES');
                eacces.code = 'EACCES';
                eacces.errno = 2;
                throw eacces;
            }
            return origLstatErr(p);
        };
        const envStatErr = loadPreJs({ memFs: memStatErr });
        envStatErr.runPreRun();
        envStatErr.syncfsCalls[0].finish(null);
        const statErrRes = await envStatErr.window.openttdStorage.importSave('staterr.sav', makeFakeSave('OTTS', 'new-data'));
        assert.equal(statErrRes.ok, false);
        assert.match(statErrRes.error, /EACCES/);

        // H4: If FS.write throws after exclusive open('wx') succeeded, created file IS unlinked cleanly.
        const memPartial = createMockMemFs();
        memPartial.FS.write = () => { throw new Error('ENOSPC write'); };
        const envPartial = loadPreJs({ memFs: memPartial });
        envPartial.runPreRun();
        envPartial.syncfsCalls[0].finish(null);
        const partialRes = await envPartial.window.openttdStorage.importSave('partial.sav', makeFakeSave('OTTS', 'part-ok!'));
        assert.equal(partialRes.ok, false);
        assert.match(partialRes.error, /ENOSPC write/);
        assert.equal(memPartial.files.has('/home/web_user/.openttd/save/partial.sav'), false);

        // H4: Exclusive open (O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW) retries on EEXIST without touching existing save and never unlinks unowned file.
        const memRace = createMockMemFs();
        const origOpen = memRace.FS.open;
        let injectedRace = false;
        memRace.FS.open = (p, flags, mode) => {
            if (typeof flags === 'number' && (flags & 192) === 192 && p === '/home/web_user/.openttd/save/race.sav' && !injectedRace) {
                injectedRace = true;
                memRace.files.set(p, { bytes: makeFakeSave('OTTS', 'victim!!'), mtime: new Date() });
                const err = new Error('EEXIST');
                err.code = 'EEXIST';
                err.errno = 20;
                throw err;
            }
            return origOpen(p, flags, mode);
        };
        const envRace = loadPreJs({
            memFs: memRace,
            syncfsImpl: (call, idx) => { if (idx > 0) call.finish(null); },
        });
        envRace.runPreRun();
        envRace.syncfsCalls[0].finish(null);
        const raceRes = await envRace.window.openttdStorage.importSave('race.sav', makeFakeSave('OTTS', 'winner!!'));
        assert.equal(raceRes.ok, true);
        assert.equal(raceRes.filename, 'race_imported_1.sav');
        assert.equal(new TextDecoder().decode(memRace.files.get('/home/web_user/.openttd/save/race.sav').bytes), 'OTTSvictim!!');

        // M3: Rollback unlinks BEFORE queued follow-up FS.syncfs(false) starts, and surfaces unlink error.
        const memM3 = createMockMemFs();
        let fileExistedWhenFollowUpStarted = null;
        const envM3 = loadPreJs({
            memFs: memM3,
            syncfsImpl: (_call, idx) => {
                if (idx === 2) {
                    fileExistedWhenFollowUpStarted = memM3.files.has('/home/web_user/.openttd/save/bad_m3.sav');
                }
            },
        });
        envM3.runPreRun();
        envM3.syncfsCalls[0].finish(null);
        const m3Import = envM3.window.openttdStorage.importSave('bad_m3.sav', makeFakeSave('OTTS', 'm3-bytes'));
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(envM3.syncfsCalls.length, 2);
        // Queue a follow-up flush before failing the import's flush.
        envM3.window.openttd_syncfs(() => {});
        envM3.syncfsCalls[1].finish(new Error('write boom'));
        assert.equal(fileExistedWhenFollowUpStarted, false);
        assert.equal(envM3.syncfsCalls.length, 3);
        envM3.syncfsCalls[2].finish(null);
        const m3Res = await m3Import;
        assert.equal(m3Res.ok, false);
        assert.match(m3Res.error, /write boom/);

        // M3: Rollback unlink failure is surfaced in the returned error.
        const memUnlinkFail = createMockMemFs();
        memUnlinkFail.FS.unlink = () => { throw new Error('EPERM unlink'); };
        const envUnlinkFail = loadPreJs({
            memFs: memUnlinkFail,
            syncfsImpl: (call, idx) => { if (idx > 0) call.finish(new Error('sync boom')); },
        });
        envUnlinkFail.runPreRun();
        envUnlinkFail.syncfsCalls[0].finish(null);
        const ulRes = await envUnlinkFail.window.openttdStorage.importSave('ul.sav', makeFakeSave('OTTS', 'ul-bytes'));
        assert.equal(ulRes.ok, false);
        assert.match(ulRes.error, /sync boom/);
        assert.match(ulRes.error, /EPERM unlink/);

        // M4: exportSave checks stat size > 128 MiB BEFORE calling FS.readFile().
        let readFileCalled = false;
        const memHuge = createMockMemFs({
            '/home/web_user/.openttd/save/huge.sav': { bytes: makeFakeSave('OTTS', 'stub-123') },
        });
        const origStat = memHuge.FS.stat;
        memHuge.FS.stat = (p) => (p.endsWith('huge.sav') ? { ...origStat(p), size: 128 * 1024 * 1024 + 1 } : origStat(p));
        memHuge.FS.lstat = memHuge.FS.stat;
        memHuge.FS.readFile = () => { readFileCalled = true; throw new Error('should not be called'); };
        const envHuge = loadPreJs({ memFs: memHuge });
        envHuge.runPreRun();
        envHuge.syncfsCalls[0].finish(null);
        await assert.rejects(
            () => envHuge.window.openttdStorage.exportSave('/home/web_user/.openttd/save/huge.sav'),
            /128 MiB/
        );
        assert.equal(readFileCalled, false);
    });
});

describe('os/emscripten/pre.js offline OpenGFX hydration and hasLocalBaseset (Phase C3)', () => {
    function makeFetchResponse(body, { status = 200, contentType = 'application/octet-stream' } = {}) {
        const bytes = body instanceof Uint8Array
            ? body.slice()
            : new TextEncoder().encode(String(body));
        return {
            status,
            ok: status >= 200 && status < 300,
            headers: {
                get: (k) => (String(k).toLowerCase() === 'content-type' ? contentType : null),
            },
            json: async () => JSON.parse(new TextDecoder('utf-8').decode(bytes)),
            arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        };
    }

    async function waitForRunDep(env, depName, expectedCount = 0, timeoutMs = 2000) {
        const deadline = Date.now() + timeoutMs;
        while (env.runDeps.get(depName) !== expectedCount) {
            if (Date.now() > deadline) {
                assert.fail(`Timed out waiting for runDependency "${depName}" to reach ${expectedCount} (got ${env.runDeps.get(depName)})`);
            }
            await new Promise((r) => setImmediate(r));
        }
    }

    test('M7: separates hasPersistentBaseset (verified .obg/.tar in IDBFS) from volatile MEMFS hasLocalBaseset', () => {
        // Volatile MEMFS counts for hasLocalBaseset only, NOT hasPersistentBaseset!
        const mem1 = createMockMemFs({
            '/baseset/opengfx-7.1.tar': { bytes: new Uint8Array([1, 2, 3]) },
        });
        const env1 = loadPreJs({ memFs: mem1 });
        env1.runPreRun();
        env1.syncfsCalls[0].finish(null);
        assert.equal(env1.window.openttdStorage.hasLocalBaseset(), true);
        assert.equal(env1.window.openttdStorage.hasPersistentBaseset(), false);

        // Verified standalone .obg in IDBFS counts for both.
        const mem2 = createMockMemFs(makeGraphicsDir('/home/web_user/.openttd/content_download/baseset/opengfx-7.1'));
        const env2 = loadPreJs({ memFs: mem2 });
        env2.runPreRun();
        env2.syncfsCalls[0].finish(null);
        assert.equal(env2.window.openttdStorage.hasPersistentBaseset(), true);
        assert.equal(env2.window.openttdStorage.hasLocalBaseset(), true);

        // Verified POSIX ustar .tar containing a valid .obg counts for both.
        const validTar = makeUstarTarBytes([
            { name: 'opengfx-7.1/readme.txt', bytes: 'hello' },
            ...makeGraphicsTarEntries('opengfx-7.1'),
        ]);
        const mem3 = createMockMemFs({
            '/home/web_user/.openttd/baseset/custom.tar': { bytes: validTar },
        });
        const env3 = loadPreJs({ memFs: mem3 });
        env3.runPreRun();
        env3.syncfsCalls[0].finish(null);
        assert.equal(env3.window.openttdStorage.hasPersistentBaseset(), true);
        assert.equal(env3.window.openttdStorage.hasLocalBaseset(), true);

        // Empty, garbage .obg, non-ustar .tar, tar without .obg, tar with garbage .obg, and symlinks all return false.
        const invalidCases = [
            { '/baseset/opengfx-7.1.tar': { bytes: new Uint8Array(0) } },
            { '/home/web_user/.openttd/baseset/stub.obg': { bytes: new Uint8Array([1]) } },
            { '/home/web_user/.openttd/baseset/bad.tar': { bytes: new Uint8Array(1024).fill(65) } },
            { '/home/web_user/.openttd/baseset/no_obg.tar': { bytes: makeUstarTarBytes([{ name: 'readme.txt', bytes: 'hi' }]) } },
            { '/home/web_user/.openttd/baseset/bad_obg.tar': { bytes: makeUstarTarBytes([{ name: 'fake.obg', bytes: 'not-ini' }]) } },
            { '/home/web_user/.openttd/baseset/readme.txt': { bytes: new Uint8Array([1, 2]) } },
        ];
        for (const files of invalidCases) {
            const mem = createMockMemFs(files, new Set(['/home/web_user/.openttd/baseset/link.tar']));
            const env = loadPreJs({ memFs: mem });
            env.runPreRun();
            env.syncfsCalls[0].finish(null);
            assert.equal(env.window.openttdStorage.hasPersistentBaseset(), false, Object.keys(files).join(','));
            assert.equal(env.window.openttdStorage.hasLocalBaseset(), false, Object.keys(files).join(','));
        }

        // Minimal mock FS without stat/readdir returns false cleanly.
        const envMin = loadPreJs();
        envMin.runPreRun();
        envMin.syncfsCalls[0].finish(null);
        assert.equal(envMin.window.openttdStorage.hasPersistentBaseset(), false);
        assert.equal(envMin.window.openttdStorage.hasLocalBaseset(), false);
    });

    test('hydrates OpenGFX from build-manifest.json into MEMFS, sets buildId, verifies SHA-256, and never writes IDBFS', async () => {
        const tarBytes = new TextEncoder().encode('valid-opengfx-tar-payload');
        const digest = await webcrypto.subtle.digest('SHA-256', tarBytes);
        const tarSha = Buffer.from(digest).toString('hex');
        const fetchedUrls = [];
        const memFs = createMockMemFs();
        const statuses = [];

        const env = loadPreJs({
            memFs,
            cryptoImpl: webcrypto,
            documentBaseUri: 'http://localhost/builds/test-build/',
            onSyncFsStatus: (st) => statuses.push({ ...st }),
            fetchImpl: async (url) => {
                fetchedUrls.push(url);
                if (url === './build-manifest.json') {
                    return makeFetchResponse(JSON.stringify({
                        schema: 1,
                        build_id: 'manifest-build-99',
                        baseset: {
                            id: 'opengfx-7.1',
                            path: 'baseset/opengfx-7.1.tar',
                            size_bytes: tarBytes.byteLength,
                            sha256: tarSha,
                        },
                    }), { contentType: 'application/json' });
                }
                if (url === './baseset/opengfx-7.1.tar') {
                    return makeFetchResponse(tarBytes);
                }
                return makeFetchResponse('nope', { status: 404 });
            },
        });

        env.runPreRun();
        assert.equal(env.runDeps.get('baseset-hydrate'), 1);
        assert.equal(fetchedUrls.length, 0); // Must wait until initial FS.syncfs(true) finishes.

        env.syncfsCalls[0].finish(null);
        await waitForRunDep(env, 'baseset-hydrate', 0);

        assert.equal(env.runDeps.get('baseset-hydrate'), 0);
        assert.deepEqual(fetchedUrls, ['./build-manifest.json', './baseset/opengfx-7.1.tar']);
        assert.equal(env.window.OPENTTD_BUILD_ID, 'manifest-build-99');
        assert.equal(env.window.openttdStorage.getStatus().buildId, 'manifest-build-99');
        assert.equal(memFs.files.has('/baseset/opengfx-7.1.tar'), true);
        assert.equal(env.window.openttdStorage.hasLocalBaseset(), true);
        assert.equal(env.window.openttdStorage.hasPersistentBaseset(), false);
        assert.equal(env.syncfsCalls.length, 1); // Zero extra FS.syncfs(false) writes!
        assert.ok(statuses.length >= 2);
    });

    test('sets expected engine bytes from core_assets in build-manifest.json', async () => {
        const env = loadPreJs({
            memFs: createMockMemFs(),
            cryptoImpl: webcrypto,
            fetchImpl: async (url) => {
                if (url === './build-manifest.json') {
                    return makeFetchResponse(JSON.stringify({
                        build_id: 'manifest-build-core-assets',
                        core_assets: [{ path: 'openttd.data', size_bytes: 3151248, sha256: 'a'.repeat(64) }],
                        baseset: {
                            id: 'opengfx-7.1',
                            path: 'baseset/opengfx-7.1.tar',
                            size_bytes: 1,
                            sha256: 'b'.repeat(64),
                        },
                    }), { contentType: 'application/json' });
                }
                return makeFetchResponse('nope', { status: 404 });
            },
        });

        env.runPreRun();
        env.syncfsCalls[0].finish(null);
        await waitForRunDep(env, 'baseset-hydrate', 0);

        assert.equal(env.window.openttdBootExpectedBytes, 3151248);
    });

    test('reports OpenGFX boot progress while streaming and after arrayBuffer fallback', async () => {
        const tarBytes = new TextEncoder().encode('valid-opengfx-tar-payload');
        const tarSha = createHash('sha256').update(tarBytes).digest('hex');
        for (const streaming of [true, false]) {
            const progress = [];
            const env = loadPreJs({
                memFs: createMockMemFs(),
                cryptoImpl: webcrypto,
                fetchImpl: async (url) => {
                    if (url === './build-manifest.json') return makeFetchResponse(JSON.stringify({
                        schema: 1,
                        baseset: { id: 'opengfx-7.1', path: 'baseset/opengfx-7.1.tar', size_bytes: tarBytes.byteLength, sha256: tarSha },
                    }), { contentType: 'application/json' });
                    const response = makeFetchResponse(tarBytes);
                    if (streaming) {
                        let sent = false;
                        response.body = { getReader: () => ({ read: async () => {
                            if (sent) return { done: true };
                            sent = true;
                            return { done: false, value: tarBytes.subarray(0, 8) };
                        } }) };
                        response.body.getReader = () => {
                            let index = 0;
                            return { read: async () => index++ === 0 ? { done: false, value: tarBytes.subarray(0, 8) }
                                : index === 2 ? { done: false, value: tarBytes.subarray(8) } : { done: true } };
                        };
                    }
                    return response;
                },
            });
            env.window.openttdBootProgress = { update: (update) => progress.push({ ...update }) };
            env.runPreRun();
            env.syncfsCalls[0].finish(null);
            await waitForRunDep(env, 'baseset-hydrate', 0);
            const graphicsProgress = progress.filter((update) => update.stage === 'graphics');
            assert.ok(graphicsProgress.length >= 1);
            assert.equal(progress.at(-1).stage, 'starting');
            if (streaming) assert.ok(graphicsProgress.some((update) => update.loadedBytes === 8));
            else assert.deepEqual(graphicsProgress.at(-1), { stage: 'graphics', loadedBytes: tarBytes.byteLength, totalBytes: tarBytes.byteLength });
        }
    });

    test('M5, M6, L6: fails closed on missing/rejecting SHA-256, aborts hung hydration on deadline, rejects unsafe paths and HTML fallback', async () => {
        // 1. SHA-256 mismatch refuses to write corrupt tar.
        const memMismatch = createMockMemFs();
        const envMismatch = loadPreJs({
            memFs: memMismatch,
            buildId: 'preset-id',
            cryptoImpl: webcrypto,
            fetchImpl: async (url) => {
                if (url === './build-manifest.json') {
                    return makeFetchResponse(JSON.stringify({
                        schema: 1,
                        build_id: 'should-not-override',
                        baseset: { id: 'opengfx-7.1', path: 'baseset/opengfx-7.1.tar', sha256: '0'.repeat(64) },
                    }), { contentType: 'application/json' });
                }
                return makeFetchResponse(new TextEncoder().encode('corrupt-bytes'));
            },
        });
        envMismatch.runPreRun();
        envMismatch.syncfsCalls[0].finish(null);
        await waitForRunDep(envMismatch, 'baseset-hydrate', 0);
        assert.equal(envMismatch.window.OPENTTD_BUILD_ID, 'preset-id');
        assert.equal(memMismatch.files.has('/baseset/opengfx-7.1.tar'), false);
        assert.ok(envMismatch.logs.error.length >= 1);

        // 2. M6: When sha256 is specified and crypto.subtle is unavailable OR rejects, fail closed!
        const memNoCrypto = createMockMemFs();
        const envNoCrypto = loadPreJs({
            memFs: memNoCrypto,
            fetchImpl: async (url) => {
                if (url === './build-manifest.json') {
                    return makeFetchResponse(JSON.stringify({
                        schema: 1,
                        build_id: 'b',
                        baseset: { id: 'opengfx-7.1', path: 'baseset/opengfx-7.1.tar', sha256: 'a'.repeat(64) },
                    }), { contentType: 'application/json' });
                }
                return makeFetchResponse(new TextEncoder().encode('unverified-bytes'));
            },
        });
        envNoCrypto.runPreRun();
        envNoCrypto.syncfsCalls[0].finish(null);
        await waitForRunDep(envNoCrypto, 'baseset-hydrate', 0);
        assert.equal(memNoCrypto.files.has('/baseset/opengfx-7.1.tar'), false);
        assert.ok(envNoCrypto.logs.error.length >= 1);

        const memRejectCrypto = createMockMemFs();
        const envRejectCrypto = loadPreJs({
            memFs: memRejectCrypto,
            cryptoImpl: { subtle: { digest: () => Promise.reject(new Error('digest boom')) } },
            fetchImpl: async (url) => {
                if (url === './build-manifest.json') {
                    return makeFetchResponse(JSON.stringify({
                        schema: 1,
                        build_id: 'b',
                        baseset: { id: 'opengfx-7.1', path: 'baseset/opengfx-7.1.tar', sha256: 'a'.repeat(64) },
                    }), { contentType: 'application/json' });
                }
                return makeFetchResponse(new TextEncoder().encode('unverified-bytes'));
            },
        });
        envRejectCrypto.runPreRun();
        envRejectCrypto.syncfsCalls[0].finish(null);
        await waitForRunDep(envRejectCrypto, 'baseset-hydrate', 0);
        assert.equal(memRejectCrypto.files.has('/baseset/opengfx-7.1.tar'), false);
        assert.ok(envRejectCrypto.logs.error.length >= 1);

        // 3. M5: Hung fetch aborts at hydrationTimeoutMs and removes runDependency exactly once.
        let abortFired = false;
        const memHung = createMockMemFs();
        const envHung = loadPreJs({
            memFs: memHung,
            hydrationTimeoutMs: 40,
            fetchImpl: (_url, opts) => new Promise((_resolve, reject) => {
                if (opts && opts.signal) {
                    opts.signal.addEventListener('abort', () => {
                        abortFired = true;
                        reject(new Error('aborted'));
                    });
                }
            }),
        });
        envHung.runPreRun();
        envHung.syncfsCalls[0].finish(null);
        await waitForRunDep(envHung, 'baseset-hydrate', 0);
        assert.equal(abortFired, true);
        assert.equal(memHung.files.has('/baseset/opengfx-7.1.tar'), false);

        // 4. Rejects unsafe manifest baseset paths.
        for (const badPath of [
            '../evil.tar',
            '/baseset/opengfx-7.1.tar',
            'https://evil.com/baseset/opengfx-7.1.tar',
            'other/opengfx-7.1.tar',
            'baseset/a.tar?token=1',
            'baseset/%2e%2e/evil.tar',
        ]) {
            const urls = [];
            const mem = createMockMemFs();
            const env = loadPreJs({
                memFs: mem,
                fetchImpl: async (url) => {
                    urls.push(url);
                    return makeFetchResponse(JSON.stringify({
                        schema: 1,
                        build_id: 'b',
                        baseset: { id: 'x', path: badPath },
                    }), { contentType: 'application/json' });
                },
            });
            env.runPreRun();
            env.syncfsCalls[0].finish(null);
            await waitForRunDep(env, 'baseset-hydrate', 0);
            assert.deepEqual(urls, ['./build-manifest.json'], badPath);
            assert.equal(mem.files.has('/baseset/opengfx-7.1.tar'), false, badPath);
        }

        // 5. Manifest 404 + existing valid IDBFS baseset => does NOT waste a network fetch for default baseset.
        const urlsWithIdbfs = [];
        const envIdbfs = loadPreJs({
            memFs: createMockMemFs({
                '/home/web_user/.openttd/content_download/baseset/OpenGFX2_Classic-0.9.tar': {
                    bytes: makeUstarTarBytes(makeGraphicsTarEntries('OpenGFX2')),
                },
            }),
            fetchImpl: async (url) => {
                urlsWithIdbfs.push(url);
                return makeFetchResponse('missing', { status: 404 });
            },
        });
        envIdbfs.runPreRun();
        envIdbfs.syncfsCalls[0].finish(null);
        await waitForRunDep(envIdbfs, 'baseset-hydrate', 0);
        assert.deepEqual(urlsWithIdbfs, ['./build-manifest.json']);

        // 6. Manifest 404 + NO IDBFS baseset => tries default URL once and handles offline rejection cleanly.
        const urlsOffline = [];
        const envOffline = loadPreJs({
            memFs: createMockMemFs(),
            fetchImpl: async (url) => {
                urlsOffline.push(url);
                throw new TypeError('Failed to fetch');
            },
        });
        envOffline.runPreRun();
        envOffline.syncfsCalls[0].finish(null);
        await waitForRunDep(envOffline, 'baseset-hydrate', 0);
        assert.deepEqual(urlsOffline, ['./build-manifest.json', './baseset/opengfx-7.1.tar']);

        // 7. Manifest explicitly sets baseset: null => does NOT fetch default URL.
        const urlsNull = [];
        const envNull = loadPreJs({
            memFs: createMockMemFs(),
            fetchImpl: async (url) => {
                urlsNull.push(url);
                return makeFetchResponse(JSON.stringify({ schema: 1, build_id: 'no-gfx', baseset: null }), { contentType: 'application/json' });
            },
        });
        envNull.runPreRun();
        envNull.syncfsCalls[0].finish(null);
        await waitForRunDep(envNull, 'baseset-hydrate', 0);
        assert.deepEqual(urlsNull, ['./build-manifest.json']);

        // 8. Rejects HTML SPA fallback with status 200.
        const memHtml = createMockMemFs();
        const envHtml = loadPreJs({
            memFs: memHtml,
            fetchImpl: async (url) => {
                if (url === './build-manifest.json') {
                    return makeFetchResponse(JSON.stringify({
                        schema: 1,
                        build_id: 'html-test',
                        baseset: { id: 'opengfx-7.1', path: 'baseset/opengfx-7.1.tar', size_bytes: 16, sha256: 'a'.repeat(64) },
                    }), { contentType: 'application/json' });
                }
                return makeFetchResponse('<html>404</html>', { status: 200, contentType: 'text/html; charset=utf-8' });
            },
        });
        envHtml.runPreRun();
        envHtml.syncfsCalls[0].finish(null);
        await waitForRunDep(envHtml, 'baseset-hydrate', 0);
        assert.equal(memHtml.files.has('/baseset/opengfx-7.1.tar'), false);
    });
});

describe('os/emscripten/pre.js Round 3 regression gates', () => {
    const SAVE = '/home/web_user/.openttd/save/race.sav';
    const BASESET_DIR = '/home/web_user/.openttd/baseset';
    const PINNED_SHA = '87b287d4e9cad5f04e4f7c78ab6016a50f7a19c3b4c4bd8cc00aa273b15d60be';
    const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

    function deferredLocks() {
        const state = { grant: null, released: false };
        state.navigator = {
            locks: {
                request(_name, _opts, cb) {
                    return new Promise((resolve) => {
                        state.grant = () => Promise.resolve(cb({ name: 'late' })).then(() => {
                            state.released = true;
                            resolve();
                        });
                    });
                },
            },
        };
        return state;
    }

    async function settle(env) {
        for (let i = 0; i < 200 && env.runDeps.get('baseset-hydrate') !== 0; i++) await tick(2);
        assert.equal(env.runDeps.get('baseset-hydrate'), 0);
    }

    test('H-R2-1: ownership is settled before the initial population and a grant makes the tab writable', async () => {
        const locks = deferredLocks();
        const env = loadPreJs({ navigatorImpl: locks.navigator });
        env.runPreRun();
        assert.equal(env.syncfsCalls.length, 0);
        assert.equal(env.runDeps.get('syncfs'), 1);

        locks.grant();
        await tick();
        assert.equal(env.syncfsCalls.length, 1);
        assert.equal(env.syncfsCalls[0].populate, true);
        assert.equal(env.window.openttd_fs_tab_locked, false);
        env.syncfsCalls[0].finish(null);
        env.window.openttd_syncfs(() => {});
        assert.equal(env.syncfsCalls.length, 2);
    });

    test('H-R2-1: a grant arriving after population started never makes the snapshot writable', async () => {
        const locks = deferredLocks();
        const env = loadPreJs({ navigatorImpl: locks.navigator, lockTimeoutMs: 5 });
        env.runPreRun();
        await tick(25);
        assert.equal(env.syncfsCalls.length, 1);
        locks.grant();
        await tick(5);
        assert.equal(locks.released, true, 'late grant must be released');
        env.syncfsCalls[0].finish(null);
        assert.equal(env.window.openttd_fs_tab_locked, true);
        assert.equal(env.window.openttdStorage.getStatus().lockReason, 'locks_unavailable');
        let err = null;
        env.window.openttd_syncfs((e) => { err = e; });
        assert.ok(err);
        assert.equal(env.syncfsCalls.length, 1);
    });

    test('H-R2-2: rollback preserves a native replacement and removes only the untouched import', async () => {
        const importBytes = makeFakeSave('OTTS', 'payload-original');
        const sameSize = makeFakeSave('OTTS', 'payload-replaced');
        const scenarios = [
            { name: 'same inode, same size, new bytes', replace: (fs2) => fs2.writeFile(SAVE, sameSize), expected: sameSize },
            {
                name: 'new inode, identical bytes',
                replace: (fs2) => { fs2.unlink(SAVE); fs2.writeFile(SAVE, importBytes); },
                expected: importBytes,
            },
            { name: 'untouched', replace: () => {}, expected: null },
        ];
        for (const scenario of scenarios) {
            const mem = createMockMemFs();
            const env = loadPreJs({ memFs: mem });
            env.runPreRun();
            env.syncfsCalls[0].finish(null);
            const pending = env.window.openttdStorage.importSave('race.sav', importBytes);
            for (let i = 0; i < 100 && env.syncfsCalls.length < 2; i++) await tick(2);
            assert.equal(env.syncfsCalls.length, 2, scenario.name);
            scenario.replace(mem.FS);
            env.syncfsCalls[1].finish(new Error('quota'));
            const res = await pending;
            assert.equal(res.ok, false, scenario.name);
            if (scenario.expected) {
                assert.deepEqual(Array.from(mem.files.get(SAVE).bytes), Array.from(scenario.expected), scenario.name);
                assert.match(res.error, /replacement file at that path was preserved/, scenario.name);
            } else {
                assert.equal(mem.files.has(SAVE), false);
                assert.doesNotMatch(res.error, /preserved/);
            }
        }
    });

    test('M-R2-4: manifest baseset needs size and sha256, and untrusted responses are refused', async () => {
        const body = new TextEncoder().encode('tar-bytes');
        const sha256 = Buffer.from(await webcrypto.subtle.digest('SHA-256', body)).toString('hex');
        const good = { id: 'x', path: 'baseset/opengfx-7.1.tar', size_bytes: body.byteLength, sha256 };
        const cases = [
            { name: 'valid', baseset: good, written: true },
            { name: 'no sha256', baseset: { ...good, sha256: undefined }, written: false },
            { name: 'no size', baseset: { ...good, size_bytes: undefined }, written: false },
            { name: 'redirected', baseset: good, extra: { redirected: true }, written: false },
            { name: 'foreign url', baseset: good, extra: { url: 'http://localhost/other.tar' }, written: false },
            { name: 'empty url', baseset: good, extra: { url: '' }, written: false },
            { name: 'opaque', baseset: good, extra: { type: 'opaque' }, written: false },
        ];
        for (const c of cases) {
            const mem = createMockMemFs();
            const seenOpts = [];
            const env = loadPreJs({
                memFs: mem,
                cryptoImpl: webcrypto,
                fetchImpl: async (url, opts) => {
                    seenOpts.push(opts);
                    if (url === './build-manifest.json') {
                        const manifest = JSON.stringify({ schema: 1, build_id: 'm', baseset: c.baseset });
                        return { status: 200, headers: { get: () => 'application/json' }, json: async () => JSON.parse(manifest) };
                    }
                    return {
                        status: 200,
                        headers: { get: () => 'application/x-tar' },
                        arrayBuffer: async () => body.slice().buffer,
                        ...c.extra,
                    };
                },
            });
            env.runPreRun();
            env.syncfsCalls[0].finish(null);
            await settle(env);
            assert.equal(mem.files.has('/baseset/opengfx-7.1.tar'), c.written, c.name);
            for (const opts of seenOpts) {
                assert.equal(opts.redirect, 'error');
                assert.equal(opts.credentials, 'same-origin');
            }
        }
    });

    test('M-R2-4: default fallback is bound to the pinned OpenGFX 7.1 size and digest', async () => {
        const pinnedCrypto = { subtle: { digest: async () => Uint8Array.from(Buffer.from(PINNED_SHA, 'hex')).buffer } };
        const cases = [
            { name: 'pinned size and digest', size: 5335040, cryptoImpl: pinnedCrypto, written: true },
            { name: 'wrong size', size: 5335039, cryptoImpl: pinnedCrypto, written: false },
            { name: 'wrong digest', size: 5335040, cryptoImpl: webcrypto, written: false },
            { name: 'no crypto', size: 5335040, cryptoImpl: {}, written: false },
        ];
        for (const c of cases) {
            const mem = createMockMemFs();
            const env = loadPreJs({
                memFs: mem,
                cryptoImpl: c.cryptoImpl,
                fetchImpl: async (url) => (url === './build-manifest.json'
                    ? { status: 404, headers: { get: () => 'text/plain' } }
                    : { status: 200, headers: { get: () => 'application/x-tar' }, arrayBuffer: async () => new ArrayBuffer(c.size) }),
            });
            env.runPreRun();
            env.syncfsCalls[0].finish(null);
            await settle(env);
            assert.equal(mem.files.has('/baseset/opengfx-7.1.tar'), c.written, c.name);
        }
    });

    test('M-R2-5: incomplete .obg/.tar graphics sets are never reported as persistent', () => {
        const noMd5 = new TextDecoder().decode(makeObgBytes()).split('[md5s]')[0];
        const cases = {
            'missing grf': makeGraphicsDir(BASESET_DIR, { omit: ['ogfx_extra.grf'] }),
            'empty grf': makeGraphicsDir(BASESET_DIR, { empty: ['ogfx_base.grf'] }),
            'missing md5s': { ...makeGraphicsDir(BASESET_DIR), [`${BASESET_DIR}/opengfx.obg`]: noMd5 },
            'tar missing grf': {
                [`${BASESET_DIR}/a.tar`]: { bytes: makeUstarTarBytes(makeGraphicsTarEntries('a', { omit: ['ogfx_logos.grf'] })) },
            },
        };
        for (const [name, files] of Object.entries(cases)) {
            const env = loadPreJs({ memFs: createMockMemFs(files) });
            env.runPreRun();
            env.syncfsCalls[0].finish(null);
            assert.equal(env.window.openttdStorage.hasPersistentBaseset(), false, name);
        }
    });

    test('M-R2-5: graphics count only after IDBFS confirms them', () => {
        const mem = createMockMemFs();
        const env = loadPreJs({ memFs: mem });
        env.runPreRun();
        env.syncfsCalls[0].finish(null);
        for (const [file, entry] of Object.entries(makeGraphicsDir(BASESET_DIR))) {
            mem.FS.writeFile(file, entry.bytes);
        }
        mem.dirs.add('/home/web_user/.openttd');
        assert.equal(env.window.openttdStorage.hasPersistentBaseset(), false, 'unflushed');

        env.window.openttd_syncfs(() => {});
        assert.equal(env.window.openttdStorage.hasPersistentBaseset(), false, 'in flight');
        env.syncfsCalls[1].finish(new Error('quota'));
        assert.equal(env.window.openttdStorage.hasPersistentBaseset(), false, 'failed flush');

        env.window.openttd_syncfs(() => {});
        env.syncfsCalls[2].finish(null);
        assert.equal(env.window.openttdStorage.hasPersistentBaseset(), true);
    });

    test('L-R2-4: lockReason distinguishes other tab, unavailable locks, release, and bfcache', async () => {
        const reason = (env) => env.window.openttdStorage.getStatus().lockReason;
        const denied = loadPreJs({ navigatorImpl: { locks: { request: (_n, _o, cb) => Promise.resolve(cb(null)) } } });
        denied.runPreRun();
        assert.equal(reason(denied), 'other_tab');

        const missing = loadPreJs({ navigatorImpl: {} });
        missing.runPreRun();
        assert.equal(reason(missing), 'locks_unavailable');

        const owner = loadPreJs();
        owner.runPreRun();
        owner.syncfsCalls[0].finish(null);
        assert.equal(reason(owner), null);
        owner.dispatchWindowEvent('pagehide');
        assert.equal(reason(owner), 'released');
        owner.dispatchWindowEvent('pageshow', { persisted: true });
        assert.equal(reason(owner), 'bfcache');
    });
});

describe('os/emscripten/pre.js Round 4 import rollback and baseset identity', () => {
    const SAVE_PATH = '/home/web_user/.openttd/save/r4.sav';
    const DIR = '/home/web_user/.openttd/baseset';
    const settleTicks = () => new Promise((r) => setTimeout(r, 10));

    function boot(memFs) {
        const env = loadPreJs({ memFs });
        env.runPreRun();
        env.syncfsCalls[0].finish(null);
        return env;
    }

    test('M-R3-1: caller mutations after importSave() never change what is written or compared', async () => {
        const mem = createMockMemFs();
        const env = boot(mem);
        const bytes = makeFakeSave('OTTS', 'immutable-data');
        const expected = Array.from(bytes);
        const pending = env.window.openttdStorage.importSave('r4.sav', bytes);
        bytes.fill(0);
        await settleTicks();
        assert.deepEqual(Array.from(mem.files.get(SAVE_PATH).bytes), expected);
        env.syncfsCalls[1].finish(new Error('quota'));
        assert.equal((await pending).ok, false);
        assert.equal(mem.files.has(SAVE_PATH), false);
    });

    test('M-R3-1: without a verifiable inode nothing is unlinked', async () => {
        const mem = createMockMemFs();
        const lstat = mem.FS.lstat;
        mem.FS.lstat = mem.FS.stat = (p) => ({ ...lstat(p), ino: undefined });
        const env = boot(mem);
        const pending = env.window.openttdStorage.importSave('r4.sav', makeFakeSave('OTTS', 'no-identity'));
        await settleTicks();
        env.syncfsCalls[1].finish(new Error('quota'));
        const res = await pending;
        assert.match(res.error, /rollback skipped/);
        assert.equal(mem.files.has(SAVE_PATH), true);
    });

    test('M-R3-1: the descriptor inode is captured before close and protects a replacement', async () => {
        const bytes = makeFakeSave('OTTS', 'descriptor-ino');
        for (const failing of ['close', 'sync']) {
            const mem = createMockMemFs();
            const { open, close } = mem.FS;
            let stream = null;
            mem.FS.open = (p, flags, mode) => {
                const fd = open(p, flags, mode);
                if (p !== SAVE_PATH || typeof flags !== 'number') return fd;
                stream = { fd, node: { id: mem.files.get(p).ino } };
                return stream;
            };
            const write = mem.FS.write;
            mem.FS.write = (fd, ...rest) => write(typeof fd === 'object' ? fd.fd : fd, ...rest);
            const replace = () => {
                mem.FS.unlink(SAVE_PATH);
                mem.FS.writeFile(SAVE_PATH, bytes);
            };
            mem.FS.close = (fd) => {
                close(typeof fd === 'object' ? fd.fd : fd);
                if (fd === stream && failing === 'close') {
                    replace();
                    throw new Error('close boom');
                }
            };
            const env = boot(mem);
            const pending = env.window.openttdStorage.importSave('r4.sav', bytes);
            await settleTicks();
            if (failing === 'sync') {
                replace();
                env.syncfsCalls[1].finish(new Error('quota'));
            }
            const res = await pending;
            assert.equal(res.ok, false, failing);
            assert.match(res.error, /preserved/, failing);
            assert.equal(mem.files.has(SAVE_PATH), true, failing);
        }
    });

    test('M-R3-6: six keys must reference six distinct .grf files', () => {
        const duplicated = new TextDecoder().decode(makeObgBytes()).replace(`extra = ${GRF_NAMES[5]}`, `extra = ${GRF_NAMES[0]}`);
        const obg = new TextEncoder().encode(duplicated);
        const tarEntries = makeGraphicsTarEntries('a');
        tarEntries[0].bytes = obg;
        for (const files of [
            { ...makeGraphicsDir(DIR), [`${DIR}/opengfx.obg`]: { bytes: obg } },
            { [`${DIR}/a.tar`]: { bytes: makeUstarTarBytes(tarEntries) } },
        ]) {
            const env = boot(createMockMemFs(files));
            assert.equal(env.window.openttdStorage.hasPersistentBaseset(), false);
        }
    });

    test('M-R3-6: replacing a confirmed baseset reports false until it is flushed', () => {
        const mem = createMockMemFs(makeGraphicsDir(DIR));
        const env = boot(mem);
        assert.equal(env.window.openttdStorage.hasPersistentBaseset(), true);
        mem.FS.writeFile(`${DIR}/ogfx_base.grf`, new Uint8Array([9, 9, 9, 9]));
        assert.equal(env.window.openttdStorage.hasPersistentBaseset(), false);
        env.window.openttd_syncfs(() => {});
        env.syncfsCalls[1].finish(new Error('quota'));
        assert.equal(env.window.openttdStorage.hasPersistentBaseset(), false);
        env.window.openttd_syncfs(() => {});
        env.syncfsCalls[2].finish(null);
        assert.equal(env.window.openttdStorage.hasPersistentBaseset(), true);
        for (const p of Array.from(mem.files.keys())) mem.FS.unlink(p);
        assert.equal(env.window.openttdStorage.hasPersistentBaseset(), false);
    });
});

describe('os/emscripten/pre.js Round 5 regression gates', () => {
    const DIR = '/home/web_user/.openttd/baseset';

    function boot(memFs) {
        const env = loadPreJs({ memFs });
        env.runPreRun();
        env.syncfsCalls[0].finish(null);
        return env;
    }

    test('L-R5-1: data after the zero block and more than 4096 headers are rejected', () => {
        const persisted = (bytes) => boot(createMockMemFs({ [`${DIR}/a.tar`]: { bytes } }))
            .window.openttdStorage.hasPersistentBaseset();
        const valid = makeUstarTarBytes(makeGraphicsTarEntries('a'));
        const padded = new Uint8Array(valid.byteLength + 128 * 1024);
        padded.set(valid);
        assert.equal(persisted(padded), true);
        for (const at of [valid.byteLength - 1, padded.byteLength - 1]) {
            const hidden = padded.slice();
            hidden[at] = 1;
            assert.equal(persisted(hidden), false, String(at));
        }

        const graphics = makeGraphicsTarEntries('a');
        const fill = (total) => makeUstarTarBytes([
            ...graphics,
            ...Array.from({ length: total - graphics.length }, (_, i) => ({ name: `f${i}`, bytes: '' })),
        ]);
        assert.equal(persisted(fill(4096)), true);
        assert.equal(persisted(fill(4097)), false);
    });

    test('L-R5-3: hydration adopts nothing from a manifest that is not schema 1', async () => {
        for (const schema of [999, '1', undefined]) {
            const urls = [];
            const mem = createMockMemFs();
            const env = loadPreJs({
                memFs: mem,
                fetchImpl: async (url) => {
                    urls.push(url);
                    return {
                        status: 200,
                        ok: true,
                        headers: { get: () => 'application/json' },
                        json: async () => ({
                            schema,
                            build_id: 'untrusted-build',
                            baseset: { id: 'x', path: 'baseset/x.tar', size_bytes: 1, sha256: 'a'.repeat(64) },
                        }),
                    };
                },
            });
            env.runPreRun();
            env.syncfsCalls[0].finish(null);
            const deadline = Date.now() + 2000;
            while (env.runDeps.get('baseset-hydrate') !== 0 && Date.now() < deadline) {
                await new Promise((r) => setImmediate(r));
            }
            assert.equal(env.runDeps.get('baseset-hydrate'), 0);
            assert.notEqual(env.window.OPENTTD_BUILD_ID, 'untrusted-build', String(schema));
            assert.deepEqual(urls, ['./build-manifest.json'], String(schema));
        }
    });

    test('L-R4-4: a one-byte mid-file change with equal size and mtime is detected', () => {
        const files = makeGraphicsDir(DIR);
        files[`${DIR}/ogfx_base.grf`] = { bytes: new Uint8Array(64 * 1024).fill(7) };
        const mem = createMockMemFs(files);
        const env = boot(mem);
        assert.equal(env.window.openttdStorage.hasPersistentBaseset(), true);
        mem.files.get(`${DIR}/ogfx_base.grf`).bytes[10000] ^= 1;
        assert.equal(env.window.openttdStorage.hasPersistentBaseset(), false);
    });

    test('M-R4-3: case-colliding .grf references and tar members are rejected', () => {
        const colliding = new TextDecoder().decode(makeObgBytes())
            .replaceAll(GRF_NAMES[0], 'one.grf')
            .replaceAll(GRF_NAMES[1], 'ONE.GRF');
        const obg = new TextEncoder().encode(colliding);
        const tarEntries = makeGraphicsTarEntries('a');
        tarEntries[0].bytes = obg;
        tarEntries.push({ name: 'a/one.grf', bytes: 'grf' }, { name: 'a/ONE.GRF', bytes: 'grf' });
        for (const files of [
            { ...makeGraphicsDir(DIR), [`${DIR}/opengfx.obg`]: { bytes: obg }, [`${DIR}/one.grf`]: 'g', [`${DIR}/ONE.GRF`]: 'g' },
            { [`${DIR}/a.tar`]: { bytes: makeUstarTarBytes(tarEntries) } },
            { [`${DIR}/a.tar`]: { bytes: makeUstarTarBytes([...makeGraphicsTarEntries('a'), { name: `A/${GRF_NAMES[0]}`, bytes: 'grf' }]) } },
        ]) {
            assert.equal(boot(createMockMemFs(files)).window.openttdStorage.hasPersistentBaseset(), false);
        }
    });

    test('L-R4-2: importSave validates and snapshots before queueing', async () => {
        const mem = createMockMemFs();
        const env = boot(mem);
        const save = makeFakeSave('OTTS', 'resizable-data');
        const expected = Array.from(save);
        const buffer = new ArrayBuffer(save.byteLength, { maxByteLength: 64 });
        const tracking = new Uint8Array(buffer);
        tracking.set(save);
        const pending = env.window.openttdStorage.importSave('r5.sav', tracking);
        buffer.resize(2);
        await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(Array.from(mem.files.get('/home/web_user/.openttd/save/r5.sav').bytes), expected);
        env.syncfsCalls[1].finish(null);
        assert.equal((await pending).ok, true);

        // Rejected input resolves immediately, even while an earlier import is still queued.
        const blocked = env.window.openttdStorage.importSave('next.sav', makeFakeSave('OTTS', 'blocking'));
        const short = new ArrayBuffer(2, { maxByteLength: 64 });
        const late = env.window.openttdStorage.importSave('late.sav', new Uint8Array(short));
        short.resize(32);
        assert.match((await late).error, /too small/);
        await new Promise((r) => setTimeout(r, 10));
        env.syncfsCalls[2].finish(null);
        await blocked;
    });
});

function makeNewGrfBridgeExports(overrides = {}) {
    const calls = { names: [], connects: [], lookups: [], downloads: [], cancels: 0, rescans: 0 };
    let local = { scan_completed: true, scan_in_progress: false, scan_generation: 4, grfs: [] };
    const exports = {
        em_openttd_get_local_newgrfs_json: () => JSON.stringify(local),
        em_openttd_rescan_newgrfs: () => { calls.rescans += 1; return 1; },
        em_openttd_ensure_client_name: (name) => { calls.names.push(name); return 1; },
        em_openttd_connect_game: (...args) => { calls.connects.push(args); return 1; },
        em_openttd_get_network_status_json: () => JSON.stringify({ networking: false, active_newgrfs: [] }),
        em_openttd_content_lookup_newgrfs: (items) => { calls.lookups.push(JSON.parse(items)); return 1; },
        em_openttd_content_download_selected: (fallback) => { calls.downloads.push(fallback); return JSON.stringify({ started: true, files: 2, bytes: 99 }); },
        em_openttd_content_cancel: () => { calls.cancels += 1; return 1; },
        em_openttd_content_get_status_json: () => JSON.stringify({ lookup_active: false, items: [] }),
        ...overrides,
    };
    return {
        calls,
        exports,
        getLocal: () => local,
        setLocal: (value) => { local = value; },
    };
}

describe('os/emscripten/pre.js window.openttdNewGRF API (Phase D1)', () => {
    test('gates local scans on initial IDBFS sync and classifies manifest entries', async () => {
        const bridge = makeNewGrfBridgeExports();
        const env = loadPreJs({ bridgeExports: bridge.exports });
        env.runPreRun();
        const api = env.window.openttdNewGRF;
        assert.equal(api.isAvailable(), false);
        assert.throws(() => api.getLocalNewGRFs(), /sync is not complete/);
        const ready = api.waitForInitialSync();
        let resolved = false;
        ready.then(() => { resolved = true; });
        env.syncfsCalls[0].finish(null);
        await Promise.resolve();
        assert.equal(resolved, false);
        assert.equal(api.isAvailable(), false);
        env.runPostRun();
        await ready;
        assert.equal(api.isAvailable(), true);
        assert.equal(api.getLocalNewGRFs().scan_generation, 4);

        const result = api.classifyManifest({
            schema: 1, room_id: 'room', build_id: 'build', world_generation: 1, preset_revision: 'rev',
            newgrfs: [
                { grfid: 'a1b2c3d4', engine_md5: '1'.repeat(32), params: [], source: 'bananas', download_bytes: 50, license_ref: 'verified' },
                { grfid: '01020304', engine_md5: '2'.repeat(32), params: [], source: 'private', download_bytes: 10, license_ref: 'private' },
            ],
        }, [{ grfid: 'a1b2c3d4', engine_md5: '3'.repeat(32) }]);
        assert.deepEqual(Array.from(result.items, (item) => item.status), ['different_version', 'manual_only']);
        assert.equal(result.summary.auto_download_bytes, 50);
        assert.equal(result.summary.can_auto_join, false);
        bridge.setLocal({ scan_completed: false, scan_in_progress: true, scan_generation: 0, grfs: [] });
        assert.throws(() => api.classifyManifest({ schema: 1, room_id: 'room', build_id: 'build', world_generation: 1, preset_revision: 'rev', newgrfs: [] }), /scan has not completed/);
        const invalidLocal = api.classifyManifest({ schema: 1, room_id: 'room', build_id: 'build', world_generation: 1, preset_revision: 'rev', newgrfs: [
            { grfid: 'a1b2c3d4', engine_md5: '1'.repeat(32), params: [], source: 'bananas', download_bytes: 50, license_ref: 'verified' },
        ] }, [{ grfid: 'a1b2c3d4', engine_md5: '1'.repeat(32), invalid: true }]);
        assert.equal(invalidLocal.items[0].status, 'invalid_local');
        assert.equal(invalidLocal.summary.invalid_local, 1);
    });

    test('waitForInitialSync rejects after a failed IDBFS load', async () => {
        const env = loadPreJs({ bridgeExports: makeNewGrfBridgeExports().exports });
        env.runPreRun();
        env.runPostRun();
        const ready = env.window.openttdNewGRF.waitForInitialSync();
        env.syncfsCalls[0].finish(new Error('disk load failed'));
        await assert.rejects(ready, /disk load failed|Initial browser storage load failed/);
        assert.throws(() => env.window.openttdNewGRF.getLocalNewGRFs(), /disk load failed|Initial browser storage load failed/);
    });

    test('ensures client name and forwards connection options after storage sync', async () => {
        const bridge = makeNewGrfBridgeExports();
        const env = loadPreJs({ bridgeExports: bridge.exports });
        env.runPreRun();
        const pending = env.window.openttdNewGRF.connectGame('127.0.0.1:3979', { clientName: '  Web Ada  ', serverPassword: 'pw' });
        assert.equal(bridge.calls.names.length, 0);
        env.syncfsCalls[0].finish(null);
        env.runPostRun();
        assert.equal(await pending, true);
        assert.deepEqual(bridge.calls.names, ['  Web Ada  ']);
        assert.deepEqual(bridge.calls.connects, [['127.0.0.1:3979', '  Web Ada  ', 'pw']]);
        assert.equal(env.window.openttdNewGRF.ensureClientName('Pilot'), true);
        assert.equal(bridge.calls.names[1], 'Pilot');
    });

    test('uses one-based company suffixes and spectator selection when connecting', async () => {
        const asCalls = [];
        const bridge = makeNewGrfBridgeExports({
            em_openttd_connect_game_as: (...args) => { asCalls.push(args); return 1; },
        });
        const env = loadPreJs({ bridgeExports: bridge.exports });
        env.runPreRun();
        env.syncfsCalls[0].finish(null);
        env.runPostRun();
        assert.equal(await env.window.openttdNewGRF.connectGame('127.0.0.1:3979#3'), true);
        assert.equal(await env.window.openttdNewGRF.connectGame('127.0.0.1:3979#1'), true);
        assert.equal(await env.window.openttdNewGRF.connectGame('127.0.0.1:3979#0'), true);
        assert.deepEqual(asCalls, [
            ['127.0.0.1', 3979, 2],
            ['127.0.0.1', 3979, 0],
            ['127.0.0.1', 3979, 255],
        ]);

        const passwordBridge = makeNewGrfBridgeExports();
        const passwordEnv = loadPreJs({ bridgeExports: passwordBridge.exports });
        passwordEnv.runPreRun();
        passwordEnv.syncfsCalls[0].finish(null);
        passwordEnv.runPostRun();
        assert.equal(await passwordEnv.window.openttdNewGRF.connectGame('127.0.0.1:3979', { companyId: 0, serverPassword: 'pw' }), true);
        assert.equal(await passwordEnv.window.openttdNewGRF.connectGame('127.0.0.1:3979', { companyId: 2, serverPassword: 'pw' }), true);
        assert.equal(await passwordEnv.window.openttdNewGRF.connectGame('127.0.0.1:3979', { role: 'spectator', serverPassword: 'pw' }), true);
        assert.equal(await passwordEnv.window.openttdNewGRF.connectGame('127.0.0.1:3979#2', { role: 'spectator', serverPassword: 'pw' }), true);
        assert.deepEqual(passwordBridge.calls.connects, [
            ['127.0.0.1:3979#1', '', 'pw'],
            ['127.0.0.1:3979#3', '', 'pw'],
            ['127.0.0.1:3979#255', '', 'pw'],
            ['127.0.0.1:3979#255', '', 'pw'],
        ]);
    });

    test('rescan waits for scan generation to advance before returning local results', async () => {
        const bridge = makeNewGrfBridgeExports({
            em_openttd_rescan_newgrfs: () => {
                bridge.calls.rescans += 1;
                setTimeout(() => bridge.setLocal({ scan_completed: true, scan_in_progress: false, scan_generation: 5, grfs: [{ grfid: 'a1b2c3d4' }] }), 30);
                return 1;
            },
        });
        const env = loadPreJs({ bridgeExports: bridge.exports });
        env.runPreRun();
        env.syncfsCalls[0].finish(null);
        env.runPostRun();
        const result = await env.window.openttdNewGRF.rescanNewGRFs({ timeoutMs: 250 });
        assert.equal(bridge.calls.rescans, 1);
        assert.equal(result.scan_generation, 5);
        assert.equal(result.grfs[0].grfid, 'a1b2c3d4');
    });

    test('forwards content lookup, fallback selection, cancellation and status calls', () => {
        const bridge = makeNewGrfBridgeExports();
        const env = loadPreJs({ bridgeExports: bridge.exports });
        env.runPreRun();
        env.syncfsCalls[0].finish(null);
        env.runPostRun();
        const items = [{ grfid: 'a1b2c3d4', engine_md5: '1'.repeat(32) }];
        assert.equal(env.window.openttdNewGRF.lookupMissingNewGRFs(items), true);
        assert.equal(bridge.calls.lookups.length, 1);
        assert.equal(bridge.calls.lookups[0][0].grfid, items[0].grfid);
        assert.deepEqual(JSON.parse(JSON.stringify(env.window.openttdNewGRF.startContentDownload())), { started: true, files: 2, bytes: 99 });
        assert.deepEqual(bridge.calls.downloads, [1]);
        env.window.openttdNewGRF.startContentDownload({ useFallback: false });
        assert.deepEqual(bridge.calls.downloads, [1, 0]);
        assert.equal(env.window.openttdNewGRF.cancelContentDownload(), true);
        assert.equal(bridge.calls.cancels, 1);
        assert.equal(env.window.openttdNewGRF.getContentStatus().lookup_active, false);
        assert.equal(env.window.openttdNewGRF.getNetworkStatus().networking, false);
    });

    test('lookupMissingNewGRFs forwards only auto-downloadable entries', () => {
        const bridge = makeNewGrfBridgeExports();
        const env = loadPreJs({ bridgeExports: bridge.exports });
        env.runPreRun();
        env.syncfsCalls[0].finish(null);
        env.runPostRun();
        const api = env.window.openttdNewGRF;
        const items = [
            { grfid: 'a1b2c3d4', source: 'private', canAutoDownload: true, engine_md5: '1'.repeat(32) },
            { grfid: '01020304', source: 'local', canAutoDownload: true, engine_md5: '1'.repeat(32) },
            { grfid: '11223344', source: 'bananas', canAutoDownload: false, engine_md5: '1'.repeat(32) },
            { grfid: '55667788', source: 'bananas', canAutoDownload: true, engine_md5: '1'.repeat(32) },
        ];
        assert.equal(api.lookupMissingNewGRFs(items.slice(0, 3)), false);
        assert.equal(bridge.calls.lookups.length, 0);
        assert.equal(api.lookupMissingNewGRFs(items), true);
        assert.deepEqual(JSON.parse(JSON.stringify(bridge.calls.lookups)), [[items[3]]]);
    });

    test('flushStorage resolves after sync and rejects sync failures', async () => {
        const env = loadPreJs({ bridgeExports: makeNewGrfBridgeExports().exports });
        env.runPreRun();
        env.syncfsCalls[0].finish(null);
        env.runPostRun();
        const pending = env.window.openttdNewGRF.flushStorage();
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(env.syncfsCalls.length, 2);
        env.syncfsCalls[1].finish(null);
        await pending;

        const failedEnv = loadPreJs({ bridgeExports: makeNewGrfBridgeExports().exports });
        failedEnv.runPreRun();
        failedEnv.syncfsCalls[0].finish(null);
        failedEnv.runPostRun();
        const failed = failedEnv.window.openttdNewGRF.flushStorage();
        await new Promise((resolve) => setTimeout(resolve, 0));
        const syncError = new Error('storage sync failed');
        failedEnv.syncfsCalls[1].finish(syncError);
        await assert.rejects(failed, (err) => err === syncError);

        const initialLoadFailedEnv = loadPreJs({ bridgeExports: makeNewGrfBridgeExports().exports });
        const initialLoadError = new Error('initial storage sync failed');
        initialLoadFailedEnv.runPreRun();
        initialLoadFailedEnv.syncfsCalls[0].finish(initialLoadError);
        initialLoadFailedEnv.runPostRun();
        await assert.rejects(initialLoadFailedEnv.window.openttdNewGRF.flushStorage());
    });
});

describe('os/emscripten/pre.js Phase D2 1-click resolver', () => {
    const entry = (id, source = 'bananas', extra = {}) => ({ grfid: id, engine_md5: '1'.repeat(32), params: [], source, download_bytes: 20, license_ref: 'test', ...extra });
    const manifest = (newgrfs = [], extra = {}) => ({ schema: 1, room_id: 'room', build_id: 'dev', world_generation: 1, preset_revision: 'rev', newgrfs, ...extra });
    function boot(options = {}) {
        const bridge = makeNewGrfBridgeExports();
        const mem = options.mem || createMockMemFs();
        const env = loadPreJs({ memFs: mem, cryptoImpl: webcrypto, bridgeExports: bridge.exports, navigatorImpl: options.navigator || { locks: createMockLockManager() } });
        env.runPreRun(); env.syncfsCalls[0].finish(null); env.runPostRun();
        return { env, api: env.window.openttdNewGRF, bridge, mem };
    }
    async function hash(bytes) { return Buffer.from(await webcrypto.subtle.digest('SHA-256', bytes)).toString('hex'); }
    function response(url, bytes, status = 200) { return { status, url: new URL(url, 'http://localhost/openttd.html').href, redirected: false, type: 'basic', headers: { get: () => 'application/octet-stream' }, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }; }
    async function redistributable(id, bytes, url = `/${id}.tar`) { return entry(id, 'redistributable', { archive_url: url, sha256: await hash(bytes), download_bytes: bytes.byteLength }); }
    function installMocks(api, bridge, entries, calls) {
        api.flushStorage = async () => { calls.push('flush'); };
        api.rescanNewGRFs = async () => { calls.push('rescan'); bridge.setLocal({ scan_completed: true, scan_in_progress: false, scan_generation: 5, grfs: entries }); };
        api.connectGame = async () => { calls.push('connect'); return true; };
    }
    test('quota handles sufficient, insufficient, unavailable and invalid inputs', async () => {
        const { api } = boot({ navigator: { storage: { estimate: async () => ({ usage: 40, quota: 150 }) } } });
        assert.equal((await api.checkStorageQuota(20, { saveHeadroomBytes: 10 })).status, 'ok');
        const q = await api.checkStorageQuota(60, { saveHeadroomBytes: 10 });
        assert.equal(q.status, 'insufficient'); assert.equal(q.requiredBytes, 130); assert.equal(q.shortfallBytes, 20);
        assert.equal((await boot().api.checkStorageQuota(1)).status, 'unavailable');
        await assert.rejects(api.checkStorageQuota(-1), /downloadBytes/);
    });
    test('build mismatch, empty preset, and quota and lock gates', async () => {
        const { api, env } = boot({ navigator: { storage: { estimate: async () => ({ usage: 5, quota: 5 }) } } });
        const mismatch = await api.prepareRoomJoin(manifest([], { build_id: 'v2' }), { buildRedirectBase: '/builds/' });
        assert.equal(mismatch.blockReason, 'build_mismatch'); assert.equal(mismatch.buildCheck.redirectUrl, '/builds/v2/');
        assert.equal((await api.prepareRoomJoin(manifest())).canProceed, true);
        const m = manifest([entry('aabbccdd')]);
        env.window.openttd_fs_tab_locked = true;
        assert.equal((await api.prepareRoomJoin(m, { skipBaNaNaSLookup: true })).blockReason, 'tab_locked');
        env.window.openttd_fs_tab_locked = false;
        assert.equal((await api.prepareRoomJoin(m, { skipBaNaNaSLookup: true })).blockReason, 'quota_insufficient');
    });
    test('lookup resolves transitive dependencies and blocks missing, manual and invalid entries', async () => {
        const { api, bridge } = boot();
        const a = entry('aabbccdd'), b = entry('11223344');
        api.lookupMissingNewGRFs = () => true;
        api.getContentStatus = () => ({ lookup_active: false, items: [
            { ...a, id: 1, filesize: 50, state: 0, dependencies: [2] },
            { id: 2, filesize: 30, state: 2, dependencies: [3, 4] },
            { id: 3, filesize: 10, state: 0, dependencies: [] },
            { id: 4, filesize: 40, state: 3, dependencies: [] },
        ] });
        let plan = await api.prepareRoomJoin(manifest([a]));
        assert.equal(plan.canProceed, true); assert.equal(plan.totalDownloadCount, 3); assert.equal(plan.totalDownloadBytes, 90); assert.equal(plan.quota.downloadBytes, 90); assert.equal(plan.dependencies.length, 2);
        plan = await api.prepareRoomJoin(manifest([a, b]));
        assert.equal(plan.blockReason, 'manual_required'); assert.equal(plan.items[1].bananasMissing, true);
        assert.equal((await api.prepareRoomJoin(manifest([entry('22334455', 'private')]))).blockReason, 'manual_required');
        bridge.setLocal({ scan_completed: true, grfs: [{ grfid: a.grfid, engine_md5: a.engine_md5, invalid: true }] });
        assert.equal((await api.prepareRoomJoin(manifest([a]))).blockReason, 'manual_required');
    });
    test('retries transient responses, preserves old versions, flushes, verifies and connects', async () => {
        const bytes = makeUstarTarBytes([{ name: 'content/a.grf', bytes: '12345678' }]);
        const a = await redistributable('aabbccdd', bytes);
        const root = '/home/web_user/.openttd/content_download/newgrf';
        const mem = createMockMemFs({ [`${root}/aabbccdd-22222222.tar`]: 'older version' });
        const { api, bridge } = boot({ mem }); const calls = [];
        installMocks(api, bridge, [a], calls);
        let requests = 0;
        const result = await api.executeRoomJoin(manifest([a]), { retryBaseDelayMs: 0, skipGenerationCheck: true, fetchImpl: async (url) => response(url, bytes, ++requests === 1 ? 503 : 200), requestJoinSession: async () => { calls.push('ticket'); return { connectionString: 'server' }; } });
        assert.equal(result.ok, true); assert.equal(requests, 2);
        assert.deepEqual(calls, ['flush', 'rescan', 'ticket', 'connect']);
        assert.ok(mem.files.has(`${root}/aabbccdd-22222222.tar`)); assert.ok(mem.files.has(`${root}/aabbccdd-11111111.tar`));
    });
    test('rejects unsafe tar paths and links without writing', async () => {
        for (const tar of [makeUstarTarBytes([{ name: '../evil.grf', bytes: 'x' }]), makeUstarTarBytes([{ name: 'link', bytes: '', typeFlag: 50 }])]) {
            const a = await redistributable('aabbccdd', tar), { api, mem } = boot();
            const result = await api.executeRoomJoin(manifest([a]), { fetchImpl: async (url) => response(url, tar) });
            assert.equal(result.stage, 'download_failed'); assert.equal(result.downloadedPackages.length, 0);
            assert.equal([...mem.files.keys()].some((name) => name.endsWith('.tar')), false);
        }
    });
    test('bounded concurrent downloads retain successful packages on 404', async () => {
        const bytes = makeUstarTarBytes([{ name: 'safe.grf', bytes: '12345678' }]);
        const a = await redistributable('aabbccdd', bytes), b = await redistributable('11223344', bytes);
        const { api, bridge } = boot(); const calls = []; installMocks(api, bridge, [a], calls);
        let running = 0, peak = 0;
        const result = await api.executeRoomJoin(manifest([a, b]), { maxConcurrency: 2, fetchImpl: async (url) => { running++; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 5)); running--; return response(url, bytes, url.includes('11223344') ? 404 : 200); } });
        assert.equal(peak, 2); assert.equal(result.stage, 'download_failed');
        assert.equal(result.downloadedPackages[0].grfid, a.grfid); assert.equal(result.failedPackages[0].grfid, b.grfid);
        assert.deepEqual(calls, ['flush', 'rescan']);
    });
    test('cancellation during BaNaNaS download invokes cancel', async () => {
        const { api } = boot(); const ctrl = new AbortController(); let cancels = 0;
        api.lookupMissingNewGRFs = () => true;
        api.getContentStatus = () => ({ lookup_active: false, download_active: true, total_files: 1, files_completed: 0, items: [] });
        api.startContentDownload = () => ({ started: true }); api.cancelContentDownload = () => { cancels++; return true; };
        const plan = await api.prepareRoomJoin(manifest([entry('aabbccdd')]), { skipBaNaNaSLookup: true });
        const result = await api.executeRoomJoin(plan, { skipBaNaNaSLookup: true, signal: ctrl.signal, onProgress: (ev) => { if (ev.stage === 'downloading') ctrl.abort(); } });
        assert.equal(result.stage, 'cancelled'); assert.equal(result.cancelled, true); assert.equal(cancels, 1);
    });
    test('changed generation and failed verification prevent connecting', async () => {
        const bytes = makeUstarTarBytes([{ name: 'safe.grf', bytes: '12345678' }]); const a = await redistributable('aabbccdd', bytes);
        for (const change of [true, false]) {
            const { api, bridge } = boot(); const calls = []; installMocks(api, bridge, change ? [a] : [], calls);
            const result = await api.executeRoomJoin(manifest([a]), { fetchImpl: async (url) => response(url, bytes), connectionString: 'server', fetchLatestManifest: async () => manifest([a], { world_generation: 2 }) });
            assert.equal(result.stage, change ? 'world_generation_changed' : 'verification_failed');
            assert.equal(calls.includes('connect'), false);
            if (change) { assert.equal(result.latestManifest.world_generation, 2); assert.ok(result.latestPlan); }
        }
    });
    test('lookup reports never-connected and unresolved dependency failures', async () => {
        const { api } = boot(); api.lookupMissingNewGRFs = () => true;
        api.getContentStatus = () => ({ lookup_active: false, connected: false, lookup_received: 0, items: [] });
        assert.equal((await api.prepareRoomJoin(manifest([entry('aabbccdd')]))).blockReason, 'lookup_failed');
        api.getContentStatus = () => ({ lookup_active: false, connected: true, lookup_received: 1, unresolved_dependencies: 1, items: [] });
        assert.equal((await api.prepareRoomJoin(manifest([entry('aabbccdd')]))).blockReason, 'lookup_failed');
    });
    test('BaNaNaS progress ignores old disconnect and preserves only installed items on failure', async () => {
        const { api, bridge } = boot(); const a = entry('aabbccdd'), b = entry('11223344'); const calls = [], events = [];
        installMocks(api, bridge, [a], calls); let step = 0;
        api.getContentStatus = () => { step++; if (step === 1) return { download_generation: 1, disconnected: true, download_active: true, bytes_downloaded: 0, files_completed: 0, total_files: 2, items: [] }; if (step === 2) return { download_generation: 2, download_active: true, bytes_downloaded: 20, files_completed: 0, total_files: 2, items: [] }; return { download_generation: 2, disconnected: true, download_active: false, bytes_downloaded: 40, files_completed: 1, total_files: 2, items: [{ ...a, state: 3 }, { ...b, state: 2 }] }; };
        api.startContentDownload = () => ({ started: true, download_generation: 2 });
        const plan = await api.prepareRoomJoin(manifest([a, b]), { skipBaNaNaSLookup: true });
        api.lookupMissingNewGRFs = () => true;
        // Skip the extra lookup while exercising the prepared plan.
        plan.items.forEach(item => { item.bananasResolved = true; });
        const result = await api.executeRoomJoin(plan, { maxRetries: 0, onProgress: ev => events.push(ev) });
        assert.equal(result.stage, 'download_failed'); assert.equal(result.downloadedPackages.length, 1); assert.equal(result.downloadedPackages[0].grfid, a.grfid);
        assert.ok(calls.includes('flush')); assert.ok(events.some(ev => ev.percent === 50)); assert.ok(events.some(ev => ev.percent === 100));
    });
    test('stalled BaNaNaS transfer is cancelled and start errors are visible', async () => {
        const { api } = boot(); const plan = await api.prepareRoomJoin(manifest([entry('aabbccdd')]), { skipBaNaNaSLookup: true }); plan.items[0].bananasResolved = true;
        let cancels = 0; api.getContentStatus = () => ({ download_active: true, files_completed: 0, total_files: 1, items: [] }); api.cancelContentDownload = () => { cancels++; };
        api.startContentDownload = () => ({ started: true });
        let result = await api.executeRoomJoin(plan, { maxRetries: 0, downloadTimeoutMs: 0 });
        assert.equal(cancels, 1); assert.match(result.failedPackages[0].reason, /stalled/);
        api.startContentDownload = () => ({ started: false, error: 'dependencies_unresolved' });
        result = await api.executeRoomJoin(plan, { maxRetries: 0 }); assert.match(result.failedPackages[0].reason, /dependencies_unresolved/);
    });
    test('generation check is required and manifest fetch is hardened; late abort returns cancellation', async () => {
        const bytes = makeUstarTarBytes([{ name: 'a.grf', bytes: '12345678' }]), a = await redistributable('aabbccdd', bytes);
        for (const mode of ['required', 'manifest', 'abort', 'ticket']) {
            const { api, bridge } = boot(); const calls = []; installMocks(api, bridge, [a], calls); const ctrl = new AbortController(); let manifestOptions;
            const options = { connectionString: 'server', signal: ctrl.signal, fetchImpl: async (url, opts) => { if (url === '/manifest') { manifestOptions = opts; return { ...response(url, bytes), json: async () => manifest([a]) }; } return response(url, bytes); } };
            if (mode === 'manifest') options.manifestUrl = '/manifest';
            if (mode === 'abort') options.fetchLatestManifest = async () => { ctrl.abort(); throw Object.assign(new Error('aborted'), { name: 'AbortError' }); };
            if (mode === 'ticket') { options.fetchLatestManifest = async () => manifest([a]); options.requestJoinSession = async () => { ctrl.abort(); throw Object.assign(new Error('aborted'), { name: 'AbortError' }); }; }
            const result = await api.executeRoomJoin(manifest([a]), options);
            if (mode === 'required') { assert.equal(result.stage, 'generation_check_required'); assert.ok(!calls.includes('connect')); }
            if (mode === 'manifest') { assert.equal(result.ok, true); assert.equal(manifestOptions.cache, 'no-store'); assert.equal(manifestOptions.redirect, 'error'); }
            if (mode === 'abort' || mode === 'ticket') { assert.equal(result.stage, 'cancelled'); assert.equal(result.cancelled, true); assert.equal(result.ok, false); }
        }
    });
    test('redistributable validates response and size and replaces only the same version', async () => {
        const bytes = makeUstarTarBytes([{ name: 'a.grf', bytes: '12345678' }]), a = await redistributable('aabbccdd', bytes); const root = '/home/web_user/.openttd/content_download/newgrf';
        for (const mode of ['hash', 'redirect', 'html', 'size', 'replace']) {
            const mem = createMockMemFs({ [`${root}/aabbccdd-11111111.tar`]: 'old same', [`${root}/aabbccdd-22222222.tar`]: 'old other' }); const { api, bridge } = boot({ mem }); installMocks(api, bridge, [a], []); let opts;
            const item = { ...a, ...(mode === 'hash' ? { sha256: '0'.repeat(64) } : {}), ...(mode === 'size' ? { download_bytes: bytes.length + 1 } : {}) };
            const result = await api.executeRoomJoin(manifest([item]), { fetchImpl: async (url, options) => { opts = options; const res = response(url, bytes); if (mode === 'redirect') res.redirected = true; if (mode === 'html') res.headers = { get: () => 'text/html' }; return res; } });
            assert.equal(opts.redirect, 'error'); assert.equal(opts.credentials, 'same-origin');
            if (mode === 'replace') { assert.equal(result.ok, true); assert.ok(mem.files.has(`${root}/aabbccdd-22222222.tar`)); assert.equal([...mem.files.keys()].some(path => /11111111-\d+\.tar$/.test(path)), false); }
            else assert.equal(result.stage, 'download_failed');
        }
    });

    test('changed generation looks up fresh BaNaNaS dependencies', async () => {
        const bytes = makeUstarTarBytes([{ name: 'a.grf', bytes: '12345678' }]), a = await redistributable('aabbccdd', bytes), b = entry('11223344');
        const { api, bridge } = boot(); installMocks(api, bridge, [a], []); let lookups = 0;
        api.lookupMissingNewGRFs = () => { lookups++; return true; };
        api.getContentStatus = () => ({ lookup_active: false, connected: true, lookup_received: 1, items: [{ ...b, id: 1, state: 1, filesize: 25, dependencies: [2] }, { id: 2, state: 2, filesize: 15 }] });
        const result = await api.executeRoomJoin(manifest([a]), { fetchImpl: async url => response(url, bytes), fetchLatestManifest: async () => manifest([a, b], { world_generation: 2 }) });
        assert.equal(result.stage, 'world_generation_changed'); assert.equal(lookups, 1); assert.equal(result.latestPlan.dependencies.length, 1); assert.equal(result.latestPlan.totalDownloadBytes, 40);
    });
    test('BaNaNaS progress resets the stall timer', async () => {
        const { api, bridge } = boot(), a = entry('aabbccdd'); installMocks(api, bridge, [a], []);
        const plan = await api.prepareRoomJoin(manifest([a]), { skipBaNaNaSLookup: true }); plan.items[0].bananasResolved = true;
        let reads = 0, cancels = 0; api.startContentDownload = () => ({ started: true }); api.cancelContentDownload = () => { cancels++; };
        api.getContentStatus = () => { reads++; return { download_active: reads < 4, bytes_downloaded: Math.min(20, (reads - 1) * 10), files_completed: reads < 4 ? 0 : 1, total_files: 1, items: [{ ...a, state: reads < 4 ? 2 : 3 }] }; };
        const result = await api.executeRoomJoin(plan, { downloadTimeoutMs: 80, maxRetries: 0 });
        assert.equal(result.ok, true); assert.equal(cancels, 0);
    });

});

describe('os/emscripten/pre.js Phase D3 local NewGRF fallback importer', () => {
    const root = '/home/web_user/.openttd/newgrf';
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const entry = { grfid: 'aabbccdd', engine_md5: '1'.repeat(32), params: [], source: 'private', download_bytes: 8, license_ref: 'test' };
    const manifest = { schema: 1, room_id: 'room', build_id: 'dev', world_generation: 1, preset_revision: 'rev', newgrfs: [entry] };
    function boot(storage) {
        const bridge = makeNewGrfBridgeExports(), mem = createMockMemFs();
        const env = loadPreJs({ memFs: mem, cryptoImpl: webcrypto, bridgeExports: bridge.exports, navigatorImpl: { locks: createMockLockManager(), storage } });
        env.runPreRun(); env.syncfsCalls[0].finish(null); env.runPostRun();
        const api = env.window.openttdNewGRF;
        api.flushStorage = async () => {};
        api.rescanNewGRFs = async () => bridge.getLocal();
        return { env, api, bridge, mem };
    }
    test('imports and classifies a local GRF after flush and rescan', async () => {
        const { api, bridge, mem } = boot(), calls = [];
        assert.equal(api.classifyManifest(manifest).summary.manual_only, 1);
        api.flushStorage = async () => { calls.push('flush'); };
        api.rescanNewGRFs = async () => { calls.push('rescan'); bridge.setLocal({ scan_completed: true, grfs: [entry] }); return bridge.getLocal(); };
        const result = await api.importLocalNewGRF(' custom.grf ', bytes, { manifest });
        assert.equal(result.ok, true); assert.equal(result.path, `${root}/custom.grf`);
        assert.equal(result.sha256, Buffer.from(await webcrypto.subtle.digest('SHA-256', bytes)).toString('hex'));
        assert.equal(result.sizeBytes, 8); assert.equal(result.matchedCount, 1); assert.equal(result.classification.summary.installed, 1);
        assert.deepEqual(calls, ['flush', 'rescan']); assert.ok(mem.files.has(result.path));
        assert.equal([...mem.files.keys()].some(path => path.endsWith('.part')), false);
    });
    test('rejects insufficient quota before creating files', async () => {
        const { api, mem } = boot({ estimate: async () => ({ usage: 0, quota: 1024 }) });
        const result = await api.importLocalNewGRF('a.grf', bytes);
        assert.equal(result.code, 'quota_insufficient'); assert.equal(result.ok, false);
        assert.equal(mem.files.size, 0);
    });
    test('reuses identical files without staging or flushing and reports persisted rescan errors', async () => {
        const { api, mem } = boot();
        const first = await api.importLocalNewGRF('a.grf', bytes);
        let flushes = 0; api.flushStorage = async () => { flushes++; };
        const second = await api.importLocalNewGRF('a.grf', bytes);
        assert.equal(second.reused, true); assert.equal(second.filename, first.filename);
        assert.equal(flushes, 0); assert.equal(mem.files.size, 1);
        api.rescanNewGRFs = async () => { throw new Error('scan error'); };
        const failed = await api.importLocalNewGRF('b.grf', bytes);
        assert.equal(failed.ok, false); assert.equal(failed.persisted, true); assert.equal(failed.code, 'rescan_failed');
        assert.match(failed.error, /scan error/); assert.equal(flushes, 1);
    });
    test('renames staging file into place', async () => {
        const { api, mem, env } = boot(); const moves = [];
        env.window.FS.rename = (from, to) => { moves.push([from, to]); mem.files.set(to, mem.files.get(from)); mem.files.delete(from); };
        const result = await api.importLocalNewGRF('a.grf', bytes);
        assert.equal(result.ok, true); assert.equal(moves.length, 1);
        assert.match(moves[0][0], /\/\.staging\/.*\.part$/); assert.equal(moves[0][1], `${root}/a.grf`);
    });
    test('warns when the imported file does not satisfy the manifest', async () => {
        const { api } = boot();
        const result = await api.importLocalNewGRF('unrelated.grf', bytes, { manifest });
        assert.equal(result.ok, true); assert.equal(result.matchedManifest, false); assert.ok(result.warning);
    });
    test('unrelated reimport does not match another installed manifest entry', async () => {
        const { api, bridge } = boot();
        const required = { ...manifest, newgrfs: [entry, { ...entry, grfid: '11223344' }] };
        bridge.setLocal({ scan_completed: true, grfs: [{ ...entry, filename: 'a.grf' }, { ...entry, grfid: '55667788', filename: 'x.grf' }] });
        const first = await api.importLocalNewGRF('x.grf', bytes, { manifest: required });
        const second = await api.importLocalNewGRF('x.grf', bytes, { manifest: required });
        for (const result of [first, second]) { assert.equal(result.matchedManifest, false); assert.ok(result.warning); }
        assert.equal(second.reused, true);
    });
    test('accepts valid TAR and rejects traversal and links before writing', async () => {
        const valid = boot();
        assert.equal((await valid.api.importLocalNewGRF('content.tar', makeUstarTarBytes([{ name: 'dir/a.grf', bytes: '12345678' }]))).ok, true);
        for (const tar of [makeUstarTarBytes([{ name: '../escape.grf', bytes: 'x' }]), makeUstarTarBytes([{ name: 'link', bytes: '', typeFlag: 50 }])]) {
            const { api, mem } = boot();
            assert.equal((await api.importLocalNewGRF('bad.tar', tar)).code, 'invalid_tar');
            assert.equal([...mem.files.keys()].some(path => path.startsWith(root + '/')), false);
        }
    });
    test('validates names and payload sizes', async () => {
        const { api } = boot();
        for (const name of ['../evil.grf', 'foo.zip', 'a/b.grf', '.grf', 'a\\b.grf']) assert.equal((await api.importLocalNewGRF(name, bytes)).code, 'invalid_name');
        for (const payload of [new Uint8Array(), new Uint8Array(7), new Uint8Array(128 * 1024 * 1024 + 1), null]) assert.equal((await api.importLocalNewGRF('a.grf', payload)).code, 'invalid_payload');
    });
    test('serializes concurrent imports and preserves collisions', async () => {
        const { api, mem } = boot(), other = new Uint8Array([8, 7, 6, 5, 4, 3, 2, 1]);
        const [first, second] = await Promise.all([api.importLocalNewGRF('custom.grf', bytes), api.importLocalNewGRF('custom.grf', other)]);
        assert.equal(first.filename, 'custom.grf'); assert.equal(second.filename, 'custom-1.grf');
        assert.deepEqual([...mem.files.get(first.path).bytes], [...bytes]); assert.deepEqual([...mem.files.get(second.path).bytes], [...other]);
    });
    test('gates failed load, lock, and runtime readiness', async () => {
        const { api, env } = boot();
        env.window.openttd_fs_tab_locked = true; assert.equal((await api.importLocalNewGRF('a.grf', bytes)).code, 'tab_locked');
        env.window.openttd_fs_load_failed = true; assert.equal((await api.importLocalNewGRF('a.grf', bytes)).code, 'load_failed');
        env.window.openttd_fs_load_failed = false; env.window.openttd_fs_tab_locked = false; api.isAvailable = () => false;
        assert.equal((await api.importLocalNewGRF('a.grf', bytes)).code, 'not_ready');
    });
    test('rolls back a file if flush fails', async () => {
        const { api, mem } = boot(); api.flushStorage = async () => { throw new Error('sync error'); };
        const result = await api.importLocalNewGRF('a.grf', bytes);
        assert.equal(result.code, 'flush_failed'); assert.match(result.error, /sync error/); assert.equal(mem.files.has(`${root}/a.grf`), false);
    });
    test('requires generation check when an installed preset needs no downloads', async () => {
        const { api, bridge } = boot(); bridge.setLocal({ scan_completed: true, grfs: [entry] });
        for (let i = 0; i < 2; i++) {
            const result = await api.executeRoomJoin(manifest, { connectionString: 'server' });
            assert.equal(result.stage, 'generation_check_required'); assert.equal(result.downloadedPackages.length, 0);
        }
    });
});

describe('os/emscripten/pre.js OpenSFX browser audio controls (Phase F1)', () => {
    const opensfxPath = 'baseset/opensfx-1.0.3.tar';
    const opensfxBytes = makeUstarTarBytes([{ name: 'opensfx/sound.dat', bytes: 'sound-data' }]);
    const opensfxSha = createHash('sha256').update(opensfxBytes).digest('hex');
    const manifest = { optional_assets: { opensfx: { id: 'opensfx-1.0.3', path: opensfxPath, bytes: opensfxBytes.byteLength, sha256: opensfxSha } } };
    const responseFor = (bytes) => ({
        status: 200,
        redirected: false,
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    });
    function audioContext() {
        return {
            state: 'suspended',
            async resume() { this.state = 'running'; },
            async suspend() { this.state = 'suspended'; },
        };
    }

    test('returns unavailable when manifest has no optional OpenSFX entry', async () => {
        const env = loadPreJs();
        const result = await env.window.openttdAudio.enableOpenSFX({ manifest: {} });
        assert.equal(result.ok, false);
        assert.equal(result.reason, 'unavailable');
        assert.match(result.message, /OpenSFX not staged/);
    });

    test('verifies tar digest, hydrates MEMFS, activates OpenSFX, and resumes AudioContext', async () => {
        const calls = [];
        const context = audioContext();
        const env = loadPreJs({
            protocol: 'https:',
            memFs: createMockMemFs(),
            cryptoImpl: webcrypto,
            fetchImpl: async (url, options) => {
                calls.push({ url, options });
                return responseFor(opensfxBytes);
            },
            bridgeExports: {
                em_openttd_activate_opensfx: () => { calls.push('activate'); return 1; },
                em_openttd_set_audio_paused: (paused) => { calls.push(['pause', paused]); return 1; },
                em_openttd_get_audio_status_json: () => JSON.stringify({ driver: 'sdl', sound_set: 'OpenSFX', paused: false }),
            },
        });
        env.Module.SDL2 = { audioContext: context };
        env.window.openttd_fs_tab_locked = true;

        const result = await env.window.openttdAudio.enableOpenSFX({ manifest, priority: 'low' });
        assert.equal(result.ok, true);
        assert.equal(result.status.sound_set, 'OpenSFX');
        assert.equal(result.status.contextState, 'running');
        assert.deepEqual(Array.from(env.memFs.files.get('/baseset/opensfx-1.0.3.tar').bytes), Array.from(opensfxBytes));
        assert.ok(calls[0].url.endsWith('/baseset/opensfx-1.0.3.tar'));
        assert.equal(calls[0].options.redirect, 'error');
        assert.equal(calls[0].options.cache, 'default');
        assert.equal(calls[0].options.priority, 'low');
        assert.ok(calls.includes('activate'));
        assert.ok(calls.some((call) => Array.isArray(call) && call[0] === 'pause' && call[1] === 0));

        await env.window.openttdAudio.setMuted(true);
        assert.equal(context.state, 'suspended');
        await env.window.openttdAudio.setMuted(false);
        assert.equal(context.state, 'running');
        assert.deepEqual(calls.filter((call) => Array.isArray(call) && call[0] === 'pause').map((call) => call[1]), [0, 1, 0]);
    });

    test('detects OpenSFX in Emscripten FS and Cache API, and reports a cold cache', async () => {
        const memFs = createMockMemFs();
        const env = loadPreJs({ memFs });
        assert.equal(await env.window.openttdAudio.isOpenSfxCached(), false);
        env.window.caches = { match: async () => null };
        assert.equal(await env.window.openttdAudio.isOpenSfxCached(), false);
        env.window.caches.match = async (path) => {
            assert.equal(path, './baseset/opensfx-1.0.3.tar');
            return { ok: true };
        };
        assert.equal(await env.window.openttdAudio.isOpenSfxCached(), true);
        memFs.FS.writeFile('/baseset/opensfx-1.0.3.tar', new Uint8Array([1, 2, 3]));
        assert.equal(await env.window.openttdAudio.isOpenSfxCached(), true);
    });

    test('bounds hanging AudioContext resume and suspend, and consumes late rejections', async () => {
        const env = loadPreJs();
        env.Module.SDL2 = { audioContext: { state: 'suspended', resume: () => new Promise(() => {}) } };
        const result = await env.window.openttdAudio.resumeContext(25);
        assert.deepEqual({ ...result }, { ok: false, state: 'suspended', timedOut: true });
        let rejectResume; let rejectSuspend;
        const context = { state: 'suspended', resume: () => new Promise((_resolve, reject) => { rejectResume = reject; }), suspend: () => new Promise((_resolve, reject) => { rejectSuspend = reject; }) };
        env.Module.SDL2.audioContext = context;
        assert.equal((await env.window.openttdAudio.resumeContext(10)).timedOut, true);
        context.state = 'running';
        assert.equal((await env.window.openttdAudio.suspendContext(10)).timedOut, true);
        rejectResume(new Error('late resume rejection')); rejectSuspend(new Error('late suspend rejection'));
        await new Promise((resolve) => setTimeout(resolve, 0));
    });

    test('exposes mobile text and touch bridges for pinch, pan, and build gestures', async () => {
        const bridgeCalls = [];
        const env = loadPreJs({ navigatorImpl: { maxTouchPoints: 1 }, bridgeExports: {
            em_openttd_send_text_input: (value) => { bridgeCalls.push(['text', value]); return 1; },
            em_openttd_send_key: (value) => { bridgeCalls.push(['key', value]); return 1; },
            em_openttd_set_gui_scale: (value) => { bridgeCalls.push(['scale', value]); return 1; },
        } });
        const mobile = env.window.openttdMobile;
        assert.equal(mobile.isTouchDevice(), true);
        assert.equal(mobile.getTouchMode(), 'pan');
        assert.equal(mobile.setTouchMode('build'), 'build');
        assert.equal(mobile.setTouchMode('pan'), 'pan');
        const focus = [];
        const off = mobile.onTextFocusChange((active) => focus.push(active));
        mobile.onTextInputFocus(true); mobile.onTextInputFocus(false); off(); mobile.onTextInputFocus(true);
        assert.deepEqual(focus, [true, false]);
        mobile.sendTextInput('héllo'); mobile.sendKey(1); mobile.setGuiScale(125);
        assert.deepEqual(bridgeCalls, [['text', 'héllo'], ['key', 1], ['scale', 125]]);
        const listeners = new Map(), emitted = [];
        const canvas = { addEventListener(type, fn) { listeners.set(type, fn); }, removeEventListener(type) { listeners.delete(type); }, dispatchEvent(event) { emitted.push(event); return true; } };
        const uninstall = mobile.installCanvasTouchBridge(canvas);
        mobile.installCanvasTouchBridge(canvas);
        const touch = (x, y) => ({ clientX: x, clientY: y });
        const event = (touches, changedTouches = touches) => ({ touches, changedTouches, preventDefault() { this.prevented = true; } });
        const mouseEvents = () => emitted.filter((e) => ['mousemove', 'mousedown', 'mouseup'].includes(e.type));
        const assertPressPair = (x, y, button, buttons) => {
            const events = mouseEvents();
            const downIndex = events.findIndex((e) => e.type === 'mousedown' && e.clientX === x && e.clientY === y && e.button === button && e.buttons === buttons);
            assert.ok(downIndex > 0, `expected mousedown ${button} at ${x},${y}`);
            assert.equal(events[downIndex - 1].type, 'mousemove');
            assert.equal(events[downIndex - 1].clientX, x); assert.equal(events[downIndex - 1].clientY, y);
            assert.equal(events[downIndex - 1].button, 0); assert.equal(events[downIndex - 1].buttons, 0);
        };
        listeners.get('touchstart')(event([touch(10, 10), touch(30, 10)]));
        listeners.get('touchmove')(event([touch(0, 10), touch(50, 10)]));
        assert.equal(emitted.some((e) => e.type === 'wheel' && e.deltaY === -120), true);
        listeners.get('touchend')(event([]));
        mobile.setTouchMode('pan');
        emitted.length = 0;
        listeners.get('touchstart')(event([touch(10, 10)])); listeners.get('touchmove')(event([touch(30, 14)])); listeners.get('touchend')(event([], [touch(30, 14)]));
        assert.equal(emitted.some((e) => e.type === 'mousedown' && e.button === 2), true);
        assert.equal(emitted.some((e) => e.type === 'mousemove' && e.buttons === 2), true);
        assertPressPair(10, 10, 2, 2);
        assert.equal(mouseEvents().filter((e) => e.type === 'mouseup').length, 1);
        mobile.setTouchMode('build');
        emitted.length = 0;
        listeners.get('touchstart')(event([touch(5, 5)])); listeners.get('touchmove')(event([touch(22, 5)])); listeners.get('touchend')(event([], [touch(22, 5)]));
        assert.equal(emitted.some((e) => e.type === 'mousedown' && e.button === 0), true);
        assert.equal(emitted.some((e) => e.type === 'mousemove' && e.buttons === 1), true);
        assertPressPair(5, 5, 0, 1);
        emitted.length = 0;
        listeners.get('touchstart')(event([touch(8, 8)])); listeners.get('touchend')(event([], [touch(8, 8)]));
        assertPressPair(8, 8, 0, 1);
        emitted.length = 0;
        listeners.get('touchstart')(event([touch(2, 3)])); listeners.get('touchmove')(event([touch(12, 3)]));
        listeners.get('touchstart')(event([touch(12, 3), touch(22, 3)]));
        assert.equal(mouseEvents().filter((e) => e.type === 'mouseup').length, 1);
        const beforeAfterPinch = mouseEvents().length;
        listeners.get('touchend')(event([touch(12, 3)], [touch(22, 3)]));
        listeners.get('touchmove')(event([touch(15, 3)]));
        listeners.get('touchend')(event([], [touch(15, 3)]));
        assert.equal(mouseEvents().length, beforeAfterPinch);
        emitted.length = 0;
        listeners.get('touchstart')(event([touch(10, 10), touch(30, 10)]));
        listeners.get('touchend')({ targetTouches: [], touches: [touch(5, 5)], changedTouches: [touch(30, 10)], preventDefault() {} });
        listeners.get('touchstart')(event([touch(8, 8)])); listeners.get('touchend')(event([], [touch(8, 8)]));
        assert.equal(mouseEvents().filter((e) => e.type === 'mousedown' && e.button === 0).length, 1);
        emitted.length = 0;
        listeners.get('touchstart')(event([touch(1, 1)])); listeners.get('touchmove')(event([touch(12, 1)]));
        listeners.get('touchcancel')(event([]));
        assert.equal(mouseEvents().filter((e) => e.type === 'mouseup').length, 1);
        assert.equal(mouseEvents().filter((e) => e.type === 'mousedown').length, 1);
        mobile.setTouchMode('pan');
        emitted.length = 0;
        listeners.get('touchstart')(event([touch(1, 1)])); listeners.get('touchend')(event([], [touch(1, 1)]));
        assertPressPair(1, 1, 0, 1);
        emitted.length = 0;
        listeners.get('touchstart')(event([touch(4, 6)]));
        await new Promise((resolve) => setTimeout(resolve, 470));
        assertPressPair(4, 6, 2, 2);
        assert.equal(mouseEvents().filter((e) => e.type === 'mouseup').length, 1);
        emitted.length = 0;
        listeners.get('touchstart')(event([touch(100, 100)])); listeners.get('touchmove')(event([touch(103, 102)]));
        await new Promise((resolve) => setTimeout(resolve, 470));
        listeners.get('touchend')(event([], [touch(103, 102)]));
        assert.equal(mouseEvents().filter((e) => e.type === 'mousedown' && e.button === 2).length, 1);
        assert.equal(mouseEvents().filter((e) => e.type === 'mouseup' && e.button === 2).length, 1);
        assert.equal(mouseEvents().some((e) => e.type === 'mousedown' && e.button === 0), false);
        uninstall(); assert.equal(listeners.size, 0);
    });

    test('routes mobile list scroll, two-finger pan, smart build drag, and placement preview', () => {
        let touchFlags = 2;
        const bridgeCalls = [];
        const order = [];
        const env = loadPreJs({ navigatorImpl: { maxTouchPoints: 1 }, bridgeExports: {
            em_openttd_get_touch_context: (x, y) => { bridgeCalls.push(['context', x, y]); return touchFlags; },
            em_openttd_cancel_place_tool: () => { bridgeCalls.push(['cancel-place']); order.push('cancel-place'); return 1; },
        } });
        const mobile = env.window.openttdMobile;
        mobile.setTouchMode('build');
        const listeners = new Map(), emitted = [];
        const canvas = { addEventListener(type, fn) { listeners.set(type, fn); }, removeEventListener(type) { listeners.delete(type); }, dispatchEvent(event) { emitted.push(event); if (event.type === 'mouseup') order.push(`mouseup-${event.button}`); return true; } };
        mobile.installCanvasTouchBridge(canvas);
        const touch = (x, y) => ({ clientX: x, clientY: y });
        const event = (touches, changedTouches = touches) => ({ touches, changedTouches, preventDefault() {} });
        const fire = (type, touches, changed) => listeners.get(type)(event(touches, changed));
        const mouseEvents = () => emitted.filter((e) => ['mousemove', 'mousedown', 'mouseup'].includes(e.type));

        // A slowly accumulating two-finger pan crosses the threshold from its original midpoint.
        touchFlags = 0;
        emitted.length = 0;
        fire('touchstart', [touch(10, 10), touch(30, 10)]);
        for (let i = 1; i <= 10; i++) fire('touchmove', [touch(10 + i * 4, 10), touch(30 + i * 4, 10)]);
        fire('touchend', []);
        assert.ok(mouseEvents().some((e) => e.type === 'mousedown' && e.button === 2));
        assert.ok(mouseEvents().some((e) => e.type === 'mousemove' && e.buttons === 2));
        assert.ok(mouseEvents().some((e) => e.type === 'mouseup' && e.button === 2));

        // Scrollable horizontal swipes are movement, never tap clicks.
        touchFlags = 2;
        emitted.length = 0;
        fire('touchstart', [touch(10, 10)]);
        fire('touchmove', [touch(110, 10)]);
        fire('touchend', [], [touch(110, 10)]);
        assert.equal(mouseEvents().filter((e) => e.type === 'mousedown' || e.type === 'mouseup').length, 0);

        // Aborting a live build drag cancels the C++ place tool before releasing LMB.
        touchFlags = 5;
        emitted.length = 0; order.length = 0;
        fire('touchstart', [touch(10, 10)]);
        fire('touchmove', [touch(20, 10)]);
        fire('touchstart', [touch(20, 10), touch(40, 10)]);
        fire('touchend', []);
        assert.deepEqual(order.slice(0, 2), ['cancel-place', 'mouseup-0']);
        assert.equal(bridgeCalls.at(-1)[0], 'cancel-place');

        touchFlags = 2;
        fire('touchstart', [touch(20, 20)]);
        fire('touchmove', [touch(20, 65)]);
        fire('touchmove', [touch(20, 100)]);
        fire('touchend', [], [touch(20, 100)]);
        assert.ok(emitted.some((e) => e.type === 'wheel'));
        assert.equal(mouseEvents().some((e) => e.type === 'mousedown' && e.button === 2), false);

        touchFlags = 0;
        emitted.length = 0;
        fire('touchstart', [touch(10, 10), touch(30, 10)]);
        fire('touchmove', [touch(0, 10), touch(45, 10)]);
        fire('touchmove', [touch(15, 25), touch(60, 25)]);
        fire('touchmove', [touch(25, 35), touch(70, 35)]);
        fire('touchend', []);
        assert.ok(mouseEvents().some((e) => e.type === 'mousedown' && e.button === 2));
        assert.ok(mouseEvents().some((e) => e.type === 'mousemove' && e.buttons === 2));
        assert.ok(mouseEvents().some((e) => e.type === 'mouseup' && e.button === 2));
        assert.ok(emitted.some((e) => e.type === 'wheel' && e.deltaY === -120));

        emitted.length = 0;
        touchFlags = 1;
        fire('touchstart', [touch(10, 10)]); fire('touchmove', [touch(30, 10)]); fire('touchend', [], [touch(30, 10)]);
        assert.ok(mouseEvents().some((e) => e.type === 'mousedown' && e.button === 2));
        emitted.length = 0;
        touchFlags = 5;
        fire('touchstart', [touch(10, 10)]); fire('touchmove', [touch(30, 10)]); fire('touchend', [], [touch(30, 10)]);
        assert.ok(mouseEvents().some((e) => e.type === 'mousedown' && e.button === 0));

        const previews = [];
        mobile.onPlacementPreviewChange((state) => previews.push({ ...state }));
        touchFlags = 13;
        emitted.length = 0;
        fire('touchstart', [touch(50, 60)]); fire('touchend', [], [touch(50, 60)]);
        assert.deepEqual(mouseEvents().map((e) => e.type), ['mousemove']);
        assert.deepEqual(previews.at(-1), { active: true, x: 50, y: 60 });
        assert.equal(mobile.confirmPendingPlacement(), true);
        assert.deepEqual(mouseEvents().map((e) => e.type), ['mousemove', 'mousemove', 'mousedown', 'mouseup']);
        assert.deepEqual(previews.at(-1), { active: false, x: 0, y: 0 });

        // Confirm revalidates the placement context after the preview is shown.
        emitted.length = 0;
        touchFlags = 13;
        fire('touchstart', [touch(50, 60)]); fire('touchend', [], [touch(50, 60)]);
        touchFlags = 1;
        emitted.length = 0;
        assert.equal(mobile.confirmPendingPlacement(), false);
        assert.equal(mouseEvents().length, 0);
        assert.equal(mobile.getPendingPlacement(), null);

        let centerTile = 'tile-a';
        env.window.openttdBookmarks = { getWorldView: () => ({ center_tile: centerTile }) };
        touchFlags = 13;
        fire('touchstart', [touch(50, 60)]); fire('touchend', [], [touch(50, 60)]);
        centerTile = 'tile-b';
        emitted.length = 0;
        assert.equal(mobile.confirmPendingPlacement(), false);
        assert.equal(mouseEvents().length, 0);
        assert.equal(mobile.getPendingPlacement(), null);
        env.window.openttdBookmarks = undefined;

        // In pan mode, starting a one-finger pan clears an existing preview.
        mobile.setTouchMode('pan');
        touchFlags = 13;
        fire('touchstart', [touch(50, 60)]); fire('touchend', [], [touch(50, 60)]);
        assert.ok(mobile.getPendingPlacement());
        fire('touchstart', [touch(10, 10)]);
        fire('touchmove', [touch(30, 10)]);
        assert.equal(mobile.getPendingPlacement(), null);
        assert.deepEqual(previews.at(-1), { active: false, x: 0, y: 0 });
        fire('touchend', [], [touch(30, 10)]);
        mobile.setTouchMode('build');

        emitted.length = 0;
        fire('touchstart', [touch(50, 60)]); fire('touchend', [], [touch(50, 60)]);
        assert.equal(mobile.getPendingPlacement().x, 50);
        fire('touchstart', [touch(10, 10)]); fire('touchmove', [touch(30, 10)]); fire('touchend', [], [touch(30, 10)]);
        assert.equal(mobile.getPendingPlacement(), null);
        fire('touchstart', [touch(50, 60)]); fire('touchend', [], [touch(50, 60)]);
        assert.equal(mobile.cancelPendingPlacement(), true);
        assert.ok(bridgeCalls.some((call) => call[0] === 'cancel-place'));
        assert.deepEqual(previews.at(-1), { active: false, x: 0, y: 0 });
    });

    test('rejects tampered OpenSFX bytes before writing or activating', async () => {
        let activated = false;
        const calls = [];
        const tampered = opensfxBytes.slice();
        tampered[tampered.length - 1] = 1;
        const env = loadPreJs({
            memFs: createMockMemFs(),
            cryptoImpl: webcrypto,
            fetchImpl: async (url, options) => { calls.push({ url, options }); return responseFor(tampered); },
            bridgeExports: { em_openttd_activate_opensfx: () => { activated = true; return 1; } },
        });
        env.window.openttd_fs_tab_locked = true;
        const result = await env.window.openttdAudio.enableOpenSFX({ manifest });
        assert.equal(result.ok, false);
        assert.match(result.message, /SHA-256 mismatch/);
        assert.ok(calls[0].url.endsWith('/baseset/opensfx-1.0.3.tar'));
        assert.equal(env.memFs.files.has('/baseset/opensfx-1.0.3.tar'), false);
        assert.equal(activated, false);
    });

    test('discards a corrupt cached OpenSFX tar and downloads the verified copy', async () => {
        const corrupt = opensfxBytes.slice();
        corrupt[512] ^= 1;
        const memFs = createMockMemFs({ ['/baseset/opensfx-1.0.3.tar']: { bytes: corrupt } });
        const unlinked = [];
        const originalUnlink = memFs.FS.unlink;
        memFs.FS.unlink = (filePath) => { unlinked.push(filePath); return originalUnlink(filePath); };
        let fetchCount = 0;
        const env = loadPreJs({
            memFs,
            cryptoImpl: webcrypto,
            fetchImpl: async () => { fetchCount += 1; return responseFor(opensfxBytes); },
            bridgeExports: {
                em_openttd_activate_opensfx: () => 1,
                em_openttd_set_audio_paused: () => 1,
                em_openttd_get_audio_status_json: () => JSON.stringify({ driver: 'sdl', sound_set: 'OpenSFX', paused: false }),
            },
        });
        env.window.openttd_fs_tab_locked = true;
        const result = await env.window.openttdAudio.enableOpenSFX({ manifest });
        assert.equal(result.ok, true);
        assert.equal(fetchCount, 1);
        assert.deepEqual(unlinked, ['/baseset/opensfx-1.0.3.tar']);
        assert.deepEqual(Array.from(memFs.files.get('/baseset/opensfx-1.0.3.tar').bytes), Array.from(opensfxBytes));
    });

    test('uses verified Web Audio playback, parallel prefetch, autoplay unlock, visibility pause, and fail-closed assets', async () => {
        const trackBytes = new TextEncoder().encode('audio-track');
        const trackSha = createHash('sha256').update(trackBytes).digest('hex');
        const archive = makeUstarTarBytes([{ name: 'openmsx-0.4.2/music/openmsx-0.4.2/tttheme2.mid', bytes: 'midi' }]);
        const archiveSha = createHash('sha256').update(archive).digest('hex');
        const trackData = trackBytes.buffer.slice(trackBytes.byteOffset, trackBytes.byteOffset + trackBytes.byteLength);
        const archiveData = archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.byteLength);
        const manifestEntry = { id: 'openmsx-0.4.2', path: 'baseset/openmsx-0.4.2.tar', bytes: archive.length, sha256: archiveSha, tracks: { 'openmsx-0.4.2/tttheme2.mid': { path: 'music/openmsx-0.4.2/tttheme2.mp3', bytes: trackBytes.length, sha256: trackSha } } };
        const manifest = { optional_assets: { openmsx: manifestEntry } };
        const calls = [];
        let automaticPrefetchCalls = 0;
        let failTrack = false;
        const env = loadPreJs({
            memFs: createMockMemFs(), cryptoImpl: webcrypto,
            openttdWebShell: { triggerOpenMsxPrefetch() { automaticPrefetchCalls += 1; } },
            fetchImpl: async (url) => {
                calls.push(url);
                if (!url.endsWith('.tar') && failTrack) throw new Error('track network failure');
                const data = url.endsWith('.tar') ? archiveData : trackData;
                return { ok: true, status: 200, redirected: false, url, headers: { get: () => 'application/x-tar' }, arrayBuffer: async () => data.slice(0) };
            },
            bridgeExports: { em_openttd_activate_openmsx: () => 1 },
        });
        const music = env.window.openttdMusic;
        assert.equal(automaticPrefetchCalls, 1);
        const waitLoaded = async (api) => {
            await api.whenTitleAudioReady();
            while (api.getStatus().loading || (api.getStatus().autoplayPending && api.getStatus().contextState === 'running')) {
                await new Promise((r) => setTimeout(r, 5));
            }
            await new Promise((resolve) => setImmediate(resolve));
        };
        const prefetched = await music.prefetchOpenMSX({ manifest });
        assert.equal(prefetched.ok, true);
        assert.equal(calls.length, 2);
        assert.equal(calls.filter((url) => url.endsWith('.tar')).length, 1);
        assert.equal(calls.filter((url) => url.endsWith('.mp3')).length, 1);
        const enabled = await music.enableOpenMSX({ manifest });
        assert.equal(enabled.ok, true, enabled.message);
        assert.equal(enabled.trackCount, 1);
        assert.equal(env.memFs.files.has('/baseset/openmsx-0.4.2/music/openmsx-0.4.2/tttheme2.mid'), true);
        music.playSong('tttheme2.mid', 'Theme', true);
        await waitLoaded(music);
        assert.equal(calls.length, 2);
        assert.equal(env.getAudioElCount(), 0);
        assert.equal(music.getStatus().backend, 'webaudio');
        assert.equal(music.getStatus().contextState, 'running');
        assert.equal(env.getMusicContext().sources.at(-1).loop, true);
        music.setVolume(32);
        assert.ok(Math.abs(env.getMusicContext().gains[0].gain.value - 32 / 127) < 1e-12);
        assert.equal(env.getMusicContext().sources.at(-1).loop, true);
        assert.equal(music.getStatus().volume, 32);
        const musicCtx = env.getMusicContext();
        music.setEnabled(false);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(musicCtx.sources.at(-1).stopped, true);
        assert.equal(musicCtx.state, 'suspended');
        music.setEnabled(true);
        await waitLoaded(music);
        assert.equal(music.isSongPlaying(), true);
        await env.window.openttdAudio.setMuted(true);
        assert.equal(musicCtx.state, 'running');
        assert.equal(music.isSongPlaying(), true);
        await env.window.openttdAudio.setMuted(false);
        assert.equal(musicCtx.state, 'running');
        music.stopSong();

        const early = loadPreJs({ memFs: createMockMemFs(), cryptoImpl: webcrypto, fetchImpl: async (url) => ({ status: 200, redirected: false, url, arrayBuffer: async () => url.endsWith('.tar') ? archiveData.slice(0) : trackData.slice(0) }), bridgeExports: { em_openttd_activate_openmsx: () => 1 } });
        early.dispatchWindowEvent('pointerdown');
        assert.equal(early.getMusicContext().state, 'running');
        await early.window.openttdMusic.enableOpenMSX({ manifest });
        early.window.openttdMusic.playSong('tttheme2.mid', 'Theme', false);
        await waitLoaded(early.window.openttdMusic);
        assert.equal(early.window.openttdMusic.getStatus().autoplayPending, false);
        assert.equal(early.getMusicContext().sources.at(-1).started, true);

        const pending = loadPreJs({ memFs: createMockMemFs(), cryptoImpl: webcrypto, fetchImpl: async (url) => ({ status: 200, redirected: false, url, arrayBuffer: async () => url.endsWith('.tar') ? archiveData.slice(0) : trackData.slice(0) }), bridgeExports: { em_openttd_activate_openmsx: () => 1 } });
        await pending.window.openttdMusic.enableOpenMSX({ manifest });
        pending.dispatchWindowEvent('pointerdown');
        pending.getMusicContext().resume = () => Promise.reject(new Error('unlock blocked'));
        pending.getMusicContext().state = 'suspended';
        pending.window.openttdMusic.playSong('tttheme2.mid', 'Theme', false);
        await waitLoaded(pending.window.openttdMusic);
        assert.equal(pending.window.openttdMusic.getStatus().autoplayPending, true);
        pending.getMusicContext().resume = function() { this.state = 'running'; return Promise.resolve(); };
        pending.dispatchWindowEvent('touchend');
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(pending.window.openttdMusic.getStatus().autoplayPending, false);

        music.playSong('tttheme2.mid', 'Theme', false);
        await waitLoaded(music);
        env.getMusicContext().sources.at(-1).onended();
        assert.equal(music.getStatus().ended, true);
        assert.equal(music.isSongPlaying(), false);
        music.playSong('tttheme2.mid', 'Theme', true);
        await waitLoaded(music);
        env.dispatchDocumentEvent('visibilitychange', true);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(env.getMusicContext().state, 'suspended');
        env.dispatchDocumentEvent('visibilitychange', false);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(env.getMusicContext().state, 'running');
        assert.equal(music.getStatus().ended, false);

        const ctx = env.getMusicContext();
        const normalDecode = ctx.decodeAudioData;
        const sourceCountBeforeStaleDecode = ctx.sources.length;
        let finishDecode;
        ctx.decodeAudioData = () => new Promise((resolve) => { finishDecode = resolve; });
        music.playSong('tttheme2.mid', 'Stale', false);
        while (!finishDecode) await new Promise((r) => setTimeout(r, 5));
        music.stopSong();
        finishDecode({ decoded: true });
        ctx.decodeAudioData = normalDecode;
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(music.getStatus().autoplayPending, false);
        assert.equal(music.getStatus().currentFilename, '');
        assert.equal(ctx.sources.length, sourceCountBeforeStaleDecode);

        assert.equal(music.playSong('openmsx-0.4.2/not-staged.mid', 'Missing Track'), true);
        assert.equal(music.isSongPlaying(), true);

        music.playSong('tttheme2.mid', 'Interrupted', true);
        await waitLoaded(music);
        ctx.state = 'interrupted';
        assert.equal(music.isSongPlaying(), true);
        assert.equal(music.getStatus().ended, false);
        ctx.state = 'running';

        let resumeCalls = 0;
        const resumeContext = ctx.resume;
        ctx.resume = function() { resumeCalls += 1; return resumeContext.call(this); };
        env.dispatchDocumentEvent('visibilitychange', true);
        ctx.state = 'running';
        env.dispatchDocumentEvent('visibilitychange', false);
        await new Promise((resolve) => setImmediate(resolve));
        assert.ok(resumeCalls >= 1);
        ctx.resume = () => Promise.reject(new Error('visibility resume blocked'));
        env.dispatchDocumentEvent('visibilitychange', true);
        env.dispatchDocumentEvent('visibilitychange', false);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(music.getStatus().autoplayPending, true);
        ctx.resume = resumeContext;
        env.dispatchWindowEvent('pointerdown');
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(music.getStatus().autoplayPending, false);

        const throwingContext = loadPreJs({ cryptoImpl: webcrypto, fetchImpl: async (url) => ({ status: 200, redirected: false, url, arrayBuffer: async () => url.endsWith('.tar') ? archiveData.slice(0) : trackData.slice(0) }), bridgeExports: { em_openttd_activate_openmsx: () => 1 } });
        await throwingContext.window.openttdMusic.enableOpenMSX({ manifest });
        throwingContext.window.AudioContext = class { constructor() { throw new Error('AudioContext blocked'); } };
        assert.doesNotThrow(() => throwingContext.dispatchWindowEvent('pointerdown'));
        assert.doesNotThrow(() => throwingContext.window.openttdMusic.playSong('tttheme2.mid', 'Blocked', false));

        failTrack = true;
        for (let i = 0; i < 3; i += 1) {
            music.playSong('tttheme2.mid', 'Error Track', false);
            await waitLoaded(music);
        }
        assert.equal(music.getStatus().missingCurrentTrack, true);
        assert.equal(music.getStatus().ended, false);
        assert.equal(env.getAudioElCount(), 0);

        const tampered = loadPreJs({ cryptoImpl: webcrypto, fetchImpl: async (url) => ({ status: 200, redirected: false, url, arrayBuffer: async () => url.endsWith('.tar') ? archiveData.slice(0) : new TextEncoder().encode('tampered').buffer }) });
        const tamperedResult = await tampered.window.openttdMusic.prefetchOpenMSX({ manifest });
        assert.equal(tamperedResult.ok, false);
        for (const badEntry of [{ name: 'openmsx-0.4.2/../escape', bytes: 'bad' }, { name: 'openmsx-0.4.2/link', bytes: '', typeFlag: 50 }]) {
            const badArchive = makeUstarTarBytes([badEntry]);
            const badData = badArchive.buffer.slice(badArchive.byteOffset, badArchive.byteOffset + badArchive.byteLength);
            const badEnv = loadPreJs({ cryptoImpl: webcrypto, fetchImpl: async (url) => ({ status: 200, redirected: false, url, arrayBuffer: async () => badData.slice(0) }) });
            const badManifest = { optional_assets: { openmsx: { ...manifestEntry, bytes: badArchive.length, sha256: createHash('sha256').update(badArchive).digest('hex') } } };
            const result = await badEnv.window.openttdMusic.enableOpenMSX({ manifest: badManifest });
            assert.equal(result.ok, false);
            assert.match(result.message, /Unsafe OpenMSX archive path|Unsupported OpenMSX archive entry type/);
        }
        assert.equal(env.windowListenerOptions.get('pointerdown').capture, true);
        assert.equal(env.windowListenerOptions.get('touchend').capture, true);
    });
});
