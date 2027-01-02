import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { createGatewayServer } from '../ws-gateway/server.mjs';
import { createRoomStore } from './store.mjs';
import { createTicketTargetResolver, createUnifiedPlatformServer } from './server.mjs';
import { decodeServerGameInfoPacket } from './game_query.mjs';

const binaryPath = '/mnt/openttd-build/build-server/openttd';
function resolveStagedWebDir() {
    const hasRequiredFiles = (directory) => fs.existsSync(path.join(directory, 'openttd.wasm'))
        && fs.existsSync(path.join(directory, 'baseset/opengfx-7.1.tar'));
    const configured = process.env.OPENTTD_STAGED_WEB_DIR;
    if (configured && hasRequiredFiles(configured)) return configured;

    const candidates = [];
    for (const [root, prefix] of [
        ['/mnt/openttd-build', 'staged-web-'],
        ['/mnt/openttd-prod/builds', 'bundle-'],
    ]) {
        if (!fs.existsSync(root)) continue;
        for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
            if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
            const directory = path.join(root, entry.name);
            if (hasRequiredFiles(directory)) candidates.push({ directory, mtimeMs: fs.statSync(directory).mtimeMs });
        }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return candidates[0]?.directory ?? '/mnt/openttd-build/staged-web-d3';
}

let expectedRevision = 'jgrpp-0.74.0-15-g842467569';
if (fs.existsSync(binaryPath)) {
    try { expectedRevision = /OpenTTD\s+(\S+)/.exec(execFileSync(binaryPath, ['-h'], { encoding: 'utf8' }))?.[1] ?? expectedRevision; }
    catch (error) { if (error?.code !== 'EPERM') throw error; }
}

function makeFixture({ status = 'ready', target = { host: '127.0.0.1', port: 3979, spectatorPort: 3980 } } = {}) {
    const store = createRoomStore();
    const session = store.createUserSession({ displayName: 'Resolver Owner' });
    const room = store.createRoomIdempotent({
        ownerId: session.user.user_id,
        idempotencyKey: `resolver-${Math.random().toString(16).slice(2)}`,
        options: { name: 'Resolver Test Room' },
        buildId: 'phase-d-clean',
    }).room;
    store.updateRoomState(room.room_id, { status });
    const orchestrator = {
        resolveRegisteredTarget(roomId) {
            return roomId === room.room_id && status === 'ready' ? target : null;
        },
    };
    const resolveTarget = createTicketTargetResolver({ store, orchestrator });
    const makeContext = (purpose, ticket, reqPath = `/ws/rooms/${room.room_id}`) => ({
        reqPath,
        queryParams: new URLSearchParams([
            ...(purpose === null ? [] : [['purpose', purpose]]),
            ...(ticket === null ? [] : [['ticket', ticket]]),
        ]),
    });
    const issue = (requestedPurpose = 'query', effectiveRole = 'room_owner') => store.issueSessionTickets({
        roomId: room.room_id,
        userId: session.user.user_id,
        effectiveRole,
        requestedPurpose,
    });
    return { store, room, session, orchestrator, resolveTarget, makeContext, issue };
}

test('ticket target resolver rejects malformed room ids and missing tickets', async () => {
    const fixture = makeFixture();
    try {
        assert.deepEqual(await fixture.resolveTarget(fixture.makeContext('query', 'ticket-valid-123', '/ws/rooms/../bad')),
            { ok: false, statusCode: 404, statusText: 'Not Found', reason: 'invalid_room_id' });
        assert.deepEqual(await fixture.resolveTarget(fixture.makeContext('query', null)),
            { ok: false, statusCode: 401, statusText: 'Unauthorized', reason: 'missing_ticket' });
        assert.deepEqual(await fixture.resolveTarget(fixture.makeContext('other', 'ticket-valid-123')),
            { ok: false, statusCode: 401, statusText: 'Unauthorized', reason: 'missing_ticket' });
    } finally {
        fixture.store.close();
    }
});

test('unready and sleeping rooms reject before consuming their tickets', async () => {
    for (const [status, statusCode, reason] of [
        ['starting', 503, 'room_not_ready'],
        ['sleeping', 409, 'room_unavailable'],
    ]) {
        const fixture = makeFixture({ status, target: null });
        try {
            const tickets = fixture.issue('query');
            const result = await fixture.resolveTarget(fixture.makeContext('query', tickets.query_ticket));
            assert.equal(result.statusCode, statusCode);
            assert.equal(result.reason, reason);
            assert.equal(fixture.store.consumeSessionTicket({
                rawToken: tickets.query_ticket,
                expectedPurpose: 'query',
                expectedRoomId: fixture.room.room_id,
            }).ok, true);
        } finally {
            fixture.store.close();
        }
    }
});

test('query tickets are consumed once and replay is forbidden', async () => {
    const fixture = makeFixture();
    try {
        const tickets = fixture.issue('query');
        const first = await fixture.resolveTarget(fixture.makeContext('query', tickets.query_ticket));
        assert.equal(first.ok, true);
        assert.equal(first.host, '127.0.0.1');
        assert.equal(first.port, 3979);
        assert.deepEqual(first.meta, { roomId: fixture.room.room_id, purpose: 'query', role: 'room_owner' });
        const replay = await fixture.resolveTarget(fixture.makeContext('query', tickets.query_ticket));
        assert.equal(replay.statusCode, 403);
        assert.equal(replay.reason, 'already_consumed');
    } finally {
        fixture.store.close();
    }
});

test('spectator join tickets use the spectator port while players and queries use the game port', async () => {
    const fixture = makeFixture();
    try {
        const spectator = fixture.issue('join', 'spectator');
        const player = fixture.issue('join', 'player');
        const query = fixture.issue('query', 'spectator');
        assert.equal((await fixture.resolveTarget(fixture.makeContext('join', spectator.join_ticket))).port, 3980);
        assert.equal((await fixture.resolveTarget(fixture.makeContext('join', player.join_ticket))).port, 3979);
        assert.equal((await fixture.resolveTarget(fixture.makeContext('query', query.query_ticket))).port, 3979);
    } finally {
        fixture.store.close();
    }
});

test('spectator join tickets fail closed when the target has no spectator port', async () => {
    const fixture = makeFixture({ target: { host: '127.0.0.1', port: 3979 } });
    try {
        const spectator = fixture.issue('join', 'spectator');
        const result = await fixture.resolveTarget(fixture.makeContext('join', spectator.join_ticket));
        assert.equal(result.statusCode, 503);
        assert.equal(result.reason, 'spectator_port_unavailable');
    } finally {
        fixture.store.close();
    }
});

test('wrong purpose does not consume the valid join ticket', async () => {
    const fixture = makeFixture();
    try {
        const tickets = fixture.issue('join');
        const wrongPurpose = await fixture.resolveTarget(fixture.makeContext('query', tickets.join_ticket));
        assert.equal(wrongPurpose.statusCode, 403);
        assert.equal(wrongPurpose.reason, 'wrong_purpose');
        const stillAvailable = fixture.store.consumeSessionTicket({
            rawToken: tickets.join_ticket,
            expectedPurpose: 'join',
            expectedRoomId: fixture.room.room_id,
        });
        assert.equal(stillAvailable.ok, true);
    } finally {
        fixture.store.close();
    }
});

test('world generation changes reject a consumed ticket', async () => {
    const fixture = makeFixture();
    try {
        const tickets = fixture.issue('query');
        fixture.store.updateRoomState(fixture.room.room_id, { world_generation: fixture.room.world_generation + 1 });
        const result = await fixture.resolveTarget(fixture.makeContext('query', tickets.query_ticket));
        assert.equal(result.statusCode, 409);
        assert.equal(result.reason, 'world_generation_changed');
    } finally {
        fixture.store.close();
    }
});

test('unified presets report NewGRF availability and reject an unavailable preset', async (t) => {
    const fixture = makeFixture();
    const platform = createUnifiedPlatformServer({
        store: fixture.store,
        orchestrator: fixture.orchestrator,
        newgrfCacheDir: null,
        allowGuestSessions: true,
    });
    t.after(async () => { await platform.close(); fixture.store.close(); });
    const address = await platform.listen();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const presetsResponse = await fetch(`${baseUrl}/api/presets`);
    assert.equal(presetsResponse.status, 200);
    const presets = (await presetsResponse.json()).presets;
    assert.equal(presets.find((preset) => preset.id === 'p0-vanilla').available, true);
    assert.equal(presets.find((preset) => preset.id === 'p1-ogfx-rv').available, false);
    assert.equal(presets.find((preset) => preset.id === 'p2-multi-trucks').available, false);
    const response = await fetch(`${baseUrl}/api/rooms`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${fixture.session.token}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': 'unavailable-preset-test',
        },
        body: JSON.stringify({ name: 'Unavailable NewGRF Room', preset_id: 'p1-ogfx-rv' }),
    });
    assert.equal(response.status, 422);
    assert.equal((await response.json()).code, 'PRESET_UNAVAILABLE');
});

test('server derives expectedRevision from the configured dedicated binary when omitted', async (t) => {
    if (!fs.existsSync(binaryPath)) return t.skip(`Missing dedicated binary: ${binaryPath}`);
    const expected = /OpenTTD\s+(\S+)/.exec(execFileSync(binaryPath, ['-h'], { encoding: 'utf8' }))?.[1];
    assert.ok(expected);
    const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'room-revision-derive-'));
    const platform = createUnifiedPlatformServer({ dataRoot, binaryPath });
    t.after(async () => { await platform.close(); await rm(dataRoot, { recursive: true, force: true }); });
    assert.equal(platform.expectedRevision, expected);
});

test('server refuses startup without revision verification when binary derivation fails', () => {
    assert.throws(
        () => createUnifiedPlatformServer({ binaryPath: '/missing/openttd-binary-for-revision-test' }),
        /refusing startup without revision verification/i,
    );
});

test('maxTotalRooms and server admin bootstrap options reach the unified API', async (t) => {
    const orchestrator = {
        resolveRegisteredTarget: () => null,
        reconcileOnStartup: async () => {},
        startRoom: async () => {},
    };
    const platform = createUnifiedPlatformServer({
        orchestrator,
        maxTotalRooms: 1,
        allowServerAdminBootstrap: true,
        allowGuestSessions: true,
        adminBootstrapSecret: 'test-bootstrap-secret',
    });
    t.after(() => platform.close());
    const address = await platform.listen();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const adminResponse = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ display_name: 'Bootstrap Admin', admin_secret: 'test-bootstrap-secret' }),
    });
    assert.equal(adminResponse.status, 201);
    const admin = await adminResponse.json();
    assert.equal(admin.user.is_server_admin, true);
    const makeRoom = (key, name) => fetch(`${baseUrl}/api/rooms`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${admin.token}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': key,
        },
        body: JSON.stringify({ name, visibility: 'private' }),
    });
    assert.equal((await makeRoom('total-room-one', 'Total Limit Room One')).status, 201);
    assert.equal((await makeRoom('total-room-two', 'Total Limit Room Two')).status, 429);
});

test('default empty origin allowlist enforces same-origin upgrades before ticket resolution', async (t) => {
    const fixture = makeFixture();
    let reconciled = false;
    fixture.orchestrator.reconcileOnStartup = async () => { reconciled = true; };
    const platform = createUnifiedPlatformServer({ store: fixture.store, orchestrator: fixture.orchestrator });
    t.after(async () => { await platform.close(); fixture.store.close(); });
    const address = await platform.listen();
    assert.equal(reconciled, true);
    const tickets = fixture.issue('query');
    const response = await openRawWebSocket({
        port: address.port,
        origin: 'https://cross-origin.example',
        pathAndQuery: `/ws/rooms/${fixture.room.room_id}?purpose=query&ticket=${encodeURIComponent(tickets.query_ticket)}`,
    });
    assert.equal(response.status, 403);
    response.socket.destroy();
});

class FakeSocket extends EventEmitter {
    constructor() {
        super();
        this.remoteAddress = '127.0.0.1';
        this.destroyed = false;
        this.writable = true;
        this.response = '';
    }
    end(value, callback) {
        this.response += String(value ?? '');
        this.writable = false;
        callback?.();
        this.destroy();
    }
    destroy() {
        if (this.destroyed) return this;
        this.destroyed = true;
        queueMicrotask(() => this.emit('close'));
        return this;
    }
}

test('gateway rejects resolver targets outside the loopback allowlist before connecting', async () => {
    const logs = [];
    const gateway = createGatewayServer({
        wsPathPrefix: '/ws/rooms/',
        allowedOrigins: ['https://lobby.example'],
        allowGuestSessions: true,
        resolveTarget: async () => ({ ok: true, host: '169.254.169.254', port: 80, meta: { roomId: 'room_1234', ticket: 'never-log-this' } }),
        log: (entry) => logs.push(entry),
    });
    try {
        const socket = new FakeSocket();
        await gateway.handleUpgrade({
            method: 'GET',
            url: '/ws/rooms/room_1234?purpose=query&ticket=valid-ticket-123',
            headers: {
                connection: 'Upgrade', upgrade: 'websocket',
                'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
                origin: 'https://lobby.example',
            },
        }, socket, Buffer.alloc(0));
        assert.match(socket.response, /^HTTP\/1\.1 502 Bad Gateway/);
        assert.equal(logs.some((entry) => entry.reason === 'disallowed_target'), true);
        assert.equal(JSON.stringify(logs).includes('valid-ticket-123'), false);
        assert.equal(JSON.stringify(logs).includes('never-log-this'), false);
    } finally {
        await gateway.close();
    }
});

function encodeMaskedBinary(payload) {
    const body = Buffer.from(payload);
    assert.ok(body.length <= 125);
    const mask = Buffer.from([0x21, 0x43, 0x65, 0x87]);
    const frame = Buffer.alloc(2 + 4 + body.length);
    frame[0] = 0x82;
    frame[1] = 0x80 | body.length;
    mask.copy(frame, 2);
    for (let index = 0; index < body.length; index++) frame[6 + index] = body[index] ^ mask[index & 3];
    return frame;
}

class SocketReader {
    constructor(socket) {
        this.socket = socket;
        this.buffer = Buffer.alloc(0);
        this.waiters = [];
        this.failure = null;
        socket.on('data', (chunk) => {
            this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
            this.flush();
        });
        socket.on('error', (error) => {
            this.failure = error;
            this.flush();
        });
        socket.on('close', () => {
            if (!this.failure) this.failure = new Error('WebSocket closed before the requested bytes arrived.');
            this.flush();
        });
    }
    read(parse) {
        return new Promise((resolve, reject) => {
            this.waiters.push({ parse, resolve, reject });
            this.flush();
        });
    }
    flush() {
        while (this.waiters.length) {
            const waiter = this.waiters[0];
            if (this.failure) {
                this.waiters.shift();
                waiter.reject(this.failure);
                continue;
            }
            let parsed;
            try { parsed = waiter.parse(this.buffer); }
            catch (error) {
                this.waiters.shift();
                waiter.reject(error);
                continue;
            }
            if (!parsed) return;
            this.buffer = this.buffer.subarray(parsed.consumed);
            this.waiters.shift();
            waiter.resolve(parsed.value);
        }
    }
    readHeaders() {
        return this.read((buffer) => {
            const end = buffer.indexOf('\r\n\r\n');
            if (end < 0) return null;
            return { consumed: end + 4, value: buffer.toString('utf8', 0, end + 4) };
        });
    }
    readFrame() {
        return this.read((buffer) => {
            if (buffer.length < 2) return null;
            const opcode = buffer[0] & 0x0f;
            const masked = (buffer[1] & 0x80) !== 0;
            let length = buffer[1] & 0x7f;
            let offset = 2;
            if (length === 126) {
                if (buffer.length < 4) return null;
                length = buffer.readUInt16BE(2);
                offset = 4;
            } else if (length === 127) {
                if (buffer.length < 10) return null;
                const bigLength = buffer.readBigUInt64BE(2);
                if (bigLength > 4194304n) throw new Error('Unexpectedly large server WebSocket frame.');
                length = Number(bigLength);
                offset = 10;
            }
            if (masked) throw new Error('Server WebSocket frame must not be masked.');
            if (buffer.length < offset + length) return null;
            return { consumed: offset + length, value: { opcode, payload: buffer.subarray(offset, offset + length) } };
        });
    }
}

async function openRawWebSocket({ port, pathAndQuery, origin = 'https://lobby.example' }) {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const reader = new SocketReader(socket);
    await new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
    });
    const key = Buffer.from('gateway-test-nonce').subarray(0, 16).toString('base64');
    socket.write([
        `GET ${pathAndQuery} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Protocol: binary',
        `Origin: ${origin}`,
        '', '',
    ].join('\r\n'));
    const headers = await reader.readHeaders();
    const status = Number(/^HTTP\/1\.1 (\d+)/.exec(headers)?.[1]);
    return { socket, reader, status, headers };
}

async function waitForRoomReady(baseUrl, roomId, token) {
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
        const response = await fetch(`${baseUrl}/api/rooms/${roomId}`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        if (response.ok) {
            const body = await response.json();
            if (body.room?.status === 'ready') return body.room;
            if (['error', 'stopped'].includes(body.room?.status)) throw new Error(`Room startup failed: ${body.room.last_error}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw new Error('Timed out waiting for the dedicated room to become ready.');
}

test('unified platform forwards ticketed query and join WebSockets to the real dedicated server', { timeout: 180000 }, async (t) => {
    const stagedWeb = resolveStagedWebDir();
    assert.equal(fs.existsSync(binaryPath), true, `Missing dedicated binary: ${binaryPath}`);
    assert.equal(fs.existsSync(path.join(stagedWeb, 'openttd.wasm')), true, `Missing staged WASM: ${stagedWeb}`);

    const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'room-platform-e3a-'));
    const logs = [];
    const platform = createUnifiedPlatformServer({
        listenHost: '127.0.0.1',
        listenPort: 0,
        dbPath: ':memory:',
        dataRoot,
        binaryPath,
        basesetPath: path.join(stagedWeb, 'baseset/opengfx-7.1.tar'),
        expectedRevision,
        defaultBuildId: 'phase-d-clean',
        buildsMap: { 'phase-d-clean': stagedWeb },
        allowedOrigins: ['https://lobby.example'],
        allowGuestSessions: true,
        allowSmallMapForTest: true,
        idleTimeoutMs: 10 * 60 * 1000,
        autosaveIntervalMs: 5 * 60 * 1000,
        healthPollIntervalMs: 10000,
        log: (entry) => logs.push(entry),
    });
    let started = false;
    try {
        let address;
        try {
            address = await platform.listen();
            started = true;
        } catch (error) {
            if (error?.code === 'EPERM') {
                t.skip('Sandbox does not permit loopback sockets (EPERM).');
                return;
            }
            throw error;
        }
        const baseUrl = `http://127.0.0.1:${address.port}`;
        const titleResponse = await fetch(`${baseUrl}/`);
        assert.equal(titleResponse.status, 200);
        assert.equal(titleResponse.headers.get('cache-control'), 'no-cache');
        assert.equal(titleResponse.headers.get('x-frame-options'), 'SAMEORIGIN');
        assert.match(await titleResponse.text(), /<base href="\/builds\/phase-d-clean\/">/);
        for (const asset of ['build-manifest.json', 'sw.js']) {
            const response = await fetch(`${baseUrl}/builds/phase-d-clean/${asset}`);
            assert.equal(response.status, 200);
            assert.equal(response.headers.get('cache-control'), 'no-cache');
        }
        const lobbyResponse = await fetch(`${baseUrl}/lobby`);
        assert.equal(lobbyResponse.status, 200);
        assert.match(await lobbyResponse.text(), /Multiplayer — OpenTTD Overhaul/);
        const musicFile = path.join(stagedWeb, 'music/openmsx-0.4.2/theme.mp3');
        if (fs.existsSync(musicFile)) {
            const audioResponse = await fetch(`${baseUrl}/builds/phase-d-clean/music/openmsx-0.4.2/theme.mp3`, { headers: { Range: 'bytes=0-3' } });
            assert.equal(audioResponse.status, 206);
            assert.equal(audioResponse.headers.get('content-type'), 'audio/mpeg');
            assert.equal(audioResponse.headers.get('accept-ranges'), 'bytes');
            assert.equal(audioResponse.headers.get('content-range'), `bytes 0-3/${fs.statSync(musicFile).size}`);
            assert.equal((await audioResponse.arrayBuffer()).byteLength, 4);
            const emptyRangeResponse = await fetch(`${baseUrl}/builds/phase-d-clean/music/openmsx-0.4.2/theme.mp3`, { headers: { Range: 'bytes=-' } });
            assert.equal(emptyRangeResponse.status, 200);
            const headRangeResponse = await fetch(`${baseUrl}/builds/phase-d-clean/music/openmsx-0.4.2/theme.mp3`, { method: 'HEAD', headers: { Range: 'bytes=0-3' } });
            assert.equal(headRangeResponse.status, 200);
            assert.equal(headRangeResponse.headers.get('accept-ranges'), 'bytes');
            assert.equal(Number(headRangeResponse.headers.get('content-length')), fs.statSync(musicFile).size);
        }
        const configResponse = await fetch(`${baseUrl}/api/config`);
        assert.equal(configResponse.status, 200);
        assert.deepEqual(await configResponse.json(), {
            default_build_id: 'phase-d-clean',
            build_launch_path: '/builds/phase-d-clean/openttd.html',
            ws_path_prefix: '/ws/rooms/',
            auth: { require_account: false, registration_enabled: true, turnstile_enabled: false, turnstile_site_key: null },
            cloud_saves: {
                enabled: true,
                max_slots: 3,
                max_bytes_per_slot: 26214400,
                max_total_bytes: 78643200,
                max_revisions_per_slot: 2,
                max_conflicts_per_slot: 2,
                max_retained_bytes_per_account: 314572800,
            },
        });

        const sessionResponse = await fetch(`${baseUrl}/api/auth/session`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ display_name: 'Gateway Integration Owner' }),
        });
        assert.equal(sessionResponse.status, 201);
        const session = await sessionResponse.json();
        const roomResponse = await fetch(`${baseUrl}/api/rooms`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${session.token}`,
                'Content-Type': 'application/json',
                'Idempotency-Key': 'gateway-integration-create-1',
            },
            body: JSON.stringify({ name: 'Gateway Integration Room', visibility: 'private', map_width: 256, map_height: 256 }),
        });
        assert.equal(roomResponse.status, 201);
        const createdRoom = await roomResponse.json();
        const roomId = createdRoom.room.room_id;
        const secrets = [session.token, createdRoom.invite_token].filter(Boolean);
        await waitForRoomReady(baseUrl, roomId, session.token);

        const ticketsResponse = await fetch(`${baseUrl}/api/rooms/${roomId}/sessions`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${session.token}`,
                'Content-Type': 'application/json',
            },
            body: '{}',
        });
        assert.equal(ticketsResponse.status, 201);
        const tickets = await ticketsResponse.json();
        assert.ok(tickets.query_ticket);
        assert.ok(tickets.join_ticket);
        secrets.push(tickets.query_ticket, tickets.join_ticket);

        const queryCannotJoin = await openRawWebSocket({
            port: address.port,
            pathAndQuery: `/ws/rooms/${roomId}?purpose=query&ticket=${encodeURIComponent(tickets.query_ticket)}`,
        });
        assert.equal(queryCannotJoin.status, 101, queryCannotJoin.headers);
        queryCannotJoin.socket.write(encodeMaskedBinary(Buffer.from([4, 0, 2, 0])));
        const rejectedJoinFrame = await queryCannotJoin.reader.readFrame();
        assert.equal(rejectedJoinFrame.opcode, 8);
        assert.equal(rejectedJoinFrame.payload.readUInt16BE(0), 1008);
        queryCannotJoin.socket.destroy();

        const validQueryTicketsResponse = await fetch(`${baseUrl}/api/rooms/${roomId}/sessions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json' },
            body: '{}',
        });
        assert.equal(validQueryTicketsResponse.status, 201);
        const validQueryTickets = await validQueryTicketsResponse.json();
        secrets.push(validQueryTickets.query_ticket, validQueryTickets.join_ticket);

        const query = await openRawWebSocket({
            port: address.port,
            pathAndQuery: `/ws/rooms/${roomId}?purpose=query&ticket=${encodeURIComponent(validQueryTickets.query_ticket)}`,
        });
        assert.equal(query.status, 101, query.headers);
        query.socket.write(encodeMaskedBinary(Buffer.from([3, 0, 7])));
        const queryFrame = await query.reader.readFrame();
        assert.equal(queryFrame.opcode, 2);
        const gameInfo = decodeServerGameInfoPacket(queryFrame.payload);
        assert.equal(gameInfo.dedicated, true);
        assert.equal(gameInfo.serverRevision, expectedRevision);
        query.socket.write(encodeMaskedBinary(Buffer.from([4, 0, 2, 0])));
        const rejectedSecondPacket = await query.reader.readFrame();
        assert.equal(rejectedSecondPacket.opcode, 8);
        assert.equal(rejectedSecondPacket.payload.readUInt16BE(0), 1008);
        query.socket.destroy();

        const replay = await openRawWebSocket({
            port: address.port,
            pathAndQuery: `/ws/rooms/${roomId}?purpose=query&ticket=${encodeURIComponent(validQueryTickets.query_ticket)}`,
        });
        assert.equal(replay.status, 403);
        replay.socket.destroy();

        const rejectedOrigin = await openRawWebSocket({
            port: address.port,
            origin: 'https://evil.example',
            pathAndQuery: `/ws/rooms/${roomId}?purpose=join&ticket=${encodeURIComponent(tickets.join_ticket)}`,
        });
        assert.equal(rejectedOrigin.status, 403);
        rejectedOrigin.socket.destroy();

        const wrongPurpose = await openRawWebSocket({
            port: address.port,
            pathAndQuery: `/ws/rooms/${roomId}?purpose=query&ticket=${encodeURIComponent(tickets.join_ticket)}`,
        });
        assert.equal(wrongPurpose.status, 403);
        wrongPurpose.socket.destroy();

        const join = await openRawWebSocket({
            port: address.port,
            pathAndQuery: `/ws/rooms/${roomId}?purpose=join&ticket=${encodeURIComponent(tickets.join_ticket)}`,
        });
        assert.equal(join.status, 101, join.headers);
        join.socket.write(encodeMaskedBinary(Buffer.from([3, 0, 7])));
        const joinFrame = await join.reader.readFrame();
        assert.equal(joinFrame.opcode, 2);
        assert.equal(decodeServerGameInfoPacket(joinFrame.payload).dedicated, true);
        join.socket.destroy();

        const wasmResponse = await fetch(`${baseUrl}/builds/phase-d-clean/openttd.wasm`);
        assert.equal(wasmResponse.status, 200);
        assert.equal(wasmResponse.headers.get('content-type'), 'application/wasm');
        assert.equal(wasmResponse.headers.get('cross-origin-opener-policy'), null);
        assert.equal(wasmResponse.headers.get('cross-origin-embedder-policy'), null);
        const compressedWasm = await fetch(`${baseUrl}/builds/phase-d-clean/openttd.wasm`, { headers: { 'Accept-Encoding': 'gzip' } });
        assert.equal(compressedWasm.status, 200);
        assert.equal(compressedWasm.headers.get('content-encoding'), 'gzip');
        assert.ok((compressedWasm.headers.get('vary') ?? '').split(',').some((value) => value.trim().toLowerCase() === 'accept-encoding'));
        assert.equal(compressedWasm.headers.get('content-type'), 'application/wasm');
        assert.equal(compressedWasm.headers.get('cross-origin-opener-policy'), null);
        assert.equal(compressedWasm.headers.get('cross-origin-embedder-policy'), null);
        assert.match(compressedWasm.headers.get('cache-control'), /max-age=31536000, immutable/);
        assert.ok(compressedWasm.headers.get('etag'));
        const notModified = await fetch(`${baseUrl}/builds/phase-d-clean/openttd.wasm`, {
            headers: { 'If-None-Match': wasmResponse.headers.get('etag') },
        });
        assert.equal(notModified.status, 304);
        assert.equal(notModified.headers.get('etag'), wasmResponse.headers.get('etag'));
        assert.equal(notModified.headers.get('cache-control'), 'public, max-age=31536000, immutable');
        const hiddenSidecar = await fetch(`${baseUrl}/builds/phase-d-clean/openttd.wasm.br`);
        assert.equal(hiddenSidecar.status, 404);

        const wasmPath = path.join(stagedWeb, 'openttd.wasm');
        const brotliPath = `${wasmPath}.br`;
        const savedSidecarPath = `${brotliPath}.test-backup-${process.pid}`;
        let savedSidecar = false;
        try {
            try {
                fs.lstatSync(brotliPath);
                fs.renameSync(brotliPath, savedSidecarPath);
                savedSidecar = true;
            } catch (error) {
                if (error?.code !== 'ENOENT') throw error;
            }
            fs.symlinkSync('/etc/hostname', brotliPath);
            const symlinkSidecarResponse = await fetch(`${baseUrl}/builds/phase-d-clean/openttd.wasm`, { headers: { 'Accept-Encoding': 'br' } });
            assert.equal(symlinkSidecarResponse.status, 200);
            assert.equal(symlinkSidecarResponse.headers.get('content-encoding'), 'br');
            const symlinkSidecarBody = Buffer.from(await symlinkSidecarResponse.arrayBuffer());
            const rawWasm = fs.readFileSync(wasmPath);
            assert.equal(symlinkSidecarBody.equals(rawWasm), true);
            assert.equal(symlinkSidecarBody.equals(fs.readFileSync('/etc/hostname')), false);
        } finally {
            fs.rmSync(brotliPath, { force: true });
            if (savedSidecar) fs.renameSync(savedSidecarPath, brotliPath);
        }

        const graphicsPath = path.join(stagedWeb, 'baseset/opengfx-7.1.tar');
        if (fs.existsSync(graphicsPath)) {
            for (const encoding of ['br', 'gzip']) {
                const graphicsResponse = await fetch(`${baseUrl}/builds/phase-d-clean/baseset/opengfx-7.1.tar`, {
                    headers: { 'Accept-Encoding': encoding },
                });
                assert.equal(graphicsResponse.status, 200);
                assert.equal(graphicsResponse.headers.get('content-encoding'), encoding);
                assert.ok((graphicsResponse.headers.get('vary') ?? '').toLowerCase().includes('accept-encoding'));
                assert.equal(graphicsResponse.headers.get('cache-control'), 'public, max-age=31536000, immutable');
            }
        }

        const traversalResponse = await fetch(`${baseUrl}/builds/phase-d-clean/../../etc/passwd`);
        assert.ok([400, 403, 404].includes(traversalResponse.status));

        const serializedLogs = JSON.stringify(logs);
        for (const secret of secrets) assert.equal(serializedLogs.includes(secret), false, 'A raw credential was written to logs.');
    } finally {
        if (started) await platform.close();
        else await platform.close().catch(() => {});
        await rm(dataRoot, { recursive: true, force: true });
    }
});
