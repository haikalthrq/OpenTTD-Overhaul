import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';

export const VALID_SAVE_MAGICS = Object.freeze(['OTTS', 'OTTX', 'OTTZ', 'OTTD', 'OTTN']);

export function sanitizeIniString(value, maxLen = 64) {
    const limit = Number.isFinite(maxLen) ? Math.max(0, Math.floor(maxLen)) : 64;
    return String(value ?? '')
        .replace(/[\r\n\0\[\]"=;#\u0000-\u001f\u007f]/g, '')
        .trim()
        .slice(0, limit);
}

export function mapDimensionToLog2(size, { allowSmallMapForTest = false } = {}) {
    if (!Number.isInteger(size) || size <= 0) throw new RangeError('Map dimension must be a positive integer.');
    if ([256, 512, 1024].includes(size)) return Math.log2(size);
    if (allowSmallMapForTest && [64, 128].includes(size)) return Math.log2(size);
    throw new RangeError(`Unsupported map dimension: ${size}.`);
}

function integerInRange(value, min, max, label) {
    if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(`${label} must be an integer from ${min} to ${max}.`);
    return value;
}

function normalizeNewgrfFiles(files) {
    if (!Array.isArray(files)) throw new TypeError('newgrfFiles must be an array.');
    return files.map((file, index) => {
        if (!file || typeof file !== 'object') throw new TypeError(`newgrfFiles[${index}] must be an object.`);
        const grfid = String(file.grfid ?? '').toLowerCase();
        const engineMd5 = String(file.engine_md5 ?? '').toLowerCase();
        const filename = file.filename;
        if (!/^[a-f0-9]{8}$/.test(grfid) || grfid === '00000000' || grfid === 'ffffffff') throw new TypeError(`newgrfFiles[${index}].grfid is invalid.`);
        if (!/^[a-f0-9]{32}$/.test(engineMd5) || /^0+$/.test(engineMd5)) throw new TypeError(`newgrfFiles[${index}].engine_md5 is invalid.`);
        if (typeof filename !== 'string' || filename.length === 0 || filename.length > 128 || filename.startsWith('/') || filename.includes('\\') || filename.split('/').some((part) => part === '' || part === '.' || part === '..' || part.includes('..')) || /[\r\n\0\u0000-\u001f\u007f]/.test(filename)) {
            throw new TypeError(`newgrfFiles[${index}].filename must be a safe relative path.`);
        }
        const params = file.params ?? [];
        if (!Array.isArray(params) || params.some((value) => !Number.isSafeInteger(value) || value < 0 || value > 0xffffffff)) {
            throw new TypeError(`newgrfFiles[${index}].params must be an array of uint32 values.`);
        }
        return { grfid, engineMd5, filename, params };
    });
}

export function renderDedicatedConfig({
    room,
    preset,
    newgrfFiles = [],
    savegameFormat = 'zstd',
    autosaveIntervalMinutes = 5,
    maxNumAutosaves = 6,
    serverPort,
    spectatorPort = 0,
    allowSmallMapForTest = false,
} = {}) {
    if (!room || typeof room !== 'object') throw new TypeError('room is required.');
    if (!preset || typeof preset !== 'object') throw new TypeError('preset is required.');
    if (!['zstd', 'lzma'].includes(savegameFormat)) throw new TypeError('savegameFormat must be zstd or lzma.');
    integerInRange(autosaveIntervalMinutes, 0, 65535, 'autosaveIntervalMinutes');
    integerInRange(maxNumAutosaves, 0, 65535, 'maxNumAutosaves');
    integerInRange(serverPort, 1, 65535, 'serverPort');
    integerInRange(spectatorPort, 0, 65535, 'spectatorPort');
    if (spectatorPort !== 0 && spectatorPort === serverPort) throw new RangeError('spectatorPort must be distinct from serverPort.');
    const mapX = mapDimensionToLog2(room.map_width, { allowSmallMapForTest });
    const mapY = mapDimensionToLog2(room.map_height, { allowSmallMapForTest });
    const landscapeByName = { temperate: 0, arctic: 1, tropic: 2, toyland: 3 };
    const landscape = typeof room.landscape === 'number' ? integerInRange(room.landscape, 0, 3, 'landscape') : landscapeByName[room.landscape];
    if (landscape === undefined) throw new TypeError('room.landscape is invalid.');
    const startYear = integerInRange(room.starting_year, 0, 9999, 'starting_year');
    const maxPlayers = integerInRange(room.max_players, 1, 255, 'max_players');
    const safeRoomName = sanitizeIniString(room.name, 64);
    const safeFiles = normalizeNewgrfFiles(newgrfFiles);
    const expected = Array.isArray(preset.newgrfs) ? preset.newgrfs : [];
    if (safeFiles.length !== expected.length) throw new TypeError('newgrfFiles must contain exactly the preset NewGRFs.');
    const expectedCounts = new Map(expected.map((grf) => [`${String(grf.grfid).toLowerCase()}:${String(grf.engine_md5).toLowerCase()}`, 1]));
    for (const file of safeFiles) {
        const key = `${file.grfid}:${file.engineMd5}`;
        if (!expectedCounts.has(key)) throw new TypeError(`Unexpected NewGRF ${key}.`);
        expectedCounts.delete(key);
    }

    const lines = [
        '[misc]',
        'graphicsset = OpenGFX',
        'soundsset = "NoSound"',
        'musicset = "NoMusic"',
        `savegame_format = "${savegameFormat}"`,
        '',
        '[gui]',
        `autosave_interval = ${autosaveIntervalMinutes}`,
        'autosave_realtime = true',
        `max_num_autosaves = ${maxNumAutosaves}`,
        'keep_all_autosave = false',
        'pause_on_newgame = false',
        '',
        '[game_creation]',
        `map_x = ${mapX}`,
        `map_y = ${mapY}`,
        `landscape = ${landscape}`,
        `starting_year = ${startYear}`,
        '',
        '[network]',
        'server_game_type = local',
        `server_name = ${safeRoomName}`,
        `max_clients = ${maxPlayers}`,
        `max_companies = ${Math.min(maxPlayers, 15)}`,
        'min_active_clients = 0',
        'pause_on_join = false',
        `server_port = ${serverPort}`,
        `spectator_port = ${spectatorPort}`,
        'server_admin_port = 0',
        'allow_insecure_admin_login = false',
        'reload_cfg = false',
        '',
        '[newgrf]',
    ];
    for (const file of safeFiles) lines.push(`${file.grfid}|${file.engineMd5}|${file.filename} = ${file.params.join(' ')}`);
    return `${lines.join('\n')}\n`;
}

function containerPath(worldDir, inputPath, label) {
    const absoluteWorld = path.resolve(worldDir);
    const absoluteInput = path.resolve(inputPath);
    const relative = path.relative(absoluteWorld, absoluteInput);
    if (!relative || relative === '.' || relative.startsWith('..') || path.isAbsolute(relative)) {
        if (relative === '.') return '/world';
        throw new TypeError(`${label} must be inside worldDir.`);
    }
    return path.posix.join('/world', relative.split(path.sep).join('/'));
}

export function buildDockerRunSpec({
    image,
    worldDir,
    gamePort,
    spectatorPort = 0,
    configPath,
    snapshotPath = null,
    uid = 1000,
    gid = 1000,
    cpus = '1.0',
    memoryMb = 512,
    pidsLimit = 64,
} = {}) {
    if (typeof image !== 'string' || image.trim() === '' || /[\r\n\0]/.test(image)) throw new TypeError('image is required.');
    if (typeof worldDir !== 'string' || !path.isAbsolute(worldDir)) throw new TypeError('worldDir must be absolute.');
    if (uid === 0 || gid === 0 || !Number.isInteger(uid) || uid < 1 || !Number.isInteger(gid) || gid < 1) throw new RangeError('Docker uid and gid must be positive non-root integers.');
    integerInRange(gamePort, 1, 65535, 'gamePort');
    integerInRange(spectatorPort, 0, 65535, 'spectatorPort');
    if (spectatorPort !== 0 && spectatorPort === gamePort) throw new RangeError('spectatorPort must be distinct from gamePort.');
    if (typeof configPath !== 'string' || !path.isAbsolute(configPath)) throw new TypeError('configPath must be absolute.');
    if (snapshotPath !== null && (typeof snapshotPath !== 'string' || !path.isAbsolute(snapshotPath))) throw new TypeError('snapshotPath must be null or absolute.');
    if (typeof cpus !== 'string' || !/^\d+(?:\.\d+)?$/.test(cpus)) throw new TypeError('cpus must be a positive decimal string.');
    integerInRange(memoryMb, 16, 1048576, 'memoryMb');
    integerInRange(pidsLimit, 1, 1048576, 'pidsLimit');
    const args = [
        'run', '--rm', '-i', '--user', `${uid}:${gid}`, '--cpus', cpus,
        '--memory', `${memoryMb}m`, '--pids-limit', String(pidsLimit), '--read-only',
        '--tmpfs', '/tmp:size=64m', '--cap-drop=ALL', '--security-opt=no-new-privileges',
        '-v', `${path.resolve(worldDir)}:/world:rw`,
        '-p', `127.0.0.1:${gamePort}:${gamePort}/tcp`,
        image,
        '-D', `0.0.0.0:${gamePort}`, '-c', containerPath(worldDir, configPath, 'configPath'), '-x',
    ];
    if (spectatorPort !== 0) args.splice(args.indexOf(image), 0, '-p', `127.0.0.1:${spectatorPort}:${spectatorPort}/tcp`);
    if (snapshotPath !== null) args.push('-g', containerPath(worldDir, snapshotPath, 'snapshotPath'));
    return { command: 'docker', args };
}

export async function verifySavegameFile(filePath) {
    let handle;
    try {
        const before = await lstat(filePath);
        if (!before.isFile() || before.isSymbolicLink()) return { ok: false, reason: 'Savegame is not a regular non-symlink file.' };
        if (before.size < 16) return { ok: false, reason: 'Savegame is smaller than 16 bytes.' };
        handle = await open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
        const after = await handle.stat();
        if (!after.isFile() || after.dev !== before.dev || after.ino !== before.ino) return { ok: false, reason: 'Savegame changed while opening.' };
        const bytes = await handle.readFile();
        if (bytes.length < 16) return { ok: false, reason: 'Savegame is smaller than 16 bytes.' };
        const magic = bytes.toString('ascii', 0, 4);
        if (!VALID_SAVE_MAGICS.includes(magic)) return { ok: false, reason: 'Savegame magic header is invalid.' };
        return {
            ok: true,
            size_bytes: bytes.length,
            sha256: createHash('sha256').update(bytes).digest('hex'),
            magic,
        };
    } catch (error) {
        return { ok: false, reason: error?.code === 'ENOENT' ? 'Savegame file is missing.' : `Unable to verify savegame: ${error.message}` };
    } finally {
        await handle?.close().catch(() => {});
    }
}
