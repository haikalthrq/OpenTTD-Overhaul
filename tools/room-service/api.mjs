import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { sanitizePublicError } from './store.mjs';
import {
    ALLOWED_LANDSCAPES, ALLOWED_MAP_SIZES, MAX_PLAYERS, MAX_STARTING_YEAR,
    MIN_PLAYERS, MIN_STARTING_YEAR, buildRoomManifestForRoom, getPresetById, listPresets,
    validateRoomCreateOptions,
} from './presets.mjs';

const BODY_LIMIT = 65536;

export function sanitizeLogFields(fields) {
    const secretKey = /token|secret|password|authorization|invite|ticket|cookie/i;
    function visit(value, key = '') {
        if (secretKey.test(key)) return '[REDACTED]';
        if ((key === 'url' || key === 'path') && typeof value === 'string') return value.split('?')[0];
        if (Array.isArray(value)) return value.map((entry) => visit(entry));
        if (value && typeof value === 'object') {
            const result = {};
            for (const [childKey, childValue] of Object.entries(value)) result[childKey] = visit(childValue, childKey);
            return result;
        }
        return value;
    }
    return visit(fields);
}

function json(res, statusCode, body, extraHeaders = {}) {
    if (res.writableEnded) return;
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'no-store',
        ...extraHeaders,
    });
    res.end(JSON.stringify(body));
}

function adminSecretMatches(candidate, expected) {
    if (typeof candidate !== 'string' || typeof expected !== 'string') return false;
    const left = Buffer.from(candidate);
    const right = Buffer.from(expected);
    return left.length === right.length && timingSafeEqual(left, right);
}

function bearerToken(req) {
    const header = req.headers.authorization;
    if (typeof header !== 'string') return null;
    const match = /^Bearer ([^\s]+)$/i.exec(header);
    return match?.[1] ?? null;
}

async function readJsonBody(req) {
    const length = Number(req.headers['content-length']);
    if (Number.isFinite(length) && length > BODY_LIMIT) {
        const error = new Error('Request body exceeds 65536 bytes.');
        error.statusCode = 413;
        throw error;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > BODY_LIMIT) {
            const error = new Error('Request body exceeds 65536 bytes.');
            error.statusCode = 413;
            throw error;
        }
        chunks.push(chunk);
    }
    if (size === 0) return {};
    try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('JSON body must be an object.');
        return parsed;
    } catch (error) {
        const badJson = new Error(error.message === 'JSON body must be an object.' ? error.message : 'Request body must be valid JSON.');
        badJson.statusCode = 400;
        throw badJson;
    }
}

function safeErrorMessage(error, fallback = 'Request failed.') {
    return sanitizePublicError(typeof error?.message === 'string' ? error.message : fallback) ?? fallback;
}

export function createRoomApiServer(options = {}) {
    const {
        store,
        orchestrator = null,
        listenHost = '127.0.0.1',
        listenPort = 0,
        allowedOrigins = [],
        gatewayWsBaseUrl = null,
        defaultBuildId = 'phase-e-dev',
        buildLaunchPath = null,
        wsPathPrefix = '/ws/rooms/',
        autoListen = true,
        allowServerAdminBootstrap = false,
        adminBootstrapSecret = null,
        log = () => {},
        awaitOrchestratorStart = false,
        isPresetAvailable = null,
        authRateLimitPerMin = 20,
    } = options;
    if (!store) throw new TypeError('createRoomApiServer requires a room store.');
    if (isPresetAvailable !== null && typeof isPresetAvailable !== 'function') throw new TypeError('isPresetAvailable must be a function or null.');
    if (!Number.isInteger(authRateLimitPerMin) || authRateLimitPerMin < 0) throw new TypeError('authRateLimitPerMin must be a non-negative integer.');

    const originAllowlist = new Set(allowedOrigins);
    const authRequestTimesByIp = new Map();
    const writeLog = (fields) => {
        try { log(sanitizeLogFields(fields)); } catch {}
    };

    async function handleApiRequest(req, res) {
        const method = String(req.method || 'GET').toUpperCase();
        let url;
        try { url = new URL(req.url || '/', 'http://room-api.local'); }
        catch { json(res, 400, { error: 'Invalid request URL.' }); return; }
        const pathname = url.pathname;
        if (!pathname.startsWith('/api/')) {
            json(res, 404, { error: 'Not found.' });
            return;
        }
        const origin = req.headers.origin;
        const stateChanging = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
        const extraHeaders = {};
        if (origin && originAllowlist.has(origin)) {
            extraHeaders['Access-Control-Allow-Origin'] = origin;
            extraHeaders.Vary = 'Origin';
        }
        if (origin && stateChanging && originAllowlist.size > 0 && !originAllowlist.has(origin)) {
            json(res, 403, { error: 'Origin not allowed.' });
            writeLog({ event: 'request_rejected', method, path: pathname, status: 403 });
            return;
        }
        if (origin !== undefined && stateChanging && originAllowlist.size === 0) {
            let originHost = null;
            if (typeof origin === 'string' && origin !== 'null') {
                try { originHost = new URL(origin).host.toLowerCase(); } catch {}
            }
            const requestHost = String(req.headers.host || '').toLowerCase();
            if (!originHost || !requestHost || originHost !== requestHost) {
                json(res, 403, { error: 'Origin not allowed.' });
                writeLog({ event: 'request_rejected', method, path: pathname, status: 403 });
                return;
            }
        }
        if ([...url.searchParams.keys()].some((key) => /^(invite|token)$/i.test(key))) {
            json(res, 400, { error: 'Invite tokens and other secrets are prohibited in URL query strings; use the X-Room-Invite header.' }, extraHeaders);
            writeLog({ event: 'request_rejected', method, path: pathname, status: 400 });
            return;
        }

        const authRaw = bearerToken(req);
        const user = authRaw ? store.authenticateToken(authRaw) : null;
        const needUser = () => {
            if (!user) {
                json(res, 401, { error: 'Authentication required.' }, extraHeaders);
                return false;
            }
            return true;
        };
        const inviteToken = typeof req.headers['x-room-invite'] === 'string' ? req.headers['x-room-invite'] : null;
        const roomMatch = pathname.match(/^\/api\/rooms\/([a-zA-Z0-9_-]+)(?:\/(manifest|invite\/rotate|invite\/revoke|members(?:\/([a-zA-Z0-9_-]+))?|sessions|sleep|wake|snapshots))?$/);
        const roomId = roomMatch?.[1] ?? null;
        const subpath = roomMatch?.[2] ?? null;
        const memberUserId = roomMatch?.[3] ?? null;

        try {
            if (method === 'GET' && pathname === '/api/config') {
                json(res, 200, {
                    default_build_id: defaultBuildId,
                    build_launch_path: buildLaunchPath || `/builds/${defaultBuildId}/openttd.html`,
                    ws_path_prefix: wsPathPrefix,
                }, extraHeaders);
            } else if (method === 'GET' && pathname === '/api/health') {
                json(res, 200, { ok: true, service: 'openttd-room-api' }, extraHeaders);
            } else if (method === 'GET' && pathname === '/api/presets') {
                json(res, 200, { presets: listPresets().map((preset) => ({
                    ...preset,
                    available: isPresetAvailable ? Boolean(isPresetAvailable(preset)) : true,
                })), limits: {
                    map_sizes: [...ALLOWED_MAP_SIZES], landscapes: [...ALLOWED_LANDSCAPES],
                    min_players: MIN_PLAYERS, max_players: MAX_PLAYERS,
                    min_starting_year: MIN_STARTING_YEAR, max_starting_year: MAX_STARTING_YEAR,
                } }, extraHeaders);
            } else if (method === 'POST' && pathname === '/api/auth/session') {
                if (authRateLimitPerMin > 0) {
                    const requestTime = Date.now();
                    const ip = req.socket?.remoteAddress || 'unknown';
                    const activeTimes = (authRequestTimesByIp.get(ip) || []).filter((timestamp) => timestamp > requestTime - 60000);
                    if (activeTimes.length >= authRateLimitPerMin) {
                        json(res, 429, { code: 'RATE_LIMITED', error: 'Too many session requests; try again later.' }, {
                            ...extraHeaders,
                            'Retry-After': '60',
                        });
                        writeLog({ event: 'request_rejected', method, path: pathname, status: 429, code: 'RATE_LIMITED' });
                        return;
                    }
                    activeTimes.push(requestTime);
                    authRequestTimesByIp.set(ip, activeTimes);
                }
                const body = await readJsonBody(req);
                if (typeof body.display_name !== 'string' || body.display_name.trim().length < 2 || body.display_name.trim().length > 32 || /[\u0000-\u001f\u007f]/.test(body.display_name)) {
                    json(res, 400, { error: 'display_name must contain 2 to 32 characters and no control characters.' }, extraHeaders);
                    return;
                }
                const isServerAdmin = Boolean(allowServerAdminBootstrap && adminBootstrapSecret && adminSecretMatches(body.admin_secret, adminBootstrapSecret));
                const session = store.createUserSession({ displayName: body.display_name.trim(), isServerAdmin });
                json(res, 201, session, extraHeaders);
                writeLog({ event: 'session_created', user_id: session.user.user_id, is_server_admin: isServerAdmin, status: 201 });
            } else if (method === 'GET' && pathname === '/api/auth/me') {
                if (!needUser()) return;
                json(res, 200, { user }, extraHeaders);
            } else if (method === 'POST' && pathname === '/api/rooms') {
                if (!needUser()) return;
                const key = req.headers['idempotency-key'];
                if (typeof key !== 'string' || key.length === 0) {
                    json(res, 400, { error: 'Idempotency-Key header is required.' }, extraHeaders);
                    return;
                }
                const body = await readJsonBody(req);
                const roomOptions = validateRoomCreateOptions(body);
                const selectedPreset = getPresetById(roomOptions.preset_id);
                if (isPresetAvailable && !isPresetAvailable(selectedPreset)) {
                    json(res, 422, { code: 'PRESET_UNAVAILABLE', error: 'Selected NewGRF preset is not staged on this server.' }, extraHeaders);
                    return;
                }
                const created = store.createRoomIdempotent({ ownerId: user.user_id, idempotencyKey: key, options: roomOptions, buildId: defaultBuildId });
                if (!created.replayed && orchestrator?.startRoom) {
                    const start = Promise.resolve().then(() => orchestrator.startRoom(created.room.room_id)).catch((error) => {
                        try { store.updateRoomState(created.room.room_id, { last_error: safeErrorMessage(error, 'Room start failed.') }); } catch {}
                    });
                    if (awaitOrchestratorStart) await start;
                }
                const fullRoom = store.getRoomInternal(created.room.room_id);
                const access = store.resolveRoomAccess(fullRoom.room_id, user);
                const room = store.toPublicRoomView(fullRoom, { viewerUser: user, membership: access.membership });
                const preset = getPresetById(fullRoom.preset_id);
                const manifest = buildRoomManifestForRoom(fullRoom, preset);
                const statusCode = created.replayed ? 200 : 201;
                json(res, statusCode, { room, invite_token: created.inviteToken, replayed: created.replayed, manifest }, extraHeaders);
                writeLog({ event: 'room_created', room_id: fullRoom.room_id, owner_id: user.user_id, replayed: created.replayed, status: statusCode });
            } else if (method === 'GET' && pathname === '/api/rooms') {
                json(res, 200, { rooms: store.listVisibleRooms(user) }, extraHeaders);
            } else if (roomId && method === 'GET' && (subpath === null || subpath === 'manifest')) {
                const access = store.resolveRoomAccess(roomId, user, { inviteToken });
                if (!access.allowed) {
                    json(res, 404, { error: 'Room not found.' }, extraHeaders);
                    return;
                }
                if (subpath === 'manifest') {
                    json(res, 200, buildRoomManifestForRoom(access.room, getPresetById(access.room.preset_id)), extraHeaders);
                } else {
                    json(res, 200, { room: store.toPublicRoomView(access.room, { viewerUser: user, membership: access.membership }) }, extraHeaders);
                }
            } else if (roomId && method === 'POST' && subpath === 'invite/rotate') {
                if (!needUser()) return;
                const result = store.rotateInviteToken(roomId, user);
                json(res, 200, { room: store.toPublicRoomView(result.room, { viewerUser: user }), invite_token: result.inviteToken }, extraHeaders);
                writeLog({ event: 'invite_rotated', room_id: roomId, actor_id: user.user_id, status: 200 });
            } else if (roomId && method === 'POST' && subpath === 'invite/revoke') {
                if (!needUser()) return;
                const result = store.revokeInviteToken(roomId, user);
                json(res, 200, { room: store.toPublicRoomView(result.room, { viewerUser: user }) }, extraHeaders);
                writeLog({ event: 'invite_revoked', room_id: roomId, actor_id: user.user_id, status: 200 });
            } else if (roomId && method === 'POST' && subpath === 'members') {
                if (!needUser()) return;
                const access = store.resolveRoomAccess(roomId, user);
                if (!access.room) { json(res, 404, { error: 'Room not found.' }, extraHeaders); return; }
                if (!['room_owner', 'server_admin'].includes(access.effectiveRole)) {
                    json(res, 403, { error: 'Only the room owner or a server admin can manage members.' }, extraHeaders);
                    return;
                }
                const body = await readJsonBody(req);
                if (body.room_role === 'owner' || body.room_role === 'server_admin') {
                    json(res, 400, { error: 'room_role must be player or spectator; owner and server_admin are separate roles.' }, extraHeaders);
                    return;
                }
                if (typeof body.user_id !== 'string' || !['player', 'spectator'].includes(body.room_role)) {
                    json(res, 400, { error: 'user_id and room_role (player or spectator) are required.' }, extraHeaders);
                    return;
                }
                if (body.company_id !== undefined && body.company_id !== null && (!Number.isInteger(body.company_id) || body.company_id < 0)) {
                    json(res, 400, { error: 'company_id must be null or a non-negative integer.' }, extraHeaders);
                    return;
                }
                const membership = store.setRoomMembership({ roomId, userId: body.user_id, roomRole: body.room_role, companyId: body.company_id ?? null });
                json(res, 201, { membership }, extraHeaders);
            } else if (roomId && method === 'DELETE' && memberUserId) {
                if (!needUser()) return;
                store.removeRoomMembership(roomId, memberUserId, user);
                json(res, 200, { ok: true, removed_user_id: memberUserId }, extraHeaders);
            } else if (roomId && method === 'POST' && subpath === 'sessions') {
                if (!needUser()) return;
                const access = store.resolveRoomAccess(roomId, user, { inviteToken });
                if (!access.allowed) { json(res, 404, { error: 'Room not found.' }, extraHeaders); return; }
                const body = await readJsonBody(req);
                if (body.role_preference !== undefined && !['player', 'spectator'].includes(body.role_preference)) {
                    json(res, 400, { error: 'role_preference must be player or spectator.' }, extraHeaders);
                    return;
                }
                if (access.effectiveRole === 'spectator' && body.role_preference === 'player') {
                    json(res, 403, { code: 'ROLE_ESCALATION_FORBIDDEN', error: 'Spectators cannot escalate to player role.' }, extraHeaders);
                    return;
                }
                const room = access.room;
                if (room.status === 'sleeping') {
                    if (orchestrator?.wakeRoom) {
                        Promise.resolve().then(() => orchestrator.wakeRoom(room.room_id)).catch((error) => {
                            try { store.updateRoomState(room.room_id, { last_error: safeErrorMessage(error, 'Room wake failed.') }); } catch {}
                        });
                        res.setHeader('Retry-After', '3');
                        json(res, 503, { error: 'Room is waking up', status: 'starting' }, extraHeaders);
                    } else json(res, 409, { error: 'Room is sleeping', status: 'sleeping' }, extraHeaders);
                    return;
                }
                if (['saving', 'starting', 'creating'].includes(room.status)) {
                    res.setHeader('Retry-After', '2');
                    json(res, 503, { error: 'Room is busy', status: room.status }, extraHeaders);
                    return;
                }
                if (['error', 'stopped'].includes(room.status)) {
                    json(res, 409, { error: room.last_error || 'Room is unavailable', status: room.status }, extraHeaders);
                    return;
                }
                if (body.expected_build_id !== undefined && body.expected_build_id !== room.build_id) {
                    json(res, 409, { code: 'build_mismatch', expected_build_id: body.expected_build_id, actual_build_id: room.build_id }, extraHeaders);
                    return;
                }
                if (body.expected_world_generation !== undefined && body.expected_world_generation !== room.world_generation) {
                    json(res, 409, { code: 'world_generation_changed', expected_world_generation: body.expected_world_generation, actual_world_generation: room.world_generation }, extraHeaders);
                    return;
                }
                let role = access.effectiveRole;
                if (body.role_preference === 'spectator' && ['room_owner', 'server_admin', 'player', 'spectator'].includes(role)) role = 'spectator';
                else if (role === 'player' && body.role_preference === 'player') role = 'player';
                const tickets = store.issueSessionTickets({ roomId, userId: user.user_id, effectiveRole: role, membershipRole: access.effectiveRole, viaInvite: access.viaInvite });
                orchestrator?.markRoomActivity?.(roomId);
                const gatewayBase = gatewayWsBaseUrl ? String(gatewayWsBaseUrl).replace(/\/$/, '') : '';
                json(res, 201, {
                    room_id: tickets.room_id, build_id: tickets.build_id, world_generation: tickets.world_generation,
                    role: tickets.role, gateway_ws_url: `${gatewayBase}/ws/rooms/${tickets.room_id}`,
                    query_ticket: tickets.query_ticket, join_ticket: tickets.join_ticket, expires_at: tickets.expires_at,
                }, extraHeaders);
                writeLog({ event: 'session_tickets_issued', room_id: roomId, user_id: user.user_id, role, status: 201 });
            } else if (roomId && method === 'POST' && subpath === 'sleep') {
                if (!needUser()) return;
                const access = store.resolveRoomAccess(roomId, user);
                if (!access.room) { json(res, 404, { error: 'Room not found.' }, extraHeaders); return; }
                if (!['room_owner', 'server_admin'].includes(access.effectiveRole)) { json(res, 403, { error: 'Only the room owner or a server admin can sleep this room.' }, extraHeaders); return; }
                if (!orchestrator?.sleepRoom) { json(res, 501, { error: 'Room orchestrator is not attached.' }, extraHeaders); return; }
                await orchestrator.sleepRoom(roomId);
                json(res, 202, { room_id: roomId, status: 'sleeping' }, extraHeaders);
            } else if (roomId && method === 'POST' && subpath === 'wake') {
                if (!needUser()) return;
                const access = store.resolveRoomAccess(roomId, user, { inviteToken });
                if (!access.allowed || !access.room || access.room.status === 'stopped' || access.room.deleted_at !== null) { json(res, 404, { error: 'Room not found.' }, extraHeaders); return; }
                if (access.room.status === 'error' && !['room_owner', 'server_admin'].includes(access.effectiveRole)) {
                    json(res, 403, { error: 'Only the room owner or a server admin can recover a failed room.' }, extraHeaders);
                    return;
                }
                if (!orchestrator?.wakeRoom) { json(res, 501, { error: 'Room orchestrator is not attached.' }, extraHeaders); return; }
                await orchestrator.wakeRoom(roomId);
                json(res, 202, { room_id: roomId, status: 'starting' }, extraHeaders);
            } else if (roomId && method === 'DELETE' && subpath === null) {
                if (!needUser()) return;
                const room = store.getRoomInternal(roomId);
                if (!room) { json(res, 404, { error: 'Room not found.' }, extraHeaders); return; }
                if (!(user.user_id === room.owner_id || user.is_server_admin)) {
                    json(res, 403, { error: 'Only the room owner or a server admin can delete this room.' }, extraHeaders);
                    return;
                }
                if (orchestrator?.stopRoom) await orchestrator.stopRoom(roomId);
                else if (orchestrator?.sleepRoom) await orchestrator.sleepRoom(roomId);
                store.deleteRoom(roomId, user);
                json(res, 200, { ok: true, room_id: roomId, status: 'stopped' }, extraHeaders);
            } else if (roomId && method === 'GET' && subpath === 'snapshots') {
                if (!needUser()) return;
                const access = store.resolveRoomAccess(roomId, user);
                if (!access.room) { json(res, 404, { error: 'Room not found.' }, extraHeaders); return; }
                if (!['room_owner', 'server_admin'].includes(access.effectiveRole)) { json(res, 403, { error: 'Only the room owner or a server admin can view snapshots.' }, extraHeaders); return; }
                json(res, 200, { snapshots: store.listSnapshots(roomId) }, extraHeaders);
            } else {
                json(res, 404, { error: 'Not found.' }, extraHeaders);
            }
            writeLog({ event: 'request', method, path: pathname, status: res.statusCode });
        } catch (error) {
            const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 400;
            const code = typeof error?.code === 'string' ? error.code : undefined;
            json(res, statusCode, { ...(code ? { code } : {}), error: safeErrorMessage(error) }, extraHeaders);
            writeLog({ event: 'request_error', method, path: pathname, status: statusCode, code: code ?? null });
        }
    }

    const server = createServer((req, res) => { void handleApiRequest(req, res); });
    server.handleApiRequest = handleApiRequest;
    latestHandler = handleApiRequest;
    if (autoListen) {
        server.ready = new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(listenPort, listenHost, () => {
                server.removeListener('error', reject);
                resolve(server);
            });
        });
    } else {
        server.ready = Promise.resolve(server);
    }
    return server;
}

let latestHandler = null;
// Keep a module-level mount function for unified servers; each returned server also
// exposes its own bound handler to avoid ambiguity when multiple APIs are mounted.
export function handleApiRequest(req, res) {
    if (!latestHandler) {
        json(res, 503, { error: 'Room API is not configured.' });
        return;
    }
    return latestHandler(req, res);
}

export function configureRoomApiHandler(server) {
    if (!server?.handleApiRequest) throw new TypeError('Expected a room API server.');
    latestHandler = server.handleApiRequest;
    return server;
}

