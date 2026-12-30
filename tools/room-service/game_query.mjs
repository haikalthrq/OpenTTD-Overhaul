import net from 'node:net';

export const PACKET_CLIENT_GAME_INFO = 7;
export const PACKET_SERVER_GAME_INFO = 6;

function rangeError(message) {
    return new RangeError(message);
}

export function decodeServerGameInfoPacket(buffer) {
    if (!Buffer.isBuffer(buffer)) throw new TypeError('buffer must be a Buffer.');
    if (buffer.length < 3) throw rangeError('ServerGameInfo packet header is truncated.');
    const packetLength = buffer.readUInt16LE(0);
    if (packetLength < 3 || packetLength !== buffer.length) throw rangeError('ServerGameInfo packet length is malformed.');
    if (buffer[2] !== PACKET_SERVER_GAME_INFO) throw rangeError('Packet type is not ServerGameInfo.');

    let offset = 3;
    const requireBytes = (count, label) => {
        if (offset + count > packetLength) throw rangeError(`ServerGameInfo packet is truncated while reading ${label}.`);
    };
    const readU8 = (label) => { requireBytes(1, label); return buffer[offset++]; };
    const readU16 = (label) => { requireBytes(2, label); const value = buffer.readUInt16LE(offset); offset += 2; return value; };
    const readU32 = (label) => { requireBytes(4, label); const value = buffer.readUInt32LE(offset); offset += 4; return value; };
    const readI32 = (label) => { requireBytes(4, label); const value = buffer.readInt32LE(offset); offset += 4; return value; };
    const readU64 = (label) => {
        requireBytes(8, label);
        const value = buffer.readBigUInt64LE(offset);
        offset += 8;
        return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
    };
    const readCString = (label) => {
        const end = buffer.indexOf(0, offset);
        if (end < 0 || end >= packetLength) throw rangeError(`ServerGameInfo packet has an unterminated ${label}.`);
        const value = buffer.toString('utf8', offset, end);
        offset = end + 1;
        return value;
    };
    const readBool = (label) => {
        const value = readU8(label);
        if (value > 1) throw rangeError(`${label} must be encoded as 0 or 1.`);
        return value === 1;
    };
    const decodeDimension = (raw, label) => {
        if (raw < 65000) return raw;
        const exponent = raw - 65000;
        if (exponent > 30) throw rangeError(`${label} exponent is outside the supported range.`);
        return 2 ** exponent;
    };

    const version = readU8('version');
    if (!Number.isInteger(version) || version < 1 || version > 7) throw rangeError(`Unsupported ServerGameInfo version ${version}.`);

    let ticksPlaying = null;
    let gamescriptVersion = null;
    let gamescriptName = null;
    let grfs = [];
    let calendarDate = null;
    let calendarStart = null;
    let companiesMax = null;
    let companiesOn = null;
    let newgrfSerialisation = 0;

    if (version >= 7) ticksPlaying = readU64('ticks_playing');
    if (version >= 6) {
        newgrfSerialisation = readU8('newgrf_serialisation');
        if (newgrfSerialisation > 1) throw rangeError('newgrf_serialisation must be 0 or 1.');
    }
    if (version >= 5) {
        gamescriptVersion = readI32('gamescript_version');
        gamescriptName = readCString('gamescript_name');
    }
    if (version >= 4) {
        const count = readU8('num_grfs');
        grfs = [];
        for (let index = 0; index < count; index++) {
            requireBytes(20, `GRF ${index}`);
            const grfid = buffer.toString('hex', offset, offset + 4);
            offset += 4;
            const engine_md5 = buffer.toString('hex', offset, offset + 16);
            offset += 16;
            const name = newgrfSerialisation === 1 ? readCString(`GRF ${index} name`) : null;
            grfs.push({ grfid, engine_md5, name });
        }
    }
    if (version >= 3) {
        calendarDate = readU32('calendar_date');
        calendarStart = readU32('calendar_start');
    }
    if (version >= 2) {
        companiesMax = readU8('companies_max');
        companiesOn = readU8('companies_on');
        readU8('clients_max_legacy');
    }

    const serverName = readCString('server_name');
    const serverRevision = readCString('server_revision');
    const usePassword = readBool('use_password');
    const clientsMax = readU8('clients_max');
    const clientsOn = readU8('clients_on');
    const spectatorsOn = readU8('spectators_on');
    const mapWidth = decodeDimension(readU16('raw_map_width'), 'map width');
    const mapHeight = decodeDimension(readU16('raw_map_height'), 'map height');
    const landscape = readU8('landscape');
    const dedicated = readBool('dedicated');
    if (offset !== packetLength) throw rangeError('ServerGameInfo packet has unexpected trailing bytes.');

    return {
        version,
        ticksPlaying,
        gamescriptVersion,
        gamescriptName,
        grfs,
        calendarDate,
        calendarStart,
        companiesMax,
        companiesOn,
        serverName,
        serverRevision,
        usePassword,
        clientsMax,
        clientsOn,
        spectatorsOn,
        mapWidth,
        mapHeight,
        landscape,
        dedicated,
    };
}

export function queryGameInfo({ host = '127.0.0.1', port, timeoutMs = 2000 } = {}) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.reject(new TypeError('port must be an integer from 1 to 65535.'));
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.reject(new TypeError('timeoutMs must be positive.'));

    return new Promise((resolve, reject) => {
        const socket = net.createConnection({ host, port });
        let settled = false;
        let chunks = [];
        let received = 0;
        let expectedLength = null;
        const timer = setTimeout(() => finish(new Error(`Game-info query timed out after ${timeoutMs} ms.`)), timeoutMs);
        timer.unref?.();

        const finish = (error, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.removeAllListeners();
            socket.destroy();
            if (error) reject(error);
            else resolve(value);
        };

        socket.once('connect', () => socket.write(Buffer.from([0x03, 0x00, PACKET_CLIENT_GAME_INFO])));
        socket.on('data', (chunk) => {
            chunks.push(chunk);
            received += chunk.length;
            const combined = Buffer.concat(chunks, received);
            if (expectedLength === null && combined.length >= 2) {
                expectedLength = combined.readUInt16LE(0);
                if (expectedLength < 3) return finish(rangeError('Received malformed game-info packet length.'));
            }
            if (expectedLength !== null && combined.length >= expectedLength) {
                try {
                    finish(null, decodeServerGameInfoPacket(combined.subarray(0, expectedLength)));
                } catch (error) {
                    finish(error);
                }
            }
        });
        socket.once('error', (error) => finish(error));
        socket.once('end', () => {
            if (!settled) finish(rangeError('Connection ended before a complete game-info packet arrived.'));
        });
        socket.once('close', () => {
            if (!settled) finish(new Error('Game-info connection closed before a response arrived.'));
        });
    });
}

export function verifyGameInfoMatchesRoom(gameInfo, { expectedRevision = null, expectedManifest = null } = {}) {
    const reasons = [];
    if (!gameInfo || typeof gameInfo !== 'object') return { ok: false, reasons: ['Game-info response is missing.'] };
    if (gameInfo.dedicated !== true) reasons.push('Server is not dedicated.');
    if (typeof expectedRevision === 'string' && expectedRevision.length > 0 && gameInfo.serverRevision !== expectedRevision) {
        reasons.push(`Server revision mismatch (expected ${expectedRevision}, received ${String(gameInfo.serverRevision)}).`);
    }
    if (expectedManifest !== null && expectedManifest !== undefined) {
        const expected = Array.isArray(expectedManifest?.newgrfs) ? expectedManifest.newgrfs : null;
        const actual = Array.isArray(gameInfo.grfs) ? gameInfo.grfs : null;
        if (!expected || !actual || expected.length !== actual.length) {
            reasons.push('NewGRF list length does not match the room manifest.');
        } else {
            const counts = new Map();
            for (const grf of actual) {
                const key = `${String(grf?.grfid ?? '').toLowerCase()}:${String(grf?.engine_md5 ?? '').toLowerCase()}`;
                counts.set(key, (counts.get(key) ?? 0) + 1);
            }
            for (const grf of expected) {
                const key = `${String(grf?.grfid ?? '').toLowerCase()}:${String(grf?.engine_md5 ?? '').toLowerCase()}`;
                const remaining = counts.get(key) ?? 0;
                if (remaining === 0) {
                    reasons.push(`Required NewGRF ${key} is missing or mismatched.`);
                } else {
                    counts.set(key, remaining - 1);
                }
            }
        }
    }
    return { ok: reasons.length === 0, reasons };
}
