import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PRE_JS_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'os/emscripten/pre.js'), 'utf8');
const WEB_SHELL_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'os/emscripten/web_shell.js'), 'utf8');
const PRE_ROUTER_SOURCE = PRE_JS_SOURCE.slice(0, PRE_JS_SOURCE.indexOf('\n\nModule.preRun.push'));

function loadPreRouter({ protocol = 'https:', host = 'game.example' } = {}) {
    const logs = { log: [], warn: [], error: [] };
    const Module = { arguments: [] };
    const sandbox = {
        Module,
        location: { protocol, host, search: '' },
        URL,
        URLSearchParams,
        console: {
            log: (...args) => logs.log.push(args),
            warn: (...args) => logs.warn.push(args),
            error: (...args) => logs.error.push(args),
        },
    };
    sandbox.window = sandbox;
    const context = vm.createContext(sandbox);
    vm.runInContext(PRE_ROUTER_SOURCE, context, { filename: 'os/emscripten/pre.js' });

    const methodStart = PRE_JS_SOURCE.indexOf('connectGame: async function(connectionString, options) {');
    const methodEnd = PRE_JS_SOURCE.indexOf('\n        getNetworkStatus:', methodStart);
    assert.ok(methodStart !== -1 && methodEnd > methodStart, 'connectGame method exists');
    const methodSource = PRE_JS_SOURCE.slice(methodStart + 'connectGame: '.length, methodEnd).trim().replace(/,\s*$/, '');
    vm.runInContext('var testConnectGame = ' + methodSource + ';', context, { filename: 'connectGame method' });
    return { context, window: sandbox, Module, logs };
}

class MockElement {
    constructor(tag = 'div', id = '') {
        this.tagName = tag.toUpperCase();
        this.id = id;
        this.textContent = '';
        this.innerHTML = '';
        this.className = '';
        this.hidden = false;
        this.disabled = false;
        this.open = false;
        this.returnValue = '';
        this.value = '';
        this.files = [];
        this.dataset = {};
        this.style = {};
        this.children = [];
        this.listeners = new Map();
        this.attributes = {};
        this._body = null;
    }
    addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
    }
    dispatch(type, event = {}) {
        for (const listener of this.listeners.get(type) || []) listener.call(this, { target: this, ...event });
    }
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
    removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx !== -1) this.children.splice(idx, 1);
        child.parentNode = null;
        return child;
    }
    get firstChild() { return this.children[0] || null; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    removeAttribute(name) { delete this.attributes[name]; if (name === 'value') this.value = ''; }
    querySelector(selector) {
        if (selector !== '.dialog-body') return null;
        if (!this._body) {
            this._body = new MockElement('div', 'dialog-body');
            this._body.scrollHeight = 0;
            this._body.clientHeight = 0;
            this._body.scrollTop = 0;
        }
        return this._body;
    }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatch('close'); }
    focus() {}
    getBoundingClientRect() { return { left: 0, right: 500, top: 0, bottom: 500 }; }
}

function makeResponse(status, data) {
    return { status, ok: status >= 200 && status < 300, json: async () => data };
}

function loadWebShell({ fetchImpl, locationHash = '', sessionValues = {} } = {}) {
    const elements = new Map();
    const body = new MockElement('body', 'body');
    const notifications = [];
    const windowListeners = new Map();
    const intervalCallbacks = new Map();
    let nextInterval = 1;
    const sessionStorage = {
        getItem(key) { return Object.prototype.hasOwnProperty.call(sessionValues, key) ? sessionValues[key] : null; },
        setItem(key, value) { sessionValues[key] = String(value); },
    };
    const document = {
        body,
        getElementById(id) {
            if (id === 'source-code-link') return null;
            if (!elements.has(id)) elements.set(id, new MockElement(id === 'newgrf-join-dialog' || id === 'saves-dialog' ? 'dialog' : 'div', id));
            return elements.get(id);
        },
        createElement(tag) { return new MockElement(tag); },
        createTextNode(value) { const node = new MockElement('#text'); node.textContent = String(value); return node; },
        ariaNotify(message) { notifications.push(message); },
    };
    const Module = {};
    const networkState = { connected: true };
    const sessionSets = [];
    const connectCalls = [];
    const roomSession = {
        setSession(opts) { sessionSets.push(opts); return { active: true }; },
        getStatus() { return { active: sessionSets.length > 0 }; },
    };
    const newGrf = {
        async waitForInitialSync() {},
        async prepareRoomJoin(manifest) {
            return {
                manifest,
                canProceed: true,
                items: [],
                dependencies: [],
                totalDownloadCount: 0,
                totalDownloadBytes: 0,
                classification: { summary: {} },
                quota: { status: 'available', availableBytes: 1024, quotaBytes: 2048, requiredBytes: 0 },
                buildCheck: {},
            };
        },
        async executeRoomJoin(plan, options) {
            await options.fetchLatestManifest(plan.manifest.room_id);
            const params = await options.requestJoinSession({ manifest: plan.manifest, plan });
            const connected = await newGrf.connectGame(params.connectionString, { clientName: params.clientName, role: params.role });
            return { ok: connected, connected: Boolean(connected), plan };
        },
        async connectGame(connectionString, options) {
            connectCalls.push({ connectionString, options });
            return true;
        },
        getNetworkStatus() { return { ...networkState }; },
    };
    const sandbox = {
        Module,
        document,
        navigator: { onLine: true },
        location: { protocol: 'https:', host: 'client.example', pathname: '/openttd.html', hash: locationHash },
        sessionStorage,
        fetch: fetchImpl,
        URL,
        URLSearchParams,
        AbortController,
        CustomEvent: class { constructor(type, opts) { this.type = type; this.detail = opts.detail; } },
        addEventListener(type, fn) {
            if (!windowListeners.has(type)) windowListeners.set(type, []);
            windowListeners.get(type).push(fn);
        },
        dispatchEvent(event) { for (const fn of windowListeners.get(event.type) || []) fn(event); },
        requestAnimationFrame(fn) { fn(); },
        setInterval(fn, ms) { assert.equal(ms, 300); const id = nextInterval++; intervalCallbacks.set(id, fn); return id; },
        clearInterval(id) { intervalCallbacks.delete(id); },
        setTimeout,
        clearTimeout,
        console: { log() {}, warn() {}, error() {} },
    };
    sandbox.window = sandbox;
    sandbox.openttdNewGRF = newGrf;
    sandbox.openttdRoomSession = roomSession;
    const context = vm.createContext(sandbox);
    vm.runInContext(WEB_SHELL_SOURCE, context, { filename: 'os/emscripten/web_shell.js' });
    return {
        window: sandbox,
        elements,
        Module,
        notifications,
        sessionValues,
        sessionSets,
        connectCalls,
        networkState,
        intervalCallbacks,
        get: (id) => document.getElementById(id),
    };
}

async function waitFor(predicate) {
    for (let i = 0; i < 50; i++) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assert.fail('condition did not become true');
}

describe('ticketed WebSocket room router', () => {
    test('keeps ticket strings out of status and logs, consumes query then join exactly once', async () => {
        const env = loadPreRouter();
        const queryTicket = 'query-secret-0001';
        const joinTicket = 'join-secret-0001';
        const status = env.window.openttdRoomSession.setSession({
            roomId: 'rm_0123456789abcdef',
            gatewayBaseUrl: '/ws/rooms/rm_0123456789abcdef',
            queryTicket,
            joinTicket,
        });
        assert.equal(status.active, true);
        assert.equal(status.hasQueryTicket, true);
        assert.equal(status.hasJoinTicket, true);
        assert.equal(JSON.stringify(status).includes(queryTicket), false);
        assert.equal(JSON.stringify(status).includes(joinTicket), false);

        assert.equal(env.Module.websocket.url('content.openttd.org', 3978, 'tcp'), 'wss://bananas-server.openttd.org/');
        const queryUrl = env.Module.websocket.url('localhost', 3979, 'tcp');
        assert.match(queryUrl, /\?purpose=query&ticket=query-secret-0001$/);

        env.window.openttdNewGRF = {
            async waitForInitialSync() {},
            ensureClientName() { return true; },
        };
        let connectSocketUrl = null;
        env.context.getNewGrfBridge = () => () => {
            connectSocketUrl = env.Module.websocket.url('127.0.0.1', 3979, 'tcp');
            return 1;
        };
        await env.context.testConnectGame('127.0.0.1:3979', { clientName: 'Pemain' });
        assert.equal(env.window.openttdRoomSession.getStatus().pendingJoin, false);
        assert.match(connectSocketUrl, /\?purpose=join&ticket=join-secret-0001$/);
        assert.equal(env.Module.websocket.url('127.0.0.1', 3979, 'tcp'), null);
        const loggedText = JSON.stringify([env.logs.log, env.logs.warn]);
        assert.equal(loggedText.includes(queryTicket), false);
        assert.equal(loggedText.includes(joinTicket), false);
    });

    test('rejects insecure remote, query, fragment, and credential gateway URLs on HTTPS', () => {
        const env = loadPreRouter();
        const base = { roomId: 'rm_0123456789abcdef', queryTicket: 'ticket-test' };
        const isTypeError = (err) => err && err.name === 'TypeError';
        assert.throws(() => env.window.openttdRoomSession.setSession({ ...base, gatewayBaseUrl: 'ws://remote.example/ws' }), isTypeError);
        assert.throws(() => env.window.openttdRoomSession.setSession({ ...base, gatewayBaseUrl: 'wss://gateway.example/ws?token=bad' }), isTypeError);
        assert.throws(() => env.window.openttdRoomSession.setSession({ ...base, gatewayBaseUrl: 'wss://gateway.example/ws#fragment' }), isTypeError);
        assert.throws(() => env.window.openttdRoomSession.setSession({ ...base, gatewayBaseUrl: 'wss://user:pass@gateway.example/ws' }), isTypeError);
    });
});

describe('lobby handoff and room rejoin', () => {
    test('parses only strict room hashes', () => {
        const env = loadWebShell();
        assert.equal(env.window.openttdWebShell.parseRoomLaunchHash('#room=rm_0123456789abcdef'), 'rm_0123456789abcdef');
        assert.equal(env.window.openttdWebShell.parseRoomLaunchHash('#room=../admin'), null);
        assert.equal(env.window.openttdWebShell.parseRoomLaunchHash('#room=rm_1234&invite=secret'), null);
        assert.equal(env.window.openttdWebShell.parseRoomLaunchHash('#room=%2e%2e'), null);
    });

    test('fetches manifest with invite, opens consent, requests a session ticket, and connects', async () => {
        const roomId = 'rm_0123456789abcdef';
        const calls = [];
        const manifest = { room_id: roomId, build_id: 'build-a', world_generation: 7, preset_revision: 2 };
        const fetchImpl = async (url, options = {}) => {
            calls.push({ url, options });
            if (url.endsWith('/manifest')) return makeResponse(200, manifest);
            if (url.endsWith('/api/auth/session')) return makeResponse(201, { token: 'auth-generated', user: { display_name: 'Mira' } });
            if (url.endsWith('/sessions')) {
                return makeResponse(201, {
                    gateway_ws_url: 'wss://gateway.example/ws/room',
                    query_ticket: 'query-ticket-1',
                    join_ticket: 'join-ticket-1',
                });
            }
            return makeResponse(404, { error: 'unknown endpoint' });
        };
        const env = loadWebShell({ fetchImpl, sessionValues: {
            'openttd.lobby.handoff': JSON.stringify({ roomId, roomName: 'North', apiBase: '', inviteToken: 'invite-secret', playerName: 'Mira' }),
        } });

        const launchPromise = env.window.openttdWebShell.startLobbyRoomJoin(roomId);
        await waitFor(() => env.window.openttdWebShell.getNewGrfJoinState().phase === 'consent');
        const manifestCalls = calls.filter((call) => call.url.endsWith('/manifest'));
        assert.equal(manifestCalls.length, 1);
        assert.equal(manifestCalls[0].options.cache, 'no-store');
        assert.equal(manifestCalls[0].options.headers['X-Room-Invite'], 'invite-secret');
        assert.equal(env.get('newgrf-join-dialog').open, true);

        env.get('newgrf-confirm-btn').dispatch('click');
        const result = await launchPromise;
        assert.equal(result.action, 'completed');
        const sessionCalls = calls.filter((call) => call.url.endsWith('/sessions'));
        const authCalls = calls.filter((call) => call.url.endsWith('/api/auth/session'));
        assert.equal(authCalls.length, 0);
        assert.equal(env.sessionValues['openttd.lobby.session'], undefined);
        assert.equal(sessionCalls.length, 1);
        assert.equal(sessionCalls[0].options.method, 'POST');
        assert.equal(sessionCalls[0].options.cache, 'no-store');
        assert.equal(sessionCalls[0].options.credentials, 'same-origin');
        assert.equal(sessionCalls[0].options.headers.Authorization, undefined);
        assert.equal(sessionCalls[0].options.headers['X-Room-Invite'], 'invite-secret');
        assert.deepEqual(JSON.parse(JSON.stringify(env.sessionSets[0])), {
            roomId,
            gatewayBaseUrl: 'wss://gateway.example/ws/room',
            queryTicket: 'query-ticket-1',
            joinTicket: 'join-ticket-1',
            logicalServer: '127.0.0.1:3979',
        });
        assert.equal(env.connectCalls.length, 1);
        assert.equal(env.connectCalls[0].connectionString, '127.0.0.1:3979');
    });

    test('preserves manifest 503 detail in the disconnect message', async () => {
        const roomId = 'rm_0123456789abcdef';
        const env = loadWebShell({
            fetchImpl: async (url) => url.endsWith('/manifest')
                ? makeResponse(503, { error: 'Server is starting or waking up. Please try again shortly.' })
                : makeResponse(404, { error: 'unknown endpoint' }),
            sessionValues: {
                'openttd.lobby.handoff': JSON.stringify({ roomId, apiBase: '', inviteToken: 'invite-secret', playerName: 'Mira' }),
            },
        });

        const result = await env.window.openttdWebShell.startLobbyRoomJoin(roomId);
        assert.equal(result, null);
        assert.match(env.get('room-disconnect-text').textContent, /Server is starting or waking up/);
    });

    test('disconnect monitor follows the live network status bridge payload', async () => {
        const roomId = 'rm_0123456789abcdef';
        const fetchImpl = async (url) => {
            if (url.endsWith('/manifest')) return makeResponse(200, { room_id: roomId, build_id: 'build-a', world_generation: 7, preset_revision: 2 });
            if (url.endsWith('/api/auth/session')) return makeResponse(201, { token: 'tok-test-123', user: { user_id: 'u_1', display_name: 'Mira' } });
            if (url.endsWith('/sessions')) {
                return makeResponse(201, {
                    gateway_ws_url: 'wss://gateway.example/ws/room',
                    query_ticket: 'query-ticket-1',
                    join_ticket: 'join-ticket-1',
                });
            }
            return makeResponse(404, { error: 'unknown endpoint' });
        };
        const env = loadWebShell({ fetchImpl, sessionValues: {
            'openttd.lobby.handoff': JSON.stringify({ roomId, apiBase: '', inviteToken: 'invite-secret', playerName: 'Mira' }),
        } });
        let bridgeStatus = { networking: true, game_mode: 1, own_client_id: 3 };
        env.window.openttdNewGRF.getNetworkStatus = () => ({ ...bridgeStatus });

        const launchPromise = env.window.openttdWebShell.startLobbyRoomJoin(roomId);
        assert.equal(env.get('save-hud').dataset.roomMode, 'true');
        assert.equal(env.get('room-conn-badge').textContent, 'Connecting…');
        await waitFor(() => env.window.openttdWebShell.getNewGrfJoinState().phase === 'consent');
        env.get('newgrf-confirm-btn').dispatch('click');
        const result = await launchPromise;

        assert.equal(result.action, 'completed');
        assert.equal(env.get('save-hud').dataset.roomMode, 'true');
        assert.equal(env.get('room-conn-badge').textContent, 'Online');
        assert.equal(env.get('room-conn-badge').dataset.state, 'connected');
        assert.equal(env.get('saves-open-btn').textContent, 'Saves');
        assert.equal(env.get('room-disconnect-banner').hidden, true);
        assert.equal(env.intervalCallbacks.size, 1);
        bridgeStatus = { networking: false, game_mode: 0, own_client_id: 0 };
        for (const poll of [...env.intervalCallbacks.values()]) poll();
        assert.equal(env.get('room-disconnect-banner').hidden, false);
        assert.equal(env.get('room-conn-badge').textContent, 'Disconnected');
        assert.equal(env.get('room-conn-badge').dataset.state, 'disconnected');
        assert.match(env.get('room-disconnect-text').textContent, /The server ended or paused this session/i);
    });

    test('waits for the asynchronously loaded NewGRF bridge and its initial sync before joining', async () => {
        const roomId = 'rm_0123456789abcdef';
        const calls = [];
        let initialSyncComplete = false;
        const fetchImpl = async (url, options = {}) => {
            if (url === '/api/config' || url === '/api/auth/me') return makeResponse(404, { error: 'not part of room handoff' });
            calls.push({ url, options });
            if (url.endsWith('/manifest')) {
                assert.equal(initialSyncComplete, true, 'manifest fetch started before initial NewGRF sync completed');
                return makeResponse(200, { room_id: roomId, build_id: 'build-a', world_generation: 7, preset_revision: 2 });
            }
            if (url.endsWith('/sessions')) {
                return makeResponse(201, {
                    gateway_ws_url: 'wss://gateway.example/ws/room',
                    query_ticket: 'query-ticket-1',
                    join_ticket: 'join-ticket-1',
                });
            }
            return makeResponse(404, { error: 'unknown endpoint' });
        };
        const env = loadWebShell({ fetchImpl, sessionValues: {
            'openttd.lobby.handoff': JSON.stringify({ roomId, apiBase: '', inviteToken: 'invite-secret', playerName: 'Mira' }),
            'openttd.lobby.session': JSON.stringify({ token: 'auth-secret', user: {} }),
        } });
        const loadedBridge = env.window.openttdNewGRF;
        env.window.openttdNewGRF = undefined;
        const launchPromise = env.window.openttdWebShell.startLobbyRoomJoin(roomId, undefined, { bridgeWaitTimeoutMs: 1000 });
        assert.equal(calls.length, 0);

        setTimeout(() => {
            env.window.openttdNewGRF = Object.assign({}, loadedBridge, {
                async waitForInitialSync() {
                    await new Promise((resolve) => setTimeout(resolve, 20));
                    initialSyncComplete = true;
                },
            });
        }, 60);
        await new Promise((resolve) => setTimeout(resolve, 80));
        await waitFor(() => env.window.openttdWebShell.getNewGrfJoinState().phase === 'consent');
        assert.equal(calls.filter((call) => call.url.endsWith('/manifest')).length, 1);
        assert.equal(env.get('newgrf-join-dialog').open, true);

        env.get('newgrf-confirm-btn').dispatch('click');
        const result = await launchPromise;
        assert.equal(result.action, 'completed');
        assert.equal(initialSyncComplete, true);
        assert.equal(env.connectCalls.length, 1);
    });

    test('spectator session connects with the spectator client ID and sends role preference cookie-first', async () => {
        const roomId = 'rm_0123456789abcdef';
        const calls = [];
        const fetchImpl = async (url, options = {}) => {
            calls.push({ url, options });
            if (url.endsWith('/manifest')) return makeResponse(200, { room_id: roomId, build_id: 'build-a', world_generation: 7, preset_revision: 2 });
            if (url.endsWith('/api/auth/session')) return makeResponse(201, { token: 'auth-spectator', user: { display_name: 'Mira' } });
            if (url.endsWith('/sessions')) {
                return makeResponse(201, {
                    gateway_ws_url: 'wss://gateway.example/ws/room',
                    query_ticket: 'query-spectator-1',
                    join_ticket: 'join-spectator-1',
                    role: 'spectator',
                });
            }
            return makeResponse(404, { error: 'unknown endpoint' });
        };
        const env = loadWebShell({ fetchImpl, sessionValues: {
            'openttd.lobby.handoff': JSON.stringify({ roomId, apiBase: '', playerName: 'Mira', rolePreference: 'spectator' }),
        } });
        const launchPromise = env.window.openttdWebShell.startLobbyRoomJoin(roomId);
        await waitFor(() => env.window.openttdWebShell.getNewGrfJoinState().phase === 'consent');
        env.get('newgrf-confirm-btn').dispatch('click');
        const result = await launchPromise;
        assert.equal(result.action, 'completed');
        assert.equal(env.connectCalls.length, 1);
        assert.equal(env.connectCalls[0].connectionString, '127.0.0.1:3979');
        assert.equal(env.connectCalls[0].options.role, 'spectator');
        const sessionCall = calls.find((call) => call.url.endsWith('/sessions'));
        assert.equal(JSON.parse(sessionCall.options.body).role_preference, 'spectator');
        assert.equal(sessionCall.options.credentials, 'same-origin');
    });

    test('rejoin asks for a fresh ticket and a changed world generation returns to consent', async () => {
        const roomId = 'rm_0123456789abcdef';
        let generation = 7;
        let sessionNumber = 0;
        const calls = [];
        const fetchImpl = async (url, options = {}) => {
            calls.push({ url, options });
            if (url.endsWith('/manifest')) return makeResponse(200, { room_id: roomId, build_id: 'build-a', world_generation: generation, preset_revision: 2 });
            if (url.endsWith('/sessions')) {
                sessionNumber += 1;
                return makeResponse(201, {
                    gateway_ws_url: 'wss://gateway.example/ws/room',
                    query_ticket: 'query-ticket-' + sessionNumber,
                    join_ticket: 'join-ticket-' + sessionNumber,
                });
            }
            return makeResponse(404, { error: 'unknown endpoint' });
        };
        const env = loadWebShell({ fetchImpl, sessionValues: {
            'openttd.lobby.handoff': JSON.stringify({ roomId, apiBase: '', inviteToken: 'invite-secret', playerName: 'Mira' }),
            'openttd.lobby.session': JSON.stringify({ token: 'auth-secret', user: {} }),
        } });
        const launchPromise = env.window.openttdWebShell.startLobbyRoomJoin(roomId);
        await waitFor(() => env.window.openttdWebShell.getNewGrfJoinState().phase === 'consent');
        env.get('newgrf-confirm-btn').dispatch('click');
        await launchPromise;
        assert.equal(sessionNumber, 1);

        env.networkState.connected = false;
        for (const poll of [...env.intervalCallbacks.values()]) poll();
        assert.equal(env.get('room-disconnect-banner').hidden, false);
        assert.match(env.get('room-disconnect-text').textContent, /The server ended or paused this session/i);

        await env.window.openttdWebShell.rejoinCurrentRoom();
        assert.equal(sessionNumber, 2);
        assert.equal(env.connectCalls.length, 2);
        assert.equal(env.sessionSets[1].queryTicket, 'query-ticket-2');

        generation = 8;
        const changedRejoin = env.window.openttdWebShell.rejoinCurrentRoom();
        await waitFor(() => env.window.openttdWebShell.getNewGrfJoinState().phase === 'consent');
        assert.equal(sessionNumber, 2, 'changed generation waits for renewed consent before requesting another ticket');
        assert.equal(env.get('newgrf-join-dialog').open, true);
        env.get('newgrf-confirm-btn').dispatch('click');
        const changedResult = await changedRejoin;
        assert.equal(changedResult.action, 'completed');
        assert.equal(sessionNumber, 3);
    });
});
