import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRoomStore } from './store.mjs';
import { candidateNewgrfNames, getPresetById } from './presets.mjs';
import { buildDockerRunSpec, mapDimensionToLog2, renderDedicatedConfig, sanitizeIniString, verifySavegameFile } from './config_template.mjs';
import { decodeServerGameInfoPacket, queryGameInfo } from './game_query.mjs';
import { allocateLoopbackPort, createRoomOrchestrator } from './orchestrator.mjs';

const binaryPath = '/mnt/openttd-build/build-server/openttd';
function resolveBasesetPath() {
    const basesetName = 'baseset/opengfx-7.1.tar';
    const configuredPath = process.env.OPENTTD_BASESET_PATH;
    if (configuredPath && fs.existsSync(configuredPath)) return configuredPath;

    const configuredDirectory = process.env.OPENTTD_STAGED_WEB_DIR;
    if (configuredDirectory) {
        const configuredBaseset = path.join(configuredDirectory, basesetName);
        if (fs.existsSync(configuredBaseset)) return configuredBaseset;
    }

    const candidates = [];
    for (const [root, prefix] of [
        ['/mnt/openttd-build', 'staged-web-'],
        ['/mnt/openttd-prod/builds', 'bundle-'],
    ]) {
        if (!fs.existsSync(root)) continue;
        for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
            if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
            const directory = path.join(root, entry.name);
            const basesetPath = path.join(directory, basesetName);
            if (fs.existsSync(basesetPath)) candidates.push({ basesetPath, mtimeMs: fs.statSync(directory).mtimeMs });
        }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return candidates[0]?.basesetPath ?? '/mnt/openttd-build/staged-web-d3/baseset/opengfx-7.1.tar';
}

const expectedRevision = fs.existsSync(binaryPath)
    ? (/OpenTTD\s+(\S+)/.exec(execFileSync(binaryPath, ['-h'], { encoding: 'utf8' }))?.[1] ?? 'jgrpp-0.74.0-15-g842467569')
    : 'jgrpp-0.74.0-15-g842467569';
const ownerOptions = {
    uid: typeof process.getuid === 'function' && process.getuid() === 0 ? 1000 : process.getuid?.() ?? 1000,
    gid: typeof process.getgid === 'function' && process.getgid() === 0 ? 1000 : process.getgid?.() ?? 1000,
};

function makeServerGameInfoPacket({ version = 7, revision = 'test-revision', dedicated = true, grfs = [], serialisation = 0, clientsOn = 0, companiesOn = 0, spectatorsOn = 0 } = {}) {
    const parts = [];
    const u8 = (value) => { const buffer = Buffer.alloc(1); buffer.writeUInt8(value); parts.push(buffer); };
    const u16 = (value) => { const buffer = Buffer.alloc(2); buffer.writeUInt16LE(value); parts.push(buffer); };
    const u32 = (value) => { const buffer = Buffer.alloc(4); buffer.writeUInt32LE(value); parts.push(buffer); };
    const i32 = (value) => { const buffer = Buffer.alloc(4); buffer.writeInt32LE(value); parts.push(buffer); };
    const u64 = (value) => { const buffer = Buffer.alloc(8); buffer.writeBigUInt64LE(BigInt(value)); parts.push(buffer); };
    const cstr = (value) => parts.push(Buffer.from(`${value}\0`, 'utf8'));
    parts.push(Buffer.from([0, 0, 6]));
    u8(version);
    if (version >= 7) u64(9001);
    if (version >= 6) u8(serialisation);
    if (version >= 5) { i32(12); cstr('Script'); }
    if (version >= 4) {
        u8(grfs.length);
        for (const grf of grfs) {
            parts.push(Buffer.from(grf.grfid, 'hex'));
            parts.push(Buffer.from(grf.engine_md5, 'hex'));
            if (serialisation === 1) cstr(grf.name ?? '');
        }
    }
    if (version >= 3) { u32(123); u32(100); }
    if (version >= 2) { u8(15); u8(companiesOn); u8(15); }
    cstr('Test Room');
    cstr(revision);
    u8(0);
    u8(15);
    u8(clientsOn);
    u8(spectatorsOn);
    u16(256);
    u16(512);
    u8(1);
    u8(dedicated ? 1 : 0);
    const body = Buffer.concat(parts);
    body.writeUInt16LE(body.length, 0);
    return body;
}

function createFixtureRoom(store, name = 'Orchestrator Test Room', presetId = 'p0-vanilla', extraOptions = {}, ownerId = null) {
    const session = ownerId ? null : store.createUserSession({ displayName: 'Room Owner' });
    return store.createRoomIdempotent({
        ownerId: ownerId ?? session.user.user_id,
        idempotencyKey: `room-${Math.random().toString(16).slice(2)}`,
        options: { name, preset_id: presetId, map_width: 256, map_height: 256, landscape: 'temperate', starting_year: 1970, max_players: 8, ...extraOptions },
    }).room;
}

function makeFakeChild(cwd, pid, { saveDelayMs = 0 } = {}) {
    const child = new EventEmitter();
    child.pid = pid;
    child.exited = false;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    Object.assign(child.stdin, {
        destroyed: false,
        write(command) {
            const save = command.match(/^save ([^\r\n]+)\r?\n$/);
            if (save) {
                const filename = path.join(cwd, 'save', `${save[1]}.sav`);
                void (async () => {
                    await writeFile(filename, Buffer.from('OTTS-incomplete-data'));
                    if (saveDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, saveDelayMs));
                    const bytes = Buffer.from('OTTS-final-save-data');
                    await writeFile(filename, bytes);
                    child.stdout.emit('data', `Map successfully saved to ${save[1]}.sav\n`);
                })().catch(() => {});
            } else if (command === 'quit\n') {
                queueMicrotask(() => child.exit(null, 'SIGTERM'));
            }
            return true;
        },
    });
    child.exit = (code = null, signal = null) => {
        if (child.exited) return;
        child.exited = true;
        child.emit('exit', code, signal);
    };
    child.kill = (signal = 'SIGTERM') => {
        queueMicrotask(() => child.exit(null, signal));
        return true;
    };
    return child;
}

function makeFakeSpawner({ saveDelayMs = 0 } = {}) {
    const children = [];
    const calls = [];
    const spawnImpl = (command, args, spawnOptions) => {
        calls.push({ command, args, spawnOptions });
        const child = makeFakeChild(spawnOptions.cwd, 2000 + children.length, { saveDelayMs });
        children.push(child);
        return child;
    };
    return { children, calls, spawnImpl };
}

function readyInfo(overrides = {}) {
    return {
        version: 7, ticksPlaying: 1, gamescriptVersion: 0, gamescriptName: '', grfs: [],
        calendarDate: 1, calendarStart: 1, companiesMax: 8, companiesOn: 0,
        serverName: 'Test', serverRevision: 'test-revision', usePassword: false,
        clientsMax: 8, clientsOn: 0, spectatorsOn: 0, mapWidth: 256, mapHeight: 256,
        landscape: 0, dedicated: true, ...overrides,
    };
}

async function makeOrchestratorFixture({ queryInfo = readyInfo(), saveDelayMs = 0, ...overrides } = {}) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'room-orchestrator-test-'));
    const store = createRoomStore();
    const room = createFixtureRoom(store);
    const spawner = makeFakeSpawner({ saveDelayMs });
    const orchestrator = createRoomOrchestrator({
        store,
        dataRoot: path.join(root, 'data'),
        basesetPath: path.join(root, 'missing-opengfx.tar'),
        expectedRevision: 'test-revision',
        readyTimeoutMs: 60,
        readyPollIntervalMs: 5,
        autosaveIntervalMs: 0,
        healthPollIntervalMs: 0,
        idleTimeoutMs: 100000,
        ...ownerOptions,
        spawnImpl: spawner.spawnImpl,
        queryGameInfoImpl: async () => typeof queryInfo === 'function' ? queryInfo() : queryInfo,
        ...overrides,
    });
    return { root, store, room, spawner, orchestrator };
}

async function waitForSnapshotCount(store, roomId, count = 1, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (store.listSnapshots(roomId).filter((snapshot) => snapshot.verified === 1).length >= count) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for ${count} verified snapshot(s).`);
}

test('decodes a captured 75-byte ServerGameInfo packet and versioned NewGRFs', () => {
    const captured75ByteHex = [
        '4b0006', '07', '0000000000000000', '00', '00000000', '00', '00',
        '7b000000', '64000000', '0f020f', '526f6f6d4f6e6500',
        '6a677270702d302e37342e302d31352d6738343234363735363900',
        '00080000', '0001', '0001', '0001',
    ].join('');
    const captured = Buffer.from(captured75ByteHex, 'hex');
    assert.equal(captured.length, 75);
    const decoded = decodeServerGameInfoPacket(captured);
    assert.equal(decoded.version, 7);
    assert.equal(decoded.serverName, 'RoomOne');
    assert.equal(decoded.serverRevision, 'jgrpp-0.74.0-15-g842467569');
    assert.equal(decoded.mapWidth, 256);
    assert.equal(decoded.dedicated, true);

    const multi = decodeServerGameInfoPacket(makeServerGameInfoPacket({
        serialisation: 1,
        grfs: [
            { grfid: '12345678', engine_md5: '0123456789abcdef0123456789abcdef', name: 'First GRF' },
            { grfid: '89abcdef', engine_md5: 'fedcba9876543210fedcba9876543210', name: 'Second GRF' },
        ],
    }));
    assert.deepEqual(multi.grfs, [
        { grfid: '12345678', engine_md5: '0123456789abcdef0123456789abcdef', name: 'First GRF' },
        { grfid: '89abcdef', engine_md5: 'fedcba9876543210fedcba9876543210', name: 'Second GRF' },
    ]);
    assert.throws(() => decodeServerGameInfoPacket(captured.subarray(0, captured.length - 1)), RangeError);
    const wrongType = Buffer.from(captured);
    wrongType[2] = 7;
    assert.throws(() => decodeServerGameInfoPacket(wrongType), RangeError);
});

test('renders a constrained local-only config and verifies savegame headers', async (t) => {
    const vanilla = getPresetById('p0-vanilla');
    const room = { name: 'Room]\nserver_game_type = public', map_width: 256, map_height: 512, landscape: 'temperate', starting_year: 1970, max_players: 16 };
    const config = renderDedicatedConfig({ room, preset: vanilla, serverPort: 12345 });
    assert.match(config, /spectator_port = 0/);
    assert.match(renderDedicatedConfig({ room, preset: vanilla, serverPort: 12345, spectatorPort: 12346 }), /spectator_port = 12346/);
    assert.match(config, /server_game_type = local/);
    assert.match(config, /server_name = Roomserver_game_type  public/);
    assert.doesNotMatch(config, /server_game_type = public/);
    assert.equal(sanitizeIniString('x\r\n[]"=;#\0y'), 'xy');
    assert.equal(mapDimensionToLog2(512), 9);
    assert.equal(mapDimensionToLog2(64, { allowSmallMapForTest: true }), 6);
    assert.throws(() => mapDimensionToLog2(64), RangeError);
    assert.throws(() => buildDockerRunSpec({ image: 'openttd:test', worldDir: '/tmp/world', gamePort: 12345, configPath: '/tmp/world/openttd.cfg', uid: 0, gid: 1000 }), RangeError);
    assert.throws(() => renderDedicatedConfig({ room, preset: getPresetById('p1-ogfx-rv'), serverPort: 12345, newgrfFiles: [] }), /exactly the preset/);

    const root = await mkdtemp(path.join(os.tmpdir(), 'room-save-check-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (const magic of ['OTTS', 'OTTX']) {
        const filename = path.join(root, `${magic}.sav`);
        await writeFile(filename, Buffer.from(`${magic}0123456789ab`));
        const result = await verifySavegameFile(filename);
        assert.equal(result.ok, true);
        assert.equal(result.magic, magic);
        assert.equal(result.size_bytes, 16);
        assert.match(result.sha256, /^[a-f0-9]{64}$/);
    }
    const bogus = path.join(root, 'bogus.sav');
    await writeFile(bogus, Buffer.from('NOPE0123456789ab'));
    assert.equal((await verifySavegameFile(bogus)).ok, false);
});

test('concurrent startRoom and wakeRoom share one spawn and readiness gate rejects mismatches', async (t) => {
    const fixture = await makeOrchestratorFixture();
    t.after(async () => { await fixture.orchestrator.shutdownAll(); fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); });
    const [started, woken] = await Promise.all([
        fixture.orchestrator.startRoom(fixture.room.room_id),
        fixture.orchestrator.wakeRoom(fixture.room.room_id),
    ]);
    assert.equal(started.port, woken.port);
    assert.notEqual(started.port, started.spectatorPort);
    assert.ok(Number.isInteger(started.spectatorPort));
    assert.equal(fixture.spawner.calls.length, 1);
    assert.equal(fixture.store.getRoomInternal(fixture.room.room_id).status, 'ready');
    assert.deepEqual(fixture.orchestrator.resolveRegisteredTarget(fixture.room.room_id), {
        host: '127.0.0.1', port: started.port, spectatorPort: started.spectatorPort, room_id: fixture.room.room_id, world_id: fixture.room.world_id,
    });

    const mismatch = await makeOrchestratorFixture({ queryInfo: readyInfo({ serverRevision: 'wrong-revision' }), readyTimeoutMs: 25 });
    t.after(async () => { await mismatch.orchestrator.shutdownAll(); mismatch.store.close(); await rm(mismatch.root, { recursive: true, force: true }); });
    await assert.rejects(mismatch.orchestrator.startRoom(mismatch.room.room_id), /readiness failed.*revision mismatch/i);
    assert.equal(mismatch.store.getRoomInternal(mismatch.room.room_id).status, 'error');
    assert.equal(mismatch.orchestrator.resolveRegisteredTarget(mismatch.room.room_id), null);

    const grfMismatch = await makeOrchestratorFixture({ queryInfo: readyInfo({ grfs: [{ grfid: '12345678', engine_md5: '0123456789abcdef0123456789abcdef' }] }), readyTimeoutMs: 25 });
    t.after(async () => { await grfMismatch.orchestrator.shutdownAll(); grfMismatch.store.close(); await rm(grfMismatch.root, { recursive: true, force: true }); });
    await assert.rejects(grfMismatch.orchestrator.startRoom(grfMismatch.room.room_id), /readiness failed.*NewGRF/i);
    assert.equal(grfMismatch.store.getRoomInternal(grfMismatch.room.room_id).status, 'error');
});

test('wake requested during saving waits for pre_sleep verification and restores that snapshot', async (t) => {
    const fixture = await makeOrchestratorFixture();
    t.after(async () => { await fixture.orchestrator.shutdownAll(); fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); });
    await fixture.orchestrator.startRoom(fixture.room.room_id);
    const sleeping = fixture.orchestrator.sleepRoom(fixture.room.room_id);
    for (let attempt = 0; attempt < 100 && fixture.store.getRoomInternal(fixture.room.room_id).status !== 'saving'; attempt++) await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(fixture.store.getRoomInternal(fixture.room.room_id).status, 'saving');
    const waking = fixture.orchestrator.wakeRoom(fixture.room.room_id);
    await sleeping;
    const ready = await waking;
    assert.equal(ready.status, 'ready');
    assert.equal(fixture.spawner.calls.length, 2);
    const snapshot = fixture.store.getLatestVerifiedSnapshot(fixture.room.room_id);
    assert.equal(snapshot.trigger, 'pre_sleep');
    assert.ok(fixture.spawner.calls[1].args.includes('-g'));
    assert.match(fixture.spawner.calls[1].args[fixture.spawner.calls[1].args.indexOf('-g') + 1], /snapshot-.*\.sav$/);
    assert.equal(fixture.store.getRoomInternal(fixture.room.room_id).status, 'ready');
});

test('wake refuses a missing verified snapshot instead of starting a blank map', async (t) => {
    const fixture = await makeOrchestratorFixture();
    t.after(async () => { await fixture.orchestrator.shutdownAll(); fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); });
    const snapshot = fixture.store.recordSnapshot({
        room_id: fixture.room.room_id,
        world_id: fixture.room.world_id,
        world_generation: fixture.room.world_generation,
        filename: 'gone.sav',
        rel_path: 'save/gone.sav',
        sha256: 'a'.repeat(64),
        size_bytes: 16,
        trigger: 'manual',
        verified: true,
        manifest_json: {},
    });
    fixture.store.updateRoomState(fixture.room.room_id, { status: 'sleeping', last_snapshot_id: snapshot.snapshot_id });
    await assert.rejects(fixture.orchestrator.wakeRoom(fixture.room.room_id), /Verified snapshot missing or corrupted; refusing blank map fallback\./);
    assert.equal(fixture.spawner.calls.length, 0);
    assert.equal(fixture.store.getRoomInternal(fixture.room.room_id).status, 'error');
    assert.equal(fixture.store.getRoomInternal(fixture.room.room_id).last_error, 'Verified snapshot missing or corrupted; refusing blank map fallback.');
});

test('a previously ready room refuses blank-map recovery after its snapshots disappear', async (t) => {
    const fixture = await makeOrchestratorFixture();
    t.after(async () => { await fixture.orchestrator.shutdownAll(); fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); });
    await fixture.orchestrator.startRoom(fixture.room.room_id);
    await waitForSnapshotCount(fixture.store, fixture.room.room_id);
    const snapshot = fixture.store.listSnapshots(fixture.room.room_id)[0];
    const absolute = path.join(fixture.root, 'data', 'worlds', fixture.room.world_id, snapshot.rel_path);
    await fixture.orchestrator.stopRoom(fixture.room.room_id);
    fixture.store.updateRoomState(fixture.room.room_id, { status: 'sleeping' });
    await rm(absolute, { force: true });
    await assert.rejects(
        fixture.orchestrator.wakeRoom(fixture.room.room_id),
        /Verified snapshot missing or corrupted; refusing blank map fallback\./,
    );
    const room = fixture.store.getRoomInternal(fixture.room.room_id);
    assert.equal(room.status, 'error');
    assert.equal(room.last_error, 'Verified snapshot missing or corrupted; refusing blank map fallback.');
    assert.equal(fixture.spawner.calls.length, 1);
    assert.equal(fixture.store.acquireWorldLock(fixture.room.world_id, 'h1-lock-release-check', 1000), true);
    fixture.store.releaseWorldLock(fixture.room.world_id, 'h1-lock-release-check');
});

test('save waits for OpenTTD confirmation and wake falls back to an older verified snapshot', async (t) => {
    const fixture = await makeOrchestratorFixture({ saveDelayMs: 350 });
    t.after(async () => { await fixture.orchestrator.shutdownAll(); fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); });
    await fixture.orchestrator.startRoom(fixture.room.room_id);
    await waitForSnapshotCount(fixture.store, fixture.room.room_id);

    let settled = false;
    const slowSave = fixture.orchestrator.saveSnapshot(fixture.room.room_id, 'manual').finally(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 275));
    assert.equal(settled, false, 'snapshot must wait for the delayed server confirmation line');
    const newest = await slowSave;
    const newestPath = path.join(fixture.root, 'data', 'worlds', fixture.room.world_id, newest.rel_path);
    assert.equal((await verifySavegameFile(newestPath)).sha256, newest.sha256);

    const history = fixture.store.listSnapshots(fixture.room.room_id);
    const older = history.find((snapshot) => snapshot.snapshot_id !== newest.snapshot_id);
    assert.ok(older);
    await writeFile(newestPath, Buffer.from('OTTS-corrupted-save-data'));
    await fixture.orchestrator.stopRoom(fixture.room.room_id);
    fixture.store.updateRoomState(fixture.room.room_id, { status: 'sleeping' });
    const restarted = await fixture.orchestrator.wakeRoom(fixture.room.room_id);
    assert.equal(restarted.status, 'ready');
    const args = fixture.spawner.calls[1].args;
    const gamePath = args[args.indexOf('-g') + 1];
    assert.ok(gamePath.endsWith(path.basename(older.rel_path)));
});

test('reconcileOnStartup clears stale room state and selects sleeping or error from disk snapshots', async (t) => {
    const fixture = await makeOrchestratorFixture();
    t.after(async () => { await fixture.orchestrator.shutdownAll(); fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); });
    const missing = createFixtureRoom(fixture.store, 'Stale Room Without Snapshot');
    fixture.store.updateRoomState(fixture.room.room_id, {
        status: 'ready', server_host: '127.0.0.1', server_port: 3979,
        clients_on: 3, companies_on: 2, spectators_on: 1,
    });
    fixture.store.updateRoomState(missing.room_id, {
        status: 'saving', server_host: '127.0.0.1', server_port: 3980,
        clients_on: 2, companies_on: 1, spectators_on: 1,
    });
    const worldDir = path.join(fixture.root, 'data', 'worlds', fixture.room.world_id);
    await mkdir(path.join(worldDir, 'save'), { recursive: true });
    const file = path.join(worldDir, 'save', 'reconcile.sav');
    await writeFile(file, Buffer.from('OTTS-reconcile-snapshot'));
    const verified = await verifySavegameFile(file);
    const snapshot = fixture.store.recordSnapshot({
        room_id: fixture.room.room_id, world_id: fixture.room.world_id,
        world_generation: fixture.room.world_generation, filename: 'reconcile.sav',
        rel_path: 'save/reconcile.sav', sha256: verified.sha256, size_bytes: verified.size_bytes,
        trigger: 'manual', verified: true, manifest_json: {},
    });
    fixture.store.updateRoomState(fixture.room.room_id, { last_snapshot_id: snapshot.snapshot_id });

    const result = await fixture.orchestrator.reconcileOnStartup();
    assert.equal(result.reconciled, 2);
    const recovered = fixture.store.getRoomInternal(fixture.room.room_id);
    assert.equal(recovered.status, 'sleeping');
    assert.equal(recovered.server_host, null);
    assert.equal(recovered.server_port, null);
    assert.equal(recovered.clients_on, 0);
    assert.equal(recovered.companies_on, 0);
    assert.equal(recovered.spectators_on, 0);
    const failed = fixture.store.getRoomInternal(missing.room_id);
    assert.equal(failed.status, 'error');
    assert.equal(failed.last_error, 'Platform restarted unexpectedly before a verified snapshot existed.');
});

test('world-lock renewal failure removes routing and persists error before terminating the child', async (t) => {
    const fixture = await makeOrchestratorFixture({ lockTtlMs: 3000 });
    t.after(async () => { await fixture.orchestrator.shutdownAll(); fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); });
    await fixture.orchestrator.startRoom(fixture.room.room_id);
    const child = fixture.spawner.children[0];
    let observedAtKill = null;
    const originalKill = child.kill;
    child.kill = (signal) => {
        observedAtKill = {
            target: fixture.orchestrator.resolveRegisteredTarget(fixture.room.room_id),
            room: fixture.store.getRoomInternal(fixture.room.room_id),
            signal,
        };
        return originalKill(signal);
    };
    fixture.store.renewWorldLock = () => { throw new Error('simulated lock failure'); };
    const deadline = Date.now() + 1500;
    while (!observedAtKill && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(observedAtKill);
    assert.equal(observedAtKill.target, null);
    assert.equal(observedAtKill.room.status, 'error');
    assert.equal(observedAtKill.room.last_error, 'Lost exclusive world writer lock.');
    assert.equal(observedAtKill.signal, 'SIGTERM');
});

test('idle sleep rechecks activity and leaves the room ready after a recent ticket', async (t) => {
    let time = 1000;
    const fixture = await makeOrchestratorFixture({
        now: () => time,
        idleTimeoutMs: 1000,
        healthPollIntervalMs: 0,
    });
    t.after(async () => { await fixture.orchestrator.shutdownAll(); fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); });
    await fixture.orchestrator.startRoom(fixture.room.room_id);
    time = 1999;
    fixture.orchestrator.markRoomActivity(fixture.room.room_id);
    const result = await fixture.orchestrator.sleepRoom(fixture.room.room_id, { idleCheck: true });
    assert.equal(result.skipped, true);
    assert.equal(fixture.store.getRoomInternal(fixture.room.room_id).status, 'ready');
    assert.ok(fixture.orchestrator.resolveRegisteredTarget(fixture.room.room_id));
});

test('source_snapshot_id copies and boots the verified seed savegame', async (t) => {
    const fixture = await makeOrchestratorFixture();
    t.after(async () => { await fixture.orchestrator.shutdownAll(); fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); });
    const source = fixture.room;
    const sourceDir = path.join(fixture.root, 'data', 'worlds', source.world_id);
    await mkdir(path.join(sourceDir, 'save'), { recursive: true });
    const sourcePath = path.join(sourceDir, 'save', 'source.sav');
    await writeFile(sourcePath, Buffer.from('OTTS-source-snapshot-valid'));
    const checked = await verifySavegameFile(sourcePath);
    const sourceSnapshot = fixture.store.recordSnapshot({
        room_id: source.room_id, world_id: source.world_id, world_generation: source.world_generation,
        filename: 'source.sav', rel_path: 'save/source.sav', sha256: checked.sha256,
        size_bytes: checked.size_bytes, trigger: 'manual', verified: true, manifest_json: {},
    });
    const seededRoom = createFixtureRoom(fixture.store, 'Snapshot Seeded Room', 'p0-vanilla', { source_snapshot_id: sourceSnapshot.snapshot_id }, source.owner_id);
    await fixture.orchestrator.startRoom(seededRoom.room_id);
    const args = fixture.spawner.calls[0].args;
    const seedPath = args[args.indexOf('-g') + 1];
    assert.ok(seedPath.endsWith(`seed_${sourceSnapshot.snapshot_id}.sav`));
    const seedSnapshot = fixture.store.getLatestVerifiedSnapshot(seededRoom.room_id);
    assert.equal(seedSnapshot.filename, `seed_${sourceSnapshot.snapshot_id}.sav`);
    assert.equal((await verifySavegameFile(path.join(fixture.root, 'data', 'worlds', seededRoom.world_id, seedSnapshot.rel_path))).sha256, sourceSnapshot.sha256);
});

test('maxRunningRooms rejects a new room with a coded 429 while the cap is occupied', async (t) => {
    const fixture = await makeOrchestratorFixture({ maxRunningRooms: 1 });
    t.after(async () => { await fixture.orchestrator.shutdownAll(); fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); });
    const second = createFixtureRoom(fixture.store, 'Second Capped Room');
    await fixture.orchestrator.startRoom(fixture.room.room_id);
    await assert.rejects(fixture.orchestrator.startRoom(second.room_id), (error) => error.code === 'MAX_RUNNING_ROOMS' && error.statusCode === 429);
    assert.equal(fixture.store.getRoomInternal(second.room_id).status, 'error');
    assert.match(fixture.store.getRoomInternal(second.room_id).last_error, /Active server capacity reached\. Please try again later\./);
});

test('deleted rooms reject start and wake without spawning a process', async (t) => {
    const fixture = await makeOrchestratorFixture();
    t.after(async () => { await fixture.orchestrator.shutdownAll(); fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); });
    fixture.store.deleteRoom(fixture.room.room_id, { user_id: fixture.room.owner_id });
    await assert.rejects(fixture.orchestrator.startRoom(fixture.room.room_id), (error) => error.code === 'ROOM_DELETED' && error.statusCode === 410);
    await assert.rejects(fixture.orchestrator.wakeRoom(fixture.room.room_id), (error) => error.code === 'ROOM_DELETED' && error.statusCode === 410);
    assert.equal(fixture.spawner.calls.length, 0);
});

test('NewGRF candidates include full digest names in shared order', () => {
    const candidates = candidateNewgrfNames({ grfid: '4f472b32', engine_md5: 'b46f2d7781158dd122f2e4b2afc9f38f' });
    assert.equal(candidates[2], '4f472b32-b46f2d7781158dd122f2e4b2afc9f38f.grf');
    assert.equal(candidates[7], '4f472b32_b46f2d7781158dd122f2e4b2afc9f38f.tar');
});

test('the real process spawn applies prlimit file-size and descriptor limits', async (t) => {
    if (!fs.existsSync('/usr/bin/prlimit')) return t.skip('/usr/bin/prlimit is unavailable.');
    const root = await mkdtemp(path.join(os.tmpdir(), 'room-prlimit-test-'));
    await chmod(root, 0o777);
    const argLog = path.join(root, 'argv.txt');
    const binary = path.join(root, 'fake-openttd');
    await writeFile(binary, `#!/bin/sh\nprintf 'fsize=%s\\nnofile=%s\\nfirst=%s\\n' "$(ulimit -f)" "$(ulimit -n)" "$1" > '${argLog}'\nsleep 2\n`, { mode: 0o755 });
    const store = createRoomStore();
    const room = createFixtureRoom(store, 'Prlimit Wrapper Test Room');
    const orchestrator = createRoomOrchestrator({
        store,
        dataRoot: path.join(root, 'data'),
        binaryPath: binary,
        basesetPath: path.join(root, 'missing-opengfx.tar'),
        expectedRevision: 'test-revision',
        readyTimeoutMs: 120,
        readyPollIntervalMs: 5,
        autosaveIntervalMs: 0,
        healthPollIntervalMs: 0,
        ...ownerOptions,
    });
    t.after(async () => { await orchestrator.shutdownAll(); store.close(); await rm(root, { recursive: true, force: true }); });
    await assert.rejects(orchestrator.startRoom(room.room_id));
    const args = await fs.promises.readFile(argLog, 'utf8');
    assert.match(args, /fsize=262144/);
    assert.match(args, /nofile=256/);
    assert.match(args, /first=-D/);
});

test('stdin EPIPE errors are handled after spawn', async (t) => {
    const fixture = await makeOrchestratorFixture();
    t.after(async () => { await fixture.orchestrator.shutdownAll(); fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); });
    await fixture.orchestrator.startRoom(fixture.room.room_id);
    const stdin = fixture.spawner.children[0].stdin;
    assert.ok(stdin.listenerCount('error') > 0);
    assert.doesNotThrow(() => stdin.emit('error', Object.assign(new Error('simulated EPIPE'), { code: 'EPIPE' })));
});

test('crash recovery restores verified snapshots and halts after the configured restart limit', async (t) => {
    const fixture = await makeOrchestratorFixture({ maxCrashRestarts: 2, crashWindowMs: 100000 });
    t.after(async () => { await fixture.orchestrator.shutdownAll(); fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }); });
    await fixture.orchestrator.startRoom(fixture.room.room_id);
    await fixture.orchestrator.saveSnapshot(fixture.room.room_id, 'manual');
    for (let spawnCount = 2; spawnCount <= 3; spawnCount++) {
        fixture.spawner.children[spawnCount - 2].kill('SIGKILL');
        for (let attempt = 0; attempt < 200 && fixture.spawner.children.length < spawnCount; attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
        for (let attempt = 0; attempt < 200 && fixture.store.getRoomInternal(fixture.room.room_id).status !== 'ready'; attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
        assert.equal(fixture.spawner.children.length, spawnCount);
        assert.equal(fixture.store.getRoomInternal(fixture.room.room_id).status, 'ready');
        assert.ok(fixture.spawner.calls[spawnCount - 1].args.includes('-g'));
    }
    fixture.spawner.children[2].kill('SIGKILL');
    for (let attempt = 0; attempt < 200 && fixture.store.getRoomInternal(fixture.room.room_id).status !== 'error'; attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(fixture.store.getRoomInternal(fixture.room.room_id).status, 'error');
    assert.equal(fixture.spawner.children.length, 3);
    assert.match(fixture.store.getRoomInternal(fixture.room.room_id).last_error, /crash limit exceeded/);
});

test('real dedicated binary supports query, verified sleep, wake, and crash recovery', { timeout: 90000 }, async (t) => {
    try {
        await allocateLoopbackPort();
    } catch (error) {
        if (error.code === 'EPERM') return t.skip('Sandbox denied loopback listen with EPERM.');
        throw error;
    }
    const root = await mkdtemp(path.join(os.tmpdir(), 'openttd-real-room-'));
    const store = createRoomStore();
    const room = createFixtureRoom(store, 'Real Binary Test Room');
    const orchestrator = createRoomOrchestrator({
        store,
        dataRoot: path.join(root, 'data'),
        binaryPath: '/mnt/openttd-build/build-server/openttd',
        basesetPath: resolveBasesetPath(),
        expectedRevision,
        readyTimeoutMs: 30000,
        readyPollIntervalMs: 150,
        autosaveIntervalMs: 0,
        healthPollIntervalMs: 0,
        idleTimeoutMs: 600000,
        ...ownerOptions,
    });
    t.after(async () => {
        await orchestrator.shutdownAll().catch(() => {});
        store.close();
        await rm(root, { recursive: true, force: true });
    });
    try {
        const first = await orchestrator.startRoom(room.room_id);
        const info = await queryGameInfo({ host: '127.0.0.1', port: first.port, timeoutMs: 3000 });
        assert.equal(info.serverRevision, expectedRevision);
        assert.equal(info.dedicated, true);
        assert.equal(store.getRoomInternal(room.room_id).status, 'ready');
        assert.deepEqual(orchestrator.resolveRegisteredTarget(room.room_id), {
            host: '127.0.0.1', port: first.port, spectatorPort: first.spectatorPort, room_id: room.room_id, world_id: room.world_id,
        });

        await orchestrator.sleepRoom(room.room_id);
        assert.equal(store.getRoomInternal(room.room_id).status, 'sleeping');
        assert.equal(orchestrator.resolveRegisteredTarget(room.room_id), null);
        const sleepSnapshot = store.getLatestVerifiedSnapshot(room.room_id);
        assert.equal(sleepSnapshot.trigger, 'pre_sleep');
        assert.equal(store.renewWorldLock(room.world_id, 'not-the-holder', 30000), false);

        const second = await orchestrator.wakeRoom(room.room_id);
        const secondInfo = await queryGameInfo({ host: '127.0.0.1', port: second.port, timeoutMs: 3000 });
        assert.equal(secondInfo.serverRevision, expectedRevision);
        assert.equal(secondInfo.dedicated, true);
        const secondChildPid = second.pid;
        process.kill(secondChildPid, 'SIGKILL');
        let recovered = null;
        for (let attempt = 0; attempt < 600; attempt++) {
            const current = store.getRoomInternal(room.room_id);
            const runtime = orchestrator.getRuntimeState(room.room_id);
            if (current.status === 'ready' && runtime.pid && runtime.pid !== secondChildPid) { recovered = runtime; break; }
            if (current.status === 'error') throw new Error(`Crash recovery failed: ${current.last_error}`);
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        assert.ok(recovered, 'server should recover from its verified snapshot');
        const recoveredInfo = await queryGameInfo({ host: '127.0.0.1', port: recovered.port, timeoutMs: 3000 });
        assert.equal(recoveredInfo.serverRevision, expectedRevision);
        assert.equal(recoveredInfo.dedicated, true);
        await orchestrator.shutdownAll();
        assert.equal(store.getRoomInternal(room.room_id).status, 'sleeping');
    } catch (error) {
        if (error.code === 'EPERM' || /EPERM/.test(error.message)) return t.skip(`Sandbox denied a loopback operation with EPERM: ${error.message}`);
        throw error;
    }
});
