#!/usr/bin/env node
/**
 * Fixed-target binary WebSocket (RFC 6455) <-> TCP gateway.
 *
 * Security invariants:
 * - Zero external dependencies (Node.js 20+ / 22+ standard library only).
 * - Anti-SSRF: connects ONLY to the statically configured targetHost:targetPort.
 *   HTTP headers, query parameters, and WebSocket payloads never influence the target.
 * - Negotiates and echoes `Sec-WebSocket-Protocol: binary` when offered by the client
 *   (required by Emscripten SOCKFS).
 * - Never logs raw payloads, credentials, or WebSocket handshake keys.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const OP_CONT = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

const STATE_HEADER_2 = 0;
const STATE_EXT_LEN_16 = 1;
const STATE_EXT_LEN_64 = 2;
const STATE_MASK = 3;
const STATE_PAYLOAD = 4;

const DEFAULT_OPTIONS = Object.freeze({
    listenHost: '127.0.0.1',
    listenPort: 18082,
    wsPath: '/ws/test',
    targetHost: '127.0.0.1',
    targetPort: 3979,
    allowedOrigins: undefined,
    maxConnections: 32,
    maxBufferedBytes: 4194304,
    maxFrameBytes: 1048576,
    idleTimeoutMs: 120000,
    connectTimeoutMs: 10000,
    handshakeTimeoutMs: 10000,
});

const MAX_TIMEOUT_MS = 2147483647;
const BYTE_QUEUE_SLAB_SIZE = 8192;
const MAX_CLIENT_FRAME_HEADER_BYTES = 14;

const WS_KEY_REGEX = /^[A-Za-z0-9+/]{22}==$/;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export class ByteQueue {
    constructor(slabSize = BYTE_QUEUE_SLAB_SIZE) {
        this.slabSize = slabSize;
        this.chunks = [];
        this.headIdx = 0;
        this.headOffset = 0;
        this.tailWriteOffset = 0;
        this.lastIsSlab = false;
        this.length = 0;
    }

    push(chunk) {
        if (!chunk || chunk.length === 0) return;
        let srcOffset = 0;
        while (srcOffset < chunk.length) {
            const remaining = chunk.length - srcOffset;
            if (this.lastIsSlab) {
                const tail = this.chunks[this.chunks.length - 1];
                const space = tail.length - this.tailWriteOffset;
                if (space > 0) {
                    const copyLen = Math.min(space, remaining);
                    chunk.copy(tail, this.tailWriteOffset, srcOffset, srcOffset + copyLen);
                    this.tailWriteOffset += copyLen;
                    srcOffset += copyLen;
                    this.length += copyLen;
                    continue;
                }
                this.lastIsSlab = false;
            }
            if (remaining >= this.slabSize) {
                const buf = Buffer.from(chunk.subarray(srcOffset));
                this.chunks.push(buf);
                this.tailWriteOffset = buf.length;
                this.lastIsSlab = false;
                this.length += remaining;
                break;
            }
            const slab = Buffer.allocUnsafe(this.slabSize);
            chunk.copy(slab, 0, srcOffset, srcOffset + remaining);
            this.chunks.push(slab);
            this.tailWriteOffset = remaining;
            this.lastIsSlab = true;
            this.length += remaining;
            break;
        }
    }

    read(n) {
        if (n === 0) return Buffer.alloc(0);
        if (n > this.length) throw new RangeError('ByteQueue underflow');
        const out = Buffer.allocUnsafe(n);
        this.#copyInto(out, 0, n, null);
        return out;
    }

    readInto(target, targetOffset, n) {
        if (n === 0) return;
        if (n > this.length) throw new RangeError('ByteQueue underflow');
        this.#copyInto(target, targetOffset, n, null);
    }

    readUnmasked(n, maskKey) {
        if (n === 0) return Buffer.alloc(0);
        if (n > this.length) throw new RangeError('ByteQueue underflow');
        const out = Buffer.allocUnsafe(n);
        this.#copyInto(out, 0, n, maskKey);
        return out;
    }

    #copyInto(out, outOffset, n, maskKey) {
        let written = 0;
        while (written < n) {
            const isLast = this.headIdx === this.chunks.length - 1;
            const chunk = this.chunks[this.headIdx];
            const chunkEnd = isLast ? this.tailWriteOffset : chunk.length;
            const available = chunkEnd - this.headOffset;
            const take = Math.min(available, n - written);
            if (maskKey) {
                for (let i = 0; i < take; i++) {
                    out[outOffset + written + i] = chunk[this.headOffset + i] ^ maskKey[(written + i) & 3];
                }
            } else {
                chunk.copy(out, outOffset + written, this.headOffset, this.headOffset + take);
            }
            written += take;
            this.headOffset += take;
            this.length -= take;
            if (this.headOffset === chunkEnd) {
                if (isLast && this.lastIsSlab) {
                    this.chunks.length = 0;
                    this.headIdx = 0;
                    this.headOffset = 0;
                    this.tailWriteOffset = 0;
                    this.lastIsSlab = false;
                } else {
                    this.chunks[this.headIdx] = null;
                    this.headIdx += 1;
                    this.headOffset = 0;
                }
            }
        }
        if (this.headIdx === this.chunks.length) {
            this.chunks.length = 0;
            this.headIdx = 0;
            this.headOffset = 0;
            this.tailWriteOffset = 0;
            this.lastIsSlab = false;
        } else if (this.headIdx >= 64 && this.headIdx * 2 >= this.chunks.length) {
            this.chunks = this.chunks.slice(this.headIdx);
            this.headIdx = 0;
        }
    }

    clear() {
        this.chunks.length = 0;
        this.headIdx = 0;
        this.headOffset = 0;
        this.tailWriteOffset = 0;
        this.lastIsSlab = false;
        this.length = 0;
    }
}

function frameHeaderSize(payloadLen) {
    if (payloadLen <= 125) return 2;
    if (payloadLen <= 65535) return 4;
    return 10;
}

function encodeWsFrame(opcode, payload = Buffer.alloc(0), fin = true) {
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const len = body.length;
    const hdrSize = frameHeaderSize(len);
    const frame = Buffer.allocUnsafe(hdrSize + len);
    frame[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    if (len <= 125) {
        frame[1] = len;
    } else if (len <= 65535) {
        frame[1] = 126;
        frame.writeUInt16BE(len, 2);
    } else {
        frame[1] = 127;
        frame.writeBigUInt64BE(BigInt(len), 2);
    }
    if (len > 0) body.copy(frame, hdrSize);
    return frame;
}

function encodeCloseFrame(code, reason = '') {
    if (code === undefined || code === null) {
        return encodeWsFrame(OP_CLOSE);
    }
    const reasonBuf = reason ? Buffer.from(String(reason), 'utf8').subarray(0, 123) : Buffer.alloc(0);
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    if (reasonBuf.length > 0) reasonBuf.copy(payload, 2);
    return encodeWsFrame(OP_CLOSE, payload);
}

function isValidWireCloseCode(code) {
    return (
        (code >= 1000 && code <= 1003) ||
        (code >= 1007 && code <= 1014) ||
        (code >= 3000 && code <= 4999)
    );
}

function parsePositiveInt(value, name) {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`Invalid ${name}: expected a positive integer`);
    }
    return n;
}

function parseTimeoutMs(value, name) {
    const n = parsePositiveInt(value, name);
    if (n > MAX_TIMEOUT_MS) {
        throw new Error(`Invalid ${name}: expected integer in 1..${MAX_TIMEOUT_MS}`);
    }
    return n;
}

function parsePort(value, name, allowZero) {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    const min = allowZero ? 0 : 1;
    if (!Number.isInteger(n) || n < min || n > 65535) {
        throw new Error(`Invalid ${name}: expected integer in ${min}..65535`);
    }
    return n;
}

function normalizeAllowedOrigins(input) {
    if (input === undefined) return [];
    if (input === null || (typeof input !== 'string' && !Array.isArray(input))) {
        throw new Error('Invalid allowedOrigins: expected a non-empty origin list');
    }
    const rawList = Array.isArray(input) ? input : input.split(',');
    const origins = [];
    for (let i = 0; i < rawList.length; i++) {
        const item = rawList[i];
        if (typeof item !== 'string') {
            throw new Error(`Invalid allowedOrigins entry at index ${i}: expected string`);
        }
        const trimmed = item.trim();
        if (!trimmed) continue;
        if (trimmed === 'null') {
            origins.push('null');
            continue;
        }
        let parsed;
        try {
            parsed = new URL(trimmed);
        } catch {
            throw new Error(`Invalid allowedOrigins entry at index ${i}: malformed URL`);
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error(`Invalid allowedOrigins entry at index ${i}: unsupported scheme`);
        }
        if (parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
            throw new Error(
                `Invalid allowedOrigins entry at index ${i}: must be origin-only (no path/query/credentials)`
            );
        }
        origins.push(parsed.origin);
    }
    if (origins.length === 0) {
        throw new Error('Invalid allowedOrigins: must contain at least one valid origin when specified');
    }
    return Array.from(new Set(origins));
}

function validateOptions(options = {}) {
    const merged = { ...DEFAULT_OPTIONS, ...options };
    const resolveTarget = merged.resolveTarget === undefined ? null : merged.resolveTarget;
    if (resolveTarget !== null && typeof resolveTarget !== 'function') {
        throw new Error('Invalid resolveTarget: expected function or null');
    }
    if (typeof merged.listenHost !== 'string' || merged.listenHost.trim() === '') {
        throw new Error('Invalid listenHost');
    }
    const targetHostProvided = merged.targetHost !== undefined && merged.targetHost !== null;
    const targetPortProvided = merged.targetPort !== undefined && merged.targetPort !== null;
    if ((resolveTarget === null || targetHostProvided) && (typeof merged.targetHost !== 'string' || merged.targetHost.trim() === '')) {
        throw new Error('Invalid targetHost');
    }
    if (resolveTarget === null && !targetPortProvided) {
        throw new Error('Invalid targetPort: expected integer in 1..65535');
    }
    const wsPathPrefix = merged.wsPathPrefix === undefined ? null : merged.wsPathPrefix;
    if (wsPathPrefix !== null && (
        typeof wsPathPrefix !== 'string' ||
        !wsPathPrefix.startsWith('/') ||
        !wsPathPrefix.endsWith('/') ||
        wsPathPrefix.startsWith('//') ||
        /[\s?#\u0000-\u001f\u007f]/.test(wsPathPrefix)
    )) throw new Error('Invalid wsPathPrefix');
    if (
        typeof merged.wsPath !== 'string' ||
        !merged.wsPath.startsWith('/') ||
        merged.wsPath.startsWith('//') ||
        /[\s?#\u0000-\u001f\u007f]/.test(merged.wsPath)
    ) {
        throw new Error('Invalid wsPath: must start with a single "/" and contain no query/whitespace');
    }

    const tlsCert = merged.tlsCert !== undefined && merged.tlsCert !== null ? merged.tlsCert : null;
    const tlsKey = merged.tlsKey !== undefined && merged.tlsKey !== null ? merged.tlsKey : null;
    if ((tlsCert === null) !== (tlsKey === null)) {
        throw new Error('Both tlsCert and tlsKey must be provided together');
    }

    const allowedOrigins = normalizeAllowedOrigins(merged.allowedOrigins);
    const allowedTargetHostsInput = merged.allowedTargetHosts === undefined
        ? (resolveTarget ? ['127.0.0.1', '::1', 'localhost'] : [])
        : merged.allowedTargetHosts;
    if (!Array.isArray(allowedTargetHostsInput) || allowedTargetHostsInput.some((host) => typeof host !== 'string' || host.trim() === '')) {
        throw new Error('Invalid allowedTargetHosts: expected an array of non-empty hosts');
    }
    const allowedTargetHosts = Array.from(new Set(allowedTargetHostsInput.map((host) => host.trim().toLowerCase())));
    if (resolveTarget && allowedTargetHosts.length === 0) {
        throw new Error('Invalid allowedTargetHosts: must contain at least one host when resolveTarget is specified');
    }
    const maxBufferedBytes = parsePositiveInt(merged.maxBufferedBytes, 'maxBufferedBytes');
    const maxFrameBytes = parsePositiveInt(merged.maxFrameBytes, 'maxFrameBytes');
    if (maxBufferedBytes < maxFrameBytes) {
        throw new Error('Invalid maxBufferedBytes: must be >= maxFrameBytes');
    }
    const config = Object.freeze({
        listenHost: merged.listenHost.trim(),
        listenPort: parsePort(merged.listenPort, 'listenPort', true),
        wsPath: merged.wsPath,
        wsPathPrefix,
        targetHost: targetHostProvided ? merged.targetHost.trim() : null,
        targetPort: targetPortProvided ? parsePort(merged.targetPort, 'targetPort', false) : null,
        resolveTarget,
        allowedTargetHosts: Object.freeze(allowedTargetHosts),
        allowedOrigins: Object.freeze(allowedOrigins),
        maxConnections: parsePositiveInt(merged.maxConnections, 'maxConnections'),
        maxBufferedBytes,
        maxFrameBytes,
        idleTimeoutMs: parseTimeoutMs(merged.idleTimeoutMs, 'idleTimeoutMs'),
        connectTimeoutMs: parseTimeoutMs(merged.connectTimeoutMs, 'connectTimeoutMs'),
        handshakeTimeoutMs: parseTimeoutMs(merged.handshakeTimeoutMs, 'handshakeTimeoutMs'),
        tls: tlsCert !== null && tlsKey !== null,
    });

    const log =
        merged.log === undefined
            ? (entry) => {
                  process.stdout.write(`${JSON.stringify(entry)}\n`);
              }
            : merged.log;
    if (log !== null && typeof log !== 'function') {
        throw new Error('Invalid log option: expected function or null');
    }

    const onBackpressureEvent = merged.onBackpressureEvent === undefined ? null : merged.onBackpressureEvent;
    if (onBackpressureEvent !== null && typeof onBackpressureEvent !== 'function') {
        throw new Error('Invalid onBackpressureEvent option: expected function or null');
    }

    const firstClientPacketFilter = merged.firstClientPacketFilter === undefined ? null : merged.firstClientPacketFilter;
    if (firstClientPacketFilter !== null && typeof firstClientPacketFilter !== 'function') {
        throw new Error('Invalid firstClientPacketFilter option: expected function or null');
    }

    const clientPacketFilter = merged.clientPacketFilter === undefined ? null : merged.clientPacketFilter;
    if (clientPacketFilter !== null && typeof clientPacketFilter !== 'function') {
        throw new Error('Invalid clientPacketFilter option: expected function or null');
    }

    return { config, tlsCert, tlsKey, log, onBackpressureEvent, firstClientPacketFilter, clientPacketFilter };
}

function extractRequestPath(urlStr) {
    if (typeof urlStr !== 'string' || !urlStr.startsWith('/') || urlStr.startsWith('//')) {
        return null;
    }
    if (/[\s#\u0000-\u001f\u007f]/.test(urlStr)) {
        return null;
    }
    const qIdx = urlStr.indexOf('?');
    return qIdx === -1 ? urlStr : urlStr.slice(0, qIdx);
}

function matchesGatewayPath(reqPath, config) {
    return config.wsPathPrefix
        ? reqPath.startsWith(config.wsPathPrefix) && reqPath.length > config.wsPathPrefix.length
        : reqPath === config.wsPath;
}

function safeResolvedMeta(meta) {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
    const result = {};
    if (typeof meta.roomId === 'string' && /^[a-zA-Z0-9_-]{4,64}$/.test(meta.roomId)) result.roomId = meta.roomId;
    if (meta.purpose === 'query' || meta.purpose === 'join') result.purpose = meta.purpose;
    if (typeof meta.role === 'string' && /^(?:room_owner|server_admin|player|spectator)$/.test(meta.role)) result.role = meta.role;
    return result;
}

function safeResolverReason(reason, fallback) {
    return typeof reason === 'string' && /^[a-z0-9_]{1,64}$/.test(reason) ? reason : fallback;
}

function splitHeaderTokens(headerValue) {
    if (headerValue === undefined || headerValue === null) return [];
    const values = Array.isArray(headerValue) ? headerValue : [headerValue];
    const tokens = [];
    for (const v of values) {
        if (typeof v !== 'string') continue;
        for (const part of v.split(',')) {
            const trimmed = part.trim();
            if (trimmed) tokens.push(trimmed);
        }
    }
    return tokens;
}

function hasHeaderToken(headerValue, expected, caseSensitive = false) {
    const target = caseSensitive ? expected : expected.toLowerCase();
    return splitHeaderTokens(headerValue).some((token) =>
        caseSensitive ? token === target : token.toLowerCase() === target
    );
}

function isValidWebSocketKey(key) {
    if (typeof key !== 'string' || !WS_KEY_REGEX.test(key)) return false;
    return Buffer.from(key, 'base64').length === 16;
}

function sendHttpError(socket, statusCode, statusText, extraHeaders = {}, rejectedSockets = null) {
    if (!socket || socket.destroyed) return;
    if (rejectedSockets) {
        rejectedSockets.add(socket);
    }
    const timer = setTimeout(() => {
        if (!socket.destroyed) socket.destroy();
    }, 500);
    timer.unref();
    socket.once('close', () => {
        clearTimeout(timer);
        if (rejectedSockets) rejectedSockets.delete(socket);
    });

    if (!socket.writable) {
        socket.destroy();
        return;
    }

    const body = `${statusCode} ${statusText}\n`;
    const lines = [
        `HTTP/1.1 ${statusCode} ${statusText}`,
        'Content-Type: text/plain; charset=utf-8',
        `Content-Length: ${Buffer.byteLength(body)}`,
        'Connection: close',
    ];
    for (const [name, value] of Object.entries(extraHeaders)) {
        lines.push(`${name}: ${value}`);
    }
    lines.push('', body);
    const payload = lines.join('\r\n');
    try {
        socket.end(payload, () => {
            if (!socket.destroyed) socket.destroy();
        });
    } catch {
        if (!socket.destroyed) socket.destroy();
    }
}

function sendHttpResponse(res, statusCode, statusText, extraHeaders = {}) {
    const body = `${statusCode} ${statusText}\n`;
    res.writeHead(statusCode, statusText, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        Connection: 'close',
        ...extraHeaders,
    });
    res.end(body);
}

export function createGatewayServer(options = {}) {
    const { config, tlsCert, tlsKey, log, onBackpressureEvent, firstClientPacketFilter, clientPacketFilter } = validateOptions(options);
    const allowedOriginsSet = new Set(config.allowedOrigins);
    const maxOutboundWireBytes = config.maxBufferedBytes + Math.max(4096, config.maxBufferedBytes);
    const maxPendingClientBytes = config.maxBufferedBytes + MAX_CLIENT_FRAME_HEADER_BYTES;

    const server = config.tls
        ? https.createServer({
              cert: tlsCert,
              key: tlsKey,
              handshakeTimeout: config.handshakeTimeoutMs,
          })
        : http.createServer();

    const activeSessions = new Set();
    const pendingSockets = new Set();
    const rejectedSockets = new Set();
    const preUpgradeSockets = new Set();
    const preUpgradeTimers = new Map();
    const inFlightSlots = new Set();
    let nextConnId = 0;
    let closing = false;
    let listeningInfo = null;

    const stats = {
        totalConnections: 0,
        rejectedUpgrades: 0,
        bytesClientToTarget: 0,
        bytesTargetToClient: 0,
    };

    function emitLog(level, event, fields = {}) {
        if (!log) return;
        log({
            ts: new Date().toISOString(),
            level,
            event,
            ...fields,
        });
    }

    function clearPreUpgrade(socket) {
        if (!socket) return;
        const timer = preUpgradeTimers.get(socket);
        if (timer) {
            clearTimeout(timer);
            preUpgradeTimers.delete(socket);
        }
        preUpgradeSockets.delete(socket);
    }

    function trackPreUpgrade(socket, stage) {
        if (!socket || socket.destroyed) return;
        if (closing) {
            socket.destroy();
            return;
        }
        if (preUpgradeSockets.size >= config.maxConnections) {
            stats.rejectedUpgrades += 1;
            emitLog('warn', 'pre_upgrade_cap_reached', {
                stage,
                remoteAddress: socket.remoteAddress || null,
            });
            socket.destroy();
            return;
        }
        socket.on('error', () => {
            // Prevent unhandled error crashes for sockets that fail before upgrade.
        });
        preUpgradeSockets.add(socket);
        const timer = setTimeout(() => {
            if (!preUpgradeSockets.has(socket)) return;
            clearPreUpgrade(socket);
            emitLog('warn', 'handshake_timeout', {
                stage,
                remoteAddress: socket.remoteAddress || null,
            });
            if (!socket.destroyed) socket.destroy();
        }, config.handshakeTimeoutMs);
        timer.unref();
        preUpgradeTimers.set(socket, timer);
        socket.once('close', () => {
            clearPreUpgrade(socket);
        });
    }

    function rejectUpgrade(socket, statusCode, statusText, reason, extraHeaders = {}) {
        stats.rejectedUpgrades += 1;
        emitLog('warn', 'upgrade_rejected', {
            statusCode,
            reason,
            remoteAddress: socket.remoteAddress || null,
        });
        sendHttpError(socket, statusCode, statusText, extraHeaders, rejectedSockets);
    }

    server.on('connection', (rawSocket) => {
        trackPreUpgrade(rawSocket, config.tls ? 'tls_handshake' : 'http_upgrade');
    });

    server.on('secureConnection', (tlsSocket) => {
        const parentSocket = tlsSocket && tlsSocket._parent ? tlsSocket._parent : null;
        if (parentSocket) {
            clearPreUpgrade(parentSocket);
        }
        trackPreUpgrade(tlsSocket, 'http_upgrade');
    });

    server.on('request', (req, res) => {
        if (req.method !== 'GET') {
            sendHttpResponse(res, 405, 'Method Not Allowed', { Allow: 'GET' });
            return;
        }
        const reqPath = extractRequestPath(req.url);
        if (!reqPath || !matchesGatewayPath(reqPath, config)) {
            sendHttpResponse(res, 404, 'Not Found');
            return;
        }
        sendHttpResponse(res, 426, 'Upgrade Required', {
            Upgrade: 'websocket',
            'Sec-WebSocket-Version': '13',
        });
    });

    server.on('tlsClientError', (err, socket) => {
        clearPreUpgrade(socket);
        if (socket && socket._parent) clearPreUpgrade(socket._parent);
        emitLog('warn', 'tls_client_error', {
            errorCode: err && err.code ? err.code : 'TLS_ERROR',
            remoteAddress: socket && socket.remoteAddress ? socket.remoteAddress : null,
        });
        if (socket && !socket.destroyed) socket.destroy();
    });

    async function handleUpgrade(req, wsSocket, head) {
        clearPreUpgrade(wsSocket);
        if (wsSocket && wsSocket._parent) clearPreUpgrade(wsSocket._parent);
        wsSocket.on('error', () => {
            // Handled per-session once established; prevents unhandled error crashes.
        });

        if (closing) {
            rejectUpgrade(wsSocket, 503, 'Service Unavailable', 'server_closing');
            return;
        }

        if (req.method !== 'GET') {
            rejectUpgrade(wsSocket, 405, 'Method Not Allowed', 'method_not_allowed', { Allow: 'GET' });
            return;
        }

        const reqPath = extractRequestPath(req.url);
        if (!reqPath || !matchesGatewayPath(reqPath, config)) {
            rejectUpgrade(wsSocket, 404, 'Not Found', 'path_not_found');
            return;
        }

        if (
            !hasHeaderToken(req.headers.connection, 'upgrade') ||
            !hasHeaderToken(req.headers.upgrade, 'websocket')
        ) {
            rejectUpgrade(wsSocket, 400, 'Bad Request', 'invalid_upgrade_headers');
            return;
        }

        const wsVersion =
            typeof req.headers['sec-websocket-version'] === 'string'
                ? req.headers['sec-websocket-version'].trim()
                : '';
        if (wsVersion !== '13') {
            rejectUpgrade(wsSocket, 426, 'Upgrade Required', 'unsupported_ws_version', {
                'Sec-WebSocket-Version': '13',
            });
            return;
        }

        const wsKey = req.headers['sec-websocket-key'];
        if (!isValidWebSocketKey(wsKey)) {
            rejectUpgrade(wsSocket, 400, 'Bad Request', 'invalid_ws_key');
            return;
        }

        if (allowedOriginsSet.size > 0) {
            const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
            if (!origin || !allowedOriginsSet.has(origin)) {
                rejectUpgrade(wsSocket, 403, 'Forbidden', 'origin_not_allowed');
                return;
            }
        }

        if (inFlightSlots.size >= config.maxConnections) {
            rejectUpgrade(wsSocket, 503, 'Service Unavailable', 'max_connections_reached');
            return;
        }

        if (head && head.length > maxPendingClientBytes) {
            rejectUpgrade(wsSocket, 503, 'Service Unavailable', 'pending_client_buffer_limit');
            return;
        }

        let targetHost = config.targetHost;
        let targetPort = config.targetPort;
        let targetMeta = {};
        const resolvedTargetMode = typeof config.resolveTarget === 'function';
        if (resolvedTargetMode) {
            const rawUrl = req.url;
            if (
                typeof rawUrl !== 'string' ||
                !rawUrl.startsWith('/') ||
                rawUrl.startsWith('//') ||
                /[\s\u0000-\u001f\u007f]/.test(rawUrl)
            ) {
                rejectUpgrade(wsSocket, 400, 'Bad Request', 'invalid_request_url');
                return;
            }
            let queryParams;
            try {
                queryParams = new URL(rawUrl, 'http://gateway.invalid').searchParams;
            } catch {
                rejectUpgrade(wsSocket, 400, 'Bad Request', 'invalid_request_url');
                return;
            }

            const resolverSlot = {};
            let resolverCancelled = false;
            inFlightSlots.add(resolverSlot);
            pendingSockets.add(wsSocket);
            const cancelResolve = () => {
                resolverCancelled = true;
                inFlightSlots.delete(resolverSlot);
                pendingSockets.delete(wsSocket);
            };
            wsSocket.once('close', cancelResolve);
            if (wsSocket.destroyed || closing) cancelResolve();

            const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : null;
            let resolved;
            let resolverFailed = false;
            if (!resolverCancelled) {
                try {
                    resolved = await config.resolveTarget({
                        reqPath,
                        queryParams,
                        origin,
                        headers: req.headers,
                        remoteAddress: wsSocket.remoteAddress || null,
                    });
                } catch {
                    resolverFailed = true;
                }
            }
            wsSocket.removeListener('close', cancelResolve);
            pendingSockets.delete(wsSocket);
            inFlightSlots.delete(resolverSlot);
            if (resolverCancelled || wsSocket.destroyed || closing) return;
            if (resolverFailed) {
                rejectUpgrade(wsSocket, 500, 'Internal Server Error', 'target_resolver_error');
                return;
            }
            if (!resolved || resolved.ok !== true) {
                const statusCode = Number.isInteger(resolved?.statusCode) && resolved.statusCode >= 400 && resolved.statusCode <= 599
                    ? resolved.statusCode
                    : 403;
                const statusText = typeof resolved?.statusText === 'string' && /^[A-Za-z][A-Za-z -]{0,63}$/.test(resolved.statusText)
                    ? resolved.statusText
                    : 'Forbidden';
                rejectUpgrade(wsSocket, statusCode, statusText, safeResolverReason(resolved?.reason, 'ticket_rejected'));
                return;
            }
            if (
                typeof resolved.host !== 'string' ||
                !config.allowedTargetHosts.includes(resolved.host.toLowerCase()) ||
                !Number.isInteger(resolved.port) || resolved.port < 1 || resolved.port > 65535
            ) {
                rejectUpgrade(wsSocket, 502, 'Bad Gateway', 'disallowed_target');
                return;
            }
            targetHost = resolved.host;
            targetPort = resolved.port;
            targetMeta = safeResolvedMeta(resolved.meta);
        }

        const offerBinarySubprotocol = hasHeaderToken(
            req.headers['sec-websocket-protocol'],
            'binary',
            true
        );

        const connId = ++nextConnId;
        const startMs = Date.now();
        const remoteAddress = wsSocket.remoteAddress || null;
        pendingSockets.add(wsSocket);

        // Fixed-target mode preserves the configured destination. Resolver mode has
        // already checked the result against its explicit loopback host allowlist.
        const tcpSocket = net.createConnection({
            host: targetHost,
            port: targetPort,
        });
        pendingSockets.add(tcpSocket);
        if (typeof wsSocket.setNoDelay === 'function') wsSocket.setNoDelay(true);
        if (typeof tcpSocket.setNoDelay === 'function') tcpSocket.setNoDelay(true);

        const slot = {
            wsClosed: Boolean(wsSocket.destroyed),
            tcpClosed: Boolean(tcpSocket.destroyed),
        };
        inFlightSlots.add(slot);
        function releaseSlotIfDone() {
            if (slot.wsClosed && slot.tcpClosed) {
                inFlightSlots.delete(slot);
            }
        }
        if (slot.wsClosed && slot.tcpClosed) {
            releaseSlotIfDone();
        } else {
            wsSocket.once('close', () => {
                slot.wsClosed = true;
                releaseSlotIfDone();
            });
            tcpSocket.once('close', () => {
                slot.tcpClosed = true;
                releaseSlotIfDone();
            });
        }

        const pendingClientQueue = new ByteQueue();
        if (head && head.length > 0) {
            pendingClientQueue.push(head);
        }

        let connectSettled = false;
        let connectTimer = setTimeout(() => {
            if (connectSettled) return;
            connectSettled = true;
            clearPendingListeners();
            pendingClientQueue.clear();
            tcpSocket.destroy();
            pendingSockets.delete(tcpSocket);
            pendingSockets.delete(wsSocket);
            rejectUpgrade(wsSocket, 504, 'Gateway Timeout', 'upstream_connect_timeout');
        }, config.connectTimeoutMs);
        connectTimer.unref();

        function clearPendingListeners() {
            wsSocket.removeListener('data', onPendingWsData);
            wsSocket.removeListener('close', onPendingWsClose);
            wsSocket.removeListener('end', onPendingWsClose);
        }

        function abortPendingConnect(statusCode, statusText, reason, errorCode = null) {
            if (connectSettled) return;
            connectSettled = true;
            clearTimeout(connectTimer);
            connectTimer = null;
            clearPendingListeners();
            pendingClientQueue.clear();
            pendingSockets.delete(tcpSocket);
            pendingSockets.delete(wsSocket);
            if (!tcpSocket.destroyed) tcpSocket.destroy();
            if (statusCode !== null) {
                stats.rejectedUpgrades += 1;
                emitLog('warn', 'upgrade_rejected', {
                    connId,
                    statusCode,
                    reason,
                    errorCode,
                    remoteAddress,
                });
                sendHttpError(wsSocket, statusCode, statusText, {}, rejectedSockets);
            } else {
                emitLog('info', 'pending_connect_aborted', { connId, reason, remoteAddress });
                if (!wsSocket.destroyed) wsSocket.destroy();
            }
        }

        const onPendingWsClose = () => {
            abortPendingConnect(null, null, 'client_closed_before_upstream');
        };
        const onPendingWsData = (chunk) => {
            if (connectSettled || !chunk || chunk.length === 0) return;
            if (pendingClientQueue.length + chunk.length > maxPendingClientBytes) {
                abortPendingConnect(503, 'Service Unavailable', 'pending_client_buffer_limit');
                return;
            }
            pendingClientQueue.push(chunk);
        };
        wsSocket.on('data', onPendingWsData);
        wsSocket.once('close', onPendingWsClose);
        wsSocket.once('end', onPendingWsClose);

        tcpSocket.once('error', (err) => {
            if (!connectSettled) {
                abortPendingConnect(
                    502,
                    'Bad Gateway',
                    'upstream_connect_error',
                    err && err.code ? err.code : 'CONNECT_ERROR'
                );
            }
        });

        tcpSocket.once('connect', () => {
            if (connectSettled) return;
            connectSettled = true;
            clearTimeout(connectTimer);
            connectTimer = null;
            clearPendingListeners();
            pendingSockets.delete(tcpSocket);
            pendingSockets.delete(wsSocket);

            if (closing || wsSocket.destroyed || !wsSocket.writable) {
                pendingClientQueue.clear();
                tcpSocket.destroy();
                if (!wsSocket.destroyed) wsSocket.destroy();
                emitLog('info', 'pending_connect_aborted', {
                    connId,
                    reason: closing ? 'server_closing' : 'client_closed_before_upgrade',
                    remoteAddress,
                });
                return;
            }

            const acceptKey = crypto
                .createHash('sha1')
                .update(wsKey + WS_GUID)
                .digest('base64');

            const responseHeaders = [
                'HTTP/1.1 101 Switching Protocols',
                'Upgrade: websocket',
                'Connection: Upgrade',
                `Sec-WebSocket-Accept: ${acceptKey}`,
            ];
            if (offerBinarySubprotocol) {
                responseHeaders.push('Sec-WebSocket-Protocol: binary');
            }
            responseHeaders.push('', '');
            wsSocket.write(responseHeaders.join('\r\n'));

            stats.totalConnections += 1;
            emitLog('info', 'connection_opened', {
                connId,
                remoteAddress,
                path: config.wsPathPrefix || config.wsPath,
                subprotocol: offerBinarySubprotocol ? 'binary' : null,
                activeConnections: activeSessions.size + 1,
            });
            if (resolvedTargetMode) {
                emitLog('info', 'upgrade_accepted', {
                    connId,
                    remoteAddress,
                    meta: targetMeta,
                });
            }

            const initialBytes =
                pendingClientQueue.length > 0 ? pendingClientQueue.read(pendingClientQueue.length) : null;
            pendingClientQueue.clear();

            attachSession({
                connId,
                startMs,
                remoteAddress,
                wsSocket,
                tcpSocket,
                head: initialBytes,
                targetMeta,
                resolvedTargetMode,
                firstClientPacketFilter,
                clientPacketFilter,
            });
        });
    }

    server.on('upgrade', handleUpgrade);

    function attachSession({ connId, startMs, remoteAddress, wsSocket, tcpSocket, head, targetMeta = {}, resolvedTargetMode = false, firstClientPacketFilter = null, clientPacketFilter = null }) {
        let closed = false;
        let connBytesClientToTarget = 0;
        let connBytesTargetToClient = 0;
        let tcpBackpressured = false;
        let wsBackpressured = false;
        let clientEofPending = false;
        let closeGraceTimer = null;
        let tcpFinishDrainTimer = null;
        let tcpCloseGraceTimer = null;
        let clientToTcpDrainTimer = null;
        let tcpToClientDrainTimer = null;
        let eofDrainTimer = null;
        let outboundPendingPayloadBytes = 0;
        let outboundPendingFrames = 0;
        let outboundPendingWireBytes = 0;
        let outboundFlushEpoch = 0;
        let firstClientPacketValidated = firstClientPacketFilter === null;
        const firstClientPacketBuffer = firstClientPacketFilter ? Buffer.alloc(64) : null;
        let firstClientPacketLength = 0;
        const pktHeader = Buffer.alloc(3);
        let pktHeaderLen = 0;
        let pktRemainingBody = 0;
        let pktIndex = 0;

        // RFC 6455 parser state (fixed metadata scratch kept separate from payload budget)
        const queue = new ByteQueue();
        const metaScratch = Buffer.allocUnsafe(8);
        const maskKey = Buffer.allocUnsafe(4);
        let metaLen = 0;
        let state = STATE_HEADER_2;
        let fin = true;
        let opcode = 0;
        let payloadLength = 0;
        let inFragment = false;

        function emitBackpressure(direction, bpState) {
            if (!onBackpressureEvent) return;
            onBackpressureEvent({ direction, state: bpState, connId });
        }

        function setTcpBackpressured(next) {
            if (tcpBackpressured === next) return;
            tcpBackpressured = next;
            if (next) {
                if (!wsSocket.destroyed) wsSocket.pause();
                clientToTcpDrainTimer = setTimeout(() => {
                    closeSession({
                        wsCode: 1001,
                        wsReason: 'upstream drain timeout',
                        sendClose: true,
                        destroyWsImmediately: false,
                        reason: 'tcp_drain_timeout',
                    });
                }, config.idleTimeoutMs);
                clientToTcpDrainTimer.unref();
                emitBackpressure('client_to_tcp', 'paused');
            } else {
                if (clientToTcpDrainTimer) {
                    clearTimeout(clientToTcpDrainTimer);
                    clientToTcpDrainTimer = null;
                }
                emitBackpressure('client_to_tcp', 'resumed');
            }
        }

        function setWsBackpressured(next) {
            if (wsBackpressured === next) return;
            wsBackpressured = next;
            if (next) {
                if (!tcpSocket.destroyed) tcpSocket.pause();
                tcpToClientDrainTimer = setTimeout(() => {
                    closeSession({
                        wsCode: 1001,
                        wsReason: 'client drain timeout',
                        sendClose: true,
                        destroyWsImmediately: false,
                        reason: 'ws_drain_timeout',
                    });
                }, config.idleTimeoutMs);
                tcpToClientDrainTimer.unref();
                emitBackpressure('tcp_to_client', 'paused');
            } else {
                if (tcpToClientDrainTimer) {
                    clearTimeout(tcpToClientDrainTimer);
                    tcpToClientDrainTimer = null;
                }
                emitBackpressure('tcp_to_client', 'resumed');
            }
        }

        let idleTimer = null;
        function resetIdleTimer() {
            if (closed) return;
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
                closeSession({
                    wsCode: 1001,
                    wsReason: 'idle timeout',
                    sendClose: true,
                    destroyWsImmediately: false,
                    reason: 'idle_timeout',
                });
            }, config.idleTimeoutMs);
            idleTimer.unref();
        }

        function closeSession({
            wsCode = null,
            wsReason = '',
            sendClose = false,
            destroyWsImmediately = false,
            gracefulTcpEnd = false,
            reason = 'closed',
            errorCode = null,
        }) {
            if (closed) return;
            closed = true;

            if (idleTimer) {
                clearTimeout(idleTimer);
                idleTimer = null;
            }
            if (clientToTcpDrainTimer) {
                clearTimeout(clientToTcpDrainTimer);
                clientToTcpDrainTimer = null;
            }
            if (tcpToClientDrainTimer) {
                clearTimeout(tcpToClientDrainTimer);
                tcpToClientDrainTimer = null;
            }
            if (eofDrainTimer) {
                clearTimeout(eofDrainTimer);
                eofDrainTimer = null;
            }
            if (closeGraceTimer) {
                clearTimeout(closeGraceTimer);
                closeGraceTimer = null;
            }

            queue.clear();
            metaLen = 0;
            outboundPendingPayloadBytes = 0;
            outboundPendingFrames = 0;
            outboundPendingWireBytes = 0;
            outboundFlushEpoch += 1;
            activeSessions.delete(session);

            if (!tcpSocket.destroyed) {
                if (gracefulTcpEnd && tcpSocket.writable) {
                    let tcpClosed = false;
                    const startTcpPeerCloseGrace = () => {
                        if (tcpFinishDrainTimer) {
                            clearTimeout(tcpFinishDrainTimer);
                            tcpFinishDrainTimer = null;
                        }
                        if (tcpClosed || tcpSocket.destroyed || tcpCloseGraceTimer) return;
                        tcpCloseGraceTimer = setTimeout(() => {
                            if (!tcpSocket.destroyed) tcpSocket.destroy();
                        }, 500);
                        tcpCloseGraceTimer.unref();
                    };
                    tcpSocket.once('close', () => {
                        tcpClosed = true;
                        tcpSocket.removeListener('finish', startTcpPeerCloseGrace);
                        if (tcpFinishDrainTimer) {
                            clearTimeout(tcpFinishDrainTimer);
                            tcpFinishDrainTimer = null;
                        }
                        if (tcpCloseGraceTimer) {
                            clearTimeout(tcpCloseGraceTimer);
                            tcpCloseGraceTimer = null;
                        }
                    });
                    try {
                        tcpSocket.end();
                        if (!tcpClosed && !tcpSocket.destroyed) {
                            if (tcpSocket.writableFinished) {
                                startTcpPeerCloseGrace();
                            } else {
                                tcpSocket.once('finish', startTcpPeerCloseGrace);
                                tcpFinishDrainTimer = setTimeout(() => {
                                    if (!tcpSocket.destroyed) tcpSocket.destroy();
                                }, config.idleTimeoutMs);
                                tcpFinishDrainTimer.unref();
                            }
                        }
                    } catch {
                        if (!tcpSocket.destroyed) tcpSocket.destroy();
                    }
                } else {
                    tcpSocket.destroy();
                }
            }

            if (sendClose && !destroyWsImmediately && !wsSocket.destroyed && wsSocket.writable) {
                try {
                    const closeFrame = encodeCloseFrame(wsCode, wsReason);
                    wsSocket.end(closeFrame);
                    closeGraceTimer = setTimeout(() => {
                        if (!wsSocket.destroyed) wsSocket.destroy();
                    }, 500);
                    closeGraceTimer.unref();
                    wsSocket.once('close', () => {
                        if (closeGraceTimer) {
                            clearTimeout(closeGraceTimer);
                            closeGraceTimer = null;
                        }
                    });
                } catch {
                    if (!wsSocket.destroyed) wsSocket.destroy();
                }
            } else if (!wsSocket.destroyed) {
                wsSocket.destroy();
            }

            emitLog(errorCode ? 'warn' : 'info', 'connection_closed', {
                connId,
                remoteAddress,
                reason,
                wsCode,
                errorCode,
                bytesClientToTarget: connBytesClientToTarget,
                bytesTargetToClient: connBytesTargetToClient,
                durationMs: Date.now() - startMs,
                activeConnections: activeSessions.size,
            });
            if (resolvedTargetMode) {
                emitLog(errorCode ? 'warn' : 'info', 'session_closed', {
                    connId,
                    remoteAddress,
                    reason,
                    meta: targetMeta,
                });
            }
        }

        const session = {
            closeForShutdown() {
                closeSession({
                    wsCode: 1001,
                    wsReason: 'server shutting down',
                    sendClose: true,
                    destroyWsImmediately: false,
                    reason: 'server_shutdown',
                });
            },
        };
        activeSessions.add(session);

        function protocolError(wsCode, wsReason, reason) {
            closeSession({
                wsCode,
                wsReason,
                sendClose: true,
                destroyWsImmediately: false,
                reason,
            });
        }

        function reconcileOutboundPending() {
            if (wsSocket.writableLength === 0 && outboundPendingFrames > 0) {
                outboundPendingPayloadBytes = 0;
                outboundPendingFrames = 0;
                outboundPendingWireBytes = 0;
                outboundFlushEpoch += 1;
            }
        }

        function writeWsFrame(frame, payloadLen = 0) {
            if (closed || wsSocket.destroyed || !wsSocket.writable) return false;
            reconcileOutboundPending();
            const pendingWireBytes = Math.max(wsSocket.writableLength, outboundPendingWireBytes);
            if (
                outboundPendingPayloadBytes + payloadLen > config.maxBufferedBytes ||
                pendingWireBytes + frame.length > maxOutboundWireBytes
            ) {
                closeSession({
                    wsCode: 1013,
                    wsReason: 'slow consumer',
                    sendClose: true,
                    destroyWsImmediately: false,
                    reason: 'ws_backpressure_limit',
                });
                return false;
            }
            const epoch = outboundFlushEpoch;
            outboundPendingPayloadBytes += payloadLen;
            outboundPendingFrames += 1;
            outboundPendingWireBytes += frame.length;
            let settled = false;
            const onWriteDone = () => {
                if (closed || settled || epoch !== outboundFlushEpoch) return;
                settled = true;
                outboundPendingFrames = Math.max(0, outboundPendingFrames - 1);
                outboundPendingPayloadBytes = Math.max(0, outboundPendingPayloadBytes - payloadLen);
                outboundPendingWireBytes = Math.max(0, outboundPendingWireBytes - frame.length);
            };
            const ok = wsSocket.write(frame, onWriteDone);
            if (!ok) {
                setWsBackpressured(true);
            }
            return true;
        }

        function writeToTcp(payload) {
            if (payload.length === 0) return;
            if (closed || tcpSocket.destroyed || !tcpSocket.writable) return;
            if (!firstClientPacketValidated) {
                const available = firstClientPacketBuffer.length - firstClientPacketLength;
                const copyLength = Math.min(available, payload.length);
                if (copyLength > 0) {
                    payload.copy(firstClientPacketBuffer, firstClientPacketLength, 0, copyLength);
                    firstClientPacketLength += copyLength;
                }
                if (firstClientPacketLength < 3) return;
                let verdict;
                try {
                    verdict = firstClientPacketFilter(firstClientPacketBuffer.subarray(0, firstClientPacketLength), targetMeta);
                } catch {
                    verdict = null;
                }
                if (!verdict || verdict.ok !== true) {
                    closeSession({
                        wsCode: verdict?.wsCode ?? 1008,
                        wsReason: verdict?.reason ?? 'policy violation',
                        sendClose: true,
                        destroyWsImmediately: false,
                        reason: verdict?.reason ?? 'packet_policy_violation',
                    });
                    return;
                }
                firstClientPacketValidated = true;
                const buffered = firstClientPacketBuffer.subarray(0, firstClientPacketLength);
                const remainder = payload.subarray(copyLength);
                payload = remainder.length > 0 ? Buffer.concat([buffered, remainder]) : buffered;
            }
            if (queue.length + tcpSocket.writableLength + payload.length > config.maxBufferedBytes) {
                closeSession({
                    wsCode: 1013,
                    wsReason: 'upstream backpressure',
                    sendClose: true,
                    destroyWsImmediately: false,
                    reason: 'tcp_backpressure_limit',
                });
                return;
            }
            connBytesClientToTarget += payload.length;
            stats.bytesClientToTarget += payload.length;
            const ok = tcpSocket.write(payload);
            if (!ok) {
                setTcpBackpressured(true);
            }
        }

        function writeFilteredPackets(data) {
            let offset = 0;
            while (!closed && offset < data.length) {
                if (pktRemainingBody > 0) {
                    const take = Math.min(pktRemainingBody, data.length - offset);
                    writeToTcp(data.subarray(offset, offset + take));
                    offset += take;
                    pktRemainingBody -= take;
                    continue;
                }
                const copyLength = Math.min(3 - pktHeaderLen, data.length - offset);
                data.copy(pktHeader, pktHeaderLen, offset, offset + copyLength);
                pktHeaderLen += copyLength;
                offset += copyLength;
                if (pktHeaderLen < 3) break;

                const pktLen = pktHeader.readUInt16LE(0);
                if (pktLen < 3) {
                    closeSession({ wsCode: 1002, wsReason: 'malformed packet', sendClose: true, destroyWsImmediately: false, reason: 'malformed_openttd_packet' });
                    return;
                }
                let verdict;
                try { verdict = clientPacketFilter(Buffer.from(pktHeader), targetMeta, pktIndex); } catch { verdict = null; }
                if (!verdict || verdict.ok !== true) {
                    closeSession({
                        wsCode: verdict?.wsCode ?? 1008,
                        wsReason: verdict?.reason ?? 'policy violation',
                        sendClose: true,
                        destroyWsImmediately: false,
                        reason: verdict?.reason ?? 'packet_policy_violation',
                    });
                    return;
                }
                pktIndex += 1;
                writeToTcp(Buffer.from(pktHeader));
                pktRemainingBody = pktLen - 3;
                pktHeaderLen = 0;
            }
        }

        function dispatchFrame(frameOpcode, frameFin, payload) {
            if (frameOpcode === OP_CLOSE) {
                if (!firstClientPacketValidated) {
                    closeSession({
                        wsCode: 1008,
                        wsReason: 'policy violation',
                        sendClose: true,
                        destroyWsImmediately: false,
                        reason: 'packet_policy_violation',
                    });
                    return;
                }
                if (payload.length === 1) {
                    protocolError(1002, 'invalid close payload', 'invalid_close_length');
                    return;
                }
                let replyCode = 1000;
                if (payload.length >= 2) {
                    const code = payload.readUInt16BE(0);
                    if (!isValidWireCloseCode(code)) {
                        protocolError(1002, 'invalid close code', 'invalid_close_code');
                        return;
                    }
                    try {
                        utf8Decoder.decode(payload.subarray(2));
                    } catch {
                        protocolError(1007, 'invalid close reason utf-8', 'invalid_close_utf8');
                        return;
                    }
                    replyCode = code;
                }
                closeSession({
                    wsCode: replyCode,
                    wsReason: '',
                    sendClose: true,
                    destroyWsImmediately: false,
                    gracefulTcpEnd: true,
                    reason: 'client_close_frame',
                });
                return;
            }

            if (frameOpcode === OP_PING) {
                writeWsFrame(encodeWsFrame(OP_PONG, payload, true), payload.length);
                return;
            }

            if (frameOpcode === OP_PONG) {
                return;
            }

            if (frameOpcode === OP_BINARY) {
                if (inFragment) {
                    protocolError(1002, 'unexpected data frame during fragmentation', 'unexpected_data_frame');
                    return;
                }
                if (!frameFin) {
                    inFragment = true;
                }
                if (clientPacketFilter) writeFilteredPackets(payload);
                else writeToTcp(payload);
                return;
            }

            if (frameOpcode === OP_CONT) {
                if (!inFragment) {
                    protocolError(1002, 'unexpected continuation frame', 'unexpected_continuation');
                    return;
                }
                if (frameFin) {
                    inFragment = false;
                }
                if (clientPacketFilter) writeFilteredPackets(payload);
                else writeToTcp(payload);
                return;
            }

            protocolError(1002, 'unsupported opcode', 'unsupported_opcode');
        }

        function fillMeta(need) {
            if (metaLen < need && queue.length > 0) {
                const take = Math.min(need - metaLen, queue.length);
                queue.readInto(metaScratch, metaLen, take);
                metaLen += take;
            }
            return metaLen >= need;
        }

        function drainParser() {
            while (!closed && !tcpBackpressured) {
                if (state === STATE_HEADER_2) {
                    if (!fillMeta(2)) return;
                    const b0 = metaScratch[0];
                    const b1 = metaScratch[1];
                    metaLen = 0;
                    fin = (b0 & 0x80) !== 0;
                    const rsv = b0 & 0x70;
                    opcode = b0 & 0x0f;
                    const masked = (b1 & 0x80) !== 0;
                    const len7 = b1 & 0x7f;

                    if (rsv !== 0) {
                        protocolError(1002, 'RSV bits must be 0', 'nonzero_rsv_bits');
                        return;
                    }
                    if (!masked) {
                        protocolError(1002, 'client frames must be masked', 'unmasked_client_frame');
                        return;
                    }
                    if (opcode === OP_TEXT) {
                        protocolError(1003, 'text frames not supported', 'text_frame_rejected');
                        return;
                    }
                    const isControl = opcode >= 0x8;
                    const isValidOpcode =
                        opcode === OP_CONT ||
                        opcode === OP_BINARY ||
                        opcode === OP_CLOSE ||
                        opcode === OP_PING ||
                        opcode === OP_PONG;
                    if (!isValidOpcode) {
                        protocolError(1002, 'invalid opcode', 'invalid_opcode');
                        return;
                    }
                    if (isControl) {
                        if (!fin) {
                            protocolError(1002, 'control frames must not be fragmented', 'fragmented_control_frame');
                            return;
                        }
                        if (len7 > 125) {
                            protocolError(1002, 'control frame payload too large', 'oversized_control_frame');
                            return;
                        }
                    }

                    if (len7 <= 125) {
                        if (len7 > config.maxFrameBytes) {
                            protocolError(1009, 'frame too large', 'max_frame_bytes_exceeded');
                            return;
                        }
                        payloadLength = len7;
                        state = STATE_MASK;
                    } else if (len7 === 126) {
                        state = STATE_EXT_LEN_16;
                    } else {
                        state = STATE_EXT_LEN_64;
                    }
                } else if (state === STATE_EXT_LEN_16) {
                    if (!fillMeta(2)) return;
                    const len16 = metaScratch.readUInt16BE(0);
                    metaLen = 0;
                    if (len16 < 126) {
                        protocolError(1002, 'non-minimal payload length', 'non_minimal_length');
                        return;
                    }
                    if (len16 > config.maxFrameBytes) {
                        protocolError(1009, 'frame too large', 'max_frame_bytes_exceeded');
                        return;
                    }
                    payloadLength = len16;
                    state = STATE_MASK;
                } else if (state === STATE_EXT_LEN_64) {
                    if (!fillMeta(8)) return;
                    if ((metaScratch[0] & 0x80) !== 0) {
                        metaLen = 0;
                        protocolError(1002, 'invalid 64-bit payload length', 'invalid_length_64');
                        return;
                    }
                    const bigLen = metaScratch.readBigUInt64BE(0);
                    metaLen = 0;
                    if (bigLen < 65536n) {
                        protocolError(1002, 'non-minimal payload length', 'non_minimal_length');
                        return;
                    }
                    if (bigLen > BigInt(config.maxFrameBytes)) {
                        protocolError(1009, 'frame too large', 'max_frame_bytes_exceeded');
                        return;
                    }
                    payloadLength = Number(bigLen);
                    state = STATE_MASK;
                } else if (state === STATE_MASK) {
                    if (!fillMeta(4)) return;
                    metaScratch.copy(maskKey, 0, 0, 4);
                    metaLen = 0;
                    if (payloadLength === 0) {
                        const frameOpcode = opcode;
                        const frameFin = fin;
                        state = STATE_HEADER_2;
                        dispatchFrame(frameOpcode, frameFin, Buffer.alloc(0));
                    } else {
                        state = STATE_PAYLOAD;
                    }
                } else if (state === STATE_PAYLOAD) {
                    if (queue.length < payloadLength) return;
                    const payload = queue.readUnmasked(payloadLength, maskKey);
                    const frameOpcode = opcode;
                    const frameFin = fin;
                    payloadLength = 0;
                    state = STATE_HEADER_2;
                    dispatchFrame(frameOpcode, frameFin, payload);
                }
            }
        }

        function parserBytesNeeded() {
            if (state === STATE_HEADER_2) return 2;
            if (state === STATE_EXT_LEN_16) return 2;
            if (state === STATE_EXT_LEN_64) return 8;
            if (state === STATE_MASK) return 4;
            return payloadLength;
        }

        function checkClientToTcpBudget(addBytes) {
            if (queue.length + addBytes > config.maxBufferedBytes) {
                closeSession({
                    wsCode: 1013,
                    wsReason: 'client buffer limit exceeded',
                    sendClose: true,
                    destroyWsImmediately: false,
                    reason: 'client_buffer_limit',
                });
                return false;
            }
            if (queue.length + tcpSocket.writableLength + addBytes > config.maxBufferedBytes) {
                closeSession({
                    wsCode: 1013,
                    wsReason: 'upstream backpressure',
                    sendClose: true,
                    destroyWsImmediately: false,
                    reason: 'tcp_backpressure_limit',
                });
                return false;
            }
            return true;
        }

        function ingestClientBytes(chunk) {
            if (closed || !chunk || chunk.length === 0) return;
            let offset = 0;
            while (!closed && offset < chunk.length) {
                if (tcpBackpressured) {
                    const remaining = chunk.length - offset;
                    if (!checkClientToTcpBudget(remaining)) return;
                    queue.push(chunk.subarray(offset));
                    return;
                }
                if (state !== STATE_PAYLOAD) {
                    if (queue.length > 0) {
                        drainParser();
                        continue;
                    }
                    const needed = parserBytesNeeded() - metaLen;
                    if (needed <= 0) {
                        drainParser();
                        continue;
                    }
                    const take = Math.min(chunk.length - offset, needed);
                    chunk.copy(metaScratch, metaLen, offset, offset + take);
                    metaLen += take;
                    offset += take;
                    drainParser();
                    continue;
                }
                const needed = payloadLength - queue.length;
                if (needed <= 0) {
                    drainParser();
                    continue;
                }
                const take = Math.min(chunk.length - offset, needed);
                if (!checkClientToTcpBudget(take)) return;
                queue.push(chunk.subarray(offset, offset + take));
                offset += take;
                drainParser();
            }
        }

        wsSocket.on('data', (chunk) => {
            if (closed) return;
            resetIdleTimer();
            ingestClientBytes(chunk);
        });

        wsSocket.on('drain', () => {
            if (closed) return;
            setWsBackpressured(false);
            if (!tcpSocket.destroyed) tcpSocket.resume();
        });

        wsSocket.on('end', () => {
            if (closed) return;
            if (tcpBackpressured) {
                if (!clientEofPending) {
                    clientEofPending = true;
                    eofDrainTimer = setTimeout(() => {
                        closeSession({
                            sendClose: false,
                            destroyWsImmediately: false,
                            gracefulTcpEnd: false,
                            reason: 'client_eof_drain_timeout',
                        });
                    }, config.idleTimeoutMs);
                    eofDrainTimer.unref();
                }
                return;
            }
            closeSession({
                sendClose: false,
                destroyWsImmediately: false,
                gracefulTcpEnd: true,
                reason:
                    queue.length > 0 || metaLen > 0 || state !== STATE_HEADER_2
                        ? 'client_eof_incomplete_frame'
                        : 'client_eof',
            });
        });

        wsSocket.on('error', (err) => {
            closeSession({
                sendClose: false,
                destroyWsImmediately: true,
                reason: 'client_error',
                errorCode: err && err.code ? err.code : 'WS_ERROR',
            });
        });

        wsSocket.on('close', () => {
            if (clientEofPending) return;
            closeSession({
                sendClose: false,
                destroyWsImmediately: true,
                reason: 'client_closed',
            });
        });

        tcpSocket.on('data', (chunk) => {
            if (closed) return;
            resetIdleTimer();

            let totalFramedBytes = 0;
            for (let offset = 0; offset < chunk.length; offset += config.maxFrameBytes) {
                const sliceLen = Math.min(config.maxFrameBytes, chunk.length - offset);
                totalFramedBytes += frameHeaderSize(sliceLen) + sliceLen;
            }
            reconcileOutboundPending();
            const pendingWireBytes = Math.max(wsSocket.writableLength, outboundPendingWireBytes);
            if (
                outboundPendingPayloadBytes + chunk.length > config.maxBufferedBytes ||
                pendingWireBytes + totalFramedBytes > maxOutboundWireBytes
            ) {
                closeSession({
                    wsCode: 1013,
                    wsReason: 'slow consumer',
                    sendClose: true,
                    destroyWsImmediately: false,
                    reason: 'ws_backpressure_limit',
                });
                return;
            }

            connBytesTargetToClient += chunk.length;
            stats.bytesTargetToClient += chunk.length;

            for (let offset = 0; offset < chunk.length; offset += config.maxFrameBytes) {
                const slice = chunk.subarray(offset, offset + config.maxFrameBytes);
                if (!writeWsFrame(encodeWsFrame(OP_BINARY, slice, true), slice.length)) {
                    return;
                }
            }
        });

        tcpSocket.on('drain', () => {
            if (closed) return;
            setTcpBackpressured(false);
            drainParser();
            if (!closed && !tcpBackpressured) {
                if (clientEofPending) {
                    closeSession({
                        sendClose: false,
                        destroyWsImmediately: false,
                        gracefulTcpEnd: true,
                        reason:
                            queue.length > 0 || metaLen > 0 || state !== STATE_HEADER_2
                                ? 'client_eof_incomplete_frame'
                                : 'client_eof',
                    });
                } else if (!wsSocket.destroyed) {
                    wsSocket.resume();
                }
            }
        });

        tcpSocket.on('end', () => {
            closeSession({
                wsCode: 1001,
                wsReason: 'upstream closed',
                sendClose: true,
                destroyWsImmediately: false,
                reason: 'upstream_eof',
            });
        });

        tcpSocket.on('error', (err) => {
            closeSession({
                wsCode: 1011,
                wsReason: 'upstream error',
                sendClose: true,
                destroyWsImmediately: false,
                reason: 'upstream_error',
                errorCode: err && err.code ? err.code : 'TCP_ERROR',
            });
        });

        tcpSocket.on('close', () => {
            closeSession({
                wsCode: 1001,
                wsReason: 'upstream closed',
                sendClose: true,
                destroyWsImmediately: false,
                reason: 'upstream_closed',
            });
        });

        resetIdleTimer();
        if (head && head.length > 0) {
            ingestClientBytes(head);
        }
    }

    function listen() {
        return new Promise((resolve, reject) => {
            const onError = (err) => {
                server.removeListener('listening', onListening);
                reject(err);
            };
            const onListening = () => {
                server.removeListener('error', onError);
                const addr = server.address();
                const port = typeof addr === 'object' && addr ? addr.port : config.listenPort;
                const host = typeof addr === 'object' && addr ? addr.address : config.listenHost;
                listeningInfo = {
                    host,
                    port,
                    tls: config.tls,
                    wsPath: config.wsPath,
                    targetHost: config.targetHost,
                    targetPort: config.targetPort,
                };
                emitLog('info', 'gateway_listening', listeningInfo);
                resolve(listeningInfo);
            };
            server.once('error', onError);
            server.once('listening', onListening);
            server.listen(config.listenPort, config.listenHost);
        });
    }

    function close() {
        closing = true;
        for (const session of Array.from(activeSessions)) {
            session.closeForShutdown();
        }
        for (const sock of Array.from(preUpgradeSockets)) {
            clearPreUpgrade(sock);
            if (!sock.destroyed) sock.destroy();
        }
        preUpgradeSockets.clear();
        for (const timer of preUpgradeTimers.values()) {
            clearTimeout(timer);
        }
        preUpgradeTimers.clear();
        for (const sock of Array.from(pendingSockets)) {
            if (!sock.destroyed) sock.destroy();
        }
        pendingSockets.clear();
        for (const sock of Array.from(rejectedSockets)) {
            if (!sock.destroyed) sock.destroy();
        }
        rejectedSockets.clear();

        if (!server.listening) {
            return Promise.resolve();
        }
        return new Promise((resolve, reject) => {
            server.close((err) => {
                emitLog('info', 'gateway_closed', { stats: getStats() });
                if (err) reject(err);
                else resolve();
            });
            if (typeof server.closeAllConnections === 'function') {
                server.closeAllConnections();
            }
        });
    }

    function getStats() {
        return {
            activeConnections: activeSessions.size,
            inFlightConnections: inFlightSlots.size + preUpgradeSockets.size,
            ...stats,
        };
    }

    return {
        server,
        config,
        listen,
        close,
        getStats,
        handleUpgrade,
    };
}

function formatHelp() {
    return [
        'Usage: node tools/ws-gateway/server.mjs [options]',
        '',
        'Options:',
        `  --listen-host <host>         Listen address (default: ${DEFAULT_OPTIONS.listenHost})`,
        `  --listen-port <port>         Listen port (default: ${DEFAULT_OPTIONS.listenPort})`,
        `  --ws-path <path>             Exact WebSocket path (default: ${DEFAULT_OPTIONS.wsPath})`,
        `  --target-host <host>         Fixed TCP target host (default: ${DEFAULT_OPTIONS.targetHost})`,
        `  --target-port <port>         Fixed TCP target port (default: ${DEFAULT_OPTIONS.targetPort})`,
        '  --allowed-origins <list>     Comma-separated strict Origin allowlist (default: any)',
        `  --max-connections <n>        Max concurrent connections (default: ${DEFAULT_OPTIONS.maxConnections})`,
        `  --max-buffered-bytes <n>     Max buffered bytes per direction (default: ${DEFAULT_OPTIONS.maxBufferedBytes})`,
        `  --max-frame-bytes <n>        Max single frame payload bytes (default: ${DEFAULT_OPTIONS.maxFrameBytes})`,
        `  --idle-timeout-ms <ms>       Idle timeout in milliseconds (default: ${DEFAULT_OPTIONS.idleTimeoutMs})`,
        '  --tls-cert <file>            TLS certificate PEM file (enables WSS)',
        '  --tls-key <file>             TLS private key PEM file (enables WSS)',
        '  --help                       Show this help message',
    ].join('\n');
}

function parseCliArgs(argv) {
    const flagMap = {
        '--listen-host': 'listenHost',
        '--listen-port': 'listenPort',
        '--ws-path': 'wsPath',
        '--target-host': 'targetHost',
        '--target-port': 'targetPort',
        '--allowed-origins': 'allowedOrigins',
        '--max-connections': 'maxConnections',
        '--max-buffered-bytes': 'maxBufferedBytes',
        '--max-frame-bytes': 'maxFrameBytes',
        '--idle-timeout-ms': 'idleTimeoutMs',
        '--tls-cert': 'tlsCertPath',
        '--tls-key': 'tlsKeyPath',
    };

    const parsed = {};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') {
            return { help: true };
        }
        const eqIdx = arg.indexOf('=');
        let flag = arg;
        let value;
        if (eqIdx !== -1) {
            flag = arg.slice(0, eqIdx);
            value = arg.slice(eqIdx + 1);
        }
        if (!Object.prototype.hasOwnProperty.call(flagMap, flag)) {
            throw new Error(`Unknown flag: ${flag}`);
        }
        if (value === undefined) {
            if (i + 1 >= argv.length) {
                throw new Error(`Missing value for flag: ${flag}`);
            }
            value = argv[++i];
        }
        parsed[flagMap[flag]] = value;
    }
    return parsed;
}

async function runCli(argv) {
    const args = parseCliArgs(argv);
    if (args.help) {
        process.stdout.write(`${formatHelp()}\n`);
        return;
    }
    if ((args.tlsCertPath !== undefined) !== (args.tlsKeyPath !== undefined)) {
        throw new Error('Both --tls-cert and --tls-key must be provided together');
    }
    const options = { ...args };
    delete options.tlsCertPath;
    delete options.tlsKeyPath;
    if (args.tlsCertPath !== undefined) {
        options.tlsCert = fs.readFileSync(args.tlsCertPath);
        options.tlsKey = fs.readFileSync(args.tlsKeyPath);
    }

    const gateway = createGatewayServer(options);
    let shuttingDown = false;
    const shutdown = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        gateway.close().then(
            () => process.exit(0),
            (err) => {
                process.stderr.write(`${err.message}\n`);
                process.exit(1);
            }
        );
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    await gateway.listen();
}

const isMain =
    typeof process.argv[1] === 'string' &&
    pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
    runCli(process.argv.slice(2)).catch((err) => {
        process.stderr.write(`Error: ${err && err.message ? err.message : String(err)}\n`);
        process.exit(2);
    });
}
