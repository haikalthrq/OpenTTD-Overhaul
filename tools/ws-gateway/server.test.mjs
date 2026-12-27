import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Duplex } from 'node:stream';
import { describe, test } from 'node:test';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

import { ByteQueue, createGatewayServer } from './server.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const SERVER_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'server.mjs');

function withTimeout(promise, timeoutMs, label) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms: ${label}`)), timeoutMs);
        }),
    ]).finally(() => clearTimeout(timer));
}

function makeInMemoryDuplex({ highWaterMark = 16384, holdWrites = false, onWrite = null, onFinal = null } = {}) {
    const written = [];
    const heldCallbacks = [];
    let endCalled = false;
    const sock = new Duplex({
        highWaterMark,
        read() {},
        write(chunk, _enc, cb) {
            const copy = Buffer.from(chunk);
            written.push(copy);
            if (onWrite) onWrite(copy, sock);
            if (holdWrites) {
                heldCallbacks.push(cb);
            } else {
                cb();
            }
        },
        final(cb) {
            endCalled = true;
            if (onFinal) onFinal(sock);
            cb();
        },
    });
    sock.remoteAddress = '127.0.0.1';
    sock.setNoDelay = () => {};
    sock.writtenChunks = written;
    sock.heldCallbacks = heldCallbacks;
    sock.isEndCalled = () => endCalled;
    sock.releaseNextWrite = () => {
        const cb = heldCallbacks.shift();
        if (cb) cb();
    };
    sock.releaseAllWrites = () => {
        while (heldCallbacks.length > 0) {
            const cb = heldCallbacks.shift();
            cb();
        }
    };
    return sock;
}

function emitSyntheticUpgrade(gateway, wsSocket, { reqPath = '/ws/test', headers = {}, head = Buffer.alloc(0) } = {}) {
    const key = headers['sec-websocket-key'] || crypto.randomBytes(16).toString('base64');
    gateway.server.emit(
        'upgrade',
        {
            method: 'GET',
            url: reqPath,
            headers: {
                connection: 'Upgrade',
                upgrade: 'websocket',
                'sec-websocket-version': '13',
                'sec-websocket-key': key,
                'sec-websocket-protocol': 'binary',
                ...headers,
            },
        },
        wsSocket,
        head
    );
    return key;
}

function waitForCondition(predicate, timeoutMs = 2000, label = 'condition') {
    return new Promise((resolve, reject) => {
        const deadline = Date.now() + timeoutMs;
        const tick = () => {
            if (predicate()) return resolve();
            if (Date.now() > deadline) return reject(new Error(`Timed out waiting for ${label}`));
            setTimeout(tick, 5);
        };
        tick();
    });
}

async function withInterceptedCreateConnection(targetPort, factory, fn) {
    const prev = net.createConnection;
    net.createConnection = (...args) => {
        const opts = args[0];
        if (opts && typeof opts === 'object' && opts.port === targetPort && opts.host === '127.0.0.1') {
            return factory(opts);
        }
        return prev.apply(net, args);
    };
    try {
        return await fn();
    } finally {
        net.createConnection = prev;
    }
}

function parseServerFrames(buf) {
    const frames = [];
    let offset = 0;
    while (offset + 2 <= buf.length) {
        const b0 = buf[offset];
        const b1 = buf[offset + 1];
        const opcode = b0 & 0x0f;
        let len = b1 & 0x7f;
        let hdr = 2;
        if (len === 126) {
            if (offset + 4 > buf.length) break;
            len = buf.readUInt16BE(offset + 2);
            hdr = 4;
        } else if (len === 127) {
            if (offset + 10 > buf.length) break;
            len = Number(buf.readBigUInt64BE(offset + 2));
            hdr = 10;
        }
        if (offset + hdr + len > buf.length) break;
        const payload = buf.subarray(offset + hdr, offset + hdr + len);
        const frame = { opcode, payload };
        if (opcode === 0x8 && payload.length >= 2) {
            frame.closeCode = payload.readUInt16BE(0);
        }
        frames.push(frame);
        offset += hdr + len;
    }
    return { frames, rest: buf.subarray(offset) };
}

function stripHttpResponseHeaders(chunks) {
    const raw = Buffer.concat(chunks);
    const sep = raw.indexOf('\r\n\r\n');
    if (sep === -1) return { header: '', body: Buffer.alloc(0) };
    return { header: raw.subarray(0, sep).toString('latin1'), body: raw.subarray(sep + 4) };
}

function makeSelfSignedCert(t) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ottd-ws-tls-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const keyPath = path.join(tmpDir, 'key.pem');
    const certPath = path.join(tmpDir, 'cert.pem');
    execFileSync(
        'openssl',
        [
            'req',
            '-x509',
            '-newkey',
            'rsa:2048',
            '-nodes',
            '-keyout',
            keyPath,
            '-out',
            certPath,
            '-days',
            '1',
            '-subj',
            '/CN=127.0.0.1',
        ],
        { stdio: 'ignore' }
    );
    return {
        tlsCert: fs.readFileSync(certPath),
        tlsKey: fs.readFileSync(keyPath),
    };
}

function makeMaskedFrame(opcode, payload = Buffer.alloc(0), { fin = true, rsv = 0, masked = true, maskKey = null } = {}) {
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const len = body.length;
    let hdrLen = 2;
    if (len > 65535) hdrLen += 8;
    else if (len > 125) hdrLen += 2;
    if (masked) hdrLen += 4;

    const frame = Buffer.allocUnsafe(hdrLen + len);
    frame[0] = (fin ? 0x80 : 0x00) | (rsv & 0x70) | (opcode & 0x0f);
    let offset = 2;
    if (len <= 125) {
        frame[1] = (masked ? 0x80 : 0x00) | len;
    } else if (len <= 65535) {
        frame[1] = (masked ? 0x80 : 0x00) | 126;
        frame.writeUInt16BE(len, 2);
        offset = 4;
    } else {
        frame[1] = (masked ? 0x80 : 0x00) | 127;
        frame.writeBigUInt64BE(BigInt(len), 2);
        offset = 10;
    }

    if (masked) {
        const key = maskKey || crypto.randomBytes(4);
        key.copy(frame, offset);
        offset += 4;
        for (let i = 0; i < len; i++) {
            frame[offset + i] = body[i] ^ key[i & 3];
        }
    } else if (len > 0) {
        body.copy(frame, offset);
    }
    return frame;
}

class RawWsClient {
    constructor(socket, initialBytes = Buffer.alloc(0)) {
        this.socket = socket;
        this.buffer = initialBytes;
        this.closed = false;
        this.waiters = [];

        socket.on('data', (chunk) => {
            this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
            this.#flush();
        });
        socket.on('end', () => {
            this.closed = true;
            this.#flush();
        });
        socket.on('close', () => {
            this.closed = true;
            this.#flush();
        });
        socket.on('error', () => {
            this.closed = true;
            this.#flush();
        });
    }

    #tryParseOne() {
        if (this.buffer.length < 2) return null;
        const b0 = this.buffer[0];
        const b1 = this.buffer[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let offset = 2;

        if (len === 126) {
            if (this.buffer.length < 4) return null;
            len = this.buffer.readUInt16BE(2);
            offset = 4;
        } else if (len === 127) {
            if (this.buffer.length < 10) return null;
            len = Number(this.buffer.readBigUInt64BE(2));
            offset = 10;
        }

        let maskKey = null;
        if (masked) {
            if (this.buffer.length < offset + 4) return null;
            maskKey = this.buffer.subarray(offset, offset + 4);
            offset += 4;
        }

        if (this.buffer.length < offset + len) return null;
        const payload = Buffer.from(this.buffer.subarray(offset, offset + len));
        if (maskKey) {
            for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
        }
        this.buffer = this.buffer.subarray(offset + len);

        const frame = { fin, opcode, masked, payload };
        if (opcode === 0x8 && payload.length >= 2) {
            frame.closeCode = payload.readUInt16BE(0);
            frame.closeReason = payload.subarray(2).toString('utf8');
        }
        return frame;
    }

    #flush() {
        while (this.waiters.length > 0) {
            const frame = this.#tryParseOne();
            if (frame) {
                const waiter = this.waiters.shift();
                clearTimeout(waiter.timer);
                waiter.resolve(frame);
                continue;
            }
            if (this.closed) {
                const waiter = this.waiters.shift();
                clearTimeout(waiter.timer);
                waiter.reject(new Error('WebSocket closed before expected frame'));
                continue;
            }
            break;
        }
    }

    nextFrame(timeoutMs = 3000) {
        const frame = this.#tryParseOne();
        if (frame) return Promise.resolve(frame);
        if (this.closed) return Promise.reject(new Error('WebSocket already closed'));
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                const idx = this.waiters.indexOf(waiter);
                if (idx !== -1) this.waiters.splice(idx, 1);
                reject(new Error('Timed out waiting for WebSocket frame'));
            }, timeoutMs);
            const waiter = { resolve, reject, timer };
            this.waiters.push(waiter);
        });
    }

    async readBinaryBytes(totalBytes, timeoutMs = 5000) {
        const chunks = [];
        let received = 0;
        while (received < totalBytes) {
            const frame = await this.nextFrame(timeoutMs);
            assert.equal(frame.opcode, 0x2, `Expected binary frame, got opcode 0x${frame.opcode.toString(16)}`);
            assert.equal(frame.masked, false, 'Server frames must not be masked');
            chunks.push(frame.payload);
            received += frame.payload.length;
        }
        return Buffer.concat(chunks);
    }

    sendFrame(opcode, payload, opts) {
        this.socket.write(makeMaskedFrame(opcode, payload, opts));
    }

    waitClose(timeoutMs = 3000) {
        if (this.closed) return Promise.resolve();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Timed out waiting for socket close')), timeoutMs);
            this.socket.once('close', () => {
                clearTimeout(timer);
                resolve();
            });
        });
    }

    destroy() {
        this.socket.destroy();
    }
}

async function rawHttpUpgrade({
    host = '127.0.0.1',
    port,
    method = 'GET',
    path: reqPath = '/ws/test',
    headers = {},
    useTls = false,
    initialPayload = null,
    omitHeaders = [],
    allowHalfOpen = false,
    halfCloseAfterSend = false,
}) {
    const key = crypto.randomBytes(16).toString('base64');
    const finalHeaders = {
        Host: `${host}:${port}`,
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        ...headers,
    };
    for (const name of omitHeaders) {
        delete finalHeaders[name];
    }

    const socket = await new Promise((resolve, reject) => {
        const sock = useTls
            ? tls.connect({ host, port, rejectUnauthorized: false, allowHalfOpen }, () => resolve(sock))
            : net.createConnection({ host, port, allowHalfOpen }, () => resolve(sock));
        sock.once('error', reject);
    });
    if (typeof socket.setNoDelay === 'function') {
        socket.setNoDelay(true);
    }

    const lines = [`${method} ${reqPath} HTTP/1.1`];
    for (const [k, v] of Object.entries(finalHeaders)) {
        if (v !== undefined) lines.push(`${k}: ${v}`);
    }
    lines.push('', '');
    const reqBuf = Buffer.from(lines.join('\r\n'), 'latin1');
    const wirePayload = initialPayload ? Buffer.concat([reqBuf, initialPayload]) : reqBuf;
    if (halfCloseAfterSend) {
        socket.end(wirePayload);
    } else {
        socket.write(wirePayload);
    }

    const { statusLine, statusCode, respHeaders, leftover } = await new Promise((resolve, reject) => {
        let buf = Buffer.alloc(0);
        const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error('Timed out waiting for HTTP response'));
        }, 3000);
        const onData = (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            const idx = buf.indexOf('\r\n\r\n');
            if (idx === -1) return;
            clearTimeout(timer);
            socket.removeListener('data', onData);
            socket.removeListener('error', onErr);
            const headerText = buf.subarray(0, idx).toString('latin1');
            const parts = headerText.split('\r\n');
            const statusLine = parts[0];
            const statusCode = Number(statusLine.split(' ')[1]);
            const respHeaders = {};
            for (let i = 1; i < parts.length; i++) {
                const colon = parts[i].indexOf(':');
                if (colon !== -1) {
                    const name = parts[i].slice(0, colon).trim().toLowerCase();
                    respHeaders[name] = parts[i].slice(colon + 1).trim();
                }
            }
            resolve({
                statusLine,
                statusCode,
                respHeaders,
                leftover: buf.subarray(idx + 4),
            });
        };
        const onErr = (err) => {
            clearTimeout(timer);
            reject(err);
        };
        socket.on('data', onData);
        socket.once('error', onErr);
    });

    const expectedAccept = crypto
        .createHash('sha1')
        .update((finalHeaders['Sec-WebSocket-Key'] || '') + WS_GUID)
        .digest('base64');

    return {
        statusLine,
        statusCode,
        headers: respHeaders,
        wsKey: finalHeaders['Sec-WebSocket-Key'],
        expectedAccept,
        socket,
        leftover,
        client: statusCode === 101 ? new RawWsClient(socket, leftover) : null,
    };
}

function createEchoTcpServer() {
    const sockets = new Set();
    const server = net.createServer((sock) => {
        sockets.add(sock);
        sock.on('close', () => sockets.delete(sock));
        sock.on('error', () => {});
        sock.pipe(sock);
    });
    return {
        server,
        sockets,
        async listen() {
            await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
            return server.address().port;
        },
        async close() {
            for (const s of sockets) s.destroy();
            await new Promise((resolve) => server.close(resolve));
        },
    };
}

async function setupEchoFixture(t, gatewayOptions = {}) {
    const echo = createEchoTcpServer();
    const targetPort = await echo.listen();
    const logs = [];
    const gateway = createGatewayServer({
        listenHost: '127.0.0.1',
        listenPort: 0,
        wsPath: '/ws/test',
        targetHost: '127.0.0.1',
        targetPort,
        log: (entry) => logs.push(entry),
        ...gatewayOptions,
    });
    const info = await gateway.listen();
    t.after(async () => {
        await gateway.close();
        await echo.close();
    });
    return { echo, gateway, port: info.port, targetPort, logs };
}

function getUnusedPort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close((err) => (err ? reject(err) : resolve(port)));
        });
    });
}

describe('ws-gateway handshake and upgrade validation', () => {
    test('negotiates Sec-WebSocket-Protocol: binary and omits it when not requested', async (t) => {
        const { port, logs } = await setupEchoFixture(t);

        const r1 = await rawHttpUpgrade({
            port,
            headers: { 'Sec-WebSocket-Protocol': 'binary' },
        });
        assert.equal(r1.statusCode, 101);
        assert.equal(r1.headers['sec-websocket-accept'], r1.expectedAccept);
        assert.equal(r1.headers['sec-websocket-protocol'], 'binary');
        r1.client.sendFrame(0x2, Buffer.from('SECRET_RAW_PAYLOAD'));
        const echoed = await r1.client.readBinaryBytes(18);
        assert.equal(echoed.toString('utf8'), 'SECRET_RAW_PAYLOAD');
        r1.client.destroy();

        const r2 = await rawHttpUpgrade({
            port,
            headers: { 'Sec-WebSocket-Protocol': 'chat, binary' },
        });
        assert.equal(r2.statusCode, 101);
        assert.equal(r2.headers['sec-websocket-protocol'], 'binary');
        r2.client.destroy();

        const r3 = await rawHttpUpgrade({ port });
        assert.equal(r3.statusCode, 101);
        assert.equal(r3.headers['sec-websocket-protocol'], undefined);
        r3.client.destroy();

        const serializedLogs = JSON.stringify(logs);
        assert.equal(serializedLogs.includes('SECRET_RAW_PAYLOAD'), false);
        assert.equal(serializedLogs.toLowerCase().includes('sec-websocket-key'), false);
        for (const res of [r1, r2, r3]) {
            assert.ok(res.wsKey);
            assert.equal(serializedLogs.includes(res.wsKey), false, 'Actual Sec-WebSocket-Key must not appear in logs');
        }
    });

    test('rejects bad method, path, headers, version, key, and origin', async (t) => {
        const { port } = await setupEchoFixture(t, {
            allowedOrigins: ['https://play.example.com'],
        });

        const badMethod = await rawHttpUpgrade({
            port,
            method: 'POST',
            headers: { Origin: 'https://play.example.com' },
        });
        assert.equal(badMethod.statusCode, 405);
        badMethod.socket.destroy();

        for (const badPath of ['/ws/other', '/ws/test/extra', '/ws/test2']) {
            const res = await rawHttpUpgrade({
                port,
                path: badPath,
                headers: { Origin: 'https://play.example.com' },
            });
            assert.equal(res.statusCode, 404, `Expected 404 for ${badPath}`);
            res.socket.destroy();
        }

        const badUpgrade = await rawHttpUpgrade({
            port,
            headers: { Upgrade: 'h2c', Origin: 'https://play.example.com' },
        });
        assert.equal(badUpgrade.statusCode, 400);
        badUpgrade.socket.destroy();

        const badVersion = await rawHttpUpgrade({
            port,
            headers: { 'Sec-WebSocket-Version': '12', Origin: 'https://play.example.com' },
        });
        assert.equal(badVersion.statusCode, 426);
        assert.equal(badVersion.headers['sec-websocket-version'], '13');
        badVersion.socket.destroy();

        const badKey = await rawHttpUpgrade({
            port,
            headers: { 'Sec-WebSocket-Key': 'not-valid', Origin: 'https://play.example.com' },
        });
        assert.equal(badKey.statusCode, 400);
        badKey.socket.destroy();

        const missingOrigin = await rawHttpUpgrade({ port });
        assert.equal(missingOrigin.statusCode, 403);
        missingOrigin.socket.destroy();

        const badOrigin = await rawHttpUpgrade({
            port,
            headers: { Origin: 'https://evil.example.com' },
        });
        assert.equal(badOrigin.statusCode, 403);
        badOrigin.socket.destroy();

        const goodOrigin = await rawHttpUpgrade({
            port,
            headers: {
                Origin: 'https://play.example.com',
                'Sec-WebSocket-Protocol': 'binary',
            },
        });
        assert.equal(goodOrigin.statusCode, 101);
        goodOrigin.client.destroy();

        // Plain HTTP GET on wsPath without Upgrade returns 426.
        const plainHttp = await rawHttpUpgrade({
            port,
            omitHeaders: ['Upgrade', 'Connection', 'Sec-WebSocket-Key', 'Sec-WebSocket-Version'],
        });
        assert.equal(plainHttp.statusCode, 426);
        plainHttp.socket.destroy();
    });

    test('destroys half-open rejected upgrade sockets promptly and unblocks server.close() (H1)', async (t) => {
        const echo = createEchoTcpServer();
        const targetPort = await echo.listen();
        const gateway = createGatewayServer({
            listenPort: 0,
            targetPort,
            log: null,
        });
        const { port } = await gateway.listen();
        t.after(async () => {
            await gateway.close();
            await echo.close();
        });

        const waitSocketEnd = (sock, timeoutMs = 2000) =>
            new Promise((resolve, reject) => {
                if (sock.destroyed || sock.readableEnded) return resolve();
                sock.resume();
                const timer = setTimeout(() => reject(new Error('Server did not close rejected socket')), timeoutMs);
                const done = () => {
                    clearTimeout(timer);
                    resolve();
                };
                sock.once('end', done);
                sock.once('close', done);
            });

        const waitSocketClosed = (sock, timeoutMs = 2000) =>
            new Promise((resolve, reject) => {
                if (sock.destroyed) return resolve();
                sock.resume();
                const timer = setTimeout(() => reject(new Error('Rejected socket remained open')), timeoutMs);
                sock.once('close', () => {
                    clearTimeout(timer);
                    resolve();
                });
            });

        const getServerConnections = () =>
            new Promise((resolve, reject) => {
                gateway.server.getConnections((err, count) => (err ? reject(err) : resolve(count)));
            });

        const waitServerConnectionsZero = async (timeoutMs = 2000) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                if ((await getServerConnections()) === 0) return;
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            assert.equal(await getServerConnections(), 0, 'Expected server connection count to reach 0');
        };

        // Case 1: allowHalfOpen client keeps write side open after 404 rejection.
        const r1 = await rawHttpUpgrade({
            port,
            path: '/ws/bad-path',
            allowHalfOpen: true,
        });
        assert.equal(r1.statusCode, 404);
        await waitSocketEnd(r1.socket);
        await waitServerConnectionsZero();
        r1.socket.destroy();

        // Case 2: allowHalfOpen client half-closes after sending bad-path request.
        const r2 = await rawHttpUpgrade({
            port,
            path: '/ws/bad-path-2',
            allowHalfOpen: true,
            halfCloseAfterSend: true,
        });
        assert.equal(r2.statusCode, 404);
        await waitSocketClosed(r2.socket);
        await waitServerConnectionsZero();

        // Case 3: burst of half-open rejected upgrades does not block gateway.close().
        const pending = [];
        const sockets = [];
        for (let i = 0; i < 4; i++) {
            const res = await rawHttpUpgrade({
                port,
                path: `/ws/rejected-${i}`,
                allowHalfOpen: true,
            });
            assert.equal(res.statusCode, 404);
            sockets.push(res.socket);
            pending.push(waitSocketEnd(res.socket));
        }
        await Promise.race([
            gateway.close(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('gateway.close() hung')), 2000)),
        ]);
        await Promise.all(pending);
        for (const s of sockets) s.destroy();
    });

    test('anti-SSRF: ignores query params and host/target headers', async (t) => {
        const { port } = await setupEchoFixture(t);
        const decoyPort = await getUnusedPort();
        const res = await rawHttpUpgrade({
            port,
            path: `/ws/test?target=127.0.0.1:${decoyPort}&host=evil.invalid`,
            headers: {
                'X-Target-Host': 'evil.invalid',
                'X-Target-Port': String(decoyPort),
                'Sec-WebSocket-Protocol': 'binary',
            },
        });
        assert.equal(res.statusCode, 101);
        const payload = Buffer.from([1, 2, 3, 4, 5]);
        res.client.sendFrame(0x2, payload);
        const echoed = await res.client.readBinaryBytes(payload.length);
        assert.deepEqual(echoed, payload);
        res.client.destroy();
    });
});

describe('ws-gateway RFC 6455 binary framing', () => {
    test('round-trips small, medium (>125B), large (>65535B), and empty binary frames', async (t) => {
        const { port } = await setupEchoFixture(t);
        const res = await rawHttpUpgrade({
            port,
            headers: { 'Sec-WebSocket-Protocol': 'binary' },
        });
        assert.equal(res.statusCode, 101);

        const sizes = [0, 1, 125, 126, 4096, 65535, 65536, 131072];
        for (const size of sizes) {
            const data = crypto.randomBytes(size);
            res.client.sendFrame(0x2, data);
            if (size > 0) {
                const echoed = await res.client.readBinaryBytes(size);
                assert.deepEqual(echoed, data, `Mismatch for payload size ${size}`);
            }
        }
        res.client.destroy();
    });

    test('parses byte-by-byte split frames, coalesced multi-frames, and head bytes', async (t) => {
        const { port } = await setupEchoFixture(t);
        const initialMsg = Buffer.from('from-head-buffer');
        const res = await rawHttpUpgrade({
            port,
            headers: { 'Sec-WebSocket-Protocol': 'binary' },
            initialPayload: makeMaskedFrame(0x2, initialMsg),
        });
        assert.equal(res.statusCode, 101);
        assert.deepEqual(await res.client.readBinaryBytes(initialMsg.length), initialMsg);

        // Byte-by-byte split medium (300B -> 16-bit extended length) frame with TCP_NODELAY and paced writes.
        res.socket.setNoDelay(true);
        const splitPayload = crypto.randomBytes(300);
        const splitFrame = makeMaskedFrame(0x2, splitPayload);
        for (let i = 0; i < splitFrame.length; i++) {
            res.socket.write(splitFrame.subarray(i, i + 1));
            await new Promise((resolve) => setTimeout(resolve, 1));
        }
        assert.deepEqual(await res.client.readBinaryBytes(splitPayload.length), splitPayload);

        // Coalesced frames: multiple binary frames + ping + final binary frame in one write.
        const p1 = Buffer.from('alpha-');
        const p2 = Buffer.from('beta-');
        const pingData = Buffer.from('hi-ping');
        const p3 = Buffer.from('gamma');
        const combined = Buffer.concat([
            makeMaskedFrame(0x2, p1),
            makeMaskedFrame(0x2, p2),
            makeMaskedFrame(0x9, pingData),
            makeMaskedFrame(0x2, p3),
        ]);
        res.socket.write(combined);

        let received = Buffer.alloc(0);
        let sawPong = false;
        while (received.length < p1.length + p2.length + p3.length || !sawPong) {
            const frame = await res.client.nextFrame();
            if (frame.opcode === 0x2) {
                received = Buffer.concat([received, frame.payload]);
            } else if (frame.opcode === 0xa) {
                assert.deepEqual(frame.payload, pingData);
                sawPong = true;
            } else {
                assert.fail(`Unexpected opcode 0x${frame.opcode.toString(16)}`);
            }
        }
        assert.equal(received.toString('utf8'), 'alpha-beta-gamma');
        res.client.destroy();
    });

    test('handles fragmented binary messages with interleaved ping', async (t) => {
        const { port } = await setupEchoFixture(t);
        const res = await rawHttpUpgrade({
            port,
            headers: { 'Sec-WebSocket-Protocol': 'binary' },
        });
        assert.equal(res.statusCode, 101);

        const part1 = Buffer.from('part-one-');
        const part2 = Buffer.from('part-two-');
        const part3 = Buffer.from('part-three');
        const pingBody = Buffer.from('mid');

        res.client.sendFrame(0x2, part1, { fin: false });
        res.client.sendFrame(0x9, pingBody, { fin: true });
        res.client.sendFrame(0x0, part2, { fin: false });
        res.client.sendFrame(0x0, part3, { fin: true });

        let received = Buffer.alloc(0);
        let gotPong = false;
        const expected = Buffer.concat([part1, part2, part3]);
        while (received.length < expected.length || !gotPong) {
            const frame = await res.client.nextFrame();
            if (frame.opcode === 0xa) {
                assert.deepEqual(frame.payload, pingBody);
                gotPong = true;
            } else if (frame.opcode === 0x2) {
                received = Buffer.concat([received, frame.payload]);
            } else {
                assert.fail(`Unexpected opcode 0x${frame.opcode.toString(16)}`);
            }
        }
        assert.deepEqual(received, expected);
        res.client.destroy();
    });

    test('rejects unmasked frames, text frames, RSV bits, bad opcodes, and bad fragmentation', async (t) => {
        const { port } = await setupEchoFixture(t, { maxFrameBytes: 1024 });

        const cases = [
            { name: 'unmasked binary', frame: makeMaskedFrame(0x2, Buffer.from('bad'), { masked: false }), code: 1002 },
            { name: 'text frame', frame: makeMaskedFrame(0x1, Buffer.from('hello')), code: 1003 },
            { name: 'nonzero RSV1', frame: makeMaskedFrame(0x2, Buffer.from('x'), { rsv: 0x40 }), code: 1002 },
            { name: 'invalid opcode 0x3', frame: makeMaskedFrame(0x3, Buffer.from('x')), code: 1002 },
            { name: 'fragmented ping', frame: makeMaskedFrame(0x9, Buffer.from('p'), { fin: false }), code: 1002 },
            { name: 'unexpected continuation', frame: makeMaskedFrame(0x0, Buffer.from('c'), { fin: true }), code: 1002 },
            { name: 'oversized frame', frame: makeMaskedFrame(0x2, Buffer.alloc(1025)), code: 1009 },
            { name: '1-byte close payload', frame: makeMaskedFrame(0x8, Buffer.from([0x03])), code: 1002 },
            {
                name: 'invalid wire close code 1005',
                frame: makeMaskedFrame(0x8, Buffer.from([0x03, 0xed])),
                code: 1002,
            },
            {
                name: 'non-minimal 16-bit length (125 encoded with len7=126)',
                frame: (() => {
                    const f = Buffer.alloc(2 + 2 + 4 + 125);
                    f[0] = 0x82;
                    f[1] = 0x80 | 126;
                    f.writeUInt16BE(125, 2);
                    return f;
                })(),
                code: 1002,
            },
            {
                name: 'non-minimal 64-bit length (65535 encoded with len7=127)',
                frame: (() => {
                    const f = Buffer.alloc(2 + 8 + 4);
                    f[0] = 0x82;
                    f[1] = 0x80 | 127;
                    f.writeBigUInt64BE(65535n, 2);
                    return f;
                })(),
                code: 1002,
            },
            {
                name: '64-bit length with MSB set',
                frame: (() => {
                    const f = Buffer.alloc(2 + 8 + 4);
                    f[0] = 0x82;
                    f[1] = 0x80 | 127;
                    f.writeBigUInt64BE(0x8000000000000000n, 2);
                    return f;
                })(),
                code: 1002,
            },
        ];

        for (const tc of cases) {
            const res = await rawHttpUpgrade({
                port,
                headers: { 'Sec-WebSocket-Protocol': 'binary' },
            });
            assert.equal(res.statusCode, 101, tc.name);
            res.socket.write(tc.frame);
            const closeFrame = await res.client.nextFrame();
            assert.equal(closeFrame.opcode, 0x8, `Expected close frame for ${tc.name}`);
            assert.equal(closeFrame.closeCode, tc.code, `Expected close code ${tc.code} for ${tc.name}`);
            await res.client.waitClose();
        }
    });

    test('accepts RFC 6455 close codes 1012, 1013, and 1014 (L8)', async (t) => {
        const { port } = await setupEchoFixture(t);
        for (const code of [1012, 1013, 1014]) {
            const res = await rawHttpUpgrade({ port });
            assert.equal(res.statusCode, 101);
            const payload = Buffer.alloc(2);
            payload.writeUInt16BE(code, 0);
            res.client.sendFrame(0x8, payload);
            const ack = await res.client.nextFrame();
            assert.equal(ack.opcode, 0x8);
            assert.equal(ack.closeCode, code);
            await res.client.waitClose();
        }
    });

    test('responds to empty and 125-byte ping and ignores pong', async (t) => {
        const { port } = await setupEchoFixture(t);
        const res = await rawHttpUpgrade({ port });
        assert.equal(res.statusCode, 101);

        res.client.sendFrame(0xa, Buffer.from('unsolicited'));
        res.client.sendFrame(0x9, Buffer.alloc(0));
        const pong1 = await res.client.nextFrame();
        assert.equal(pong1.opcode, 0xa);
        assert.equal(pong1.payload.length, 0);

        const maxPing = crypto.randomBytes(125);
        res.client.sendFrame(0x9, maxPing);
        const pong2 = await res.client.nextFrame();
        assert.equal(pong2.opcode, 0xa);
        assert.deepEqual(pong2.payload, maxPing);
        res.client.destroy();
    });
});

describe('ws-gateway lifecycle, limits, backpressure, and TLS', () => {
    test('propagates client close frame and upstream disconnect cleanly', async (t) => {
        const targetSockets = new Set();
        let targetDisconnectedResolve;
        const targetDisconnected = new Promise((resolve) => {
            targetDisconnectedResolve = resolve;
        });

        const tcpServer = net.createServer((sock) => {
            targetSockets.add(sock);
            sock.on('close', () => {
                targetSockets.delete(sock);
                targetDisconnectedResolve();
            });
            sock.on('error', () => {});
            sock.once('data', (d) => {
                if (d.toString('utf8') === 'KILL_UPSTREAM') {
                    sock.end();
                }
            });
        });
        await new Promise((resolve) => tcpServer.listen(0, '127.0.0.1', resolve));
        const targetPort = tcpServer.address().port;

        const gateway = createGatewayServer({
            listenPort: 0,
            targetPort,
            log: null,
        });
        const { port } = await gateway.listen();
        t.after(async () => {
            await gateway.close();
            for (const s of targetSockets) s.destroy();
            await new Promise((resolve) => tcpServer.close(resolve));
        });

        // Client close propagates to upstream TCP.
        const r1 = await rawHttpUpgrade({ port });
        const closePayload = Buffer.alloc(2);
        closePayload.writeUInt16BE(1000, 0);
        r1.client.sendFrame(0x8, closePayload);
        const closeAck = await r1.client.nextFrame();
        assert.equal(closeAck.opcode, 0x8);
        assert.equal(closeAck.closeCode, 1000);
        await r1.client.waitClose();
        await targetDisconnected;

        // Upstream EOF propagates Close 1001 to WS client.
        const r2 = await rawHttpUpgrade({ port });
        r2.client.sendFrame(0x2, Buffer.from('KILL_UPSTREAM'));
        const upstreamClose = await r2.client.nextFrame();
        assert.equal(upstreamClose.opcode, 0x8);
        assert.equal(upstreamClose.closeCode, 1001);
        await r2.client.waitClose();
    });

    test('returns 502 when upstream TCP target is unreachable', async (t) => {
        const deadPort = await getUnusedPort();
        const gateway = createGatewayServer({
            listenPort: 0,
            targetPort: deadPort,
            log: null,
        });
        const { port } = await gateway.listen();
        t.after(() => gateway.close());

        const res = await rawHttpUpgrade({ port });
        assert.equal(res.statusCode, 502);
        res.socket.destroy();
    });

    test('aborts pending upstream connect cleanly on client close and connect timeout', async (t) => {
        const logs = [];
        const gateway = createGatewayServer({
            listenPort: 0,
            targetPort: 3979,
            connectTimeoutMs: 120,
            log: (entry) => logs.push(entry),
        });
        const { port } = await gateway.listen();
        const origCreateConnection = net.createConnection;
        const { EventEmitter } = await import('node:events');
        const createdFakeSockets = [];

        const makeFakeSocket = () => {
            const fake = new EventEmitter();
            fake.destroyed = false;
            fake.setNoDelay = () => {};
            fake.destroy = () => {
                if (fake.destroyed) return;
                fake.destroyed = true;
                fake.emit('close');
            };
            createdFakeSockets.push(fake);
            return fake;
        };

        // Intercept only server-side outbound connects to targetPort 3979.
        net.createConnection = (...args) => {
            const opts = args[0];
            if (opts && typeof opts === 'object' && opts.port === 3979 && opts.host === '127.0.0.1') {
                return makeFakeSocket();
            }
            return origCreateConnection.apply(net, args);
        };
        try {
            // Case 1: client disconnects before upstream connect completes.
            const clientSock = origCreateConnection({ host: '127.0.0.1', port });
            await new Promise((resolve, reject) => {
                clientSock.once('connect', resolve);
                clientSock.once('error', reject);
            });
            const key = crypto.randomBytes(16).toString('base64');
            clientSock.write(
                [
                    'GET /ws/test HTTP/1.1',
                    `Host: 127.0.0.1:${port}`,
                    'Upgrade: websocket',
                    'Connection: Upgrade',
                    `Sec-WebSocket-Key: ${key}`,
                    'Sec-WebSocket-Version: 13',
                    '',
                    '',
                ].join('\r\n')
            );
            await new Promise((resolve, reject) => {
                const deadline = Date.now() + 2000;
                const poll = () => {
                    if (createdFakeSockets.length >= 1) return resolve();
                    if (Date.now() > deadline) return reject(new Error('Upstream connect never started'));
                    setTimeout(poll, 10);
                };
                poll();
            });
            clientSock.destroy();
            await new Promise((resolve, reject) => {
                const deadline = Date.now() + 2000;
                const poll = () => {
                    if (createdFakeSockets[0].destroyed && gateway.getStats().inFlightConnections === 0) {
                        return resolve();
                    }
                    if (Date.now() > deadline) return reject(new Error('Pending upstream connect was not aborted'));
                    setTimeout(poll, 10);
                };
                poll();
            });
            assert.ok(logs.some((e) => e.event === 'pending_connect_aborted' && e.reason === 'client_closed_before_upstream'));

            // Case 2: upstream connect times out -> 504 Gateway Timeout.
            const timeoutRes = await rawHttpUpgrade({ port });
            assert.equal(timeoutRes.statusCode, 504);
            timeoutRes.socket.destroy();
            assert.equal(createdFakeSockets[1].destroyed, true);
            await waitForCondition(
                () => gateway.getStats().inFlightConnections === 0,
                2000,
                'inFlightConnections to reach 0 after 504 socket close'
            );
            assert.ok(logs.some((e) => e.event === 'upgrade_rejected' && e.reason === 'upstream_connect_timeout'));
        } finally {
            net.createConnection = origCreateConnection;
            await gateway.close();
        }
        assert.equal(net.createConnection, origCreateConnection);
    });

    test('shuts down cleanly with active clients (Close 1001)', async (t) => {
        const echo = createEchoTcpServer();
        const targetPort = await echo.listen();
        const logs = [];
        const gateway = createGatewayServer({
            listenPort: 0,
            targetPort,
            log: (entry) => logs.push(entry),
        });
        const { port } = await gateway.listen();
        t.after(async () => {
            await gateway.close();
            await echo.close();
        });

        const c1 = await rawHttpUpgrade({ port, headers: { 'Sec-WebSocket-Protocol': 'binary' } });
        const c2 = await rawHttpUpgrade({ port, headers: { 'Sec-WebSocket-Protocol': 'binary' } });
        assert.equal(c1.statusCode, 101);
        assert.equal(c2.statusCode, 101);
        c1.client.sendFrame(0x2, Buffer.from('ping1'));
        c2.client.sendFrame(0x2, Buffer.from('ping2'));
        assert.deepEqual(await c1.client.readBinaryBytes(5), Buffer.from('ping1'));
        assert.deepEqual(await c2.client.readBinaryBytes(5), Buffer.from('ping2'));
        assert.equal(gateway.getStats().activeConnections, 2);

        const closePromise = gateway.close();
        const f1 = await c1.client.nextFrame(2000);
        const f2 = await c2.client.nextFrame(2000);
        assert.equal(f1.opcode, 0x8);
        assert.equal(f1.closeCode, 1001);
        assert.equal(f2.opcode, 0x8);
        assert.equal(f2.closeCode, 1001);
        await c1.client.waitClose();
        await c2.client.waitClose();
        await closePromise;

        assert.equal(gateway.getStats().activeConnections, 0);
        assert.equal(
            logs.filter((e) => e.event === 'connection_closed' && e.reason === 'server_shutdown').length,
            2
        );
    });

    test('enforces maxConnections and idleTimeoutMs', async (t) => {
        const { port, gateway } = await setupEchoFixture(t, {
            maxConnections: 2,
            idleTimeoutMs: 150,
        });

        const c1 = await rawHttpUpgrade({ port });
        const c2 = await rawHttpUpgrade({ port });
        assert.equal(c1.statusCode, 101);
        assert.equal(c2.statusCode, 101);
        assert.equal(gateway.getStats().activeConnections, 2);

        const c3 = await rawHttpUpgrade({ port });
        assert.equal(c3.statusCode, 503);
        c3.socket.destroy();

        // Wait for idle timeout on c1 and c2 with generous margin.
        const close1 = await c1.client.nextFrame(3000);
        const close2 = await c2.client.nextFrame(3000);
        assert.equal(close1.opcode, 0x8);
        assert.equal(close1.closeCode, 1001);
        assert.equal(close2.opcode, 0x8);
        assert.equal(close2.closeCode, 1001);
        await c1.client.waitClose();
        await c2.client.waitClose();

        assert.equal(gateway.getStats().activeConnections, 0);

        const c4 = await rawHttpUpgrade({ port });
        assert.equal(c4.statusCode, 101);
        c4.client.destroy();
    });

    test('enforces ws_backpressure_limit when upstream burst exceeds maxBufferedBytes', async (t) => {
        let upstreamClosedResolve;
        const upstreamClosed = new Promise((resolve) => {
            upstreamClosedResolve = resolve;
        });

        const floodServer = net.createServer((sock) => {
            sock.on('error', () => {});
            sock.on('close', () => upstreamClosedResolve());
            // Send a single burst larger than gateway maxBufferedBytes.
            sock.write(Buffer.alloc(65536, 0x42));
        });
        await new Promise((resolve) => floodServer.listen(0, '127.0.0.1', resolve));
        const targetPort = floodServer.address().port;

        const logs = [];
        const gateway = createGatewayServer({
            listenPort: 0,
            targetPort,
            maxBufferedBytes: 16384,
            maxFrameBytes: 16384,
            log: (entry) => logs.push(entry),
        });
        const { port } = await gateway.listen();
        t.after(async () => {
            await gateway.close();
            await new Promise((resolve) => floodServer.close(resolve));
        });

        const res = await rawHttpUpgrade({ port });
        assert.equal(res.statusCode, 101);
        await withTimeout(upstreamClosed, 2000, 'upstream close on ws_backpressure_limit');
        const closeFrame = await res.client.nextFrame(2000);
        assert.equal(closeFrame.opcode, 0x8);
        assert.equal(closeFrame.closeCode, 1013);
        await res.client.waitClose();
        assert.equal(gateway.getStats().activeConnections, 0);
        assert.ok(logs.some((e) => e.event === 'connection_closed' && e.reason === 'ws_backpressure_limit'));
    });

    test('pauses and resumes cleanly on stalled WS reader across multi-MB transfer (M4/M-R2-6)', async (t) => {
        const TOTAL_BYTES = 16 * 1024 * 1024;
        const CHUNK_SIZE = 65536;
        const expectedHash = crypto.createHash('sha256');
        let upstreamSocket = null;
        let upstreamSent = 0;
        let markedBackpressure = false;
        let upstreamBackpressuredResolve;
        const upstreamBackpressured = new Promise((resolve) => {
            upstreamBackpressuredResolve = resolve;
        });

        const senderServer = net.createServer((sock) => {
            upstreamSocket = sock;
            sock.on('error', () => {});
            const pattern = Buffer.allocUnsafe(CHUNK_SIZE);
            for (let i = 0; i < CHUNK_SIZE; i++) pattern[i] = (i * 31) & 0xff;

            const pump = () => {
                while (upstreamSent < TOTAL_BYTES && !sock.destroyed) {
                    const remaining = TOTAL_BYTES - upstreamSent;
                    const take = Math.min(CHUNK_SIZE, remaining);
                    const chunk = Buffer.from(pattern.subarray(0, take));
                    chunk.writeUInt32BE(upstreamSent, 0);
                    expectedHash.update(chunk);
                    upstreamSent += take;
                    const ok = sock.write(chunk);
                    if (!ok) {
                        if (!markedBackpressure) {
                            markedBackpressure = true;
                            upstreamBackpressuredResolve();
                        }
                        sock.once('drain', pump);
                        return;
                    }
                }
                if (upstreamSent >= TOTAL_BYTES && !markedBackpressure) {
                    upstreamBackpressuredResolve();
                }
            };
            pump();
        });
        await new Promise((resolve) => senderServer.listen(0, '127.0.0.1', resolve));
        const targetPort = senderServer.address().port;

        const logs = [];
        const bpEvents = [];
        const gateway = createGatewayServer({
            listenPort: 0,
            targetPort,
            maxBufferedBytes: 512 * 1024,
            maxFrameBytes: 65536,
            log: (entry) => logs.push(entry),
            onBackpressureEvent: (ev) => bpEvents.push({ ...ev, ts: Date.now(), bytes: gateway.getStats().bytesTargetToClient }),
        });
        const { port } = await gateway.listen();
        t.after(async () => {
            await gateway.close();
            if (upstreamSocket && !upstreamSocket.destroyed) upstreamSocket.destroy();
            await new Promise((resolve) => senderServer.close(resolve));
        });

        // Connect manually and pause immediately so WS reader stays genuinely stalled.
        const socket = await new Promise((resolve, reject) => {
            const s = net.createConnection({ host: '127.0.0.1', port }, () => resolve(s));
            s.once('error', reject);
        });
        const key = crypto.randomBytes(16).toString('base64');
        socket.write(
            [
                'GET /ws/test HTTP/1.1',
                `Host: 127.0.0.1:${port}`,
                'Upgrade: websocket',
                'Connection: Upgrade',
                `Sec-WebSocket-Key: ${key}`,
                'Sec-WebSocket-Version: 13',
                'Sec-WebSocket-Protocol: binary',
                '',
                '',
            ].join('\r\n')
        );

        const initialLeftover = await new Promise((resolve, reject) => {
            let buf = Buffer.alloc(0);
            const onData = (chunk) => {
                buf = Buffer.concat([buf, chunk]);
                const idx = buf.indexOf('\r\n\r\n');
                if (idx === -1) return;
                socket.removeListener('data', onData);
                socket.pause();
                const headerText = buf.subarray(0, idx).toString('latin1');
                assert.match(headerText, /^HTTP\/1\.1 101 /);
                resolve(buf.subarray(idx + 4));
            };
            socket.on('data', onData);
            socket.once('error', reject);
        });

        await withTimeout(upstreamBackpressured, 5000, 'upstream backpressure');
        await waitForCondition(
            () => bpEvents.some((e) => e.direction === 'tcp_to_client' && e.state === 'paused'),
            2000,
            'gateway tcp_to_client paused event'
        );
        // Verify forwarding genuinely stalls while WS reader remains paused.
        const stalledBytes = gateway.getStats().bytesTargetToClient;
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.equal(gateway.getStats().activeConnections, 1);
        assert.equal(gateway.getStats().bytesTargetToClient, stalledBytes, 'Expected forwarding to stall while source socket paused');
        assert.equal(
            bpEvents.some((e) => e.direction === 'tcp_to_client' && e.state === 'resumed'),
            false,
            'Expected tcp_to_client to remain paused before WS reader drains'
        );

        // Resume WS reader and verify exact multi-MB payload integrity and resume event.
        const client = new RawWsClient(socket, initialLeftover);
        socket.resume();
        const actualHash = crypto.createHash('sha256');
        let received = 0;
        while (received < TOTAL_BYTES) {
            const frame = await client.nextFrame(10000);
            assert.equal(frame.opcode, 0x2, `Expected binary frame, got 0x${frame.opcode.toString(16)}`);
            actualHash.update(frame.payload);
            received += frame.payload.length;
        }
        assert.equal(received, TOTAL_BYTES);
        assert.equal(markedBackpressure, true, 'Expected upstream TCP write backpressure while WS reader was stalled');
        const tcpToClientEvents = bpEvents.filter((e) => e.direction === 'tcp_to_client');
        assert.ok(tcpToClientEvents.length >= 2, 'Expected paused then resumed events');
        assert.equal(tcpToClientEvents[0].state, 'paused');
        assert.equal(tcpToClientEvents[1].state, 'resumed');
        assert.equal(actualHash.digest('hex'), expectedHash.digest('hex'));
        assert.equal(
            logs.some((e) => e.reason === 'ws_backpressure_limit'),
            false,
            'Stalled WS reader should pause/resume instead of hitting ws_backpressure_limit'
        );
        client.destroy();
    });

    test('pauses and resumes cleanly on stalled TCP upstream across multi-MB transfer (M4/M-R2-6)', async (t) => {
        const TOTAL_BYTES = 16 * 1024 * 1024;
        const CHUNK_SIZE = 65536;
        const actualHash = crypto.createHash('sha256');
        let receivedBytes = 0;
        let resolveAllReceived;
        const allReceived = new Promise((resolve) => {
            resolveAllReceived = resolve;
        });
        let upstreamSocket = null;

        const slowServer = net.createServer((sock) => {
            upstreamSocket = sock;
            sock.on('error', () => {});
            sock.pause();
            sock.on('data', (chunk) => {
                actualHash.update(chunk);
                receivedBytes += chunk.length;
                if (receivedBytes >= TOTAL_BYTES) {
                    resolveAllReceived();
                }
            });
        });
        await new Promise((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
        const targetPort = slowServer.address().port;

        const logs = [];
        const bpEvents = [];
        let resolveGatewayPaused;
        const gatewayPausedPromise = new Promise((resolve) => {
            resolveGatewayPaused = resolve;
        });
        const gateway = createGatewayServer({
            listenPort: 0,
            targetPort,
            maxBufferedBytes: 512 * 1024,
            maxFrameBytes: 65536,
            log: (entry) => logs.push(entry),
            onBackpressureEvent: (ev) => {
                bpEvents.push({ ...ev, ts: Date.now(), bytes: gateway.getStats().bytesClientToTarget });
                if (ev.direction === 'client_to_tcp' && ev.state === 'paused') {
                    resolveGatewayPaused();
                }
            },
        });
        const { port } = await gateway.listen();
        t.after(async () => {
            await gateway.close();
            if (upstreamSocket && !upstreamSocket.destroyed) upstreamSocket.destroy();
            await new Promise((resolve) => slowServer.close(resolve));
        });

        const res = await rawHttpUpgrade({ port, headers: { 'Sec-WebSocket-Protocol': 'binary' } });
        assert.equal(res.statusCode, 101);

        const expectedHash = crypto.createHash('sha256');
        const pattern = Buffer.allocUnsafe(CHUNK_SIZE);
        for (let i = 0; i < CHUNK_SIZE; i++) pattern[i] = (i * 17) & 0xff;
        const maskKey = Buffer.from([0x12, 0x34, 0x56, 0x78]);

        let sent = 0;
        let sawGatewayPause = false;
        let resumedUpstream = false;

        const verifyPauseAndResumeUpstream = async () => {
            sawGatewayPause = true;
            const stalledBytes = gateway.getStats().bytesClientToTarget;
            await new Promise((resolve) => setTimeout(resolve, 150));
            assert.equal(gateway.getStats().activeConnections, 1);
            assert.equal(
                gateway.getStats().bytesClientToTarget,
                stalledBytes,
                'Expected forwarding to stall while WS source socket paused'
            );
            assert.equal(
                bpEvents.some((e) => e.direction === 'client_to_tcp' && e.state === 'resumed'),
                false,
                'Expected client_to_tcp to remain paused before TCP upstream drains'
            );
            resumedUpstream = true;
            upstreamSocket.resume();
        };

        const sendLoop = async () => {
            while (sent < TOTAL_BYTES && !res.socket.destroyed) {
                const take = Math.min(CHUNK_SIZE, TOTAL_BYTES - sent);
                const chunk = Buffer.from(pattern.subarray(0, take));
                chunk.writeUInt32BE(sent, 0);
                expectedHash.update(chunk);
                sent += take;
                const ok = res.socket.write(makeMaskedFrame(0x2, chunk, { maskKey }));
                if (!ok) {
                    const drainPromise = new Promise((resolve, reject) => {
                        const onDrain = () => {
                            res.socket.removeListener('close', onClose);
                            resolve('drain');
                        };
                        const onClose = () => {
                            res.socket.removeListener('drain', onDrain);
                            reject(new Error('Client socket closed while waiting for drain'));
                        };
                        res.socket.once('drain', onDrain);
                        res.socket.once('close', onClose);
                    });
                    if (!sawGatewayPause) {
                        const winner = await withTimeout(
                            Promise.race([
                                drainPromise,
                                gatewayPausedPromise.then(() => 'paused'),
                            ]),
                            5000,
                            'client drain or gateway client_to_tcp pause'
                        );
                        if (winner === 'paused') {
                            await verifyPauseAndResumeUpstream();
                            await withTimeout(drainPromise, 5000, 'client socket drain after upstream resume');
                        }
                    } else {
                        await withTimeout(drainPromise, 5000, 'client socket drain');
                    }
                } else if (!sawGatewayPause && bpEvents.some((e) => e.direction === 'client_to_tcp' && e.state === 'paused')) {
                    await verifyPauseAndResumeUpstream();
                }
            }
            if (!resumedUpstream && upstreamSocket) {
                upstreamSocket.resume();
            }
        };

        await sendLoop();
        await withTimeout(allReceived, 10000, 'upstream receive of all bytes');

        assert.equal(sawGatewayPause, true, 'Expected gateway client_to_tcp pause while TCP upstream was stalled');
        const clientToTcpEvents = bpEvents.filter((e) => e.direction === 'client_to_tcp');
        assert.ok(clientToTcpEvents.length >= 2, 'Expected paused then resumed events');
        assert.equal(clientToTcpEvents[0].state, 'paused');
        assert.equal(clientToTcpEvents[1].state, 'resumed');
        assert.equal(receivedBytes, TOTAL_BYTES);
        assert.equal(actualHash.digest('hex'), expectedHash.digest('hex'));
        assert.equal(
            logs.some((e) => e.reason === 'tcp_backpressure_limit' || e.reason === 'client_buffer_limit'),
            false,
            'Stalled TCP upstream should pause/resume cleanly instead of hitting buffer limits'
        );
        res.client.destroy();
    });

    test('isolates client_buffer_limit parser overflow from tcp_backpressure_limit (M-R2-7/L-R3-6)', async () => {
        const origCreateConnection = net.createConnection;

        // Test 1: client_buffer_limit (parser queue alone overflows maxBufferedBytes).
        {
            const targetPort = 41001;
            let tcpSock = null;
            const logs = [];
            const gateway = createGatewayServer({
                targetPort,
                maxBufferedBytes: 32768,
                maxFrameBytes: 16384,
                log: (entry) => logs.push(entry),
            });
            await withInterceptedCreateConnection(
                targetPort,
                () => {
                    tcpSock = makeInMemoryDuplex({ highWaterMark: 16384, holdWrites: true });
                    return tcpSock;
                },
                async () => {
                    try {
                        const wsSock = makeInMemoryDuplex({ highWaterMark: 65536 });
                        emitSyntheticUpgrade(gateway, wsSock);
                        tcpSock.emit('connect');

                        // Frame 1 (16 KiB) enters delayed TCP write and sets tcpBackpressured=true;
                        // remaining 3 frames (49,176 B) exceed maxBufferedBytes (32,768 B) in parser queue alone.
                        const frames = [];
                        for (let i = 0; i < 4; i++) frames.push(makeMaskedFrame(0x2, Buffer.alloc(16384, 0x5a)));
                        wsSock.push(Buffer.concat(frames));

                        await waitForCondition(() => wsSock.isEndCalled() || wsSock.destroyed, 2000, 'ws close on client_buffer_limit');
                        const { body } = stripHttpResponseHeaders(wsSock.writtenChunks);
                        const { frames: respFrames } = parseServerFrames(body);
                        assert.equal(respFrames[0]?.opcode, 0x8);
                        assert.equal(respFrames[0]?.closeCode, 1013);
                        assert.equal(gateway.getStats().activeConnections, 0);
                        assert.ok(logs.some((e) => e.event === 'connection_closed' && e.reason === 'client_buffer_limit'));
                        assert.equal(logs.some((e) => e.reason === 'tcp_backpressure_limit'), false);
                    } finally {
                        await gateway.close();
                    }
                }
            );
            assert.equal(net.createConnection, origCreateConnection);
        }

        // Test 2: tcp_backpressure_limit (positive bytes forwarded to TCP, combined cap exceeded).
        {
            const targetPort = 41002;
            let tcpSock = null;
            const logs = [];
            const gateway = createGatewayServer({
                targetPort,
                maxBufferedBytes: 32768,
                maxFrameBytes: 16384,
                log: (entry) => logs.push(entry),
            });
            await withInterceptedCreateConnection(
                targetPort,
                () => {
                    tcpSock = makeInMemoryDuplex({ highWaterMark: 16384, holdWrites: true });
                    return tcpSock;
                },
                async () => {
                    try {
                        const wsSock = makeInMemoryDuplex({ highWaterMark: 65536 });
                        emitSyntheticUpgrade(gateway, wsSock);
                        tcpSock.emit('connect');

                        // Frame 1 (16,384 B) is forwarded to TCP (writableLength === 16,384, tcpBackpressured === true);
                        // Frame 2 (16,392 wire B) arrives coalesced: fits in parser queue alone (<= 32,768),
                        // but combined 16,392 + 16,384 = 32,776 > 32,768 -> exact tcp_backpressure_limit.
                        wsSock.push(
                            Buffer.concat([
                                makeMaskedFrame(0x2, Buffer.alloc(16384, 0x33)),
                                makeMaskedFrame(0x2, Buffer.alloc(16384, 0x44)),
                            ])
                        );
                        await waitForCondition(() => wsSock.isEndCalled() || wsSock.destroyed, 2000, 'ws close on tcp_backpressure_limit');
                        const { body } = stripHttpResponseHeaders(wsSock.writtenChunks);
                        const { frames: respFrames } = parseServerFrames(body);
                        assert.equal(respFrames[0]?.opcode, 0x8);
                        assert.equal(respFrames[0]?.closeCode, 1013);
                        assert.equal(gateway.getStats().activeConnections, 0);
                        assert.equal(gateway.getStats().bytesClientToTarget, 16384);
                        assert.ok(logs.some((e) => e.event === 'connection_closed' && e.reason === 'tcp_backpressure_limit'));
                    } finally {
                        await gateway.close();
                    }
                }
            );
            assert.equal(net.createConnection, origCreateConnection);
        }
    });

    test('validates allowedOrigins, maxBufferedBytes >= maxFrameBytes, and timeout upper bounds (L4/L6/L7/L-R2-3/L-R2-4)', () => {
        const defaultGw = createGatewayServer({ log: null });
        assert.deepEqual(defaultGw.config.allowedOrigins, []);

        for (const badOrigins of ['', '   ', ' , , ', []]) {
            assert.throws(
                () => createGatewayServer({ allowedOrigins: badOrigins, log: null }),
                /allowedOrigins/i,
                `Expected rejection for ${JSON.stringify(badOrigins)}`
            );
        }

        // Non-string array elements rejected; literal "null" accepted only as string (L-R2-3).
        for (const badArr of [[null], [123], [{}], [undefined], ['https://ok.example', null]]) {
            assert.throws(
                () => createGatewayServer({ allowedOrigins: badArr, log: null }),
                /expected string/i,
                `Expected non-string rejection for ${JSON.stringify(badArr)}`
            );
        }
        const nullOriginGw = createGatewayServer({ allowedOrigins: ['null'], log: null });
        assert.deepEqual(nullOriginGw.config.allowedOrigins, ['null']);

        // Do not echo raw origins or credentials in error messages (L-R2-4).
        assert.throws(
            () => createGatewayServer({ allowedOrigins: ['https://alice:supersecret@example.com'], log: null }),
            (err) => {
                assert.match(err.message, /index 0/i);
                assert.doesNotMatch(err.message, /alice|supersecret|example\.com/i);
                return true;
            }
        );
        assert.throws(
            () => createGatewayServer({ allowedOrigins: ['not-a-url-secret-token'], log: null }),
            (err) => {
                assert.match(err.message, /index 0/i);
                assert.doesNotMatch(err.message, /secret-token/i);
                return true;
            }
        );
        assert.throws(
            () => createGatewayServer({ allowedOrigins: ['ftp://bob:pw999@example.com'], log: null }),
            (err) => {
                assert.match(err.message, /index 0/i);
                assert.doesNotMatch(err.message, /bob|pw999|example\.com/i);
                return true;
            }
        );

        const cliEmpty = spawnSync(process.execPath, [SERVER_SCRIPT, '--allowed-origins', ''], {
            encoding: 'utf8',
        });
        assert.equal(cliEmpty.status, 2);
        assert.match(cliEmpty.stderr, /allowedOrigins/i);

        const cliEqEmpty = spawnSync(process.execPath, [SERVER_SCRIPT, '--allowed-origins='], {
            encoding: 'utf8',
        });
        assert.equal(cliEqEmpty.status, 2);

        assert.throws(
            () => createGatewayServer({ maxBufferedBytes: 1024, maxFrameBytes: 2048, log: null }),
            /maxBufferedBytes/i
        );

        const maxOkGw = createGatewayServer({
            idleTimeoutMs: 2147483647,
            connectTimeoutMs: 2147483647,
            handshakeTimeoutMs: 2147483647,
            log: null,
        });
        assert.equal(maxOkGw.config.idleTimeoutMs, 2147483647);
        assert.equal(maxOkGw.config.connectTimeoutMs, 2147483647);
        assert.equal(maxOkGw.config.handshakeTimeoutMs, 2147483647);

        assert.throws(
            () => createGatewayServer({ idleTimeoutMs: 2147483648, log: null }),
            /idleTimeoutMs/i
        );
        assert.throws(
            () => createGatewayServer({ connectTimeoutMs: 2147483648, log: null }),
            /connectTimeoutMs/i
        );
        assert.throws(
            () => createGatewayServer({ handshakeTimeoutMs: 2147483648, log: null }),
            /handshakeTimeoutMs/i
        );
    });

    test('handles TLS/WSS binary round-trip with self-signed certificate', async (t) => {
        const { tlsCert, tlsKey } = makeSelfSignedCert(t);
        const { port } = await setupEchoFixture(t, { tlsCert, tlsKey });

        const res = await rawHttpUpgrade({
            port,
            useTls: true,
            headers: { 'Sec-WebSocket-Protocol': 'binary' },
        });
        assert.equal(res.statusCode, 101);
        assert.equal(res.headers['sec-websocket-protocol'], 'binary');

        const payload = crypto.randomBytes(70000);
        res.client.sendFrame(0x2, payload);
        const echoed = await res.client.readBinaryBytes(payload.length);
        assert.deepEqual(echoed, payload);
        res.client.destroy();
    });

    test('CLI rejects invalid flags and supports --help', () => {
        const help = spawnSync(process.execPath, [SERVER_SCRIPT, '--help'], { encoding: 'utf8' });
        assert.equal(help.status, 0);
        assert.match(help.stdout, /--target-host/);

        const unknown = spawnSync(process.execPath, [SERVER_SCRIPT, '--nope'], { encoding: 'utf8' });
        assert.equal(unknown.status, 2);

        const halfTls = spawnSync(process.execPath, [SERVER_SCRIPT, '--tls-cert', 'cert.pem'], {
            encoding: 'utf8',
        });
        assert.equal(halfTls.status, 2);
    });
});

describe('ws-gateway in-memory Round 2 regressions', () => {
    test('preserves queued complete frames on client EOF during TCP backpressure (M-R2-1)', async () => {
        const origCreateConnection = net.createConnection;
        for (const scenario of ['with_close_frame', 'with_incomplete_tail']) {
            const targetPort = scenario === 'with_close_frame' ? 42001 : 42002;
            let tcpSock = null;
            const logs = [];
            const gateway = createGatewayServer({
                targetPort,
                maxBufferedBytes: 16384,
                maxFrameBytes: 16384,
                log: (entry) => logs.push(entry),
            });
            await withInterceptedCreateConnection(
                targetPort,
                () => {
                    tcpSock = makeInMemoryDuplex({ highWaterMark: 512, holdWrites: true });
                    return tcpSock;
                },
                async () => {
                    try {
                        const wsSock = makeInMemoryDuplex({ highWaterMark: 65536 });
                        emitSyntheticUpgrade(gateway, wsSock);
                        tcpSock.emit('connect');

                        const p1 = crypto.randomBytes(512);
                        const p2 = crypto.randomBytes(512);
                        const pieces = [makeMaskedFrame(0x2, p1), makeMaskedFrame(0x2, p2)];
                        if (scenario === 'with_close_frame') {
                            const closePayload = Buffer.alloc(2);
                            closePayload.writeUInt16BE(1000, 0);
                            pieces.push(makeMaskedFrame(0x8, closePayload));
                        } else {
                            // Dangling partial header (2 bytes) with EOF mid-frame.
                            pieces.push(Buffer.from([0x82, 0x84]));
                        }
                        wsSock.push(Buffer.concat(pieces));
                        wsSock.push(null); // FIN before TCP drains.

                        await waitForCondition(() => tcpSock.writtenChunks.length === 1, 2000, 'first frame written to TCP');
                        // Let end/close events fire before releasing TCP backpressure.
                        await new Promise((resolve) => setTimeout(resolve, 20));
                        assert.equal(tcpSock.isEndCalled(), false, `${scenario}: TCP should wait to drain queued frames`);

                        // Release Frame 1, then Frame 2 once queued.
                        tcpSock.releaseAllWrites();
                        await waitForCondition(() => tcpSock.isEndCalled(), 2000, `${scenario}: TCP end after drain`);
                        tcpSock.releaseAllWrites();

                        const received = Buffer.concat(tcpSock.writtenChunks);
                        assert.deepEqual(received, Buffer.concat([p1, p2]), `${scenario}: 0 bytes lost on FIN-before-drain`);
                        const expectedReason =
                            scenario === 'with_close_frame' ? 'client_close_frame' : 'client_eof_incomplete_frame';
                        assert.ok(
                            logs.some((e) => e.event === 'connection_closed' && e.reason === expectedReason),
                            `${scenario}: expected close reason ${expectedReason}`
                        );
                    } finally {
                        await gateway.close();
                    }
                }
            );
            assert.equal(net.createConnection, origCreateConnection);
        }
    });

    test('tracks, caps, times out, and destroys incomplete TLS handshakes on close (M-R2-2)', async (t) => {
        const origCreateConnection = net.createConnection;
        const { tlsCert, tlsKey } = makeSelfSignedCert(t);

        // Case 1: timeout and pre-upgrade cap.
        {
            const logs = [];
            const gateway = createGatewayServer({
                tlsCert,
                tlsKey,
                maxConnections: 2,
                handshakeTimeoutMs: 80,
                log: (entry) => logs.push(entry),
            });
            try {
                const raw1 = makeInMemoryDuplex();
                const raw2 = makeInMemoryDuplex();
                const raw3 = makeInMemoryDuplex();
                gateway.server.emit('connection', raw1);
                gateway.server.emit('connection', raw2);
                assert.equal(gateway.getStats().inFlightConnections, 2);

                gateway.server.emit('connection', raw3);
                assert.equal(raw3.destroyed, true, '3rd incomplete handshake should hit pre-upgrade cap');

                await waitForCondition(
                    () => raw1.destroyed && raw2.destroyed && gateway.getStats().inFlightConnections === 0,
                    2000,
                    'incomplete TLS handshakes timed out and cleared'
                );
                const timeoutLogs = logs.filter(
                    (e) =>
                        e.event === 'handshake_timeout' ||
                        (e.event === 'tls_client_error' && e.errorCode === 'ERR_TLS_HANDSHAKE_TIMEOUT')
                );
                assert.equal(timeoutLogs.length, 2);
                assert.ok(logs.some((e) => e.event === 'pre_upgrade_cap_reached'));
            } finally {
                await gateway.close();
            }
        }

        // Case 2: immediate destruction on gateway.close() and slot retained during graceful teardown.
        {
            const targetPort = 42003;
            let tcpSock = null;
            const gateway = createGatewayServer({
                tlsCert,
                tlsKey,
                targetPort,
                handshakeTimeoutMs: 10000,
                log: null,
            });
            await withInterceptedCreateConnection(
                targetPort,
                () => {
                    tcpSock = makeInMemoryDuplex({ highWaterMark: 65536 });
                    return tcpSock;
                },
                async () => {
                    const rawPending = makeInMemoryDuplex();
                    gateway.server.emit('connection', rawPending);
                    assert.equal(gateway.getStats().inFlightConnections, 1);

                    const wsSock = makeInMemoryDuplex({ highWaterMark: 65536 });
                    emitSyntheticUpgrade(gateway, wsSock);
                    tcpSock.emit('connect');
                    assert.equal(gateway.getStats().activeConnections, 1);
                    assert.equal(gateway.getStats().inFlightConnections, 2);

                    await gateway.close();
                    assert.equal(rawPending.destroyed, true, 'Incomplete TLS handshake must be destroyed on close()');
                    assert.equal(gateway.getStats().activeConnections, 0);
                    // Session slot remains occupied until both sockets actually close (even after activeConnections drops).
                    await waitForCondition(
                        () => gateway.getStats().inFlightConnections === 0,
                        2000,
                        'inFlightConnections drops to 0 once sockets close'
                    );
                }
            );
            assert.equal(net.createConnection, origCreateConnection);
        }
    });

    test('handles max-size frames identically regardless of TCP segmentation in both directions (M-R2-3)', async () => {
        const origCreateConnection = net.createConnection;
        const SIZE = 16384;
        const targetPort = 42004;
        let tcpSock = null;
        const logs = [];
        const gateway = createGatewayServer({
            targetPort,
            maxBufferedBytes: SIZE,
            maxFrameBytes: SIZE,
            log: (entry) => logs.push(entry),
        });
        await withInterceptedCreateConnection(
            targetPort,
            () => {
                tcpSock = makeInMemoryDuplex({ highWaterMark: 65536 });
                return tcpSock;
            },
            async () => {
                try {
                    const wsSock = makeInMemoryDuplex({ highWaterMark: 65536 });
                    emitSyntheticUpgrade(gateway, wsSock);
                    tcpSock.emit('connect');

                    // 1. Inbound: single chunk containing header + 16,384B masked payload.
                    const in1 = crypto.randomBytes(SIZE);
                    wsSock.push(makeMaskedFrame(0x2, in1));
                    await waitForCondition(() => tcpSock.writtenChunks.length === 1, 2000, 'inbound single chunk');
                    assert.deepEqual(tcpSock.writtenChunks[0], in1);

                    // 2. Inbound: header and payload delivered separately.
                    const in2 = crypto.randomBytes(SIZE);
                    const frame2 = makeMaskedFrame(0x2, in2);
                    wsSock.push(frame2.subarray(0, 8));
                    wsSock.push(frame2.subarray(8));
                    await waitForCondition(() => tcpSock.writtenChunks.length === 2, 2000, 'inbound split header+payload');
                    assert.deepEqual(tcpSock.writtenChunks[1], in2);

                    // 3. Outbound: single 16,384B TCP chunk.
                    const out1 = crypto.randomBytes(SIZE);
                    tcpSock.push(out1);
                    await waitForCondition(() => {
                        const { body } = stripHttpResponseHeaders(wsSock.writtenChunks);
                        const { frames } = parseServerFrames(body);
                        return frames.reduce((acc, f) => acc + (f.opcode === 0x2 ? f.payload.length : 0), 0) === SIZE;
                    }, 2000, 'outbound single chunk');

                    // 4. Outbound: identical 16,384B split across two 8,192B TCP chunks.
                    const out2 = crypto.randomBytes(SIZE);
                    tcpSock.push(out2.subarray(0, SIZE / 2));
                    tcpSock.push(out2.subarray(SIZE / 2));
                    await waitForCondition(() => {
                        const { body } = stripHttpResponseHeaders(wsSock.writtenChunks);
                        const { frames } = parseServerFrames(body);
                        return frames.reduce((acc, f) => acc + (f.opcode === 0x2 ? f.payload.length : 0), 0) === SIZE * 2;
                    }, 2000, 'outbound split chunks');

                    const { body } = stripHttpResponseHeaders(wsSock.writtenChunks);
                    const { frames } = parseServerFrames(body);
                    const outReceived = Buffer.concat(frames.filter((f) => f.opcode === 0x2).map((f) => f.payload));
                    assert.deepEqual(outReceived, Buffer.concat([out1, out2]));
                    assert.equal(gateway.getStats().activeConnections, 1);
                    assert.equal(logs.some((e) => e.event === 'connection_closed'), false);
                } finally {
                    await gateway.close();
                }
            }
        );
        assert.equal(net.createConnection, origCreateConnection);
    });

    test('enforces unified Client-to-TCP directional byte budget across TCP and parser queues (M-R2-4)', async () => {
        const origCreateConnection = net.createConnection;
        const targetPort = 42005;
        let tcpSock = null;
        const logs = [];
        const gateway = createGatewayServer({
            targetPort,
            maxBufferedBytes: 65536,
            maxFrameBytes: 65536,
            log: (entry) => logs.push(entry),
        });
        await withInterceptedCreateConnection(
            targetPort,
            () => {
                tcpSock = makeInMemoryDuplex({ highWaterMark: 131072, holdWrites: true });
                return tcpSock;
            },
            async () => {
                try {
                    const wsSock = makeInMemoryDuplex({ highWaterMark: 131072 });
                    emitSyntheticUpgrade(gateway, wsSock);
                    tcpSock.emit('connect');

                    // Pending TCP write = 30,000 B.
                    wsSock.push(makeMaskedFrame(0x2, Buffer.alloc(30000, 0x11)));
                    await waitForCondition(() => tcpSock.writableLength === 30000, 2000, '30k pending TCP write');

                    // Partial WS payload = 40,000 B (combined 70,000 > 65,536).
                    const partialHdr = Buffer.allocUnsafe(8);
                    partialHdr[0] = 0x82;
                    partialHdr[1] = 0x80 | 126;
                    partialHdr.writeUInt16BE(50000, 2);
                    Buffer.from([1, 2, 3, 4]).copy(partialHdr, 4);
                    wsSock.push(Buffer.concat([partialHdr, Buffer.alloc(40000, 0x22)]));

                    await waitForCondition(() => wsSock.isEndCalled() || wsSock.destroyed, 2000, 'close on unified budget overflow');
                    const { body } = stripHttpResponseHeaders(wsSock.writtenChunks);
                    const { frames } = parseServerFrames(body);
                    assert.equal(frames[0]?.opcode, 0x8);
                    assert.equal(frames[0]?.closeCode, 1013);
                    assert.equal(gateway.getStats().activeConnections, 0);
                    assert.ok(logs.some((e) => e.event === 'connection_closed' && e.reason === 'tcp_backpressure_limit'));
                } finally {
                    await gateway.close();
                }
            }
        );
        assert.equal(net.createConnection, origCreateConnection);
    });

    test('coalesces tiny ByteQueue chunks into bounded slabs and releases consumed refs (M-R2-5)', () => {
        const q = new ByteQueue();
        const maskKey = Buffer.from([0xaa, 0x55, 0x33, 0xcc]);
        const expected = crypto.randomBytes(32768);
        for (let i = 0; i < expected.length; i++) {
            q.push(Buffer.from([expected[i] ^ maskKey[i & 3]]));
        }
        assert.equal(q.length, 32768);
        assert.ok(q.chunks.length <= 16, `Expected <= 16 internal chunks, got ${q.chunks.length}`);
        const unmasked = q.readUnmasked(32768, maskKey);
        assert.deepEqual(unmasked, expected);
        assert.equal(q.length, 0);
        assert.equal(q.chunks.length, 0);

        // Verify consumed slab/chunk reference is immediately cleared to null.
        q.push(Buffer.alloc(10000, 0x01));
        q.push(Buffer.from([0x02]));
        const first = q.read(10000);
        assert.equal(first.length, 10000);
        assert.equal(q.chunks[0], null);
        assert.deepEqual(q.read(1), Buffer.from([0x02]));
        assert.equal(q.length, 0);
    });

    test('buffers early client data within cap and aborts immediately on EOF during pending connect (L-R2-1)', async () => {
        const origCreateConnection = net.createConnection;

        // Case A: early data + EOF aborts before upstream connects.
        {
            const targetPort = 42006;
            let tcpSock = null;
            const logs = [];
            const gateway = createGatewayServer({
                targetPort,
                maxBufferedBytes: 1024,
                maxFrameBytes: 1024,
                log: (entry) => logs.push(entry),
            });
            await withInterceptedCreateConnection(
                targetPort,
                () => {
                    tcpSock = makeInMemoryDuplex();
                    return tcpSock;
                },
                async () => {
                    try {
                        const wsSock = makeInMemoryDuplex();
                        emitSyntheticUpgrade(gateway, wsSock);
                        wsSock.push(makeMaskedFrame(0x2, Buffer.from('early-byte')));
                        wsSock.push(null);

                        await waitForCondition(() => tcpSock.destroyed && wsSock.destroyed, 2000, 'pending connect aborted on EOF');
                        assert.equal(tcpSock.writtenChunks.length, 0);
                        assert.ok(logs.some((e) => e.event === 'pending_connect_aborted' && e.reason === 'client_closed_before_upstream'));
                    } finally {
                        await gateway.close();
                    }
                }
            );
            assert.equal(net.createConnection, origCreateConnection);
        }

        // Case B: early data within cap is forwarded on connect.
        {
            const targetPort = 42007;
            let tcpSock = null;
            const gateway = createGatewayServer({
                targetPort,
                maxBufferedBytes: 1024,
                maxFrameBytes: 1024,
                log: null,
            });
            await withInterceptedCreateConnection(
                targetPort,
                () => {
                    tcpSock = makeInMemoryDuplex();
                    return tcpSock;
                },
                async () => {
                    try {
                        const wsSock = makeInMemoryDuplex();
                        emitSyntheticUpgrade(gateway, wsSock);
                        const msg = Buffer.from('hello-before-connect');
                        wsSock.push(makeMaskedFrame(0x2, msg));
                        await new Promise((resolve) => setTimeout(resolve, 10));
                        tcpSock.emit('connect');

                        await waitForCondition(() => tcpSock.writtenChunks.length === 1, 2000, 'buffered early data forwarded');
                        assert.deepEqual(tcpSock.writtenChunks[0], msg);
                    } finally {
                        await gateway.close();
                    }
                }
            );
            assert.equal(net.createConnection, origCreateConnection);
        }

        // Case C: early data exceeding maxBufferedBytes + 14 rejected with 503.
        {
            const targetPort = 42008;
            let tcpSock = null;
            const logs = [];
            const gateway = createGatewayServer({
                targetPort,
                maxBufferedBytes: 64,
                maxFrameBytes: 64,
                log: (entry) => logs.push(entry),
            });
            await withInterceptedCreateConnection(
                targetPort,
                () => {
                    tcpSock = makeInMemoryDuplex();
                    return tcpSock;
                },
                async () => {
                    try {
                        const wsSock = makeInMemoryDuplex();
                        emitSyntheticUpgrade(gateway, wsSock);
                        wsSock.push(Buffer.alloc(100, 0x77));

                        await waitForCondition(() => tcpSock.destroyed && (wsSock.isEndCalled() || wsSock.destroyed), 2000, 'pending buffer overflow');
                        assert.match(Buffer.concat(wsSock.writtenChunks).toString('latin1'), /^HTTP\/1\.1 503 /);
                        assert.ok(logs.some((e) => e.event === 'upgrade_rejected' && e.reason === 'pending_client_buffer_limit'));
                    } finally {
                        await gateway.close();
                    }
                }
            );
            assert.equal(net.createConnection, origCreateConnection);
        }
    });

    test('enforces per-direction drain deadlines independently of opposite-direction traffic (L-R2-2)', async () => {
        const origCreateConnection = net.createConnection;

        // Direction 1: tcp_drain_timeout despite ongoing TCP -> WS traffic.
        {
            const targetPort = 42009;
            let tcpSock = null;
            const logs = [];
            const gateway = createGatewayServer({
                targetPort,
                idleTimeoutMs: 120,
                maxBufferedBytes: 65536,
                maxFrameBytes: 16384,
                log: (entry) => logs.push(entry),
            });
            await withInterceptedCreateConnection(
                targetPort,
                () => {
                    tcpSock = makeInMemoryDuplex({ highWaterMark: 16, holdWrites: true });
                    return tcpSock;
                },
                async () => {
                    let keepalive = null;
                    try {
                        const wsSock = makeInMemoryDuplex({ highWaterMark: 65536 });
                        emitSyntheticUpgrade(gateway, wsSock);
                        tcpSock.emit('connect');

                        wsSock.push(makeMaskedFrame(0x2, Buffer.alloc(64, 0x01)));
                        keepalive = setInterval(() => {
                            if (!tcpSock.destroyed) tcpSock.push(Buffer.from('alive'));
                        }, 30);

                        await waitForCondition(
                            () => logs.some((e) => e.event === 'connection_closed' && e.reason === 'tcp_drain_timeout'),
                            2000,
                            'tcp_drain_timeout'
                        );
                        assert.equal(gateway.getStats().activeConnections, 0);
                    } finally {
                        if (keepalive) clearInterval(keepalive);
                        await gateway.close();
                    }
                }
            );
            assert.equal(net.createConnection, origCreateConnection);
        }

        // Direction 2: ws_drain_timeout despite ongoing Client -> TCP traffic.
        {
            const targetPort = 42010;
            let tcpSock = null;
            const logs = [];
            const gateway = createGatewayServer({
                targetPort,
                idleTimeoutMs: 120,
                maxBufferedBytes: 65536,
                maxFrameBytes: 16384,
                log: (entry) => logs.push(entry),
            });
            await withInterceptedCreateConnection(
                targetPort,
                () => {
                    tcpSock = makeInMemoryDuplex({ highWaterMark: 65536 });
                    return tcpSock;
                },
                async () => {
                    let keepalive = null;
                    try {
                        const wsSock = makeInMemoryDuplex({ highWaterMark: 16, holdWrites: true });
                        emitSyntheticUpgrade(gateway, wsSock);
                        tcpSock.emit('connect');
                        wsSock.releaseAllWrites(); // Flush HTTP 101 headers.

                        tcpSock.push(Buffer.alloc(64, 0x02));
                        keepalive = setInterval(() => {
                            if (!wsSock.destroyed) wsSock.push(makeMaskedFrame(0x2, Buffer.from('alive')));
                        }, 30);

                        await waitForCondition(
                            () => logs.some((e) => e.event === 'connection_closed' && e.reason === 'ws_drain_timeout'),
                            2000,
                            'ws_drain_timeout'
                        );
                        assert.equal(gateway.getStats().activeConnections, 0);
                    } finally {
                        if (keepalive) clearInterval(keepalive);
                        await gateway.close();
                    }
                }
            );
            assert.equal(net.createConnection, origCreateConnection);
        }
    });
});

describe('ws-gateway in-memory Round 3 regressions', () => {
    test('waits up to idleTimeoutMs for delayed TCP writes before starting peer-close grace (M-R3-1)', async () => {
        const origCreateConnection = net.createConnection;

        // Case 1: 512 + 128 + 128 + EOF where second/third writes are held for 550ms (> 500ms grace timer).
        {
            const targetPort = 43001;
            let tcpSock = null;
            const logs = [];
            const gateway = createGatewayServer({
                targetPort,
                maxBufferedBytes: 16384,
                maxFrameBytes: 16384,
                idleTimeoutMs: 2000,
                log: (entry) => logs.push(entry),
            });
            await withInterceptedCreateConnection(
                targetPort,
                () => {
                    tcpSock = makeInMemoryDuplex({ highWaterMark: 512, holdWrites: true });
                    return tcpSock;
                },
                async () => {
                    let releaseTimer = null;
                    try {
                        const wsSock = makeInMemoryDuplex({ highWaterMark: 65536 });
                        emitSyntheticUpgrade(gateway, wsSock);
                        tcpSock.emit('connect');

                        const p1 = crypto.randomBytes(512);
                        const p2 = crypto.randomBytes(128);
                        const p3 = crypto.randomBytes(128);
                        wsSock.push(
                            Buffer.concat([
                                makeMaskedFrame(0x2, p1),
                                makeMaskedFrame(0x2, p2),
                                makeMaskedFrame(0x2, p3),
                            ])
                        );
                        wsSock.push(null);

                        await waitForCondition(() => tcpSock.writtenChunks.length === 1, 2000, 'first 512B write');
                        await new Promise((resolve) => setTimeout(resolve, 20));
                        assert.equal(tcpSock.isEndCalled(), false);

                        // Release first write so drain forwards 128B + 128B and calls tcpSocket.end()
                        // while those two writes stay in-flight/buffered below highWaterMark (512).
                        tcpSock.releaseNextWrite();
                        await waitForCondition(
                            () => tcpSock.writableLength === 256 && tcpSock.writableEnded,
                            2000,
                            'second and third writes queued and end() called'
                        );
                        assert.equal(tcpSock.writableFinished, false);
                        assert.equal(gateway.getStats().bytesClientToTarget, 768);

                        // Delay completion of final two writes past the 500ms peer-close grace window.
                        releaseTimer = setTimeout(() => {
                            assert.equal(tcpSock.destroyed, false, 'TCP socket must not be destroyed before writes finish');
                            assert.equal(tcpSock.writableFinished, false);
                            tcpSock.releaseAllWrites();
                        }, 550);

                        await waitForCondition(() => tcpSock.writableFinished, 2000, 'tcp writableFinished');
                        assert.deepEqual(Buffer.concat(tcpSock.writtenChunks), Buffer.concat([p1, p2, p3]));
                        assert.equal(gateway.getStats().bytesClientToTarget, 768);
                        assert.ok(logs.some((e) => e.event === 'connection_closed' && e.reason === 'client_eof'));

                        // Post-finish 500ms peer-close grace timer destroys if peer never sends FIN.
                        await waitForCondition(() => tcpSock.destroyed, 2000, 'post-finish peer-close grace destroy');
                    } finally {
                        if (releaseTimer) clearTimeout(releaseTimer);
                        await gateway.close();
                    }
                }
            );
            assert.equal(net.createConnection, origCreateConnection);
        }

        // Case 2: if writes never finish before idleTimeoutMs, TCP socket is destroyed cleanly.
        {
            const targetPort = 43002;
            let tcpSock = null;
            const gateway = createGatewayServer({
                targetPort,
                maxBufferedBytes: 16384,
                maxFrameBytes: 16384,
                idleTimeoutMs: 120,
                log: null,
            });
            await withInterceptedCreateConnection(
                targetPort,
                () => {
                    tcpSock = makeInMemoryDuplex({ highWaterMark: 512, holdWrites: true });
                    return tcpSock;
                },
                async () => {
                    try {
                        const wsSock = makeInMemoryDuplex({ highWaterMark: 65536 });
                        emitSyntheticUpgrade(gateway, wsSock);
                        tcpSock.emit('connect');

                        wsSock.push(makeMaskedFrame(0x2, Buffer.alloc(128, 0xaa)));
                        wsSock.push(null);

                        await waitForCondition(
                            () => tcpSock.writtenChunks.length === 1 && tcpSock.writableEnded,
                            2000,
                            'stalled final write queued'
                        );
                        await waitForCondition(() => tcpSock.destroyed, 1000, 'drain deadline destroys stalled TCP write');
                        assert.equal(tcpSock.writableFinished, false);
                    } finally {
                        await gateway.close();
                    }
                }
            );
            assert.equal(net.createConnection, origCreateConnection);
        }
    });

    test('tracks outbound pending payload separately from WS framing overhead across segmentations (M-R3-2)', async () => {
        const origCreateConnection = net.createConnection;
        const LIMIT = 16384;

        // Accepted segmentations whose total pending payload equals LIMIT while WS writes remain held.
        for (const [idx, sizes] of [
            [16384],
            [8192, 8192],
            [125, 16259],
        ].entries()) {
            const targetPort = 43010 + idx;
            let tcpSock = null;
            const logs = [];
            const gateway = createGatewayServer({
                targetPort,
                maxBufferedBytes: LIMIT,
                maxFrameBytes: LIMIT,
                log: (entry) => logs.push(entry),
            });
            await withInterceptedCreateConnection(
                targetPort,
                () => {
                    tcpSock = makeInMemoryDuplex({ highWaterMark: 65536 });
                    return tcpSock;
                },
                async () => {
                    try {
                        const wsSock = makeInMemoryDuplex({ highWaterMark: 65536, holdWrites: true });
                        emitSyntheticUpgrade(gateway, wsSock);
                        tcpSock.emit('connect');
                        wsSock.releaseAllWrites(); // Flush HTTP 101 headers first.

                        const sentParts = sizes.map((n) => crypto.randomBytes(n));
                        for (const part of sentParts) {
                            tcpSock.push(part);
                            await waitForCondition(
                                () => wsSock.heldCallbacks.length > 0,
                                2000,
                                `held write for ${sizes.join('+')}`
                            );
                        }
                        await new Promise((resolve) => setTimeout(resolve, 15));

                        assert.equal(
                            gateway.getStats().activeConnections,
                            1,
                            `${sizes.join('+')} must not be rejected while WS writes are held`
                        );
                        assert.equal(
                            logs.some((e) => e.reason === 'ws_backpressure_limit'),
                            false,
                            `${sizes.join('+')} must not trigger ws_backpressure_limit`
                        );

                        wsSock.releaseAllWrites();
                        const { body } = stripHttpResponseHeaders(wsSock.writtenChunks);
                        const { frames } = parseServerFrames(body);
                        const received = Buffer.concat(frames.filter((f) => f.opcode === 0x2).map((f) => f.payload));
                        assert.deepEqual(received, Buffer.concat(sentParts), `exact bytes for ${sizes.join('+')}`);
                    } finally {
                        await gateway.close();
                    }
                }
            );
            assert.equal(net.createConnection, origCreateConnection);
        }

        // Rejected: 16384 + 1 (both single+1 and segmented+1) triggers ws_backpressure_limit.
        for (const [idx, sizes] of [
            [16384, 1],
            [8192, 8192, 1],
        ].entries()) {
            const targetPort = 43020 + idx;
            let tcpSock = null;
            const logs = [];
            const gateway = createGatewayServer({
                targetPort,
                maxBufferedBytes: LIMIT,
                maxFrameBytes: LIMIT,
                log: (entry) => logs.push(entry),
            });
            await withInterceptedCreateConnection(
                targetPort,
                () => {
                    tcpSock = makeInMemoryDuplex({ highWaterMark: 65536 });
                    return tcpSock;
                },
                async () => {
                    try {
                        const wsSock = makeInMemoryDuplex({ highWaterMark: 65536, holdWrites: true });
                        emitSyntheticUpgrade(gateway, wsSock);
                        tcpSock.emit('connect');
                        wsSock.releaseAllWrites(); // Flush HTTP 101 headers first.

                        for (const n of sizes) {
                            tcpSock.push(Buffer.alloc(n, 0x55));
                        }
                        await waitForCondition(
                            () => logs.some((e) => e.event === 'connection_closed' && e.reason === 'ws_backpressure_limit'),
                            2000,
                            `ws_backpressure_limit for ${sizes.join('+')}`
                        );
                        wsSock.releaseAllWrites();
                        const { body } = stripHttpResponseHeaders(wsSock.writtenChunks);
                        const { frames } = parseServerFrames(body);
                        const closeFrame = frames.find((f) => f.opcode === 0x8);
                        assert.equal(closeFrame?.closeCode, 1013);
                        assert.equal(gateway.getStats().activeConnections, 0);
                    } finally {
                        await gateway.close();
                    }
                }
            );
            assert.equal(net.createConnection, origCreateConnection);
        }

        // Secondary wire-overhead cap still bounds tiny-chunk header flooding before payload hits LIMIT.
        {
            const targetPort = 43025;
            let tcpSock = null;
            const logs = [];
            const gateway = createGatewayServer({
                targetPort,
                maxBufferedBytes: LIMIT,
                maxFrameBytes: LIMIT,
                log: (entry) => logs.push(entry),
            });
            await withInterceptedCreateConnection(
                targetPort,
                () => {
                    tcpSock = makeInMemoryDuplex({ highWaterMark: 65536 });
                    return tcpSock;
                },
                async () => {
                    try {
                        const wsSock = makeInMemoryDuplex({ highWaterMark: 65536, holdWrites: true });
                        emitSyntheticUpgrade(gateway, wsSock);
                        tcpSock.emit('connect');
                        wsSock.releaseAllWrites();

                        // Each 1-byte TCP chunk produces a 3-byte WS frame (2B header + 1B payload),
                        // so 12,000 chunks = 12,000B payload (< 16,384) but 36,000B wire (> 32,768).
                        for (let i = 0; i < 12000; i++) {
                            if (gateway.getStats().activeConnections === 0) break;
                            tcpSock.push(Buffer.from([i & 0xff]));
                            if ((i & 63) === 0) await new Promise((resolve) => setImmediate(resolve));
                        }
                        await waitForCondition(
                            () => logs.some((e) => e.event === 'connection_closed' && e.reason === 'ws_backpressure_limit'),
                            2000,
                            'tiny-chunk header flood rejected by wire-overhead cap'
                        );
                        wsSock.releaseAllWrites();
                        assert.ok(
                            gateway.getStats().bytesTargetToClient < LIMIT,
                            `expected wire cap to trip below ${LIMIT} payload bytes, got ${gateway.getStats().bytesTargetToClient}`
                        );
                    } finally {
                        await gateway.close();
                    }
                }
            );
            assert.equal(net.createConnection, origCreateConnection);
        }
    });

    test('applies unified pending-connect limit across head and data using ByteQueue (L-R3-1/L-R3-3)', async () => {
        const origCreateConnection = net.createConnection;
        const LIMIT = 16384;
        const payload = crypto.randomBytes(LIMIT);
        const frame = makeMaskedFrame(0x2, payload); // 16,392 wire bytes (8B header + 16,384B payload).
        assert.equal(frame.length, 16392);

        // Accepted splits totaling 16,392 <= 16,384 + 14.
        for (const [idx, headLen] of [16392, 8, 0].entries()) {
            const targetPort = 43030 + idx;
            let tcpSock = null;
            const gateway = createGatewayServer({
                targetPort,
                maxBufferedBytes: LIMIT,
                maxFrameBytes: LIMIT,
                log: null,
            });
            await withInterceptedCreateConnection(
                targetPort,
                () => {
                    tcpSock = makeInMemoryDuplex({ highWaterMark: 65536 });
                    return tcpSock;
                },
                async () => {
                    try {
                        const wsSock = makeInMemoryDuplex({ highWaterMark: 65536 });
                        emitSyntheticUpgrade(gateway, wsSock, { head: frame.subarray(0, headLen) });
                        if (headLen < frame.length) {
                            wsSock.push(frame.subarray(headLen));
                            await new Promise((resolve) => setTimeout(resolve, 10));
                        }
                        tcpSock.emit('connect');

                        await waitForCondition(
                            () => Buffer.concat(tcpSock.writtenChunks).length === LIMIT,
                            2000,
                            `early data forwarded for split ${headLen}+${frame.length - headLen}`
                        );
                        assert.match(Buffer.concat(wsSock.writtenChunks).toString('latin1'), /^HTTP\/1\.1 101 /);
                        assert.deepEqual(Buffer.concat(tcpSock.writtenChunks), payload);
                    } finally {
                        await gateway.close();
                    }
                }
            );
            assert.equal(net.createConnection, origCreateConnection);
        }

        // Rejected splits totaling 16,399 > 16,384 + 14.
        for (const [idx, [headLen, extraLen]] of [
            [16399, 0],
            [8, 16391],
            [0, 16399],
        ].entries()) {
            const targetPort = 43040 + idx;
            let tcpSock = null;
            const logs = [];
            const gateway = createGatewayServer({
                targetPort,
                maxBufferedBytes: LIMIT,
                maxFrameBytes: LIMIT,
                log: (entry) => logs.push(entry),
            });
            await withInterceptedCreateConnection(
                targetPort,
                () => {
                    tcpSock = makeInMemoryDuplex({ highWaterMark: 65536 });
                    return tcpSock;
                },
                async () => {
                    try {
                        const wsSock = makeInMemoryDuplex({ highWaterMark: 65536 });
                        emitSyntheticUpgrade(gateway, wsSock, { head: Buffer.alloc(headLen, 0x11) });
                        if (extraLen > 0) {
                            wsSock.push(Buffer.alloc(extraLen, 0x22));
                        }
                        await waitForCondition(
                            () => wsSock.isEndCalled() || wsSock.destroyed,
                            2000,
                            `503 for split ${headLen}+${extraLen}`
                        );
                        assert.match(Buffer.concat(wsSock.writtenChunks).toString('latin1'), /^HTTP\/1\.1 503 /);
                        assert.ok(logs.some((e) => e.event === 'upgrade_rejected' && e.reason === 'pending_client_buffer_limit'));
                        if (headLen > LIMIT + 14) {
                            assert.equal(tcpSock, null);
                        } else {
                            assert.equal(tcpSock.destroyed, true);
                        }
                    } finally {
                        await gateway.close();
                    }
                }
            );
            assert.equal(net.createConnection, origCreateConnection);
        }
    });

    test('parses valid masked payloads up to maxFrameBytes for small limits 1, 2, 3 (L-R3-2)', async () => {
        const origCreateConnection = net.createConnection;
        for (const limit of [1, 2, 3]) {
            // Exact limit payload succeeds (even delivered byte-by-byte).
            {
                const targetPort = 43050 + limit;
                let tcpSock = null;
                const logs = [];
                const gateway = createGatewayServer({
                    targetPort,
                    maxBufferedBytes: limit,
                    maxFrameBytes: limit,
                    log: (entry) => logs.push(entry),
                });
                await withInterceptedCreateConnection(
                    targetPort,
                    () => {
                        tcpSock = makeInMemoryDuplex({ highWaterMark: 64 });
                        return tcpSock;
                    },
                    async () => {
                        try {
                            const wsSock = makeInMemoryDuplex({ highWaterMark: 64 });
                            emitSyntheticUpgrade(gateway, wsSock);
                            tcpSock.emit('connect');

                            const data = crypto.randomBytes(limit);
                            const frame = makeMaskedFrame(0x2, data);
                            wsSock.push(frame);
                            await waitForCondition(
                                () => Buffer.concat(tcpSock.writtenChunks).length === limit,
                                2000,
                                `exact payload forwarded for limit=${limit}`
                            );
                            assert.deepEqual(Buffer.concat(tcpSock.writtenChunks), data);

                            // Second valid frame delivered byte-by-byte also succeeds.
                            const data2 = crypto.randomBytes(limit);
                            const frame2 = makeMaskedFrame(0x2, data2);
                            for (let i = 0; i < frame2.length; i++) {
                                wsSock.push(frame2.subarray(i, i + 1));
                            }
                            await waitForCondition(
                                () => Buffer.concat(tcpSock.writtenChunks).length === limit * 2,
                                2000,
                                `byte-by-byte payload forwarded for limit=${limit}`
                            );
                            assert.deepEqual(Buffer.concat(tcpSock.writtenChunks), Buffer.concat([data, data2]));
                            assert.equal(gateway.getStats().activeConnections, 1);
                            assert.equal(logs.some((e) => e.reason === 'client_buffer_limit'), false);
                        } finally {
                            await gateway.close();
                        }
                    }
                );
                assert.equal(net.createConnection, origCreateConnection);
            }

            // limit + 1 payload is rejected as oversized frame (1009), not client_buffer_limit.
            {
                const targetPort = 43060 + limit;
                let tcpSock = null;
                const logs = [];
                const gateway = createGatewayServer({
                    targetPort,
                    maxBufferedBytes: limit,
                    maxFrameBytes: limit,
                    log: (entry) => logs.push(entry),
                });
                await withInterceptedCreateConnection(
                    targetPort,
                    () => {
                        tcpSock = makeInMemoryDuplex({ highWaterMark: 64 });
                        return tcpSock;
                    },
                    async () => {
                        try {
                            const wsSock = makeInMemoryDuplex({ highWaterMark: 64 });
                            emitSyntheticUpgrade(gateway, wsSock);
                            tcpSock.emit('connect');

                            wsSock.push(makeMaskedFrame(0x2, Buffer.alloc(limit + 1, 0x42)));
                            await waitForCondition(
                                () => logs.some((e) => e.event === 'connection_closed' && e.reason === 'max_frame_bytes_exceeded'),
                                2000,
                                `1009 for limit=${limit}`
                            );
                            const { body } = stripHttpResponseHeaders(wsSock.writtenChunks);
                            const { frames } = parseServerFrames(body);
                            assert.equal(frames[0]?.opcode, 0x8);
                            assert.equal(frames[0]?.closeCode, 1009);
                        } finally {
                            await gateway.close();
                        }
                    }
                );
                assert.equal(net.createConnection, origCreateConnection);
            }
        }
    });
});
