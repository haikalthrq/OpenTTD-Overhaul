import { createServer } from 'node:http';
import { pipeline } from 'node:stream';
import fs from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { sanitizePublicError } from './store.mjs';
import {
    ALLOWED_LANDSCAPES, ALLOWED_MAP_SIZES, MAX_PLAYERS, MAX_STARTING_YEAR,
    MIN_PLAYERS, MIN_STARTING_YEAR, buildRoomManifestForRoom, getPresetById, listPresets,
    validateRoomCreateOptions,
} from './presets.mjs';

const BODY_LIMIT = 65536;

export function sanitizeLogFields(fields) {
    const secretKey = /token|secret|password|authorization|invite|ticket|cookie|save-meta/i;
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

function cookieSessionToken(req) {
    const header = req.headers.cookie;
        if (typeof header !== 'string') return null;
    for (const pair of header.split(';')) {
        const equalsAt = pair.indexOf('=');
        if (equalsAt < 0 || pair.slice(0, equalsAt).trim() !== 'openttd_session') continue;
        const raw = pair.slice(equalsAt + 1).trim();
        if (raw.length > 512) return null;
        try {
            const token = decodeURIComponent(raw);
            return token.length <= 512 ? token || null : null;
        } catch { continue; }
    }
    return null;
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
        loginUsernameRateLimitPerMin = 10,
        trustProxy = false,
        cloudSaves = null,
        healthDetailsProvider = null,
        onResponse = null,
        allowGuestSessions = false,
        disableRegistration = false,
        turnstileSiteKey = null,
        turnstileSecret = null,
        turnstileHostnames = [],
        turnstileVerifyUrl = 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
        cookieSecure = null,
        roomSaveReuseWindowMs = 30000,
        roomSaveCaptureRateLimitPerMin = 2,
    } = options;
    if (!store) throw new TypeError('createRoomApiServer requires a room store.');
    if (typeof disableRegistration !== 'boolean') throw new TypeError('disableRegistration must be a boolean.');
    if (isPresetAvailable !== null && typeof isPresetAvailable !== 'function') throw new TypeError('isPresetAvailable must be a function or null.');
    if (!Number.isInteger(authRateLimitPerMin) || authRateLimitPerMin < 0) throw new TypeError('authRateLimitPerMin must be a non-negative integer.');
    if (!Number.isInteger(loginUsernameRateLimitPerMin) || loginUsernameRateLimitPerMin < 0) throw new TypeError('loginUsernameRateLimitPerMin must be a non-negative integer.');
    if (typeof trustProxy !== 'boolean') throw new TypeError('trustProxy must be a boolean.');
    if (!Number.isInteger(roomSaveReuseWindowMs) || roomSaveReuseWindowMs < 0) throw new TypeError('roomSaveReuseWindowMs must be a non-negative integer.');
    if (!Number.isInteger(roomSaveCaptureRateLimitPerMin) || roomSaveCaptureRateLimitPerMin < 0) throw new TypeError('roomSaveCaptureRateLimitPerMin must be a non-negative integer.');

    const expectedTurnstileHostnames = new Set((Array.isArray(turnstileHostnames) ? turnstileHostnames : String(turnstileHostnames || '').split(','))
        .map((hostname) => String(hostname).trim().toLowerCase()).filter(Boolean));
    const hasTurnstileSecret = typeof turnstileSecret === 'string' && turnstileSecret.trim().length > 0;
    const hasTurnstileSiteKey = typeof turnstileSiteKey === 'string' && turnstileSiteKey.trim().length > 0;
    if ((hasTurnstileSecret !== hasTurnstileSiteKey) || (hasTurnstileSecret && expectedTurnstileHostnames.size === 0)) throw new TypeError('Turnstile configuration requires turnstileSiteKey, turnstileSecret, and at least one hostname in turnstileHostnames.');
    const turnstileEnabled = typeof turnstileSecret === 'string' && turnstileSecret.trim().length > 0
        && typeof turnstileSiteKey === 'string' && turnstileSiteKey.trim().length > 0;

    const originAllowlist = new Set(allowedOrigins);
    const authRequestTimesByBucket = new Map();
    const loginRequestTimesByUsername = new Map();
    let activeCloudSaves = cloudSaves;
    const roomSaveCaptureInFlight = new Map();
    const roomSaveCaptureTimes = new Map();
    const writeLog = (fields) => {
        try { log(sanitizeLogFields(fields)); } catch {}
    };

    function getClientIp(req) {
        const remoteAddress = req.socket?.remoteAddress || 'unknown';
        if (!trustProxy) return remoteAddress;
        const forwarded = req.headers['x-forwarded-for'];
        const forwardedChain = Array.isArray(forwarded) ? forwarded.join(',') : forwarded;
        if (typeof forwardedChain === 'string') {
            const parts = forwardedChain.split(',').map((part) => part.trim()).filter(Boolean);
            if (parts.length > 0) return parts[parts.length - 1];
        }
        return remoteAddress;
    }

    function pruneRateLimitMap(map, cutoff, maxEntries = 4096) {
        for (const [key, timestamps] of map) {
            if (timestamps.every((timestamp) => timestamp <= cutoff)) map.delete(key);
        }
        if (map.size >= maxEntries) {
            const ordered = [...map.entries()].sort((a, b) => Math.min(...a[1]) - Math.min(...b[1]));
            const removeCount = map.size - maxEntries + 1;
            for (let index = 0; index < removeCount; index++) map.delete(ordered[index][0]);
        }
    }

    function rejectRateLimited(res, pathname, extraHeaders) {
        json(res, 429, { code: 'RATE_LIMITED', error: 'Too many authentication requests; try again later.' }, {
            ...extraHeaders,
            'Retry-After': '60',
        });
        writeLog({ event: 'request_rejected', method: 'POST', path: pathname, status: 429, code: 'RATE_LIMITED' });
        return false;
    }

    function rateLimitAuthRequest(req, res, pathname, extraHeaders, action) {
        if (authRateLimitPerMin === 0) return true;
        const requestTime = Date.now();
        pruneRateLimitMap(authRequestTimesByBucket, requestTime - 60000);
        const bucket = `${action}:${getClientIp(req)}`;
        const activeTimes = (authRequestTimesByBucket.get(bucket) || []).filter((timestamp) => timestamp > requestTime - 60000);
        if (activeTimes.length >= authRateLimitPerMin) return rejectRateLimited(res, pathname, extraHeaders);
        activeTimes.push(requestTime);
        authRequestTimesByBucket.set(bucket, activeTimes);
        return true;
    }

    function rateLimitLoginUsername(username, res, pathname, extraHeaders) {
        if (loginUsernameRateLimitPerMin === 0) return true;
        const requestTime = Date.now();
        pruneRateLimitMap(loginRequestTimesByUsername, requestTime - 60000);
        const usernameNorm = typeof username === 'string' ? username.trim().toLowerCase().slice(0, 64) : '';
        const activeTimes = (loginRequestTimesByUsername.get(usernameNorm) || []).filter((timestamp) => timestamp > requestTime - 60000);
        if (activeTimes.length >= loginUsernameRateLimitPerMin) return rejectRateLimited(res, pathname, extraHeaders);
        activeTimes.push(requestTime);
        loginRequestTimesByUsername.set(usernameNorm, activeTimes);
        return true;
    }

    function cloudUnavailable(res, extraHeaders) {
        json(res, 503, { code: 'CLOUD_SAVES_UNAVAILABLE', error: 'Cloud saves are unavailable.' }, extraHeaders);
    }

    function isSecureRequest(req) {
        if (typeof cookieSecure === 'boolean') return cookieSecure;
        const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
        return Boolean(req.socket?.encrypted) || (trustProxy && forwarded === 'https');
    }

    function buildSessionCookie(req, token, maxAgeSec) {
        return `openttd_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${isSecureRequest(req) ? '; Secure' : ''}`;
    }

    function buildClearSessionCookie(req) {
        return `openttd_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${isSecureRequest(req) ? '; Secure' : ''}`;
    }

    async function verifyTurnstile(req, body, expectedAction) {
        if (typeof turnstileSecret !== 'string' || turnstileSecret.trim().length === 0) return true;
        const token = typeof body.turnstile_token === 'string' ? body.turnstile_token : body['cf-turnstile-response'];
        if (typeof token !== 'string' || token.length === 0 || token.length > 2048 || expectedTurnstileHostnames.size === 0) return false;
        const form = new URLSearchParams({ secret: turnstileSecret, response: token });
        const clientIp = getClientIp(req);
        if (isIP(clientIp)) form.set('remoteip', clientIp);
        try {
            const response = await fetch(turnstileVerifyUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: form,
                signal: AbortSignal.timeout(10_000),
            });
            if (!response.ok) return false;
            const result = await response.json();
            return result?.success === true && result.action === expectedAction
                && typeof result.hostname === 'string' && expectedTurnstileHostnames.has(result.hostname.toLowerCase());
        } catch { return false; }
    }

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
        const cookieAuthHint = !bearerToken(req) && Boolean(cookieSessionToken(req));
        const extraHeaders = {};
        if (origin && originAllowlist.has(origin)) {
            extraHeaders['Access-Control-Allow-Origin'] = origin;
            extraHeaders.Vary = 'Origin';
        }
        if (origin && stateChanging && originAllowlist.size > 0 && !originAllowlist.has(origin)) {
            json(res, 403, cookieAuthHint ? { code: 'CSRF_REJECTED', error: 'Origin not allowed.' } : { error: 'Origin not allowed.' });
            writeLog({ event: 'request_rejected', method, path: pathname, status: 403, code: cookieAuthHint ? 'CSRF_REJECTED' : undefined });
            return;
        }
        if (origin !== undefined && stateChanging && originAllowlist.size === 0) {
            let originHost = null;
            if (typeof origin === 'string' && origin !== 'null') {
                try { originHost = new URL(origin).host.toLowerCase(); } catch {}
            }
            const requestHost = String(trustProxy && req.headers['x-forwarded-host'] ? String(req.headers['x-forwarded-host']).split(',')[0].trim() : req.headers.host || '').toLowerCase();
            if (!originHost || !requestHost || originHost !== requestHost) {
                json(res, 403, cookieAuthHint ? { code: 'CSRF_REJECTED', error: 'Origin not allowed.' } : { error: 'Origin not allowed.' });
                writeLog({ event: 'request_rejected', method, path: pathname, status: 403 });
                return;
            }
        }
        if ([...url.searchParams.keys()].some((key) => /^(invite|token)$/i.test(key))) {
            json(res, 400, { error: 'Invite tokens and other secrets are prohibited in URL query strings; use the X-Room-Invite header.' }, extraHeaders);
            writeLog({ event: 'request_rejected', method, path: pathname, status: 400 });
            return;
        }

        const bearer = bearerToken(req);
        const cookieTok = cookieSessionToken(req);
        const authRaw = bearer ?? cookieTok;
        const usedCookieAuth = !bearer && Boolean(cookieTok);
        const user = authRaw ? store.authenticateToken(authRaw) : null;
        if (stateChanging && usedCookieAuth) {
            if (String(req.headers['sec-fetch-site'] || '').trim().toLowerCase() === 'cross-site') {
                json(res, 403, { code: 'CSRF_REJECTED', error: 'Cross-site request rejected.' }, extraHeaders);
                writeLog({ event: 'request_rejected', method, path: pathname, status: 403, code: 'CSRF_REJECTED' });
                return;
            }
            let candidateOrigin = null;
            try {
                if (typeof origin === 'string') candidateOrigin = new URL(origin).origin;
                else if (typeof req.headers.referer === 'string') candidateOrigin = new URL(req.headers.referer).origin;
            } catch {}
            if (!candidateOrigin || candidateOrigin === 'null') {
                json(res, 403, { code: 'CSRF_ORIGIN_REQUIRED', error: 'Same-origin Origin or Referer header is required for cookie-authenticated requests.' }, extraHeaders);
                writeLog({ event: 'request_rejected', method, path: pathname, status: 403, code: 'CSRF_ORIGIN_REQUIRED' });
                return;
            }
            let candidate;
            try { candidate = new URL(candidateOrigin); } catch {}
            const forwardedHost = trustProxy && req.headers['x-forwarded-host']
                ? String(req.headers['x-forwarded-host']).split(',')[0].trim()
                : String(req.headers.host || '');
            const allowed = candidate && (originAllowlist.size > 0
                ? originAllowlist.has(candidateOrigin)
                : candidate.host.toLowerCase() === forwardedHost.toLowerCase());
            if (!allowed) {
                json(res, 403, { code: 'CSRF_REJECTED', error: 'Origin not allowed.' }, extraHeaders);
                writeLog({ event: 'request_rejected', method, path: pathname, status: 403, code: 'CSRF_REJECTED' });
                return;
            }
        }
        const needUser = () => {
            if (!user) {
                json(res, 401, { error: 'Authentication required.' }, usedCookieAuth ? { ...extraHeaders, 'Set-Cookie': buildClearSessionCookie(req) } : extraHeaders);
                return false;
            }
            return true;
        };
        const needRegisteredUser = () => {
            if (!needUser()) return false;
            if (user.account_type !== 'registered') {
                json(res, 403, {
                    code: 'REGISTERED_ACCOUNT_REQUIRED',
                    error: 'Sign in with a registered account to use cloud saves.',
                }, extraHeaders);
                return false;
            }
            return true;
        };
        const inviteToken = typeof req.headers['x-room-invite'] === 'string' ? req.headers['x-room-invite'] : null;
        const roomMatch = pathname.match(/^\/api\/rooms\/([a-zA-Z0-9_-]+)(?:\/(manifest|invite\/rotate|invite\/revoke|members(?:\/([a-zA-Z0-9_-]+))?|sessions|sleep|wake|snapshots|save))?$/);
        const roomId = roomMatch?.[1] ?? null;
        const subpath = roomMatch?.[2] ?? null;
        const memberUserId = roomMatch?.[3] ?? null;

        try {
            if (method === 'GET' && pathname === '/api/config') {
                json(res, 200, {
                    default_build_id: defaultBuildId,
                    build_launch_path: buildLaunchPath || `/builds/${defaultBuildId}/openttd.html`,
                    ws_path_prefix: wsPathPrefix,
                    cloud_saves: activeCloudSaves ? activeCloudSaves.getQuotaConfig() : { enabled: false },
                    auth: { require_account: !allowGuestSessions, registration_enabled: !disableRegistration, turnstile_enabled: Boolean(turnstileEnabled), turnstile_site_key: turnstileEnabled ? turnstileSiteKey : null },
                }, extraHeaders);
            } else if (method === 'GET' && pathname === '/api/health') {
                json(res, 200, { ok: true, service: 'openttd-room-api', ...(healthDetailsProvider ? healthDetailsProvider(req) : {}) }, extraHeaders);
            } else if (method === 'GET' && pathname === '/api/presets') {
                json(res, 200, { presets: listPresets().map((preset) => ({
                    ...preset,
                    available: isPresetAvailable ? Boolean(isPresetAvailable(preset)) : true,
                })), limits: {
                    map_sizes: [...ALLOWED_MAP_SIZES], landscapes: [...ALLOWED_LANDSCAPES],
                    min_players: MIN_PLAYERS, max_players: MAX_PLAYERS,
                    min_starting_year: MIN_STARTING_YEAR, max_starting_year: MAX_STARTING_YEAR,
                } }, extraHeaders);
            } else if (method === 'POST' && pathname === '/api/auth/register') {
                if (disableRegistration) {
                    json(res, 403, { code: 'REGISTRATION_DISABLED', error: 'Account registration is disabled on this server.' }, extraHeaders);
                    return;
                }
                if (!rateLimitAuthRequest(req, res, pathname, extraHeaders, 'auth:register')) return;
                const body = await readJsonBody(req);
                if (typeof body.password_confirm !== 'string' || body.password_confirm !== body.password) {
                    json(res, 400, { code: 'PASSWORD_MISMATCH', error: 'Passwords do not match.' }, extraHeaders);
                    return;
                }
                if (!await verifyTurnstile(req, body, 'register')) {
                    json(res, 403, { code: 'TURNSTILE_FAILED', error: 'Security verification failed. Please complete the challenge and try again.' }, extraHeaders);
                    return;
                }
                const isServerAdmin = Boolean(allowServerAdminBootstrap && adminBootstrapSecret && adminSecretMatches(body.admin_secret, adminBootstrapSecret));
                const account = await store.registerAccount({
                    username: body.username,
                    password: body.password,
                    displayName: body.display_name,
                    isServerAdmin,
                });
                const maxAgeSec = Math.max(1, Math.floor((store.getSessionTtlMs?.() ?? 2592000000) / 1000));
                json(res, 201, account, { ...extraHeaders, 'Set-Cookie': buildSessionCookie(req, account.token, maxAgeSec) });
                writeLog({ event: 'account_registered', user_id: account.user.user_id, is_server_admin: isServerAdmin, status: 201 });
            } else if (method === 'POST' && pathname === '/api/auth/login') {
                if (!rateLimitAuthRequest(req, res, pathname, extraHeaders, 'auth:login')) return;
                const body = await readJsonBody(req);
                if (!await verifyTurnstile(req, body, 'login')) {
                    json(res, 403, { code: 'TURNSTILE_FAILED', error: 'Security verification failed. Please complete the challenge and try again.' }, extraHeaders);
                    return;
                }
                if (!rateLimitLoginUsername(body.username, res, pathname, extraHeaders)) return;
                const account = await store.authenticateAccount({ username: body.username, password: body.password });
                const maxAgeSec = Math.max(1, Math.floor((store.getSessionTtlMs?.() ?? 2592000000) / 1000));
                json(res, 200, account, { ...extraHeaders, 'Set-Cookie': buildSessionCookie(req, account.token, maxAgeSec) });
                writeLog({ event: 'account_authenticated', user_id: account.user.user_id, status: 200 });
            } else if (method === 'POST' && pathname === '/api/auth/logout') {
                if (!needUser()) return;
                store.revokeSessionToken(authRaw);
                json(res, 200, { ok: true }, { ...extraHeaders, 'Set-Cookie': buildClearSessionCookie(req) });
                writeLog({ event: 'session_revoked', user_id: user.user_id, status: 200 });
            } else if (method === 'POST' && pathname === '/api/auth/session') {
                if (!allowGuestSessions) {
                    json(res, 403, { code: 'GUEST_SESSIONS_DISABLED', error: 'Guest sessions are disabled. Please sign in or register an account.' }, extraHeaders);
                    return;
                }
                if (!rateLimitAuthRequest(req, res, pathname, extraHeaders, 'auth:session')) return;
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
            } else if (pathname === '/api/cloud-saves' && method === 'GET') {
                if (!needRegisteredUser()) return;
                if (!activeCloudSaves) { cloudUnavailable(res, extraHeaders); return; }
                json(res, 200, activeCloudSaves.listSlots(user.user_id), extraHeaders);
            } else if (method === 'PUT' && /^\/api\/cloud-saves\/slots\/[^/]+$/.test(pathname)) {
                if (!needRegisteredUser()) return;
                if (!activeCloudSaves) { cloudUnavailable(res, extraHeaders); return; }
                const slot = Number(pathname.split('/').at(-1));
                const rawSaveName = req.headers['x-save-name'];
                let saveName = rawSaveName;
                if (typeof rawSaveName === 'string') {
                    try { saveName = decodeURIComponent(rawSaveName); }
                    catch { throw Object.assign(new Error('Save name header is not valid URI encoding.'), { code: 'INVALID_SAVE_NAME', statusCode: 400 }); }
                }
                const buildId = typeof req.headers['x-save-build-id'] === 'string' ? req.headers['x-save-build-id'] : defaultBuildId;
                const parentRevision = typeof req.headers['x-parent-revision'] === 'string' ? req.headers['x-parent-revision'] : null;
                const expectedSha256 = typeof req.headers['x-save-sha256'] === 'string' ? req.headers['x-save-sha256'] : null;
                let metadata = {};
                const metadataHeader = req.headers['x-save-meta'];
                if (metadataHeader !== undefined) {
                    if (typeof metadataHeader !== 'string' || Buffer.byteLength(metadataHeader, 'utf8') > 16 * 1024) {
                        throw Object.assign(new Error('Save metadata header exceeds 16384 bytes.'), { code: 'INVALID_SAVE_METADATA', statusCode: 400 });
                    }
                    try {
                        const parsed = JSON.parse(Buffer.from(metadataHeader, 'base64url').toString('utf8'));
                        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
                        metadata = parsed;
                    } catch {
                        throw Object.assign(new Error('Save metadata header must contain base64url encoded JSON object data.'), { code: 'INVALID_SAVE_METADATA', statusCode: 400 });
                    }
                }
                const guard = activeCloudSaves.beginUploadGuard({ ownerId: user.user_id, slot, parentRevision });
                try {
                    const uploaded = await activeCloudSaves.streamUploadToTemp(req, { expectedSha256 });
                    const result = activeCloudSaves.commitUpload({
                        ownerId: user.user_id,
                        slot,
                        parentRevision,
                        saveName,
                        buildId,
                        ...uploaded,
                        metadata,
                    });
                    json(res, result.httpStatus, result, extraHeaders);
                    writeLog({ event: 'cloud_save_uploaded', user_id: user.user_id, slot, status: result.httpStatus, code: result.code ?? null });
                } finally {
                    guard.release();
                }
            } else if (method === 'GET' && /^\/api\/cloud-saves\/slots\/[^/]+\/revisions\/[^/]+\/download$/.test(pathname)) {
                if (!needRegisteredUser()) return;
                if (!activeCloudSaves) { cloudUnavailable(res, extraHeaders); return; }
                const match = pathname.match(/^\/api\/cloud-saves\/slots\/([^/]+)\/revisions\/([^/]+)\/download$/);
                const { revision, filePath } = await activeCloudSaves.openRevisionForDownload({ ownerId: user.user_id, slot: Number(match[1]), revisionId: match[2] });
                const asciiName = revision.save_name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
                res.writeHead(200, {
                    'Content-Type': 'application/octet-stream',
                    'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(revision.save_name)}`,
                    'Content-Length': revision.size_bytes,
                    'Cache-Control': 'no-store',
                    'X-Content-Type-Options': 'nosniff',
                    'Referrer-Policy': 'no-referrer',
                    'X-Save-Revision': revision.revision_id,
                    'X-Save-Sha256': revision.sha256,
                    'X-Save-Build-Id': revision.build_id,
                    'X-Save-Name': encodeURIComponent(revision.save_name),
                    'X-Save-Codec': revision.codec,
                    ...extraHeaders,
                });
                pipeline(fs.createReadStream(filePath), res, (err) => { if (err && !res.writableEnded) res.destroy(); });
                writeLog({ event: 'cloud_save_downloaded', user_id: user.user_id, slot: revision.slot, revision_id: revision.revision_id, status: 200 });
                return;
            } else if (method === 'POST' && /^\/api\/cloud-saves\/slots\/[^/]+\/conflicts\/[^/]+\/resolve$/.test(pathname)) {
                if (!needRegisteredUser()) return;
                if (!activeCloudSaves) { cloudUnavailable(res, extraHeaders); return; }
                const match = pathname.match(/^\/api\/cloud-saves\/slots\/([^/]+)\/conflicts\/([^/]+)\/resolve$/);
                const body = await readJsonBody(req);
                const slot = activeCloudSaves.resolveConflict({ ownerId: user.user_id, slot: Number(match[1]), revisionId: match[2], action: body.action });
                json(res, 200, slot, extraHeaders);
            } else if (method === 'DELETE' && /^\/api\/cloud-saves\/slots\/[^/]+$/.test(pathname)) {
                if (!needRegisteredUser()) return;
                if (!activeCloudSaves) { cloudUnavailable(res, extraHeaders); return; }
                const slot = activeCloudSaves.deleteSlot({ ownerId: user.user_id, slot: Number(pathname.split('/').at(-1)) });
                json(res, 200, slot, extraHeaders);
            } else if (method === 'DELETE' && /^\/api\/cloud-saves\/slots\/[^/]+\/revisions\/[^/]+$/.test(pathname)) {
                if (!needRegisteredUser()) return;
                if (!activeCloudSaves) { cloudUnavailable(res, extraHeaders); return; }
                const match = pathname.match(/^\/api\/cloud-saves\/slots\/([^/]+)\/revisions\/([^/]+)$/);
                const slot = activeCloudSaves.deleteRevision({ ownerId: user.user_id, slot: Number(match[1]), revisionId: match[2] });
                json(res, 200, slot, extraHeaders);
            } else if (method === 'POST' && pathname === '/api/admin/cloud-saves/gc') {
                if (!needUser()) return;
                if (user.is_server_admin !== true) {
                    json(res, 403, { code: 'FORBIDDEN', error: 'Only a server admin can run cloud save cleanup.' }, extraHeaders);
                    return;
                }
                if (!activeCloudSaves) { cloudUnavailable(res, extraHeaders); return; }
                const body = await readJsonBody(req);
                if (body.grace_ms !== undefined && (!Number.isInteger(body.grace_ms) || body.grace_ms < 0)) {
                    throw Object.assign(new Error('grace_ms must be a non-negative integer.'), { code: 'INVALID_GRACE', statusCode: 400 });
                }
                const summary = activeCloudSaves.pruneOrphanObjects(body.grace_ms === undefined ? {} : { graceMs: body.grace_ms });
                json(res, 200, summary, extraHeaders);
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
            } else if (roomId && method === 'GET' && subpath === 'save') {
                if (!needUser()) return;
                const access = store.resolveRoomAccess(roomId, user, { inviteToken });
                if (!access.allowed || !access.room || access.room.deleted_at !== null) {
                    json(res, 404, { error: 'Room not found.' }, extraHeaders);
                    return;
                }
                if (!orchestrator || typeof orchestrator.resolveSnapshotPath !== 'function') {
                    json(res, 501, { error: 'Room save download is unavailable.' }, extraHeaders);
                    return;
                }
                let snapshot = store.getLatestVerifiedSnapshot(roomId);
                const ageMs = snapshot ? Date.now() - Number(snapshot.created_at || 0) : Infinity;
                const crossSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase() === 'cross-site';
                const wantsCapture = access.room.status === 'ready' && typeof orchestrator.saveSnapshot === 'function'
                    && (!snapshot || !Number.isFinite(ageMs) || ageMs > roomSaveReuseWindowMs);
                const captureKey = `${user.user_id}:${roomId}`;
                const priorCaptures = (roomSaveCaptureTimes.get(captureKey) || []).filter((timestamp) => timestamp > Date.now() - 60000);
                const captureLimited = roomSaveCaptureRateLimitPerMin > 0 && priorCaptures.length >= roomSaveCaptureRateLimitPerMin;
                if (wantsCapture && !crossSite && captureLimited && !snapshot) {
                    json(res, 429, { code: 'RATE_LIMITED', error: 'Room save capture rate limit exceeded.' }, { ...extraHeaders, 'Retry-After': '60' });
                    return;
                }
                if (wantsCapture && !crossSite && !captureLimited) {
                    let capture = roomSaveCaptureInFlight.get(roomId);
                    if (!capture) {
                        priorCaptures.push(Date.now());
                        roomSaveCaptureTimes.set(captureKey, priorCaptures);
                        capture = Promise.resolve().then(() => orchestrator.saveSnapshot(roomId, 'download'))
                            .finally(() => { if (roomSaveCaptureInFlight.get(roomId) === capture) roomSaveCaptureInFlight.delete(roomId); });
                        roomSaveCaptureInFlight.set(roomId, capture);
                    }
                    try {
                        await capture;
                        snapshot = store.getLatestVerifiedSnapshot(roomId);
                    } catch {
                        if (!snapshot) {
                            json(res, 503, { code: 'SNAPSHOT_UNAVAILABLE', error: 'No verified room save is available yet. Try again shortly.' }, extraHeaders);
                            return;
                        }
                    }
                }
                if (!snapshot) {
                    if (crossSite) {
                        json(res, 403, { code: 'CSRF_REJECTED', error: 'Cross-site save downloads are not allowed.' }, extraHeaders);
                        writeLog({ event: 'request_rejected', method, path: pathname, status: 403, code: 'CSRF_REJECTED' });
                        return;
                    }
                    json(res, 404, { code: 'SNAPSHOT_NOT_FOUND', error: 'No verified room save exists for this server yet.' }, extraHeaders);
                    return;
                }
                const resolved = orchestrator.resolveSnapshotPath(access.room, snapshot);
                if (!resolved) {
                    json(res, 404, { code: 'SNAPSHOT_FILE_MISSING', error: 'Snapshot file is unavailable.' }, extraHeaders);
                    return;
                }
                const roomName = String(access.room.name || '').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || `room-${roomId}`;
                const headers = {
                    ...extraHeaders,
                    'Content-Type': 'application/octet-stream',
                    'Content-Length': String(resolved.size),
                    'Content-Disposition': `attachment; filename="${roomName}.sav"`,
                    'X-Content-Type-Options': 'nosniff',
                    'Referrer-Policy': 'no-referrer',
                    'Cache-Control': 'no-store',
                    'X-Snapshot-Id': snapshot.snapshot_id,
                    'X-Snapshot-Sha256': snapshot.sha256,
                };
                res.writeHead(200, headers);
                pipeline(fs.createReadStream(resolved.filePath), res, (err) => { if (err && !res.writableEnded) res.destroy(); });
                writeLog({ event: 'room_save_downloaded', room_id: roomId, user_id: user.user_id, snapshot_id: snapshot.snapshot_id, status: 200 });
                return;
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
            const statusCode = Number.isInteger(error?.statusCode)
                ? error.statusCode
                : error instanceof SyntaxError || error instanceof TypeError ? 400 : 500;
            const code = typeof error?.code === 'string' ? error.code : undefined;
            const fallback = statusCode >= 500 ? 'Internal server error.' : 'Request failed.';
            json(res, statusCode, { ...(code ? { code } : {}), error: safeErrorMessage(error, fallback) }, extraHeaders);
            writeLog({ event: 'request_error', method, path: pathname, status: statusCode, code: code ?? null });
        }
    }

    const server = createServer((req, res) => {
        void Promise.resolve(handleApiRequest(req, res)).finally(() => {
            try { onResponse?.(String(req.method || 'GET').toUpperCase(), res.statusCode); } catch {}
        });
    });
    server.handleApiRequest = handleApiRequest;
    server.configureCloudSaves = (service) => { activeCloudSaves = service ?? null; };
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

export function configureRoomApiHandler(server, { cloudSaves = null } = {}) {
    if (!server?.handleApiRequest) throw new TypeError('Expected a room API server.');
    server.configureCloudSaves?.(cloudSaves);
    latestHandler = server.handleApiRequest;
    return server;
}

