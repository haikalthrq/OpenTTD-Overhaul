import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {
    ALLOWED_MAP_SIZES, PRESET_CATALOG, buildRoomManifestForRoom,
    getPresetById, validateRoomCreateOptions,
} from './presets.mjs';
import { createRoomStore, sanitizePublicError } from './store.mjs';
import { createRoomApiServer, sanitizeLogFields } from './api.mjs';
import { createGatewayServer } from '../ws-gateway/server.mjs';
import { validateRoomManifest } from '../room-manifest/manifest.mjs';

async function setup({ storeOptions = {}, apiOptions = {} } = {}) {
    const store = createRoomStore(storeOptions);
    const logs = [];
    const server = createRoomApiServer({ store, log: (entry) => logs.push(entry), ...apiOptions });
    await server.ready;
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    return {
        store, server, logs, baseUrl,
        async close() {
            await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
            store.close();
        },
    };
}

async function postJson(baseUrl, path, body, headers = {}) {
    return fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body ?? {}),
    });
}

async function createSession(baseUrl, display_name, extra = {}) {
    const response = await postJson(baseUrl, '/api/auth/session', { display_name, ...extra });
    assert.equal(response.status, 201);
    return response.json();
}

async function createRoom(baseUrl, token, idempotencyKey, options = {}) {
    return postJson(baseUrl, '/api/rooms', options, {
        Authorization: `Bearer ${token}`,
        'Idempotency-Key': idempotencyKey,
    });
}

function makeMaskedBinaryFrame(payload) {
    const mask = Buffer.from([0x13, 0x37, 0x42, 0x99]);
    const frame = Buffer.alloc(2 + mask.length + payload.length);
    frame[0] = 0x82;
    frame[1] = 0x80 | payload.length;
    mask.copy(frame, 2);
    for (let i = 0; i < payload.length; i++) frame[6 + i] = payload[i] ^ mask[i & 3];
    return frame;
}

async function openRawWebSocket(port) {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    await new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
    });
    const key = Buffer.alloc(16, 7).toString('base64');
    socket.write([
        'GET /ws/test HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '', '',
    ].join('\r\n'));
    let response = '';
    await new Promise((resolve, reject) => {
        const onData = (chunk) => {
            response += chunk.toString('latin1');
            if (response.includes('\r\n\r\n')) {
                socket.removeListener('data', onData);
                if (!response.startsWith('HTTP/1.1 101')) reject(new Error(`WebSocket upgrade failed: ${response}`));
                else resolve();
            }
        };
        socket.on('data', onData);
        socket.once('error', reject);
    });
    return socket;
}

async function waitForCondition(predicate, label) {
    const deadline = Date.now() + 2000;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

test('preset catalog is frozen, valid, and canonical manifests preserve all NewGRF metadata', () => {
    assert.deepEqual(ALLOWED_MAP_SIZES, [256, 512, 1024]);
    assert.equal(Object.isFrozen(PRESET_CATALOG), true);
    assert.equal(PRESET_CATALOG.length, 3);
    for (const preset of PRESET_CATALOG) {
        const manifest = buildRoomManifestForRoom({
            room_id: `room_${preset.id}`, build_id: 'test-build', world_generation: 2,
            preset_revision: preset.preset_revision,
        }, preset);
        assert.doesNotThrow(() => validateRoomManifest(manifest));
        assert.equal(manifest.newgrfs.length, preset.newgrfs.length);
        assert.equal(manifest.preset_revision, preset.preset_revision);
    }
    assert.equal(getPresetById('missing'), null);
    const defaults = validateRoomCreateOptions({ name: '  My room  ' });
    assert.equal(defaults.name, 'My room');
    assert.equal(defaults.map_width, 256);
    assert.equal(defaults.max_players, 8);
    assert.throws(() => validateRoomCreateOptions({ name: 'Valid name', map_width: 300 }), /map_width/);
    assert.throws(() => validateRoomCreateOptions({ name: 'Valid name', max_players: 17 }), /max_players/);
    assert.throws(() => validateRoomCreateOptions({ name: 'x' }), /3 to 64/);
    assert.throws(() => validateRoomCreateOptions({ name: 'Bad\nName' }), /control characters/);
});

test('create options reject invalid map, landscape, year, player cap, and snapshot ids', () => {
    assert.throws(() => validateRoomCreateOptions({ name: 'Valid name', map_height: 100 }), /map_height/);
    assert.throws(() => validateRoomCreateOptions({ name: 'Valid name', landscape: 'mars' }), TypeError);
    assert.throws(() => validateRoomCreateOptions({ name: 'Valid name', starting_year: 1949 }), /starting_year/);
    assert.throws(() => validateRoomCreateOptions({ name: 'Valid name', max_players: 1 }), /max_players/);
    assert.throws(() => validateRoomCreateOptions({ name: 'Valid name', source_snapshot_id: '../bad' }), /source_snapshot_id/);
});

test('HTTP room creation is idempotent, conflicts on changed payload, and enforces owner quota', async (t) => {
    const ctx = await setup({ storeOptions: { maxRoomsPerOwner: 1 } });
    t.after(() => ctx.close());
    const owner = await createSession(ctx.baseUrl, 'Owner One');
    const first = await createRoom(ctx.baseUrl, owner.token, 'create-001', { name: 'First room' });
    assert.equal(first.status, 201);
    const firstBody = await first.json();
    const replay = await createRoom(ctx.baseUrl, owner.token, 'create-001', { name: 'First room' });
    assert.equal(replay.status, 200);
    const replayBody = await replay.json();
    assert.equal(replayBody.room.room_id, firstBody.room.room_id);
    assert.equal(replayBody.room.viewer_role, 'room_owner');
    assert.equal(replayBody.replayed, true);
    assert.equal(replayBody.invite_token, null);
    const conflict = await createRoom(ctx.baseUrl, owner.token, 'create-001', { name: 'Different room' });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).code, 'IDEMPOTENCY_CONFLICT');
    const quota = await createRoom(ctx.baseUrl, owner.token, 'create-002', { name: 'Second room' });
    assert.equal(quota.status, 429);
    assert.equal((await quota.json()).code, 'ROOM_QUOTA_EXCEEDED');
    const roomList = await fetch(`${ctx.baseUrl}/api/rooms`, { headers: { Authorization: `Bearer ${owner.token}` } });
    assert.equal((await roomList.json()).rooms[0].viewer_role, 'room_owner');
});

test('private rooms stay hidden and require an X-Room-Invite header for read and ticket access', async (t) => {
    const ctx = await setup();
    t.after(() => ctx.close());
    const owner = await createSession(ctx.baseUrl, 'Private Owner');
    const guest = await createSession(ctx.baseUrl, 'Second Account');
    const publicResponse = await createRoom(ctx.baseUrl, owner.token, 'public-001', { name: 'Public Room' });
    const publicRoom = (await publicResponse.json()).room;
    const privateResponse = await createRoom(ctx.baseUrl, owner.token, 'private-001', { name: 'Private Room', visibility: 'private' });
    const privateBody = await privateResponse.json();
    const privateRoom = privateBody.room;
    const inviteToken = privateBody.invite_token;
    assert.ok(inviteToken);
    ctx.store.updateRoomState(privateRoom.room_id, { status: 'ready' });

    const anonymousList = await (await fetch(`${ctx.baseUrl}/api/rooms`)).json();
    assert.ok(anonymousList.rooms.some((room) => room.room_id === publicRoom.room_id));
    assert.ok(!anonymousList.rooms.some((room) => room.room_id === privateRoom.room_id));
    const accountList = await (await fetch(`${ctx.baseUrl}/api/rooms`, { headers: { Authorization: `Bearer ${guest.token}` } })).json();
    assert.ok(!accountList.rooms.some((room) => room.room_id === privateRoom.room_id));

    for (const path of [`/api/rooms/${privateRoom.room_id}`, `/api/rooms/${privateRoom.room_id}/manifest`, `/api/rooms/${privateRoom.room_id}/sessions`]) {
        const response = await fetch(`${ctx.baseUrl}${path}`, {
            method: path.endsWith('/sessions') ? 'POST' : 'GET',
            headers: path.endsWith('/sessions') ? { Authorization: `Bearer ${guest.token}`, 'Content-Type': 'application/json' } : { Authorization: `Bearer ${guest.token}` },
            ...(path.endsWith('/sessions') ? { body: '{}' } : {}),
        });
        assert.equal(response.status, 404, path);
    }
    const urlSecret = await fetch(`${ctx.baseUrl}/api/rooms/${privateRoom.room_id}?invite=${encodeURIComponent(inviteToken)}`);
    assert.equal(urlSecret.status, 400);
    assert.match((await urlSecret.json()).error, /prohibited in URL/);
    const allowed = await fetch(`${ctx.baseUrl}/api/rooms/${privateRoom.room_id}`, {
        headers: { Authorization: `Bearer ${guest.token}`, 'X-Room-Invite': inviteToken },
    });
    assert.equal(allowed.status, 200);
    const manifest = await fetch(`${ctx.baseUrl}/api/rooms/${privateRoom.room_id}/manifest`, {
        headers: { Authorization: `Bearer ${guest.token}`, 'X-Room-Invite': inviteToken },
    });
    assert.equal(manifest.status, 200);
    const tickets = await postJson(ctx.baseUrl, `/api/rooms/${privateRoom.room_id}/sessions`, {}, {
        Authorization: `Bearer ${guest.token}`, 'X-Room-Invite': inviteToken,
    });
    assert.equal(tickets.status, 201);
    const ticketBody = await tickets.json();
    assert.equal(ticketBody.role, 'player');
    assert.ok(ticketBody.query_ticket);
    assert.ok(ticketBody.join_ticket);
});

test('invite rotation and revocation invalidate old tokens; member and company roles stay separate', async (t) => {
    const ctx = await setup({ apiOptions: { allowServerAdminBootstrap: true, adminBootstrapSecret: 'admin-secret-123' } });
    t.after(() => ctx.close());
    const owner = await createSession(ctx.baseUrl, 'Room Owner');
    const player = await createSession(ctx.baseUrl, 'Player User');
    const admin = await createSession(ctx.baseUrl, 'Server Admin', { admin_secret: 'admin-secret-123' });
    assert.equal(admin.user.is_server_admin, true);
    const created = await createRoom(ctx.baseUrl, owner.token, 'private-rotate', { name: 'Invite Room', visibility: 'private' });
    const body = await created.json();
    const roomId = body.room.room_id;
    ctx.store.updateRoomState(roomId, { status: 'ready' });

    const rotationInvitee = await createSession(ctx.baseUrl, 'Rotation Invitee');
    const rotationTicketsResponse = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/sessions`, {}, {
        Authorization: `Bearer ${rotationInvitee.token}`, 'X-Room-Invite': body.invite_token,
    });
    const rotationTickets = await rotationTicketsResponse.json();
    assert.equal(rotationTicketsResponse.status, 201);

    const memberResponse = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/members`, {
        user_id: player.user.user_id, room_role: 'player', company_id: 42,
    }, { Authorization: `Bearer ${owner.token}` });
    assert.equal(memberResponse.status, 201);
    const membership = (await memberResponse.json()).membership;
    assert.equal(membership.room_role, 'player');
    assert.equal(membership.company_id, 42);
    const playerView = await fetch(`${ctx.baseUrl}/api/rooms`, { headers: { Authorization: `Bearer ${player.token}` } });
    const listed = (await playerView.json()).rooms.find((room) => room.room_id === roomId);
    assert.equal(listed.viewer_role, 'player');
    assert.equal(listed.viewer_company_id, 42);

    const rotate = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/invite/rotate`, {}, { Authorization: `Bearer ${owner.token}` });
    assert.equal(rotate.status, 200);
    const rotatedToken = (await rotate.json()).invite_token;
    assert.notEqual(rotatedToken, body.invite_token);
    const revokedAfterRotate = await fetch(`${ctx.baseUrl}/api/rooms/${roomId}`, { headers: { Authorization: `Bearer ${rotationInvitee.token}` } });
    assert.equal(revokedAfterRotate.status, 404);
    assert.equal(ctx.store.consumeSessionTicket({ rawToken: rotationTickets.query_ticket, expectedPurpose: 'query' }).reason, 'invalid_ticket');
    const oldInvite = await fetch(`${ctx.baseUrl}/api/rooms/${roomId}`, { headers: { Authorization: `Bearer ${player.token}`, 'X-Room-Invite': body.invite_token } });
    assert.equal(oldInvite.status, 200); // Existing membership remains valid after rotation.
    const outsider = await createSession(ctx.baseUrl, 'Outsider User');
    const oldInviteForOutsider = await fetch(`${ctx.baseUrl}/api/rooms/${roomId}`, { headers: { Authorization: `Bearer ${outsider.token}`, 'X-Room-Invite': body.invite_token } });
    assert.equal(oldInviteForOutsider.status, 404);
    const newInviteForOutsider = await fetch(`${ctx.baseUrl}/api/rooms/${roomId}`, { headers: { Authorization: `Bearer ${outsider.token}`, 'X-Room-Invite': rotatedToken } });
    assert.equal(newInviteForOutsider.status, 200);

    const revokeInvitee = await createSession(ctx.baseUrl, 'Revoke Invitee');
    const revokeTicketsResponse = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/sessions`, {}, {
        Authorization: `Bearer ${revokeInvitee.token}`, 'X-Room-Invite': rotatedToken,
    });
    const revokeTickets = await revokeTicketsResponse.json();
    assert.equal(revokeTicketsResponse.status, 201);

    const nonOwnerRotate = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/invite/rotate`, {}, { Authorization: `Bearer ${player.token}` });
    assert.equal(nonOwnerRotate.status, 403);
    const nonOwnerAssign = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/members`, {
        user_id: outsider.user.user_id, room_role: 'spectator',
    }, { Authorization: `Bearer ${player.token}` });
    assert.equal(nonOwnerAssign.status, 403);
    const privilegeEscalation = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/members`, {
        user_id: outsider.user.user_id, room_role: 'owner',
    }, { Authorization: `Bearer ${owner.token}` });
    assert.equal(privilegeEscalation.status, 400);

    const playerTickets = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/sessions`, {}, { Authorization: `Bearer ${player.token}` });
    assert.equal((await playerTickets.json()).role, 'player');
    const playerDowngrade = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/sessions`, { role_preference: 'spectator' }, { Authorization: `Bearer ${player.token}` });
    assert.equal(playerDowngrade.status, 201);
    assert.equal((await playerDowngrade.json()).role, 'spectator');
    assert.equal(ctx.store.resolveRoomAccess(roomId, player.user).effectiveRole, 'player');
    const playerUpgradeAgain = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/sessions`, { role_preference: 'player' }, { Authorization: `Bearer ${player.token}` });
    assert.equal(playerUpgradeAgain.status, 201);
    assert.equal((await playerUpgradeAgain.json()).role, 'player');
    assert.equal(ctx.store.resolveRoomAccess(roomId, player.user).effectiveRole, 'player');
    const addSpectator = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/members`, {
        user_id: outsider.user.user_id, room_role: 'spectator',
    }, { Authorization: `Bearer ${owner.token}` });
    assert.equal(addSpectator.status, 201);
    const spectatorTickets = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/sessions`, {}, { Authorization: `Bearer ${outsider.token}` });
    assert.equal((await spectatorTickets.json()).role, 'spectator');
    const spectatorEscalation = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/sessions`, { role_preference: 'player' }, { Authorization: `Bearer ${outsider.token}` });
    assert.equal(spectatorEscalation.status, 403);
    assert.equal((await spectatorEscalation.json()).code, 'ROLE_ESCALATION_FORBIDDEN');
    assert.equal(ctx.store.resolveRoomAccess(roomId, outsider.user).effectiveRole, 'spectator');
    const ownerTickets = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/sessions`, {}, { Authorization: `Bearer ${owner.token}` });
    assert.equal((await ownerTickets.json()).role, 'room_owner');
    const adminTickets = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/sessions`, {}, { Authorization: `Bearer ${admin.token}` });
    assert.equal((await adminTickets.json()).role, 'server_admin');

    const revoke = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/invite/revoke`, {}, { Authorization: `Bearer ${owner.token}` });
    assert.equal(revoke.status, 200);
    const revokedInvite = await fetch(`${ctx.baseUrl}/api/rooms/${roomId}`, { headers: { Authorization: `Bearer ${outsider.token}`, 'X-Room-Invite': rotatedToken } });
    assert.equal(revokedInvite.status, 200); // Existing spectator membership is still authorized.
    const revokedInviteeAccess = await fetch(`${ctx.baseUrl}/api/rooms/${roomId}`, { headers: { Authorization: `Bearer ${revokeInvitee.token}` } });
    assert.equal(revokedInviteeAccess.status, 404);
    assert.equal(ctx.store.consumeSessionTicket({ rawToken: revokeTickets.query_ticket, expectedPurpose: 'query' }).reason, 'invalid_ticket');
    const freshOutsider = await createSession(ctx.baseUrl, 'Fresh Visitor');
    const revokedForFreshUser = await fetch(`${ctx.baseUrl}/api/rooms/${roomId}`, { headers: { Authorization: `Bearer ${freshOutsider.token}`, 'X-Room-Invite': rotatedToken } });
    assert.equal(revokedForFreshUser.status, 404);
});

test('ready state is remembered and failed rooms can only be recovered by owner or admin', async (t) => {
    let wakeCalls = 0;
    const ctx = await setup({ apiOptions: {
        allowServerAdminBootstrap: true,
        adminBootstrapSecret: 'wake-admin-secret',
        orchestrator: { wakeRoom: async () => { wakeCalls++; } },
    } });
    t.after(() => ctx.close());
    const owner = await createSession(ctx.baseUrl, 'Ready Owner');
    const guest = await createSession(ctx.baseUrl, 'Ready Guest');
    const admin = await createSession(ctx.baseUrl, 'Ready Admin', { admin_secret: 'wake-admin-secret' });
    const created = await createRoom(ctx.baseUrl, owner.token, 'ready-state', { name: 'Ready State Room' });
    const roomId = (await created.json()).room.room_id;
    ctx.store.setRoomMembership({ roomId, userId: guest.user.user_id, roomRole: 'player' });
    ctx.store.updateRoomState(roomId, { status: 'ready' });
    assert.equal(ctx.store.getRoomInternal(roomId).has_been_ready, 1);
    ctx.store.updateRoomState(roomId, { status: 'error', last_error: 'failed' });

    const guestWake = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/wake`, {}, { Authorization: `Bearer ${guest.token}` });
    assert.equal(guestWake.status, 403);
    assert.equal((await guestWake.json()).error, 'Only the room owner or a server admin can recover a failed room.');
    assert.equal((await postJson(ctx.baseUrl, `/api/rooms/${roomId}/wake`, {}, { Authorization: `Bearer ${owner.token}` })).status, 202);
    assert.equal((await postJson(ctx.baseUrl, `/api/rooms/${roomId}/wake`, {}, { Authorization: `Bearer ${admin.token}` })).status, 202);
    assert.equal(wakeCalls, 2);
});

test('member removal revokes access and room deletion releases owner quota', async (t) => {
    let stopCalls = 0;
    let wakeCalls = 0;
    const ctx = await setup({
        storeOptions: { maxRoomsPerOwner: 1 },
        apiOptions: { orchestrator: { stopRoom: async () => { stopCalls++; }, wakeRoom: async () => { wakeCalls++; } } },
    });
    t.after(() => ctx.close());
    const owner = await createSession(ctx.baseUrl, 'Delete Owner');
    const member = await createSession(ctx.baseUrl, 'Delete Member');
    const created = await createRoom(ctx.baseUrl, owner.token, 'delete-first', { name: 'First Delete Room', visibility: 'private' });
    const roomId = (await created.json()).room.room_id;
    ctx.store.setRoomMembership({ roomId, userId: member.user.user_id, roomRole: 'player' });
    ctx.store.updateRoomState(roomId, { status: 'ready' });
    const ticketsResponse = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/sessions`, {}, { Authorization: `Bearer ${member.token}` });
    const tickets = await ticketsResponse.json();
    assert.equal(ticketsResponse.status, 201);

    const removed = await fetch(`${ctx.baseUrl}/api/rooms/${roomId}/members/${member.user.user_id}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${owner.token}` },
    });
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), { ok: true, removed_user_id: member.user.user_id });
    assert.equal(ctx.store.resolveRoomAccess(roomId, member.user).allowed, false);
    assert.equal(ctx.store.consumeSessionTicket({ rawToken: tickets.query_ticket, expectedPurpose: 'query' }).reason, 'invalid_ticket');

    const deleted = await fetch(`${ctx.baseUrl}/api/rooms/${roomId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${owner.token}` } });
    assert.deepEqual(await deleted.json(), { ok: true, room_id: roomId, status: 'stopped' });
    assert.equal(ctx.store.getRoomInternal(roomId).status, 'stopped');
    assert.equal(stopCalls, 1);
    const secondRoom = await createRoom(ctx.baseUrl, owner.token, 'delete-second', { name: 'Second Delete Room' });
    assert.equal(secondRoom.status, 201);
    const deletedRoomId = (await secondRoom.json()).room.room_id;
    const guest = await createSession(ctx.baseUrl, 'Deleted Room Guest');
    const deletedPublicRoom = await fetch(`${ctx.baseUrl}/api/rooms`);
    assert.ok((await deletedPublicRoom.json()).rooms.some((room) => room.room_id === deletedRoomId));
    const deletedPublicResponse = await fetch(`${ctx.baseUrl}/api/rooms/${deletedRoomId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${owner.token}` } });
    assert.equal(deletedPublicResponse.status, 200);
    assert.equal(ctx.store.getRoomInternal(deletedRoomId).deleted_at !== null, true);
    const visibleAfterDelete = await (await fetch(`${ctx.baseUrl}/api/rooms`)).json();
    assert.equal(visibleAfterDelete.rooms.some((room) => room.room_id === deletedRoomId), false);
    const getDeleted = await fetch(`${ctx.baseUrl}/api/rooms/${deletedRoomId}`, { headers: { Authorization: `Bearer ${owner.token}` } });
    assert.equal(getDeleted.status, 404);
    const wakeDeleted = await postJson(ctx.baseUrl, `/api/rooms/${deletedRoomId}/wake`, {}, { Authorization: `Bearer ${guest.token}` });
    assert.equal(wakeDeleted.status, 404);
    assert.equal(wakeCalls, 0);
});

test('orchestrator errors returned by sleep and wake are scrubbed from public API responses', async (t) => {
    const secretPath = '/var/lib/secret/worlds/w_1/save.sav';
    const ctx = await setup({ apiOptions: {
        orchestrator: {
            sleepRoom: async () => { throw new Error(`ENOENT: ${secretPath}`); },
            wakeRoom: async () => { throw new Error(`ENOENT: ${secretPath}`); },
        },
    } });
    t.after(() => ctx.close());
    const owner = await createSession(ctx.baseUrl, 'Sanitize Error Owner');
    const created = await createRoom(ctx.baseUrl, owner.token, 'sanitize-orch-error', { name: 'Sanitize Error Room' });
    const roomId = (await created.json()).room.room_id;
    ctx.store.updateRoomState(roomId, { status: 'ready' });
    for (const endpoint of ['sleep', 'wake']) {
        const response = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/${endpoint}`, {}, { Authorization: `Bearer ${owner.token}` });
        const body = await response.json();
        assert.equal(response.status, 400);
        assert.equal(body.error.includes('/var/lib/secret'), false);
        assert.equal(body.error, sanitizePublicError(`ENOENT: ${secretPath}`));
    }
});

test('preset availability gates listing and room creation', async (t) => {
    const ctx = await setup({ apiOptions: { isPresetAvailable: (preset) => preset.id === 'p0-vanilla' } });
    t.after(() => ctx.close());
    const owner = await createSession(ctx.baseUrl, 'Preset Owner');
    const presets = await (await fetch(`${ctx.baseUrl}/api/presets`)).json();
    assert.equal(presets.presets.find((preset) => preset.id === 'p0-vanilla').available, true);
    assert.equal(presets.presets.find((preset) => preset.id === 'p1-ogfx-rv').available, false);
    const rejected = await createRoom(ctx.baseUrl, owner.token, 'preset-unavailable', { name: 'Unavailable Room', preset_id: 'p1-ogfx-rv' });
    assert.equal(rejected.status, 422);
    assert.equal((await rejected.json()).code, 'PRESET_UNAVAILABLE');
});

test('global room cap, auth rate limit, same-origin enforcement, and session expiry work', async (t) => {
    let timestamp = 1000;
    const ctx = await setup({
        storeOptions: { maxTotalRooms: 1, sessionTtlMs: 5000, now: () => timestamp },
        apiOptions: { authRateLimitPerMin: 3 },
    });
    t.after(() => ctx.close());
    const owner = await createSession(ctx.baseUrl, 'Global Owner');
    const first = await createRoom(ctx.baseUrl, owner.token, 'global-first', { name: 'Global First Room' });
    assert.equal(first.status, 201);
    const other = await createSession(ctx.baseUrl, 'Global Other');
    const capped = await createRoom(ctx.baseUrl, other.token, 'global-second', { name: 'Global Second Room' });
    assert.equal(capped.status, 429);
    assert.equal((await capped.json()).code, 'GLOBAL_ROOM_LIMIT_EXCEEDED');

    const crossOrigin = await fetch(`${ctx.baseUrl}/api/auth/session`, {
        method: 'POST', headers: { Origin: 'https://other.example', 'Content-Type': 'application/json' }, body: JSON.stringify({ display_name: 'Cross Origin' }),
    });
    assert.equal(crossOrigin.status, 403);
    const sameOrigin = await fetch(`${ctx.baseUrl}/api/auth/session`, {
        method: 'POST', headers: { Origin: ctx.baseUrl, 'Content-Type': 'application/json' }, body: JSON.stringify({ display_name: 'Same Origin' }),
    });
    assert.equal(sameOrigin.status, 201);
    const rateLimited = await fetch(`${ctx.baseUrl}/api/auth/session`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ display_name: 'Fourth Account' }),
    });
    assert.equal(rateLimited.status, 429);
    assert.equal(rateLimited.headers.get('retry-after'), '60');
    assert.equal((await rateLimited.json()).code, 'RATE_LIMITED');

    assert.ok(ctx.store.authenticateToken(owner.token));
    timestamp += 5000;
    assert.equal(ctx.store.authenticateToken(owner.token), null);
});

test('public room errors are scrubbed while internal room errors remain available', async (t) => {
    const ctx = await setup();
    t.after(() => ctx.close());
    const owner = await createSession(ctx.baseUrl, 'Error Owner');
    const created = await createRoom(ctx.baseUrl, owner.token, 'error-scrub', { name: 'Error Scrub Room' });
    const roomId = (await created.json()).room.room_id;
    const rawError = 'Failed to open /srv/openttd/rooms/world.sav';
    ctx.store.updateRoomState(roomId, { last_error: rawError });
    const internal = ctx.store.getRoomInternal(roomId);
    assert.equal(internal.last_error, rawError);
    const publicView = ctx.store.toPublicRoomView(internal, { viewerUser: owner.user });
    assert.equal(publicView.last_error, 'Terjadi gangguan internal server ruang. Hubungi pengelola ruang.');
    assert.equal((await (await fetch(`${ctx.baseUrl}/api/rooms/${roomId}`, { headers: { Authorization: `Bearer ${owner.token}` } })).json()).room.last_error, publicView.last_error);
    assert.equal(sanitizePublicError(null), null);
    assert.equal(sanitizePublicError('ordinary failure'), 'ordinary failure');
});

test('issuing session tickets notifies the room orchestrator of activity', async (t) => {
    const activeRooms = [];
    const ctx = await setup({ apiOptions: { orchestrator: { markRoomActivity: (roomId) => activeRooms.push(roomId) } } });
    t.after(() => ctx.close());
    const owner = await createSession(ctx.baseUrl, 'Activity Owner');
    const created = await createRoom(ctx.baseUrl, owner.token, 'activity-room', { name: 'Activity Room' });
    const roomId = (await created.json()).room.room_id;
    ctx.store.updateRoomState(roomId, { status: 'ready' });
    const tickets = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/sessions`, {}, { Authorization: `Bearer ${owner.token}` });
    assert.equal(tickets.status, 201);
    assert.deepEqual(activeRooms, [roomId]);
});

test('gateway first packet filter forwards accepted bytes and blocks rejected bytes', async (t) => {
    let received = Buffer.alloc(0);
    const target = net.createServer((socket) => {
        socket.on('data', (chunk) => { received = Buffer.concat([received, chunk]); });
    });
    await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetPort = target.address().port;
    let filterCalls = 0;
    const gateway = createGatewayServer({
        listenHost: '127.0.0.1', listenPort: 0, wsPath: '/ws/test', targetHost: '127.0.0.1', targetPort, log: null,
        firstClientPacketFilter: (packet, meta) => {
            filterCalls++;
            assert.deepEqual(meta, {});
            return { ok: packet[2] === 0x07, wsCode: 1008, reason: 'packet_type_blocked' };
        },
    });
    const info = await gateway.listen();
    t.after(async () => {
        await gateway.close();
        await new Promise((resolve) => target.close(resolve));
    });

    const acceptedClient = await openRawWebSocket(info.port);
    acceptedClient.write(makeMaskedBinaryFrame(Buffer.from([3, 0])));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(received.length, 0);
    acceptedClient.write(makeMaskedBinaryFrame(Buffer.from([0x07])));
    await waitForCondition(() => received.length === 3, 'accepted packet bytes');
    assert.deepEqual([...received], [3, 0, 0x07]);

    const rejectedClient = await openRawWebSocket(info.port);
    const rejectedClosed = new Promise((resolve, reject) => {
        rejectedClient.once('close', resolve);
        rejectedClient.once('error', reject);
    });
    rejectedClient.write(makeMaskedBinaryFrame(Buffer.from([3, 0, 0x08])));
    await rejectedClosed;
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual([...received], [3, 0, 0x07]);
    assert.equal(filterCalls, 2);
    acceptedClient.destroy();
});

test('session tickets are separate, single-use, purpose-bound, expiring, and version checked', async (t) => {
    let timestamp = 1000;
    const ctx = await setup({ storeOptions: { now: () => timestamp, ticketTtlMs: 50 } });
    t.after(() => ctx.close());
    const owner = ctx.store.createUserSession({ displayName: 'Ticket Owner' });
    const created = ctx.store.createRoomIdempotent({ ownerId: owner.user.user_id, idempotencyKey: 'ticket-room', options: { name: 'Ticket Room' } });
    const roomId = created.room.room_id;
    ctx.store.updateRoomState(roomId, { status: 'ready' });
    const tickets = ctx.store.issueSessionTickets({ roomId, userId: owner.user.user_id, effectiveRole: 'room_owner' });
    assert.notEqual(tickets.query_ticket, tickets.join_ticket);
    assert.equal(ctx.store.consumeSessionTicket({ rawToken: tickets.query_ticket, expectedPurpose: 'query' }).ok, true);
    assert.deepEqual(ctx.store.consumeSessionTicket({ rawToken: tickets.query_ticket, expectedPurpose: 'query' }), { ok: false, reason: 'already_consumed' });
    assert.deepEqual(ctx.store.consumeSessionTicket({ rawToken: tickets.query_ticket, expectedPurpose: 'join' }), { ok: false, reason: 'wrong_purpose' });
    assert.equal(ctx.store.consumeSessionTicket({ rawToken: tickets.join_ticket, expectedPurpose: 'join' }).ok, true);
    assert.deepEqual(ctx.store.consumeSessionTicket({ rawToken: tickets.join_ticket, expectedPurpose: 'join' }), { ok: false, reason: 'already_consumed' });

    const expiring = ctx.store.issueSessionTickets({ roomId, userId: owner.user.user_id, effectiveRole: 'room_owner' });
    timestamp += 51;
    assert.deepEqual(ctx.store.consumeSessionTicket({ rawToken: expiring.query_ticket, expectedPurpose: 'query' }), { ok: false, reason: 'expired' });

    const session = await createSession(ctx.baseUrl, 'Version User');
    const room = ctx.store.getRoomInternal(roomId);
    const buildMismatch = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/sessions`, { expected_build_id: 'other-build' }, { Authorization: `Bearer ${owner.token}` });
    assert.equal(buildMismatch.status, 409);
    assert.equal((await buildMismatch.json()).code, 'build_mismatch');
    const generationMismatch = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/sessions`, { expected_world_generation: room.world_generation + 1 }, { Authorization: `Bearer ${owner.token}` });
    assert.equal(generationMismatch.status, 409);
    assert.equal((await generationMismatch.json()).code, 'world_generation_changed');
    assert.ok(session.token);
});

test('busy, sleeping, failed, and stopped room states return the specified response classes', async (t) => {
    let wakeCalls = 0;
    const ctx = await setup({ apiOptions: { orchestrator: { wakeRoom: async () => { wakeCalls++; } } } });
    t.after(() => ctx.close());
    const owner = await createSession(ctx.baseUrl, 'State Owner');
    const created = await createRoom(ctx.baseUrl, owner.token, 'state-room', { name: 'State Room' });
    const roomId = (await created.json()).room.room_id;
    for (const status of ['creating', 'starting', 'saving']) {
        ctx.store.updateRoomState(roomId, { status });
        const response = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/sessions`, {}, { Authorization: `Bearer ${owner.token}` });
        assert.equal(response.status, 503);
    }
    ctx.store.updateRoomState(roomId, { status: 'sleeping' });
    const sleeping = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/sessions`, {}, { Authorization: `Bearer ${owner.token}` });
    assert.equal(sleeping.status, 503);
    assert.equal(sleeping.headers.get('retry-after'), '3');
    assert.equal(wakeCalls, 1);
    ctx.store.updateRoomState(roomId, { status: 'error', last_error: 'backend failed' });
    const failed = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/sessions`, {}, { Authorization: `Bearer ${owner.token}` });
    assert.equal(failed.status, 409);
    assert.equal((await failed.json()).error, 'backend failed');
    ctx.store.updateRoomState(roomId, { status: 'stopped' });
    const stopped = await postJson(ctx.baseUrl, `/api/rooms/${roomId}/sessions`, {}, { Authorization: `Bearer ${owner.token}` });
    assert.equal(stopped.status, 404);
});

test('world locks allow one writer, release by holder, renew, and evict expired locks', () => {
    let timestamp = 500;
    const store = createRoomStore({ now: () => timestamp });
    try {
        assert.equal(store.acquireWorldLock('world-a', 'worker-a', 100), true);
        assert.equal(store.acquireWorldLock('world-a', 'worker-b', 100), false);
        assert.equal(store.releaseWorldLock('world-a', 'worker-b'), false);
        assert.equal(store.renewWorldLock('world-a', 'worker-a', 200), true);
        assert.equal(store.releaseWorldLock('world-a', 'worker-a'), true);
        assert.equal(store.acquireWorldLock('world-a', 'worker-b', 100), true);
        timestamp += 101;
        assert.equal(store.acquireWorldLock('world-a', 'worker-c', 100), true);
    } finally { store.close(); }
});

test('snapshot storage supports verified lookup and owner/admin source checks', () => {
    const store = createRoomStore();
    try {
        const owner = store.createUserSession({ displayName: 'Snapshot Owner' });
        const other = store.createUserSession({ displayName: 'Other Owner' });
        const room = store.createRoomIdempotent({ ownerId: owner.user.user_id, idempotencyKey: 'snapshot-room', options: { name: 'Snapshot Source' } }).room;
        const snapshot = store.recordSnapshot({
            snapshot_id: 'snapshot_0001', room_id: room.room_id, world_id: room.world_id, world_generation: 1,
            filename: 'source.sav', rel_path: 'snapshots/source.sav', sha256: 'a'.repeat(64), size_bytes: 123,
            trigger: 'manual', verified: true, manifest_json: '{}',
        });
        assert.equal(snapshot.verified, 1);
        assert.equal(store.getLatestVerifiedSnapshot(room.room_id).snapshot_id, 'snapshot_0001');
        assert.equal(store.listSnapshots(room.room_id).length, 1);
        assert.equal(store.getSnapshotById('snapshot_0001').room_id, room.room_id);
        assert.throws(() => store.createRoomIdempotent({ ownerId: other.user.user_id, idempotencyKey: 'source-other', options: { name: 'Copy', source_snapshot_id: 'snapshot_0001' } }), (error) => error.code === 'FORBIDDEN');
        const ownerCopy = store.createRoomIdempotent({ ownerId: owner.user.user_id, idempotencyKey: 'source-owner', options: { name: 'Owner Copy', source_snapshot_id: 'snapshot_0001' } });
        assert.equal(ownerCopy.room.source_snapshot_id, 'snapshot_0001');
        const admin = store.createUserSession({ displayName: 'Snapshot Admin', isServerAdmin: true });
        const cloned = store.createRoomIdempotent({ ownerId: admin.user.user_id, idempotencyKey: 'source-admin', options: { name: 'Admin Copy', source_snapshot_id: 'snapshot_0001' } });
        assert.ok(cloned.room.room_id);
    } finally { store.close(); }
});

test('API security headers, origin enforcement, invalid JSON, and body limits are applied', async (t) => {
    const ctx = await setup({ apiOptions: { allowedOrigins: ['https://allowed.example'] } });
    t.after(() => ctx.close());
    const health = await fetch(`${ctx.baseUrl}/api/health`);
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(health.headers.get('cache-control'), 'no-store');
    const invalidOrigin = await fetch(`${ctx.baseUrl}/api/auth/session`, {
        method: 'POST', headers: { Origin: 'https://bad.example', 'Content-Type': 'application/json' }, body: '{"display_name":"Bad Origin"}',
    });
    assert.equal(invalidOrigin.status, 403);
    const allowedOrigin = await fetch(`${ctx.baseUrl}/api/auth/session`, {
        method: 'POST', headers: { Origin: 'https://allowed.example', 'Content-Type': 'application/json' }, body: '{"display_name":"Good Origin"}',
    });
    assert.equal(allowedOrigin.status, 201);
    assert.equal(allowedOrigin.headers.get('access-control-allow-origin'), 'https://allowed.example');
    const invalidJson = await fetch(`${ctx.baseUrl}/api/auth/session`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{broken',
    });
    assert.equal(invalidJson.status, 400);
    const oversized = await fetch(`${ctx.baseUrl}/api/auth/session`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ display_name: 'Large', data: 'x'.repeat(66000) }),
    });
    assert.equal(oversized.status, 413);
});

test('log redaction removes raw bearer, invite, and separate session tickets from full API flow', async (t) => {
    const ctx = await setup();
    t.after(() => ctx.close());
    const owner = await createSession(ctx.baseUrl, 'Logging Owner');
    const created = await createRoom(ctx.baseUrl, owner.token, 'logging-private', { name: 'Log Room', visibility: 'private' });
    const createdBody = await created.json();
    const inviteToken = createdBody.invite_token;
    ctx.store.updateRoomState(createdBody.room.room_id, { status: 'ready' });
    const visitor = await createSession(ctx.baseUrl, 'Logging Visitor');
    const ticketsResponse = await postJson(ctx.baseUrl, `/api/rooms/${createdBody.room.room_id}/sessions`, {}, {
        Authorization: `Bearer ${visitor.token}`, 'X-Room-Invite': inviteToken,
    });
    const tickets = await ticketsResponse.json();
    const serializedLogs = JSON.stringify(ctx.logs);
    for (const secret of [owner.token, visitor.token, inviteToken, tickets.query_ticket, tickets.join_ticket]) {
        assert.ok(secret);
        assert.equal(serializedLogs.includes(secret), false);
    }
    assert.deepEqual(sanitizeLogFields({ authorization: owner.token, nested: { invite_token: inviteToken, path: '/api/rooms/x?token=secret' } }), {
        authorization: '[REDACTED]', nested: { invite_token: '[REDACTED]', path: '/api/rooms/x' },
    });
});
