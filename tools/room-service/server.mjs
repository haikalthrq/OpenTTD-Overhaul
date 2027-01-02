#!/usr/bin/env node

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { timingSafeEqual } from 'node:crypto';
import { createRoomApiServer } from './api.mjs';
import { createRoomOrchestrator } from './orchestrator.mjs';
import { createRoomStore, sanitizePublicError } from './store.mjs';
import { createCloudSaveService } from './cloud_saves.mjs';
import { createMetricsRegistry } from './metrics.mjs';
import { candidateNewgrfNames } from './presets.mjs';
import { createGatewayServer } from '../ws-gateway/server.mjs';

export const MIME_TYPES = Object.freeze({
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.wasm': 'application/wasm',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.txt': 'text/plain; charset=utf-8',
    '.tar': 'application/x-tar',
    '.mp3': 'audio/mpeg',
    '.ogg': 'audio/ogg',
    '.data': 'application/octet-stream',
});

const ROOM_ID = /^[a-zA-Z0-9_-]{4,64}$/;
const ROOM_STATUSES_IN_PROGRESS = new Set(['creating', 'starting', 'saving']);
const TICKET_FAILURE_STATUS = Object.freeze({
    invalid_ticket: [401, 'Unauthorized'],
    expired: [401, 'Unauthorized'],
    already_consumed: [403, 'Forbidden'],
    wrong_purpose: [403, 'Forbidden'],
    wrong_room: [403, 'Forbidden'],
});

export function createTicketTargetResolver({ store, orchestrator, wsPathPrefix = '/ws/rooms/' } = {}) {
    if (!store || typeof store.getRoomInternal !== 'function' || typeof store.consumeSessionTicket !== 'function') {
        throw new TypeError('createTicketTargetResolver requires a room store.');
    }
    if (!orchestrator || typeof orchestrator.resolveRegisteredTarget !== 'function') {
        throw new TypeError('createTicketTargetResolver requires a room orchestrator.');
    }
    if (typeof wsPathPrefix !== 'string' || !wsPathPrefix.startsWith('/') || !wsPathPrefix.endsWith('/')) {
        throw new TypeError('wsPathPrefix must be an absolute path prefix ending in /.');
    }

    return async ({ reqPath, queryParams }) => {
        const roomId = typeof reqPath === 'string' ? reqPath.slice(wsPathPrefix.length) : '';
        if (!ROOM_ID.test(roomId)) {
            return { ok: false, statusCode: 404, statusText: 'Not Found', reason: 'invalid_room_id' };
        }

        const purpose = queryParams?.get?.('purpose') ?? null;
        const ticket = queryParams?.get?.('ticket') ?? null;
        if (!['query', 'join'].includes(purpose) || typeof ticket !== 'string' || ticket.length < 8 || ticket.length > 256) {
            return { ok: false, statusCode: 401, statusText: 'Unauthorized', reason: 'missing_ticket' };
        }

        const room = store.getRoomInternal(roomId);
        if (!room) {
            return { ok: false, statusCode: 404, statusText: 'Not Found', reason: 'room_not_found' };
        }

        const preTarget = orchestrator.resolveRegisteredTarget(roomId);
        if (!preTarget) {
            if (ROOM_STATUSES_IN_PROGRESS.has(room.status)) {
                return { ok: false, statusCode: 503, statusText: 'Service Unavailable', reason: 'room_not_ready' };
            }
            return { ok: false, statusCode: 409, statusText: 'Conflict', reason: 'room_unavailable' };
        }

        const consumed = store.consumeSessionTicket({
            rawToken: ticket,
            expectedPurpose: purpose,
            expectedRoomId: roomId,
        });
        if (!consumed?.ok) {
            const [statusCode, statusText] = TICKET_FAILURE_STATUS[consumed?.reason] ?? [403, 'Forbidden'];
            return { ok: false, statusCode, statusText, reason: consumed?.reason ?? 'invalid_ticket' };
        }
        orchestrator?.markRoomActivity?.(roomId);

        const latestRoom = store.getRoomInternal(roomId);
        const postTarget = orchestrator.resolveRegisteredTarget(roomId);
        if (!latestRoom || !postTarget) {
            return { ok: false, statusCode: 503, statusText: 'Service Unavailable', reason: 'room_target_changed' };
        }
        if (
            consumed.ticket.build_id !== latestRoom.build_id ||
            consumed.ticket.world_generation !== latestRoom.world_generation
        ) {
            return { ok: false, statusCode: 409, statusText: 'Conflict', reason: 'world_generation_changed' };
        }

        if (purpose === 'join' && consumed.ticket.effective_role === 'spectator' && (!Number.isInteger(postTarget.spectatorPort) || postTarget.spectatorPort <= 0)) {
            return { ok: false, statusCode: 503, statusText: 'Service Unavailable', reason: 'spectator_port_unavailable' };
        }
        const port = purpose === 'join' && consumed.ticket.effective_role === 'spectator'
            ? postTarget.spectatorPort
            : postTarget.port;
        return {
            ok: true,
            host: postTarget.host,
            port,
            meta: {
                roomId,
                purpose,
                role: consumed.ticket.effective_role,
            },
        };
    };
}

function sendText(res, statusCode, statusText, body = `${statusCode} ${statusText}\n`, headers = {}) {
    if (res.writableEnded) return;
    res.writeHead(statusCode, statusText, {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'SAMEORIGIN',
        'Cache-Control': 'no-store',
        ...headers,
    });
    res.end(body);
}

function isContainedPath(root, candidate) {
    const relative = path.relative(root, candidate);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function tryRealFile(rootPath, relativePath) {
    let realRoot;
    let realFile;
    try {
        realRoot = fs.realpathSync(rootPath);
        realFile = fs.realpathSync(path.resolve(realRoot, relativePath));
        if (!isContainedPath(realRoot, realFile)) return null;
        const stat = fs.statSync(realFile);
        return stat.isFile() ? { root: realRoot, file: realFile, stat } : null;
    } catch {
        return null;
    }
}

const COMPRESSIBLE_EXTENSIONS = new Set(['.wasm', '.js', '.mjs', '.css', '.html', '.json', '.txt', '.data', '.tar']);
const brotliCompress = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

function acceptedEncoding(header, encoding) {
    if (typeof header !== 'string') return false;
    return header.split(',').some((part) => {
        const [name, ...parameters] = part.trim().toLowerCase().split(';');
        if (name !== encoding) return false;
        const quality = parameters.map((value) => /^\s*q\s*=\s*([0-9.]+)/.exec(value)).find(Boolean)?.[1];
        return quality === undefined || Number(quality) > 0;
    });
}

async function serveStaticFile(req, res, filePath, { cacheControl = 'no-cache', compressionCache = null, compress = false, containmentRoot = null } = {}) {
    const extension = path.extname(filePath).toLowerCase();
    const stat = fs.statSync(filePath);
    const isAudio = extension === '.mp3' || extension === '.ogg';
    const range = isAudio && String(req.method).toUpperCase() === 'GET' && typeof req.headers.range === 'string' ? /^bytes=(\d*)-(\d*)$/.exec(req.headers.range.trim()) : null;
    const validRange = range && (range[1] !== '' || range[2] !== '') ? range : null;
    if (validRange) {
        const start = validRange[1] === '' ? Math.max(0, stat.size - Number(validRange[2])) : Number(validRange[1]);
        const end = validRange[1] === '' ? stat.size - 1 : Math.min(stat.size - 1, validRange[2] === '' ? stat.size - 1 : Number(validRange[2]));
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= stat.size || end < start) {
            res.writeHead(416, { 'Content-Range': `bytes */${stat.size}`, 'Accept-Ranges': 'bytes', 'X-Frame-Options': 'SAMEORIGIN' });
            res.end();
            return;
        }
        res.writeHead(206, { 'Content-Type': MIME_TYPES[extension], 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'no-referrer', 'Cache-Control': cacheControl });
        pipeline(fs.createReadStream(filePath, { start, end }), res, () => {});
        return;
    }
    const compressible = compress && COMPRESSIBLE_EXTENSIONS.has(extension);
    const encoding = compressible
        ? acceptedEncoding(req.headers['accept-encoding'], 'br') ? 'br'
            : acceptedEncoding(req.headers['accept-encoding'], 'gzip') ? 'gzip' : null
        : null;
    let sidecarPath = null;
    let representationStat = stat;
    if (encoding) {
        const candidate = `${filePath}.${encoding === 'br' ? 'br' : 'gz'}`;
        try {
            const sidecarStat = fs.lstatSync(candidate);
            const contained = !containmentRoot || isContainedPath(containmentRoot, fs.realpathSync(candidate));
            if (!sidecarStat.isSymbolicLink() && sidecarStat.isFile() && contained && sidecarStat.size < stat.size && sidecarStat.mtimeMs >= stat.mtimeMs - 1000) {
                sidecarPath = candidate;
                representationStat = sidecarStat;
            }
        } catch {}
    }
    const etag = `W/"${representationStat.size.toString(16)}-${Math.trunc(representationStat.mtimeMs).toString(16)}${encoding ? `-${encoding}` : ''}"`;
    const ifNoneMatch = req.headers['if-none-match'];
    const etagMatches = typeof ifNoneMatch === 'string' && ifNoneMatch.split(',').some((value) => value.trim() === '*' || value.trim() === etag);
    if (['GET', 'HEAD'].includes(String(req.method).toUpperCase()) && etagMatches) {
        const headers = {
            ETag: etag,
            'Cache-Control': cacheControl,
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'SAMEORIGIN',
            'Referrer-Policy': 'no-referrer',
        };
        if (compressible) headers.Vary = 'Accept-Encoding';
        res.writeHead(304, headers);
        res.end();
        return;
    }
    let body = null;
    if (encoding && !sidecarPath) {
        const key = `${filePath}\0${stat.mtimeMs}\0${stat.size}\0${encoding}`;
        const cached = compressionCache?.get(key);
        if (cached) {
            body = await cached;
        } else {
            const pending = (async () => {
                const source = await fs.promises.readFile(filePath);
                return encoding === 'br'
                    ? brotliCompress(source, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
                    : gzip(source, { level: 6 });
            })();
            if (compressionCache) {
                compressionCache.set(key, pending);
                while (compressionCache.size > 32) compressionCache.delete(compressionCache.keys().next().value);
            }
            try {
                body = await pending;
                if (compressionCache?.get(key) === pending) compressionCache.set(key, body);
            } catch (error) {
                if (compressionCache?.get(key) === pending) compressionCache.delete(key);
                throw error;
            }
        }
    }
    const headers = {
        'Content-Type': MIME_TYPES[extension] ?? 'application/octet-stream',
        'Content-Length': body ? body.length : sidecarPath ? representationStat.size : stat.size,
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'SAMEORIGIN',
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': cacheControl,
        ETag: etag,
    };
    if (isAudio) headers['Accept-Ranges'] = 'bytes';
    if (compressible) headers.Vary = 'Accept-Encoding';
    if (encoding) headers['Content-Encoding'] = encoding;
    res.writeHead(200, headers);
    if (String(req.method).toUpperCase() === 'HEAD') {
        res.end();
        return;
    }
    if (body) {
        res.end(body);
        return;
    }
    const stream = fs.createReadStream(sidecarPath || filePath);
    pipeline(stream, res, () => {});
}

function rawRequestPath(req) {
    const value = typeof req.url === 'string' ? req.url : '/';
    if (!value.startsWith('/') || value.startsWith('//') || /[\s\u0000-\u001f\u007f]/.test(value)) return null;
    const queryAt = value.indexOf('?');
    const hashAt = value.indexOf('#');
    if (hashAt !== -1) return null;
    return queryAt === -1 ? value : value.slice(0, queryAt);
}

export function createUnifiedPlatformServer(options = {}) {
    const {
        listenHost = '127.0.0.1',
        listenPort = 0,
        dbPath = ':memory:',
        dataRoot = path.resolve(process.cwd(), 'var/room-data'),
        binaryPath = '/mnt/openttd-build/build-server/openttd',
        basesetPath = '/mnt/openttd-build/staged-web-d3/baseset/opengfx-7.1.tar',
        newgrfCacheDir = null,
        expectedRevision = null,
        backend = 'process',
        dockerImage = null,
        maxRunningRooms = 8,
        maxTotalRooms = 16,
        defaultBuildId = 'phase-d-clean',
        buildsMap = {},
        lobbyDir = path.resolve(import.meta.dirname, '../web-lobby'),
        allowedOrigins = [],
        tlsCert = null,
        tlsKey = null,
        allowServerAdminBootstrap = false,
        adminBootstrapSecret = null,
        maxConnections = 64,
        maxBufferedBytes = 4194304,
        idleTimeoutMs = 10 * 60 * 1000,
        autosaveIntervalMs = 5 * 60 * 1000,
        healthPollIntervalMs = 10000,
        allowSmallMapForTest = false,
        log = null,
        store: suppliedStore = null,
        orchestrator: suppliedOrchestrator = null,
        cloudSavesDir = null,
        cloudSaveMaxBytes = 25 * 1024 * 1024,
        cloudSaveMaxTotalGlobalBytes = 2 * 1024 * 1024 * 1024,
        cloudSaveGcIntervalMs = 15 * 60 * 1000,
        cloudSaveOrphanGraceMs = 15 * 60 * 1000,
        trustProxy = false,
        metricsToken = null,
        allowGuestSessions = false,
        disableRegistration = false,
        turnstileSiteKey = null,
        turnstileSecret = null,
        turnstileHostnames = [],
        turnstileVerifyUrl = undefined,
        cookieSecure = null,
    } = options;

    if ((tlsCert === null) !== (tlsKey === null)) throw new TypeError('Both tlsCert and tlsKey must be provided together.');
    let verifiedExpectedRevision = expectedRevision;
    if (verifiedExpectedRevision === null && !suppliedOrchestrator) {
        try {
            if (!fs.existsSync(binaryPath)) throw new Error(`Binary does not exist: ${binaryPath}`);
            const output = execFileSync(binaryPath, ['-h'], { encoding: 'utf8' });
            verifiedExpectedRevision = /OpenTTD\s+(\S+)/.exec(output)?.[1] ?? null;
            if (!verifiedExpectedRevision) throw new Error('OpenTTD -h did not report a revision.');
        } catch (error) {
            throw new Error(`Unable to derive expected OpenTTD revision; refusing startup without revision verification: ${error.message}`);
        }
    }
    const store = suppliedStore ?? createRoomStore({ dbPath, defaultBuildId, maxTotalRooms });
    const metrics = createMetricsRegistry();
    const ownsStore = !suppliedStore;
    const cloudSaves = createCloudSaveService({
        db: store.db,
        rootDir: path.resolve(cloudSavesDir ?? path.join(dataRoot, 'cloud-saves')),
        maxBytesPerSlot: cloudSaveMaxBytes,
        maxTotalGlobalBytes: cloudSaveMaxTotalGlobalBytes,
        orphanGraceMs: cloudSaveOrphanGraceMs,
    });
    if (!Number.isInteger(cloudSaveGcIntervalMs) || cloudSaveGcIntervalMs < 1) throw new TypeError('cloudSaveGcIntervalMs must be a positive integer.');
    const logCloudCleanup = (event, summary) => {
        if (typeof log !== 'function') return;
        try { log({ event, ...summary }); } catch {}
    };
    try {
        const startupGc = cloudSaves.pruneOrphanObjects();
        if (startupGc.deleted_blobs + startupGc.deleted_manifests + startupGc.deleted_tmp > 0) {
            logCloudCleanup('cloud_save_gc_startup', startupGc);
        }
    } catch (error) {
        logCloudCleanup('cloud_save_gc_failed', { error: sanitizePublicError(error?.message) ?? 'Cloud save cleanup failed.' });
    }
    const cloudSaveGcTimer = setInterval(() => {
        try {
            const summary = cloudSaves.pruneOrphanObjects();
            if (summary.deleted_blobs + summary.deleted_manifests + summary.deleted_tmp > 0) logCloudCleanup('cloud_save_gc_periodic', summary);
        } catch (error) {
            logCloudCleanup('cloud_save_gc_failed', { error: sanitizePublicError(error?.message) ?? 'Cloud save cleanup failed.' });
        }
    }, cloudSaveGcIntervalMs);
    cloudSaveGcTimer.unref();
    const orchestrator = suppliedOrchestrator ?? createRoomOrchestrator({
        store,
        dataRoot,
        binaryPath,
        basesetPath,
        newgrfCacheDir,
        expectedRevision: verifiedExpectedRevision,
        backend,
        dockerImage,
        maxRunningRooms,
        autosaveIntervalMs,
        idleTimeoutMs,
        healthPollIntervalMs,
        allowSmallMapForTest,
        log,
    });
    const ownsOrchestrator = !suppliedOrchestrator;
    const wsPathPrefix = '/ws/rooms/';
    const apiServer = createRoomApiServer({
        store,
        orchestrator,
        cloudSaves,
        defaultBuildId,
        allowedOrigins,
        allowServerAdminBootstrap,
        adminBootstrapSecret,
        allowGuestSessions,
        disableRegistration,
        turnstileSiteKey,
        turnstileSecret,
        turnstileHostnames,
        ...(turnstileVerifyUrl === undefined ? {} : { turnstileVerifyUrl }),
        cookieSecure,
        isPresetAvailable: (preset) => {
            if (!preset?.newgrfs?.length) return true;
            if (typeof newgrfCacheDir !== 'string' || newgrfCacheDir.length === 0) return false;
            let root;
            let entries;
            try {
                root = fs.realpathSync(newgrfCacheDir);
                entries = new Map(fs.readdirSync(root).map((name) => [name.toLowerCase(), name]));
            } catch { return false; }
            return preset.newgrfs.every((grf) => {
                for (const candidate of candidateNewgrfNames(grf)) {
                    const actualName = entries.get(candidate);
                    if (!actualName) continue;
                    const absolute = path.join(root, actualName);
                    try {
                        const stat = fs.lstatSync(absolute);
                        if (stat.isFile() && !stat.isSymbolicLink() && isContainedPath(root, fs.realpathSync(absolute))) return true;
                    } catch {}
                }
                return false;
            });
        },
        autoListen: false,
        wsPathPrefix,
        trustProxy,
        onResponse: (method, code) => metrics.recordHttpRequest(method, code),
        healthDetailsProvider: (req) => {
            const details = { uptime_sec: Math.floor(process.uptime()), expected_revision: verifiedExpectedRevision, default_build_id: defaultBuildId };
            if (!isMetricsAuthorized(req)) return details;
            if (!healthMetricsCache || Date.now() - healthMetricsCachedAt >= 5000) { const cloud = cloudSaves.getMetricsSnapshot(); healthMetricsCache = { rooms: store.getMetricsSnapshot().rooms_by_status, cloud_saves: { enabled: true, used_bytes: cloud.used_bytes, global_cap_bytes: cloud.global_cap_bytes } }; healthMetricsCachedAt = Date.now(); }
            return { ...details, ...healthMetricsCache };
        },
        log: log ?? (() => {}),
    });
    const ticketTargetResolver = createTicketTargetResolver({ store, orchestrator, wsPathPrefix });
    const gateway = createGatewayServer({
        wsPathPrefix,
        allowedOrigins: allowedOrigins.length ? allowedOrigins : undefined,
        maxConnections,
        maxBufferedBytes,
        idleTimeoutMs,
        resolveTarget: async (ctx) => {
            if (allowedOrigins.length === 0 && typeof ctx.origin === 'string' && ctx.origin.trim() !== '') {
                try {
                    const originHost = new URL(ctx.origin).host.toLowerCase();
                    const requestHost = String(ctx.headers?.host ?? '').toLowerCase();
                    if (!requestHost || originHost !== requestHost) {
                        return { ok: false, statusCode: 403, statusText: 'Forbidden', reason: 'origin_not_allowed' };
                    }
                } catch {
                    return { ok: false, statusCode: 403, statusText: 'Forbidden', reason: 'origin_not_allowed' };
                }
            }
            return ticketTargetResolver(ctx);
        },
        clientPacketFilter: (headerBuf, meta, packetIndex) => {
            const packetType = headerBuf[2];
            if (meta?.purpose === 'query' && packetType !== 7) return { ok: false, wsCode: 1008, reason: 'query_ticket_disallows_join' };
            if (meta?.purpose === 'join' && packetIndex === 0 && packetType !== 2 && packetType !== 7) return { ok: false, wsCode: 1008, reason: 'invalid_first_join_packet' };
            return { ok: true };
        },
        log,
    });

    const compressionCache = new Map();
    const isMetricsAuthorized = (req) => {
        if (typeof metricsToken === 'string' && metricsToken.length > 0) {
            const match = typeof req.headers.authorization === 'string' ? /^Bearer ([^\s]+)$/.exec(req.headers.authorization) : null;
            if (!match) return false;
            const presented = Buffer.from(match[1]); const expected = Buffer.from(metricsToken);
            return presented.length === expected.length && timingSafeEqual(presented, expected);
        }
        return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress);
    };
    let healthMetricsCache = null; let healthMetricsCachedAt = 0;

    const requestListener = async (req, res) => {
        const rawPath = rawRequestPath(req);
        if (rawPath === null) {
            sendText(res, 400, 'Bad Request');
            return;
        }
        let pathname;
        try {
            pathname = new URL(req.url || '/', 'http://platform.invalid').pathname;
        } catch {
            sendText(res, 400, 'Bad Request');
            return;
        }

        if (pathname.startsWith('/api/')) {
            void Promise.resolve(apiServer.handleApiRequest(req, res)).finally(() => {
                try { metrics.recordHttpRequest(req.method, res.statusCode); } catch {}
            });
            return;
        }

        if (pathname === '/metrics') {
            const method = String(req.method || 'GET').toUpperCase();
            if (!['GET', 'HEAD'].includes(method)) { sendText(res, 405, 'Method Not Allowed', undefined, { Allow: 'GET, HEAD' }); return; }
            if (!isMetricsAuthorized(req)) { const hasToken = typeof metricsToken === 'string' && metricsToken.length > 0; const missing = hasToken && !req.headers.authorization; sendText(res, missing ? 401 : 403, missing ? 'Unauthorized' : 'Forbidden'); return; }
            const body = metrics.renderPrometheus({ storeMetrics: store.getMetricsSnapshot(), gatewayStats: gateway.getStats(), cloudMetrics: cloudSaves.getMetricsSnapshot() });
            res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
            res.end(method === 'HEAD' ? undefined : body);
            return;
        }

        if (pathname.startsWith('/builds/')) {
            if (!['GET', 'HEAD'].includes(String(req.method).toUpperCase())) {
                sendText(res, 405, 'Method Not Allowed', undefined, { Allow: 'GET, HEAD' });
                return;
            }
            const match = /^\/builds\/([^/]+)\/(.+)$/.exec(pathname);
            if (!match) {
                sendText(res, 404, 'Not Found');
                return;
            }
            let buildId;
            let relativePath;
            try {
                buildId = decodeURIComponent(match[1]);
                relativePath = decodeURIComponent(match[2]);
            } catch {
                sendText(res, 400, 'Bad Request');
                return;
            }
            if (!Object.hasOwn(buildsMap, buildId) || typeof buildsMap[buildId] !== 'string') {
                sendText(res, 404, 'Not Found');
                return;
            }
            if (relativePath.includes('\\') || relativePath.includes('\0') || relativePath.split('/').some((part) => part === '..' || part === '.')) {
                sendText(res, 403, 'Forbidden');
                return;
            }
            if (/\.(?:br|gz)$/i.test(path.basename(relativePath))) {
                sendText(res, 404, 'Not Found');
                return;
            }
            let root;
            try { root = fs.realpathSync(buildsMap[buildId]); }
            catch { sendText(res, 404, 'Not Found'); return; }
            const candidate = path.resolve(root, relativePath);
            if (!isContainedPath(root, candidate)) {
                sendText(res, 403, 'Forbidden');
                return;
            }
            const file = tryRealFile(root, relativePath);
            if (!file) {
                sendText(res, 404, 'Not Found');
                return;
            }
            const base = path.basename(file.file);
            const extension = path.extname(file.file).toLowerCase();
            const cacheControl = extension === '.html' || base === 'sw.js' || base === 'build-manifest.json'
                ? 'no-cache'
                : 'public, max-age=31536000, immutable';
            try {
                await serveStaticFile(req, res, file.file, { cacheControl, compressionCache, compress: true, containmentRoot: root });
            } catch {
                if (!res.headersSent) sendText(res, 500, 'Internal Server Error');
                else res.destroy();
            }
            return;
        }

        const lobbyFiles = new Map([
            ['/lobby', 'index.html'],
            ['/lobby/', 'index.html'],
            ['/index.html', 'index.html'],
            ['/lobby.css', 'lobby.css'],
            ['/lobby.js', 'lobby.js'],
        ]);
        if (pathname === '/') {
            if (!['GET', 'HEAD'].includes(String(req.method).toUpperCase())) { sendText(res, 405, 'Method Not Allowed', undefined, { Allow: 'GET, HEAD' }); return; }
            const buildRoot = defaultBuildId && Object.hasOwn(buildsMap, defaultBuildId) ? buildsMap[defaultBuildId] : null;
            const title = typeof buildRoot === 'string' ? tryRealFile(buildRoot, 'openttd.html') : null;
            if (title) {
                try {
                    let html = await fs.promises.readFile(title.file, 'utf8');
                    if (!/<base\s/i.test(html)) html = html.replace(/<head\b[^>]*>/i, (head) => `${head}<base href="/builds/${encodeURIComponent(defaultBuildId)}/">`);
                    const body = String(req.method).toUpperCase() === 'HEAD' ? undefined : html;
                    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html), 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'no-referrer' });
                    res.end(body);
                    return;
                } catch {
                    sendText(res, 500, 'Internal Server Error');
                    return;
                }
            }
        }
        if (pathname === '/' || lobbyFiles.has(pathname)) {
            if (!['GET', 'HEAD'].includes(String(req.method).toUpperCase())) {
                sendText(res, 405, 'Method Not Allowed', undefined, { Allow: 'GET, HEAD' });
                return;
            }
            const file = tryRealFile(lobbyDir, lobbyFiles.get(pathname) || 'index.html');
            if (!file) {
                sendText(res, 404, 'Not Found');
                return;
            }
            try {
                await serveStaticFile(req, res, file.file, { cacheControl: 'no-cache' });
            } catch {
                if (!res.headersSent) sendText(res, 500, 'Internal Server Error');
                else res.destroy();
            }
            return;
        }

        sendText(res, 404, 'Not Found');
    };

    const server = tlsCert !== null
        ? https.createServer({ cert: tlsCert, key: tlsKey }, requestListener)
        : http.createServer(requestListener);
    server.on('upgrade', (req, socket, head) => {
        const reqPath = rawRequestPath(req);
        if (reqPath?.startsWith(wsPathPrefix)) {
            void gateway.handleUpgrade(req, socket, head);
            return;
        }
        const body = '404 Not Found\n';
        if (!socket.destroyed && socket.writable) {
            socket.end(`HTTP/1.1 404 Not Found\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`, () => socket.destroy());
        } else if (!socket.destroyed) socket.destroy();
    });

    let closingPromise = null;
    function getAddress() {
        return server.address();
    }

    let listenPromise = null;
    function listen() {
        if (server.listening) return Promise.resolve(getAddress());
        if (listenPromise) return listenPromise;
        listenPromise = (async () => {
            await orchestrator.reconcileOnStartup?.();
            return new Promise((resolve, reject) => {
                const onError = (error) => {
                    server.removeListener('listening', onListening);
                    reject(error);
                };
                const onListening = () => {
                    server.removeListener('error', onError);
                    resolve(getAddress());
                };
                server.once('error', onError);
                server.once('listening', onListening);
                server.listen(listenPort, listenHost);
            });
        })().finally(() => { listenPromise = null; });
        return listenPromise;
    }

    function close() {
        if (closingPromise) return closingPromise;
        closingPromise = (async () => {
            clearInterval(cloudSaveGcTimer);
            const closeTasks = [gateway.close()];
            if (ownsOrchestrator) closeTasks.push(orchestrator.shutdownAll());
            const outcomes = await Promise.allSettled(closeTasks);
            if (server.listening) {
                await new Promise((resolve, reject) => {
                    server.close((error) => error ? reject(error) : resolve());
                    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
                });
            }
            if (ownsStore) store.close();
            const failed = outcomes.find((outcome) => outcome.status === 'rejected');
            if (failed) throw failed.reason;
        })();
        return closingPromise;
    }

    return { server, store, orchestrator, gateway, cloudSaves, metrics, expectedRevision: verifiedExpectedRevision, listen, close, getAddress };
}

function formatHelp() {
    return [
        'Usage: node tools/room-service/server.mjs [options]',
        '',
        'Options:',
        '  --listen-host <host>',
        '  --listen-port <port>',
        '  --db-path <path>',
        '  --data-root <path>',
        '  --cloud-saves-dir <path>',
        '  --cloud-save-max-bytes <n>',
        '  --cloud-save-max-global-bytes <n>',
        '  --cloud-save-gc-interval-ms <n>',
        '  --binary-path <path>',
        '  --baseset-path <path>',
        '  --newgrf-cache-dir <dir>',
        '  --expected-revision <revision>',
        '  --backend <process|docker>',
        '  --docker-image <image>',
        '  --max-running-rooms <n>',
        '  --max-total-rooms <n>',
        '  --build-id <id>',
        '  --build-dir <path>',
        '  --allowed-origins <comma-separated origins>',
        '  --tls-cert <file>',
        '  --tls-key <file>',
        '  --allow-admin-bootstrap',
        '  --trust-proxy',
        '  --allow-guest-sessions',
        '  --disable-registration',
        '  --turnstile-site-key <key>',
        '  --turnstile-hostnames <comma-list>',
        '  TURNSTILE_SECRET is read from the environment only.',
        '  TURNSTILE_SITE_KEY, TURNSTILE_HOSTNAMES, and ALLOW_GUEST_SESSIONS also provide defaults.',
        '  --admin-bootstrap-secret <secret>',
        '  --metrics-token <secret>',
        '  OPENTTD_METRICS_TOKEN can provide the metrics bearer token.',
        '  --help',
    ].join('\n');
}

export function resolveMetricsToken(cliToken, envToken = process.env.OPENTTD_METRICS_TOKEN) {
    return cliToken ?? (typeof envToken === 'string' ? envToken.trim() || null : null);
}

function parseCliArgs(argv) {
    const values = {};
    const flags = new Map([
        ['--listen-host', 'listenHost'], ['--listen-port', 'listenPort'], ['--db-path', 'dbPath'],
        ['--data-root', 'dataRoot'], ['--binary-path', 'binaryPath'], ['--baseset-path', 'basesetPath'],
        ['--cloud-saves-dir', 'cloudSavesDir'], ['--cloud-save-max-bytes', 'cloudSaveMaxBytes'], ['--cloud-save-max-global-bytes', 'cloudSaveMaxTotalGlobalBytes'], ['--cloud-save-gc-interval-ms', 'cloudSaveGcIntervalMs'],
        ['--newgrf-cache-dir', 'newgrfCacheDir'], ['--expected-revision', 'expectedRevision'],
        ['--backend', 'backend'], ['--docker-image', 'dockerImage'],
        ['--max-running-rooms', 'maxRunningRooms'], ['--max-total-rooms', 'maxTotalRooms'],
        ['--build-id', 'buildId'], ['--build-dir', 'buildDir'], ['--allowed-origins', 'allowedOrigins'],
        ['--tls-cert', 'tlsCertPath'], ['--tls-key', 'tlsKeyPath'], ['--admin-bootstrap-secret', 'adminBootstrapSecret'], ['--metrics-token', 'metricsToken'],
        ['--turnstile-site-key', 'turnstileSiteKey'], ['--turnstile-hostnames', 'turnstileHostnames'],
    ]);
    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];
        if (arg === '--help' || arg === '-h') return { help: true };
        if (arg === '--allow-admin-bootstrap') {
            values.allowServerAdminBootstrap = true;
            continue;
        }
        if (arg === '--trust-proxy') {
            values.trustProxy = true;
            continue;
        }
        if (arg === '--allow-guest-sessions') {
            values.allowGuestSessions = true;
            continue;
        }
        if (arg === '--disable-registration') {
            values.disableRegistration = true;
            continue;
        }
        const equalAt = arg.indexOf('=');
        const flag = equalAt === -1 ? arg : arg.slice(0, equalAt);
        if (!flags.has(flag)) throw new Error(`Unknown flag: ${flag}`);
        const value = equalAt === -1 ? argv[++index] : arg.slice(equalAt + 1);
        if (value === undefined) throw new Error(`Missing value for flag: ${flag}`);
        values[flags.get(flag)] = value;
    }
    return values;
}

async function runCli(argv) {
    const args = parseCliArgs(argv);
    if (args.help) {
        process.stdout.write(`${formatHelp()}\n`);
        return;
    }
    const buildId = args.buildId ?? 'phase-d-clean';
    const buildsMap = args.buildDir ? { [buildId]: path.resolve(args.buildDir) } : {};
    const allowedOrigins = args.allowedOrigins ? args.allowedOrigins.split(',').map((item) => item.trim()).filter(Boolean) : [];
    const envGuest = ['1', 'true'].includes(String(process.env.ALLOW_GUEST_SESSIONS || '').trim().toLowerCase());
    const envDisableRegistration = process.env.OPENTTD_DISABLE_REGISTRATION === '1' || process.env.OPENTTD_DISABLE_REGISTRATION === 'true';
    const turnstileHostnames = (args.turnstileHostnames ?? process.env.TURNSTILE_HOSTNAMES ?? '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
    const tlsCert = args.tlsCertPath ? fs.readFileSync(args.tlsCertPath) : null;
    const tlsKey = args.tlsKeyPath ? fs.readFileSync(args.tlsKeyPath) : null;
    if ((tlsCert === null) !== (tlsKey === null)) throw new Error('Both --tls-cert and --tls-key must be provided together.');
    const platform = createUnifiedPlatformServer({
        ...args,
        metricsToken: resolveMetricsToken(args.metricsToken),
        listenPort: args.listenPort === undefined ? 0 : Number(args.listenPort),
        maxRunningRooms: args.maxRunningRooms === undefined ? 8 : Number(args.maxRunningRooms),
        maxTotalRooms: args.maxTotalRooms === undefined ? 16 : Number(args.maxTotalRooms),
        cloudSaveMaxBytes: args.cloudSaveMaxBytes === undefined ? 25 * 1024 * 1024 : Number(args.cloudSaveMaxBytes),
        cloudSaveMaxTotalGlobalBytes: args.cloudSaveMaxTotalGlobalBytes === undefined ? 2 * 1024 * 1024 * 1024 : Number(args.cloudSaveMaxTotalGlobalBytes),
        cloudSaveGcIntervalMs: args.cloudSaveGcIntervalMs === undefined ? 15 * 60 * 1000 : Number(args.cloudSaveGcIntervalMs),
        tlsCert,
        tlsKey,
        defaultBuildId: buildId,
        buildsMap,
        allowedOrigins,
        allowGuestSessions: args.allowGuestSessions ?? envGuest,
        disableRegistration: args.disableRegistration ?? envDisableRegistration,
        turnstileSiteKey: args.turnstileSiteKey ?? process.env.TURNSTILE_SITE_KEY ?? null,
        turnstileSecret: process.env.TURNSTILE_SECRET ?? null,
        turnstileHostnames,
    });
    const address = await platform.listen();
    process.stdout.write(`Room platform listening on ${address.address}:${address.port}\n`);
    let shuttingDown = false;
    const shutdown = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        platform.close().then(() => process.exit(0), (error) => {
            process.stderr.write(`${error.message}\n`);
            process.exit(1);
        });
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
    runCli(process.argv.slice(2)).catch((error) => {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 1;
    });
}
