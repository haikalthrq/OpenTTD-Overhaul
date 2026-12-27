import assert from 'node:assert/strict';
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

function loadPreJs({
    protocol = 'http:',
    search = '',
    config = undefined,
    onSyncFsError = undefined,
    syncfsImpl = null,
    createPeerImpl = null,
    setTimeoutImpl = null,
    onReload = null,
    onBootstrapFailed = null,
    onBootstrapReload = null,
} = {}) {
    const logs = { log: [], warn: [], error: [] };
    const addedServers = [];
    const runDeps = new Map();
    const syncfsCalls = [];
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
        addRunDependency(id) {
            runDeps.set(id, (runDeps.get(id) || 0) + 1);
        },
        removeRunDependency(id) {
            runDeps.set(id, (runDeps.get(id) || 0) - 1);
        },
        cwrap(name, _ret, _args) {
            assert.equal(name, 'em_openttd_add_server');
            return (serverStr) => addedServers.push(serverStr);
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
    if (onSyncFsError) Module.onSyncFsError = onSyncFsError;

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

    const sandbox = {
        Module,
        FS: {
            mkdir() {},
            mount() {},
            syncfs: defaultSyncfs,
        },
        IDBFS: {},
        SOCKFS,
        UTF8ToString: () => '',
        document: {
            addEventListener() {},
            removeEventListener() {},
        },
        location: {
            protocol,
            search,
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
        setTimeout: setTimeoutImpl || setTimeout,
        clearTimeout,
        open() {},
    };
    sandbox.window = sandbox;
    if (config !== undefined) {
        sandbox.OPENTTD_CONFIG = config;
    }

    const context = vm.createContext(sandbox);
    vm.runInContext(PRE_JS_SOURCE, context, { filename: PRE_JS_PATH });

    function runPreRun() {
        for (const fn of Module.preRun) fn();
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
    };
}

describe('os/emscripten/pre.js solo behavior', () => {
    test('preserves solo defaults when no gateway or config is supplied', () => {
        const env = loadPreJs({ protocol: 'http:', search: '' });
        assert.deepEqual(env.Module.arguments, ['-mnull', '-snull', '-vsdl']);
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
            '-mnull',
            '-snull',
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
        assert.deepEqual(envV6.Module.arguments, ['-mnull', '-snull', '-vsdl', '-n', '[::1]:3979']);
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
            '-mnull',
            '-snull',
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

        // Invalid server disables gateway route & add_server (including non-canonical IPv4 leading zeros, L-R2-5).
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
        ]) {
            const env = loadPreJs({
                protocol: 'http:',
                search: `?gateway=ws://127.0.0.1:18082/ws&server=${encodeURIComponent(badServer)}&join=1`,
            });
            assert.equal(env.Module.websocket.url('127.0.0.1', 3979, 'tcp'), null, badServer);
            assert.deepEqual(env.Module.arguments, ['-mnull', '-snull', '-vsdl'], badServer);
            env.runPreRun();
            env.window.openttd_server_list();
            assert.deepEqual(env.addedServers, [], badServer);
        }

        // Invalid join & debug rejected; join=1 without gateway ignored.
        const badArgs = loadPreJs({
            protocol: 'http:',
            search: `?join=${encodeURIComponent('127.0.0.1:3979;rm')}&debug=${encodeURIComponent('NET=3')}`,
        });
        assert.deepEqual(badArgs.Module.arguments, ['-mnull', '-snull', '-vsdl']);

        const flagLikeJoin = loadPreJs({
            protocol: 'http:',
            search: `?join=${encodeURIComponent('-f')}&debug=${encodeURIComponent('a'.repeat(65))}`,
        });
        assert.deepEqual(flagLikeJoin.Module.arguments, ['-mnull', '-snull', '-vsdl']);

        const joinWithoutGateway = loadPreJs({ protocol: 'http:', search: '?join=1' });
        assert.deepEqual(joinWithoutGateway.Module.arguments, ['-mnull', '-snull', '-vsdl']);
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
            assert.deepEqual(env.Module.arguments, ['-mnull', '-snull', '-vsdl'], dbg);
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
            assert.deepEqual(env.Module.arguments, ['-mnull', '-snull', '-vsdl', '-d', dbg], dbg);
            assert.equal(env.logs.warn.length, 0, `Unexpected warning for valid debug=${dbg}`);
        }
    });

    test('treats join=false, join=0, and numeric 0 as disabled (L1)', () => {
        for (const search of ['?join=false', '?join=0']) {
            const env = loadPreJs({
                protocol: 'http:',
                search: `?gateway=ws://127.0.0.1:18082/ws&${search.slice(1)}`,
            });
            assert.deepEqual(env.Module.arguments, ['-mnull', '-snull', '-vsdl'], search);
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
            assert.deepEqual(env.Module.arguments, ['-mnull', '-snull', '-vsdl'], String(joinVal));
            assert.equal(env.logs.warn.length, 0, String(joinVal));
        }
    });

    test('allows bracketed IPv6 literal in join parameter (L2)', () => {
        const env = loadPreJs({
            protocol: 'https:',
            search: `?gateway=${encodeURIComponent('wss://gw.example.com/ws/test')}&join=${encodeURIComponent('[::1]:3979')}`,
        });
        assert.deepEqual(env.Module.arguments, ['-mnull', '-snull', '-vsdl', '-n', '[::1]:3979']);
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
        assert.match(msgEl.innerHTML, /browser storage/i);
        assert.doesNotMatch(msgEl.innerHTML, /Internet connection/i);

        // Download bootstrap failure retains connectivity guidance.
        sandbox.Module.onBootstrapFailed();
        assert.match(msgEl.innerHTML, /Internet connection/i);
    });
});
