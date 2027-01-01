import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs';
import { copyFile, chmod, chown, lstat, mkdir, readdir, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { buildDockerRunSpec, renderDedicatedConfig, verifySavegameFile } from './config_template.mjs';
import { queryGameInfo, verifyGameInfoMatchesRoom } from './game_query.mjs';
import { buildRoomManifestForRoom, candidateNewgrfNames, getPresetById } from './presets.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const safeWorldId = (value) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

function codedError(message, code, statusCode) {
    const error = new Error(message);
    error.code = code;
    error.statusCode = statusCode;
    return error;
}

function deletedRoomError() {
    return codedError('Room has been deleted and cannot be started.', 'ROOM_DELETED', 410);
}

export async function allocateLoopbackPort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
            const address = server.address();
            const port = address && typeof address === 'object' ? address.port : null;
            server.close((error) => error ? reject(error) : resolve(port));
        });
    });
}

function makeRuntime() {
    return {
        status: 'stopped', child: null, pid: null, port: null, spectatorPort: null, worldDir: null,
        idleSince: null, lastActivityAt: 0, crashTimes: [], queuedWake: false, startPromise: null,
        sleepPromise: null, exitPromise: null, exitSeen: false, exitInfo: null,
        lockAcquired: false, lockTimer: null, healthTimer: null, autosaveTimer: null,
        intentionalStop: false, consoleText: '', lastLaunchError: null,
    };
}

function runtimeInfo(room, runtime) {
    return {
        roomId: room.room_id,
        worldId: room.world_id,
        host: '127.0.0.1',
        port: runtime.port,
        spectatorPort: runtime.spectatorPort,
        pid: runtime.pid,
        status: runtime.status,
    };
}

function snapshotPathFor(worldDir, snapshot) {
    if (!snapshot || typeof snapshot.rel_path !== 'string') return null;
    const absolute = path.resolve(worldDir, snapshot.rel_path);
    const relative = path.relative(path.resolve(worldDir), absolute);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
    return absolute;
}

export function createRoomOrchestrator(options = {}) {
    const {
        store,
        dataRoot,
        binaryPath = '/mnt/openttd-build/build-server/openttd',
        basesetPath = '/mnt/openttd-build/staged-web-d3/baseset/opengfx-7.1.tar',
        newgrfCacheDir = null,
        expectedRevision = null,
        backend = 'process',
        dockerImage = null,
        resourceLimits = { cpus: '1.0', memoryMb: 512, pidsLimit: 64, maxFileSizeMb: 128 },
        readyTimeoutMs = 15000,
        readyPollIntervalMs = 150,
        autosaveIntervalMs = 5 * 60 * 1000,
        idleTimeoutMs = 10 * 60 * 1000,
        healthPollIntervalMs = 10000,
        lockTtlMs = 30000,
        maxCrashRestarts = 2,
        crashWindowMs = 5 * 60 * 1000,
        snapshotRetentionLatest = 6,
        snapshotRetentionDaily = 7,
        maxRunningRooms = 8,
        useProcessLimits = true,
        allowSmallMapForTest = false,
        spawnImpl = nodeSpawn,
        queryGameInfoImpl = queryGameInfo,
        now = () => Date.now(),
        log = null,
        uid: configuredUid,
        gid: configuredGid,
    } = options;

    if (!store || typeof store.getRoomInternal !== 'function') throw new TypeError('store with getRoomInternal is required.');
    if (typeof dataRoot !== 'string' || !path.isAbsolute(dataRoot)) throw new TypeError('dataRoot must be an absolute directory.');
    if (!['process', 'docker'].includes(backend)) throw new TypeError("backend must be 'process' or 'docker'.");
    if (backend === 'docker' && (typeof dockerImage !== 'string' || dockerImage.trim() === '')) throw new TypeError('dockerImage is required for the docker backend.');
    if (!Number.isInteger(maxRunningRooms) || maxRunningRooms < 1) throw new RangeError('maxRunningRooms must be a positive integer.');
    for (const [label, value] of [['readyTimeoutMs', readyTimeoutMs], ['readyPollIntervalMs', readyPollIntervalMs], ['lockTtlMs', lockTtlMs]]) {
        if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${label} must be positive.`);
    }

    const runtimes = new Map();
    const liveTargets = new Map();
    const liveProcesses = new Set();
    const startReservations = new Set();
    const pendingOps = new Map();
    const saveOps = new Map();
    const holderPrefix = `room-orchestrator-${process.pid}-${randomBytes(6).toString('hex')}`;
    const uid = configuredUid ?? process.getuid?.();
    const gid = configuredGid ?? process.getgid?.();

    function runtimeFor(roomId) {
        let runtime = runtimes.get(roomId);
        if (!runtime) {
            runtime = makeRuntime();
            runtimes.set(roomId, runtime);
        }
        return runtime;
    }

    function worldDirFor(room) {
        return path.join(dataRoot, 'worlds', room.world_id);
    }

    function resolveSnapshotPath(room, snapshot) {
        try {
            const worldDir = worldDirFor(room);
            const candidate = snapshotPathFor(worldDir, snapshot);
            if (!candidate) return null;
            const stat = fs.lstatSync(candidate);
            if (stat.isSymbolicLink() || !stat.isFile()) return null;
            const realWorldDir = fs.realpathSync(worldDir);
            const realFile = fs.realpathSync(candidate);
            const relative = path.relative(realWorldDir, realFile);
            if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
            return { filePath: realFile, size: stat.size };
        } catch { return null; }
    }

    function emitLog(level, message, details = undefined) {
        try { log?.({ level, message, details }); } catch {}
    }

    function enqueueWorld(worldId, operation) {
        const previous = pendingOps.get(worldId) ?? Promise.resolve();
        const current = previous.catch(() => {}).then(operation);
        const tracked = current.finally(() => {
            if (pendingOps.get(worldId) === tracked) pendingOps.delete(worldId);
        });
        pendingOps.set(worldId, tracked);
        return tracked;
    }

    function clearTimers(runtime, { keepLock = false } = {}) {
        if (runtime.healthTimer) clearInterval(runtime.healthTimer);
        if (runtime.autosaveTimer) clearInterval(runtime.autosaveTimer);
        runtime.healthTimer = null;
        runtime.autosaveTimer = null;
        if (!keepLock && runtime.lockTimer) clearInterval(runtime.lockTimer);
        if (!keepLock) runtime.lockTimer = null;
    }

    function releaseLock(room, runtime) {
        if (runtime.lockTimer) clearInterval(runtime.lockTimer);
        runtime.lockTimer = null;
        if (runtime.lockAcquired) {
            try { store.releaseWorldLock(room.world_id, `${holderPrefix}:${room.world_id}`); } catch (error) {
                emitLog('error', 'Could not release world lock.', { roomId: room.room_id, error: error.message });
            }
        }
        runtime.lockAcquired = false;
    }

    function startLockRenewal(room, runtime) {
        if (runtime.lockTimer) clearInterval(runtime.lockTimer);
        const interval = Math.max(250, Math.floor(lockTtlMs / 3));
        runtime.lockTimer = setInterval(() => {
            if (!runtime.lockAcquired) return;
            let renewed = false;
            try { renewed = store.renewWorldLock(room.world_id, `${holderPrefix}:${room.world_id}`, lockTtlMs); } catch (error) {
                emitLog('error', 'World lock renewal failed.', { roomId: room.room_id, error: error.message });
            }
            if (!renewed && runtime.child && !runtime.exitSeen) {
                emitLog('error', 'World lock was lost; stopping the server process.', { roomId: room.room_id });
                const child = runtime.child;
                liveTargets.delete(room.room_id);
                clearTimers(runtime);
                try {
                    store.updateRoomState(room.room_id, {
                        status: 'error', server_host: null, server_port: null, clients_on: 0,
                        last_error: 'Lost exclusive world writer lock.',
                    });
                } catch (error) {
                    emitLog('error', 'Could not persist lost world lock state.', { roomId: room.room_id, error: error.message });
                }
                runtime.intentionalStop = true;
                runtime.status = 'error';
                runtime.lockAcquired = false;
                try { child.kill('SIGTERM'); } catch {}
                const killTimer = setTimeout(() => {
                    if (!runtime.exitSeen && runtime.child === child) {
                        try { child.kill('SIGKILL'); } catch {}
                    }
                }, 1500);
                killTimer.unref?.();
            }
        }, interval);
        runtime.lockTimer.unref?.();
    }

    function assertNonRootConfiguration() {
        const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
        if (isRoot && (!Number.isInteger(configuredUid) || configuredUid <= 0 || !Number.isInteger(configuredGid) || configuredGid <= 0)) {
            throw new Error('Refusing to launch as root without explicit non-root uid and gid.');
        }
        if (!Number.isInteger(uid) || uid <= 0 || !Number.isInteger(gid) || gid <= 0) throw new Error('A positive non-root uid and gid are required.');
        return { uid, gid };
    }

    async function ensureWorldDirectories(worldDir, owner) {
        const directories = [dataRoot, path.join(dataRoot, 'worlds'), worldDir, path.join(worldDir, 'save'), path.join(worldDir, 'baseset'), path.join(worldDir, 'xdg-data'), path.join(worldDir, 'xdg-data', 'openttd'), path.join(worldDir, 'xdg-data', 'openttd', 'baseset')];
        if (newgrfCacheDir) directories.push(path.join(worldDir, 'newgrf'));
        for (const directory of directories) {
            await mkdir(directory, { recursive: true, mode: 0o750 });
            await chmod(directory, 0o750);
            if (typeof process.getuid === 'function' && process.getuid() === 0) await chown(directory, owner.uid, owner.gid);
        }
        try {
            const stat = await lstat(basesetPath);
            if (stat.isFile() && !stat.isSymbolicLink()) {
                const staged = path.join(worldDir, 'baseset', 'opengfx-7.1.tar');
                await copyFile(basesetPath, staged);
                await chmod(staged, 0o640);
                if (typeof process.getuid === 'function' && process.getuid() === 0) await chown(staged, owner.uid, owner.gid);
            }
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }

    async function findNewgrfFiles(preset, worldDir, owner) {
        if (!preset.newgrfs?.length) return [];
        if (!newgrfCacheDir) throw new Error(`Preset ${preset.id} requires NewGRF files, but newgrfCacheDir is not configured.`);
        const entries = await readdir(newgrfCacheDir);
        const entriesByLowerName = new Map(entries.map((name) => [name.toLowerCase(), name]));
        const result = [];
        for (const grf of preset.newgrfs) {
            const lowerCandidate = candidateNewgrfNames(grf).find((name) => entriesByLowerName.has(name));
            const candidate = lowerCandidate ? entriesByLowerName.get(lowerCandidate) : null;
            if (!candidate || candidate.includes('..') || /[\\/\r\n\0]/.test(candidate)) throw new Error(`Verified NewGRF ${grf.grfid}/${grf.engine_md5} is missing from the cache.`);
            const source = path.join(newgrfCacheDir, candidate);
            const stat = await lstat(source);
            if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Cached NewGRF ${candidate} is not a regular file.`);
            const filename = `${grf.grfid}-${grf.engine_md5}${path.extname(candidate).toLowerCase()}`;
            const destination = path.join(worldDir, 'newgrf', filename);
            await copyFile(source, destination);
            await chmod(destination, 0o640);
            if (typeof process.getuid === 'function' && process.getuid() === 0) await chown(destination, owner.uid, owner.gid);
            result.push({ grfid: grf.grfid, engine_md5: grf.engine_md5, filename: `newgrf/${filename}`, params: grf.params ?? [] });
        }
        return result;
    }

    async function verifiedSnapshot(room, worldDir) {
        const history = typeof store.listSnapshots === 'function' ? store.listSnapshots(room.room_id) : [];
        const existed = room.has_been_ready === 1 || (room.last_snapshot_id !== null && room.last_snapshot_id !== undefined) || history.length > 0;
        const candidates = history.filter((snapshot) => snapshot.verified === 1)
            .sort((a, b) => b.created_at - a.created_at || String(b.snapshot_id).localeCompare(String(a.snapshot_id)));
        for (const snapshot of candidates) {
            const absolute = snapshotPathFor(worldDir, snapshot);
            const verified = absolute ? await verifySavegameFile(absolute) : { ok: false, reason: 'Snapshot path is invalid.' };
            if (verified.ok && verified.sha256 === snapshot.sha256) return { snapshot, absolute, verification: verified };
            emitLog('warn', 'Skipping a missing or corrupted verified snapshot.', { roomId: room.room_id, snapshotId: snapshot.snapshot_id });
        }
        if (existed) throw new Error('Verified snapshot missing or corrupted; refusing blank map fallback.');
        return null;
    }

    async function waitForVerifiedSave(filePath, timeoutMs = 10000) {
        const deadline = Date.now() + timeoutMs;
        let previousSize = -1;
        let stableSince = null;
        while (Date.now() <= deadline) {
            try {
                const stat = await lstat(filePath);
                if (stat.isFile() && !stat.isSymbolicLink() && stat.size >= 16) {
                    if (stat.size !== previousSize) stableSince = Date.now();
                    else if (stableSince === null) stableSince = Date.now();
                    previousSize = stat.size;
                    if (Date.now() - stableSince >= 500) {
                        const result = await verifySavegameFile(filePath);
                        if (result.ok) return result;
                    }
                }
            } catch {}
            await delay(100);
        }
        throw new Error(`Timed out waiting for a stable verified savegame at ${filePath}.`);
    }

    function waitForSaveConfirmation(child, expectedFilename = null, timeoutMs = 10000) {
        const streams = [child.stdout, child.stderr].filter((stream) => typeof stream?.on === 'function');
        if (streams.length === 0) return null;
        return new Promise((resolve, reject) => {
            let text = '';
            const cleanup = () => {
                clearTimeout(timer);
                for (const stream of streams) stream.removeListener?.('data', onData);
            };
            const onData = (chunk) => {
                text = `${text}${String(chunk)}`.slice(-4096);
                if (/Saving map failed\./i.test(text)) {
                    cleanup();
                    reject(new Error('OpenTTD reported that saving the map failed.'));
                    return;
                }
                const expectedStem = expectedFilename?.replace(/\.sav$/i, '');
                const confirmed = text.split(/\r?\n/).some((line) => {
                    if (!/Map successfully saved to/i.test(line)) return false;
                    if (!expectedFilename || line.includes(expectedFilename) || line.includes(expectedStem)) return true;
                    return !/\.sav/i.test(line);
                });
                if (confirmed) {
                    cleanup();
                    resolve();
                }
            };
            const timer = setTimeout(() => {
                cleanup();
                reject(new Error('Timed out waiting for OpenTTD to confirm the save finished.'));
            }, timeoutMs);
            timer.unref?.();
            for (const stream of streams) stream.on('data', onData);
        });
    }

    async function pruneSnapshotFiles(room) {
        if (typeof store.listSnapshots !== 'function') return;
        const snapshots = store.listSnapshots(room.room_id).filter((snapshot) => snapshot.verified).sort((a, b) => b.created_at - a.created_at || String(b.snapshot_id).localeCompare(String(a.snapshot_id)));
        const keep = new Set();
        const autosaves = snapshots.filter((snapshot) => snapshot.trigger === 'autosave');
        for (const snapshot of autosaves.slice(0, snapshotRetentionLatest)) keep.add(snapshot.snapshot_id);
        const newestByDay = new Map();
        for (const snapshot of autosaves) {
            const day = new Date(snapshot.created_at).toISOString().slice(0, 10);
            if (!newestByDay.has(day)) newestByDay.set(day, snapshot);
        }
        for (const snapshot of [...newestByDay.values()].slice(0, snapshotRetentionDaily)) keep.add(snapshot.snapshot_id);
        for (const snapshot of snapshots) {
            if (snapshot.trigger !== 'autosave' && snapshot.trigger !== 'download') keep.add(snapshot.snapshot_id);
        }
        for (const snapshot of snapshots.filter((entry) => entry.trigger === 'download').slice(0, 3)) keep.add(snapshot.snapshot_id);
        const roomRuntime = runtimeFor(room.room_id);
        for (const snapshot of snapshots.filter((entry) => entry.trigger === 'autosave' || entry.trigger === 'download')) {
            if (keep.has(snapshot.snapshot_id)) continue;
            const absolute = snapshotPathFor(roomRuntime.worldDir ?? path.join(dataRoot, 'worlds', room.world_id), snapshot);
            if (!absolute) continue;
            try { await unlink(absolute); } catch (error) {
                if (error.code !== 'ENOENT') emitLog('warn', 'Could not prune an old autosave file.', { roomId: room.room_id, error: error.message });
            }
        }
    }

    async function saveSnapshot(roomId, trigger = 'manual') {
        if (!['autosave', 'pre_sleep', 'manual', 'pre_migration', 'download'].includes(trigger)) throw new TypeError('Unsupported snapshot trigger.');
        const previous = saveOps.get(roomId) ?? Promise.resolve();
        const current = previous.catch(() => {}).then(async () => {
            const room = store.getRoomInternal(roomId);
            const runtime = runtimeFor(roomId);
            if (!room || !runtime.child || runtime.exitSeen || !runtime.worldDir) throw new Error('Room process is not available for snapshot save.');
            const preset = getPresetById(room.preset_id);
            if (!preset) throw new Error(`Unknown room preset ${room.preset_id}.`);
            const manifest = buildRoomManifestForRoom(room, preset);
            const filename = `snapshot-${now()}-${randomBytes(4).toString('hex')}.sav`;
            const saveAbsPath = path.join(runtime.worldDir, 'save', filename);
            const stdin = runtime.child.stdin;
            if (!stdin || stdin.destroyed || typeof stdin.write !== 'function') throw new Error('Server stdin is unavailable for save command.');
            const saveConfirmation = waitForSaveConfirmation(runtime.child, filename);
            stdin.write(`save ${filename.slice(0, -4)}\n`);
            let verified;
            if (saveConfirmation) {
                await saveConfirmation;
                verified = await waitForVerifiedSave(saveAbsPath);
            } else {
                verified = await waitForVerifiedSave(saveAbsPath);
            }
            const snapshot = store.recordSnapshot({
                room_id: room.room_id,
                world_id: room.world_id,
                world_generation: room.world_generation,
                filename,
                rel_path: path.relative(runtime.worldDir, saveAbsPath).split(path.sep).join('/'),
                sha256: verified.sha256,
                size_bytes: verified.size_bytes,
                trigger,
                verified: true,
                manifest_json: manifest,
            });
            store.updateRoomState(roomId, { last_snapshot_id: snapshot.snapshot_id });
            await pruneSnapshotFiles(room);
            return snapshot;
        });
        let tracked;
        tracked = current.finally(() => {
            if (saveOps.get(roomId) === tracked) saveOps.delete(roomId);
        });
        saveOps.set(roomId, tracked);
        return tracked;
    }

    async function waitForExit(runtime, timeoutMs) {
        if (runtime.exitSeen) return runtime.exitInfo;
        return Promise.race([
            runtime.exitPromise,
            delay(timeoutMs).then(() => null),
        ]);
    }

    async function stopChild(runtime, { graceful = true } = {}) {
        const child = runtime.child;
        if (!child || runtime.exitSeen) return;
        runtime.intentionalStop = true;
        if (graceful && child.stdin && !child.stdin.destroyed) {
            try { child.stdin.write('quit\n'); } catch {}
            const exited = await waitForExit(runtime, 3000);
            if (exited) return;
        }
        try { child.kill('SIGTERM'); } catch {}
        const terminated = await waitForExit(runtime, 1500);
        if (terminated) return;
        try { child.kill('SIGKILL'); } catch {}
        await waitForExit(runtime, 1500);
    }

    function onChildExit(roomId, room, runtime, child, info) {
        if (runtime.child !== child) return;
        if (!runtime.exitSeen) {
            runtime.exitSeen = true;
            runtime.exitInfo = info;
        }
        if (runtime.status !== 'ready' || runtime.intentionalStop) return;
        queueMicrotask(() => handleUnexpectedExit(roomId, room, runtime, child, info).catch((error) => {
            emitLog('error', 'Crash recovery handler failed.', { roomId, error: error.message });
        }));
    }

    async function handleUnexpectedExit(roomId, room, runtime, child, info) {
        if (runtime.child !== child || runtime.status !== 'ready' || runtime.intentionalStop) return;
        runtime.status = 'crashed';
        liveTargets.delete(roomId);
        clearTimers(runtime);
        releaseLock(room, runtime);
        const timestamp = now();
        const lastSnapshot = store.getLatestVerifiedSnapshot(roomId);
        const estimatedLossSec = lastSnapshot ? Math.max(0, Math.round((timestamp - lastSnapshot.created_at) / 1000)) : null;
        runtime.crashTimes = runtime.crashTimes.filter((at) => timestamp - at <= crashWindowMs);
        runtime.crashTimes.push(timestamp);
        const worldDir = runtime.worldDir ?? path.join(dataRoot, 'worlds', room.world_id);
        let snapshotReady = false;
        try {
            const checked = await verifiedSnapshot(store.getRoomInternal(roomId), worldDir);
            snapshotReady = Boolean(checked);
        } catch {}

        if (runtime.crashTimes.length <= maxCrashRestarts && snapshotReady) {
            const diagnostic = estimatedLossSec === null
                ? 'Recovered after server crash (estimated loss unavailable)'
                : `Recovered after server crash (est. max loss ${estimatedLossSec}s)`;
            emitLog('warn', diagnostic, { roomId, code: info?.code ?? null, signal: info?.signal ?? null });
            store.updateRoomState(roomId, { status: 'sleeping', server_host: null, server_port: null, clients_on: 0, last_error: diagnostic });
            runtime.status = 'sleeping';
            try {
                await ensureStarted(roomId, { forceSnapshot: true });
            } catch (error) {
                store.updateRoomState(roomId, { status: 'error', server_host: null, server_port: null, last_error: error.message });
            }
            return;
        }
        const message = 'Server crash limit exceeded or no verified snapshot available; restart loop halted.';
        runtime.status = 'error';
        runtime.child = null;
        runtime.pid = null;
        runtime.port = null;
        runtime.spectatorPort = null;
        store.updateRoomState(roomId, { status: 'error', server_host: null, server_port: null, clients_on: 0, last_error: message });
        emitLog('error', message, { roomId, crashes: runtime.crashTimes.length });
    }

    async function pollHealth(roomId, room, runtime) {
        if (runtime.status !== 'ready' || runtime.exitSeen || !runtime.port) return;
        try {
            const info = await queryGameInfoImpl({ host: '127.0.0.1', port: runtime.port });
            if (runtime.status !== 'ready' || runtime.exitSeen) return;
            const active = Number.isInteger(info.clientsOn) ? info.clientsOn : 0;
            const companies = Number.isInteger(info.companiesOn) ? info.companiesOn : 0;
            const spectators = Number.isInteger(info.spectatorsOn) ? info.spectatorsOn : 0;
            if (active > 0) {
                runtime.idleSince = null;
                runtime.lastActivityAt = now();
                store.updateRoomState(roomId, { clients_on: active, companies_on: companies, spectators_on: spectators, last_active_at: now() });
            } else {
                runtime.idleSince ??= now();
                store.updateRoomState(roomId, { clients_on: 0, companies_on: companies, spectators_on: spectators });
                if (now() - runtime.lastActivityAt >= idleTimeoutMs) {
                    sleepRoom(roomId, { idleCheck: true }).catch((error) => emitLog('error', 'Idle room sleep failed.', { roomId, error: error.message }));
                }
            }
        } catch (error) {
            emitLog('debug', 'Game-info health poll failed.', { roomId, error: error.message });
        }
    }

    function startRuntimeTimers(room, runtime) {
        clearTimers(runtime, { keepLock: true });
        runtime.idleSince = null;
        runtime.lastActivityAt = now();
        if (healthPollIntervalMs > 0) {
            runtime.healthTimer = setInterval(() => pollHealth(room.room_id, room, runtime), healthPollIntervalMs);
            runtime.healthTimer.unref?.();
        }
        if (autosaveIntervalMs > 0) {
            runtime.autosaveTimer = setInterval(() => {
                if (runtime.status === 'ready') saveSnapshot(room.room_id, 'autosave').catch((error) => emitLog('error', 'Autosave failed.', { roomId: room.room_id, error: error.message }));
            }, autosaveIntervalMs);
            runtime.autosaveTimer.unref?.();
        }
    }

    async function loadSourceSnapshot(room, worldDir, owner) {
        if (!room.source_snapshot_id || room.has_been_ready !== 0) return null;
        const sourceSnap = store.getSnapshotById?.(room.source_snapshot_id);
        const sourceRoom = sourceSnap ? store.getRoomInternal(sourceSnap.room_id) : null;
        const sourceWorldDir = sourceRoom && safeWorldId(sourceRoom.world_id)
            ? path.join(dataRoot, 'worlds', sourceRoom.world_id)
            : null;
        const sourceAbsolute = sourceWorldDir ? snapshotPathFor(sourceWorldDir, sourceSnap) : null;
        const checked = sourceSnap?.verified === 1 && sourceAbsolute
            ? await verifySavegameFile(sourceAbsolute)
            : { ok: false, reason: 'Source snapshot is unavailable.' };
        if (!checked.ok || checked.sha256 !== sourceSnap.sha256) {
            throw new Error('Source snapshot missing or corrupted; refusing blank map fallback.');
        }
        const filename = `seed_${sourceSnap.snapshot_id}.sav`;
        const absolute = path.join(worldDir, 'save', filename);
        await copyFile(sourceAbsolute, absolute);
        await chmod(absolute, 0o640);
        if (typeof process.getuid === 'function' && process.getuid() === 0) await chown(absolute, owner.uid, owner.gid);
        const snapshot = store.recordSnapshot({
            room_id: room.room_id,
            world_id: room.world_id,
            world_generation: room.world_generation,
            filename,
            rel_path: path.relative(worldDir, absolute).split(path.sep).join('/'),
            sha256: checked.sha256,
            size_bytes: checked.size_bytes,
            trigger: 'manual',
            verified: true,
            manifest_json: sourceSnap.manifest_json ?? {},
        });
        store.updateRoomState(room.room_id, { last_snapshot_id: snapshot.snapshot_id });
        return { snapshot, absolute, verification: checked };
    }

    async function launchRoom(room, runtime, { forceSnapshot = false } = {}) {
        const owner = assertNonRootConfiguration();
        const holderId = `${holderPrefix}:${room.world_id}`;
        if (!store.acquireWorldLock(room.world_id, holderId, lockTtlMs)) throw new Error(`World ${room.world_id} is locked by another orchestrator.`);
        runtime.lockAcquired = true;
        startLockRenewal(room, runtime);
        const worldDir = path.join(dataRoot, 'worlds', room.world_id);
        runtime.worldDir = worldDir;
        runtime.status = 'starting';
        store.updateRoomState(room.room_id, { status: 'starting', server_host: null, server_port: null, last_error: null });
        try {
            await ensureWorldDirectories(worldDir, owner);
            const history = typeof store.listSnapshots === 'function' ? store.listSnapshots(room.room_id) : [];
            const hadWorld = room.has_been_ready === 1 || (room.last_snapshot_id !== null && room.last_snapshot_id !== undefined) || history.length > 0;
            const initialSource = await loadSourceSnapshot(room, worldDir, owner);
            const restored = initialSource ?? (hadWorld || forceSnapshot || room.status === 'sleeping'
                ? await verifiedSnapshot(room, worldDir)
                : null);
            const needsInitialBaseline = room.has_been_ready === 0 && !history.some((snapshot) => snapshot.verified === 1) && !initialSource;
            const preset = getPresetById(room.preset_id);
            if (!preset) throw new Error(`Unknown room preset ${room.preset_id}.`);
            const manifest = buildRoomManifestForRoom(room, preset);
            const newgrfFiles = await findNewgrfFiles(preset, worldDir, owner);
            const port = await allocateLoopbackPort();
            let spectatorPort = await allocateLoopbackPort();
            while (spectatorPort === port) spectatorPort = await allocateLoopbackPort();
            const configPath = path.join(worldDir, 'openttd.cfg');
            const config = renderDedicatedConfig({ room, preset, newgrfFiles, serverPort: port, spectatorPort, allowSmallMapForTest });
            await writeFile(configPath, config, { mode: 0o640 });
            if (typeof process.getuid === 'function' && process.getuid() === 0) await chown(configPath, owner.uid, owner.gid);
            const openttdArgs = ['-D', `${backend === 'process' ? '127.0.0.1' : '0.0.0.0'}:${port}`, '-c', backend === 'process' ? configPath : '/world/openttd.cfg', '-x'];
            if (restored) openttdArgs.push('-g', backend === 'process' ? restored.absolute : `/world/${path.relative(worldDir, restored.absolute).split(path.sep).join('/')}`);
            let command = binaryPath;
            let args = openttdArgs;
            if (backend === 'docker') {
                const spec = buildDockerRunSpec({
                    image: dockerImage,
                    worldDir,
                    gamePort: port,
                    spectatorPort,
                    configPath,
                    snapshotPath: restored?.absolute ?? null,
                    uid: owner.uid,
                    gid: owner.gid,
                    cpus: resourceLimits.cpus,
                    memoryMb: resourceLimits.memoryMb,
                    pidsLimit: resourceLimits.pidsLimit,
                });
                command = spec.command;
                args = spec.args;
            }
            const env = {
                PATH: process.env.PATH ?? '',
                HOME: worldDir,
                XDG_DATA_HOME: path.join(worldDir, 'xdg-data'),
                XDG_CONFIG_HOME: worldDir,
            };
            const spawnOptions = { cwd: worldDir, env, stdio: ['pipe', 'pipe', 'pipe'] };
            if (backend === 'process') {
                spawnOptions.uid = owner.uid;
                spawnOptions.gid = owner.gid;
            }
            let spawnCommand = command;
            let spawnArgs = args;
            if (backend === 'process' && useProcessLimits !== false && spawnImpl === nodeSpawn && existsSync('/usr/bin/prlimit')) {
                const maxFileSizeBytes = Math.max(1, Number(resourceLimits?.maxFileSizeMb ?? 128)) * 1024 * 1024;
                spawnCommand = '/usr/bin/prlimit';
                spawnArgs = [`--fsize=${maxFileSizeBytes}`, '--nofile=256', '--', command, ...args];
            }
            const child = spawnImpl(spawnCommand, spawnArgs, spawnOptions);
            if (!child || typeof child.once !== 'function') throw new TypeError('spawnImpl must return a child process-like EventEmitter.');
            runtime.child = child;
            liveProcesses.add(room.room_id);
            startReservations.delete(room.room_id);
            child.stdin?.on?.('error', () => {});
            runtime.pid = child.pid ?? null;
            runtime.port = port;
            runtime.spectatorPort = spectatorPort;
            runtime.exitSeen = false;
            runtime.exitInfo = null;
            runtime.intentionalStop = false;
            runtime.consoleText = '';
            let resolveExit;
            runtime.exitPromise = new Promise((resolve) => { resolveExit = resolve; });
            const markExit = (info) => {
                if (!runtime.exitSeen) {
                    runtime.exitSeen = true;
                    runtime.exitInfo = info;
                    liveProcesses.delete(room.room_id);
                    resolveExit(info);
                }
                onChildExit(room.room_id, room, runtime, child, info);
            };
            child.once('exit', (code, signal) => markExit({ code, signal }));
            child.once('error', (error) => {
                runtime.lastLaunchError = error;
                markExit({ code: null, signal: null, error });
            });
            for (const stream of [child.stdout, child.stderr]) {
                stream?.on?.('data', (chunk) => {
                    runtime.consoleText = `${runtime.consoleText}${String(chunk)}`.slice(-100000);
                });
            }

            const deadline = Date.now() + readyTimeoutMs;
            let lastReadinessReasons = [];
            while (Date.now() <= deadline) {
                if (runtime.exitSeen) throw runtime.lastLaunchError ?? new Error(`Dedicated server exited before readiness (${runtime.exitInfo?.signal ?? runtime.exitInfo?.code ?? 'unknown'}).`);
                try {
                    const gameInfo = await Promise.race([
                        queryGameInfoImpl({ host: '127.0.0.1', port }),
                        runtime.exitPromise.then((info) => { throw runtime.lastLaunchError ?? new Error(`Dedicated server exited before readiness (${info?.signal ?? info?.code ?? 'unknown'}).`); }),
                    ]);
                    const check = verifyGameInfoMatchesRoom(gameInfo, { expectedRevision, expectedManifest: manifest });
                    if (check.ok) {
                        if (runtime.exitSeen) throw new Error('Dedicated server exited during readiness verification.');
                        runtime.status = 'ready';
                        liveTargets.set(room.room_id, { host: '127.0.0.1', port, spectatorPort, roomId: room.room_id, worldId: room.world_id, pid: runtime.pid });
                        store.updateRoomState(room.room_id, {
                            status: 'ready', server_host: '127.0.0.1', server_port: port,
                            clients_on: gameInfo.clientsOn ?? 0,
                            companies_on: gameInfo.companiesOn ?? 0,
                            spectators_on: gameInfo.spectatorsOn ?? 0,
                            last_active_at: now(), last_error: null,
                        });
                        startRuntimeTimers(room, runtime);
                        if (needsInitialBaseline) {
                            void saveSnapshot(room.room_id, 'autosave').catch((error) => emitLog('error', 'Initial baseline snapshot failed; room remains live.', { roomId: room.room_id, error: error.message }));
                        }
                        return runtimeInfo(room, runtime);
                    }
                    lastReadinessReasons = check.reasons;
                } catch (error) {
                    if (runtime.exitSeen) throw runtime.lastLaunchError ?? error;
                    lastReadinessReasons = [error.message];
                }
                await delay(Math.min(readyPollIntervalMs, Math.max(1, deadline - Date.now())));
            }
            throw new Error(`Live game-info readiness failed: ${lastReadinessReasons.join('; ') || 'timed out without a valid response'}`);
        } catch (error) {
            liveTargets.delete(room.room_id);
            await stopChild(runtime, { graceful: false });
            clearTimers(runtime);
            releaseLock(room, runtime);
            runtime.status = 'error';
            runtime.child = null;
            runtime.pid = null;
            runtime.port = null;
            runtime.spectatorPort = null;
            store.updateRoomState(room.room_id, { status: 'error', server_host: null, server_port: null, last_error: error.message });
            throw error;
        }
    }

    async function ensureStarted(roomId, { forceSnapshot = false } = {}) {
        const room = store.getRoomInternal(roomId);
        if (!room || room.status === 'stopped' || room.deleted_at !== null) throw deletedRoomError();
        if (!safeWorldId(room.world_id)) throw new Error('Room world_id is not a safe identifier.');
        const runtime = runtimeFor(roomId);
        if (runtime.startPromise) return runtime.startPromise;
        if (runtime.status === 'ready' && runtime.child && !runtime.exitSeen && liveTargets.has(roomId)) return runtimeInfo(room, runtime);
        if (!liveProcesses.has(roomId) && !startReservations.has(roomId) && liveProcesses.size + startReservations.size >= maxRunningRooms) {
            if (room.status === 'creating') {
                store.updateRoomState(room.room_id, { status: 'error', last_error: 'Active server capacity reached. Please try again later.' });
            }
            const error = new Error('The maximum number of running rooms has been reached.');
            error.code = 'MAX_RUNNING_ROOMS';
            error.statusCode = 429;
            throw error;
        }
        startReservations.add(roomId);
        let tracked;
        tracked = enqueueWorld(room.world_id, async () => {
            const refreshed = store.getRoomInternal(roomId);
            if (!refreshed || refreshed.status === 'stopped' || refreshed.deleted_at !== null) throw deletedRoomError();
            if (runtime.status === 'ready' && runtime.child && !runtime.exitSeen && liveTargets.has(roomId)) return runtimeInfo(refreshed, runtime);
            return launchRoom(refreshed, runtime, { forceSnapshot });
        }).finally(() => {
            startReservations.delete(roomId);
            if (runtime.startPromise === tracked) runtime.startPromise = null;
        });
        runtime.startPromise = tracked;
        return tracked;
    }

    function startRoom(roomId) {
        const room = store.getRoomInternal(roomId);
        if (!room || room.status === 'stopped' || room.deleted_at !== null) return Promise.reject(deletedRoomError());
        const runtime = runtimeFor(roomId);
        if (runtime.sleepPromise) return wakeRoom(roomId);
        const mustWake = room.status === 'sleeping' || Boolean(room.last_snapshot_id);
        return ensureStarted(roomId, { forceSnapshot: mustWake });
    }

    function wakeRoom(roomId) {
        const room = store.getRoomInternal(roomId);
        if (!room || room.status === 'stopped' || room.deleted_at !== null) return Promise.reject(deletedRoomError());
        const runtime = runtimeFor(roomId);
        if (runtime.sleepPromise || room.status === 'saving') {
            runtime.queuedWake = true;
            const sleeping = runtime.sleepPromise ?? Promise.resolve();
            return sleeping.then(() => ensureStarted(roomId, { forceSnapshot: true })).finally(() => {
                runtime.queuedWake = false;
            });
        }
        runtime.queuedWake = false;
        return ensureStarted(roomId, { forceSnapshot: true });
    }

    async function performSleep(roomId, room, runtime, { idleCheck = false } = {}) {
        if (room.status === 'sleeping' && (!runtime.child || runtime.exitSeen)) return { roomId, status: 'sleeping' };
        if (!runtime.child || runtime.exitSeen || runtime.status !== 'ready') {
            if (room.status === 'sleeping') return { roomId, status: 'sleeping' };
            throw new Error('Room is not running and ready to sleep.');
        }
        if (idleCheck) {
            try {
                const info = await queryGameInfoImpl({ host: '127.0.0.1', port: runtime.port });
                const clientsOn = Number.isInteger(info.clientsOn) ? info.clientsOn : 0;
                if (clientsOn > 0 || now() - runtime.lastActivityAt < idleTimeoutMs) {
                    runtime.idleSince = clientsOn > 0 ? null : now();
                    return { roomId, status: 'ready', skipped: true };
                }
            } catch (error) {
                emitLog('debug', 'Idle sleep aborted because the final game-info check failed.', { roomId, error: error.message });
                return { roomId, status: 'ready', skipped: true };
            }
        }
        runtime.status = 'saving';
        liveTargets.delete(roomId);
        store.updateRoomState(roomId, { status: 'saving', server_host: null, server_port: null });
        try {
            await saveSnapshot(roomId, 'pre_sleep');
        } catch (error) {
            if (!runtime.exitSeen && runtime.child) {
                runtime.status = 'ready';
                liveTargets.set(roomId, { host: '127.0.0.1', port: runtime.port, spectatorPort: runtime.spectatorPort, roomId, worldId: room.world_id, pid: runtime.pid });
                store.updateRoomState(roomId, { status: 'ready', server_host: '127.0.0.1', server_port: runtime.port, last_error: `Sleep snapshot failed: ${error.message}` });
            } else {
                runtime.status = 'error';
                runtime.port = null;
                runtime.spectatorPort = null;
                store.updateRoomState(roomId, { status: 'error', last_error: error.message, server_host: null, server_port: null });
                releaseLock(room, runtime);
            }
            throw error;
        }
        await stopChild(runtime, { graceful: true });
        clearTimers(runtime);
        releaseLock(room, runtime);
        runtime.child = null;
        runtime.pid = null;
        runtime.port = null;
        runtime.spectatorPort = null;
        runtime.status = 'sleeping';
        store.updateRoomState(roomId, { status: 'sleeping', server_host: null, server_port: null, clients_on: 0 });
        return { roomId, status: 'sleeping' };
    }

    function sleepRoom(roomId, options = {}) {
        const room = store.getRoomInternal(roomId);
        if (!room) return Promise.reject(new Error(`Room ${roomId} was not found.`));
        const runtime = runtimeFor(roomId);
        if (runtime.sleepPromise) return runtime.sleepPromise;
        if (room.status === 'sleeping' && (!runtime.child || runtime.exitSeen)) return Promise.resolve({ roomId, status: 'sleeping' });
        let tracked;
        tracked = enqueueWorld(room.world_id, async () => performSleep(roomId, store.getRoomInternal(roomId), runtime, options)).finally(() => {
            if (runtime.sleepPromise === tracked) runtime.sleepPromise = null;
        });
        runtime.sleepPromise = tracked;
        return tracked;
    }

    async function stopRoom(roomId) {
        const room = store.getRoomInternal(roomId);
        if (!room) throw new Error(`Room ${roomId} was not found.`);
        const runtime = runtimeFor(roomId);
        return enqueueWorld(room.world_id, async () => {
            const current = store.getRoomInternal(roomId);
            liveTargets.delete(roomId);
            clearTimers(runtime);
            await stopChild(runtime, { graceful: true });
            releaseLock(current, runtime);
            liveProcesses.delete(roomId);
            runtime.child = null;
            runtime.pid = null;
            runtime.port = null;
            runtime.spectatorPort = null;
            runtime.status = 'stopped';
            runtime.intentionalStop = true;
            store.updateRoomState(roomId, {
                status: 'stopped', server_host: null, server_port: null, clients_on: 0,
                companies_on: 0, spectators_on: 0,
            });
            return { roomId, status: 'stopped' };
        });
    }

    async function releaseStaleWorldLock(room) {
        const ownHolder = `${holderPrefix}:${room.world_id}`;
        try { store.releaseWorldLock(room.world_id, ownHolder); } catch {}
        const probeHolder = `${holderPrefix}:startup:${room.world_id}`;
        const deadline = Date.now() + lockTtlMs + 1000;
        do {
            try {
                if (store.acquireWorldLock(room.world_id, probeHolder, lockTtlMs)) {
                    store.releaseWorldLock(room.world_id, probeHolder);
                    return true;
                }
            } catch (error) {
                emitLog('warn', 'Could not release a stale world lock during startup reconciliation.', { roomId: room.room_id, error: error.message });
                return false;
            }
            if (Date.now() >= deadline) break;
            await delay(250);
        } while (true);
        emitLog('warn', 'A world lock remains held after startup reconciliation timeout.', { roomId: room.room_id });
        return false;
    }

    async function reconcileOnStartup() {
        if (typeof store.listVisibleRooms !== 'function') return { reconciled: 0 };
        const candidates = store.listVisibleRooms({ user_id: '__orchestrator__', is_server_admin: true })
            .filter((entry) => ['creating', 'starting', 'ready', 'saving'].includes(entry.status));
        let reconciled = 0;
        for (const entry of candidates) {
            if (liveProcesses.has(entry.room_id)) continue;
            const room = store.getRoomInternal(entry.room_id);
            if (!room) continue;
            await releaseStaleWorldLock(room);
            const worldDir = path.join(dataRoot, 'worlds', room.world_id);
            let hasVerifiedSnapshot = false;
            try { hasVerifiedSnapshot = Boolean(await verifiedSnapshot(room, worldDir)); } catch {}
            const patch = {
                server_host: null,
                server_port: null,
                clients_on: 0,
                companies_on: 0,
                spectators_on: 0,
                status: hasVerifiedSnapshot ? 'sleeping' : 'error',
                last_error: hasVerifiedSnapshot ? null : 'Platform restarted unexpectedly before a verified snapshot existed.',
            };
            store.updateRoomState(room.room_id, patch);
            reconciled++;
        }
        return { reconciled };
    }

    function markRoomActivity(roomId) {
        const runtime = runtimeFor(roomId);
        runtime.idleSince = null;
        runtime.lastActivityAt = now();
        try { store.updateRoomState(roomId, { last_active_at: runtime.lastActivityAt }); } catch (error) {
            emitLog('warn', 'Could not persist room activity.', { roomId, error: error.message });
        }
    }

    async function shutdownAll() {
        const running = [...runtimes.keys()].filter((roomId) => {
            const runtime = runtimes.get(roomId);
            return runtime.child && !runtime.exitSeen;
        });
        const outcomes = await Promise.allSettled(running.map((roomId) => sleepRoom(roomId)));
        for (let index = 0; index < running.length; index++) {
            if (outcomes[index].status === 'fulfilled') continue;
            const roomId = running[index];
            const room = store.getRoomInternal(roomId);
            const runtime = runtimeFor(roomId);
            await stopChild(runtime, { graceful: false });
            if (room) releaseLock(room, runtime);
            clearTimers(runtime);
            runtime.child = null;
            runtime.pid = null;
            runtime.port = null;
            runtime.spectatorPort = null;
            runtime.status = 'error';
            liveTargets.delete(roomId);
            if (room) store.updateRoomState(roomId, { status: 'error', server_host: null, server_port: null, last_error: `Shutdown failed: ${outcomes[index].reason?.message ?? 'unknown error'}` });
        }
        for (const runtime of runtimes.values()) clearTimers(runtime);
    }

    function resolveRegisteredTarget(roomId) {
        const target = liveTargets.get(roomId);
        const room = store.getRoomInternal(roomId);
        if (!target || !room || room.status !== 'ready') return null;
        return { host: target.host, port: target.port, spectatorPort: target.spectatorPort, room_id: room.room_id, world_id: room.world_id };
    }

    function getRuntimeState(roomId) {
        const runtime = runtimes.get(roomId);
        if (!runtime) return { pid: null, port: null, idleSince: null, crashCount: 0, queuedWake: false };
        return {
            pid: runtime.pid,
            port: runtime.port,
            idleSince: runtime.idleSince,
            crashCount: runtime.crashTimes.length,
            queuedWake: runtime.queuedWake,
        };
    }

    return {
        startRoom,
        wakeRoom,
        sleepRoom,
        stopRoom,
        markRoomActivity,
        reconcileOnStartup,
        saveSnapshot,
        resolveSnapshotPath,
        resolveRegisteredTarget,
        getRuntimeState,
        shutdownAll,
    };
}
