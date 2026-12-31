#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const hashFile = (file) => { const h = createHash('sha256'); h.update(fs.readFileSync(file)); return h.digest('hex'); };
function walkNoSymlinks(root, { allowVanishing = false } = {}) {
    let stat;
    try { stat = fs.lstatSync(root); } catch (err) { if (err?.code === 'ENOENT' && allowVanishing) return; throw err; }
    if (stat.isSymbolicLink()) throw new Error(`Symlink refused: ${root}`);
    if (!stat.isDirectory()) return;
    let names;
    try { names = fs.readdirSync(root); } catch (err) { if (err?.code === 'ENOENT' && allowVanishing) return; throw err; }
    for (const name of names) walkNoSymlinks(path.join(root, name), { allowVanishing });
}
function lstatMaybe(file) { try { return fs.lstatSync(file); } catch (err) { if (err?.code === 'ENOENT') return null; throw err; } }
function containedPath(root, rel) {
    if (typeof rel !== 'string' || !rel || path.isAbsolute(rel) || rel.includes('\\') || rel.split(/[\/]/).some((part) => !part || part === '.' || part === '..')) throw new Error(`Unsafe backup path: ${String(rel)}`);
    const target = path.resolve(root, rel);
    const relative = path.relative(root, target);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`Unsafe backup path: ${rel}`);
    return target;
}
function copyVerified(source, target, expectedHash = null, expectedSize = null) {
    const stat = fs.lstatSync(source);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Expected regular file: ${source}`);
    const digest = hashFile(source);
    if (expectedHash && digest !== expectedHash) throw new Error(`SHA-256 mismatch: ${source}`);
    if (expectedSize !== null && stat.size !== Number(expectedSize)) throw new Error(`Size mismatch: ${source}`);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    const copied = fs.lstatSync(target);
    if (copied.isSymbolicLink() || copied.size !== stat.size || hashFile(target) !== digest) throw new Error(`Copied file verification failed: ${target}`);
    return { sha256: digest, size_bytes: stat.size };
}
function utcName(timestamp) { return new Date(timestamp).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z'); }

export function createBackup({ dbPath, dataRoot, cloudSavesDir = null, backupRoot, now = () => Date.now() } = {}) {
    if (!dbPath || dbPath === ':memory:' || !fs.existsSync(dbPath)) throw new Error('dbPath must name an existing SQLite database file.');
    if (fs.lstatSync(dbPath).isSymbolicLink() || !fs.lstatSync(dbPath).isFile()) throw new Error('dbPath must be a regular file, not a symlink.');
    if (!path.isAbsolute(dataRoot) || !path.isAbsolute(backupRoot)) throw new Error('dataRoot and backupRoot must be absolute paths.');
    const cloudRoot = path.resolve(cloudSavesDir ?? path.join(dataRoot, 'cloud-saves'));
    for (const root of [dataRoot, cloudRoot]) walkNoSymlinks(root, { allowVanishing: true });
    fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
    walkNoSymlinks(backupRoot);
    const ts = now();
    const staging = path.join(backupRoot, `.tmp-backup-${ts}-${randomBytes(4).toString('hex')}`);
    fs.mkdirSync(staging, { mode: 0o700 });
    try {
        const db = new DatabaseSync(dbPath);
        db.exec('PRAGMA busy_timeout = 5000');
        try { db.exec(`VACUUM INTO '${path.join(staging, 'room-service.sqlite').replace(/'/g, "''")}'`); } finally { db.close(); }
        const snapshotDb = new DatabaseSync(path.join(staging, 'room-service.sqlite'), { readOnly: true });
        const snapshots = [];
        const cloudRevisions = [];
        try {
            for (const row of snapshotDb.prepare('SELECT snapshot_id, room_id, world_id, rel_path, sha256, size_bytes, created_at FROM snapshots WHERE verified = 1').all()) {
                const worldsRoot = path.resolve(dataRoot, 'worlds');
                const worldRoot = containedPath(worldsRoot, row.world_id);
                const source = containedPath(worldRoot, row.rel_path);
                const rel = `snapshots/${row.world_id}/${row.snapshot_id}.sav`;
                const verified = copyVerified(source, containedPath(staging, rel), row.sha256, row.size_bytes);
                snapshots.push({ snapshot_id: row.snapshot_id, room_id: row.room_id, world_id: row.world_id, created_at: row.created_at, source_rel_path: row.rel_path, rel_path: rel, ...verified });
            }
            const exists = snapshotDb.prepare("SELECT 1 AS yes FROM sqlite_master WHERE type='table' AND name='cloud_save_revisions'").get();
            if (exists) for (const row of snapshotDb.prepare("SELECT revision_id, owner_id, slot, status, object_key, manifest_ref, sha256, size_bytes FROM cloud_save_revisions WHERE status != 'deleted'").all()) {
                const objectRel = `cloud-saves/${row.object_key}`; const manifestRel = `cloud-saves/${row.manifest_ref}`;
                const blobSource = containedPath(cloudRoot, row.object_key); const manifestSource = containedPath(cloudRoot, row.manifest_ref);
                const blob = copyVerified(blobSource, containedPath(staging, objectRel), row.sha256, row.size_bytes);
                const manifest = copyVerified(manifestSource, containedPath(staging, manifestRel));
                cloudRevisions.push({ revision_id: row.revision_id, owner_id: row.owner_id, slot: row.slot, status: row.status, source_object_key: row.object_key, source_manifest_ref: row.manifest_ref, object_key: objectRel, manifest_ref: manifestRel, sha256: blob.sha256, size_bytes: blob.size_bytes, manifest_sha256: manifest.sha256, manifest_size_bytes: manifest.size_bytes });
            }
        } finally { snapshotDb.close(); }
        const dbFile = path.join(staging, 'room-service.sqlite');
        const dbStat = fs.statSync(dbFile); const dbHash = hashFile(dbFile);
        const files = [dbStat.size, ...snapshots.map((x) => x.size_bytes), ...cloudRevisions.flatMap((x) => [x.size_bytes, x.manifest_size_bytes])];
        const manifest = { schema: 1, created_at: ts, created_at_iso: new Date(ts).toISOString(), db: { rel_path: 'room-service.sqlite', sha256: dbHash, size_bytes: dbStat.size }, snapshots, cloud_revisions: cloudRevisions, total_bytes: files.reduce((a, b) => a + b, 0) };
        const manifestPath = path.join(staging, 'backup-manifest.json');
        const fd = fs.openSync(manifestPath, 'wx', 0o600);
        try { fs.writeFileSync(fd, `${JSON.stringify(manifest, null, 2)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        const finalDir = path.join(backupRoot, `backup-${utcName(ts)}-${randomBytes(3).toString('hex')}`);
        fs.renameSync(staging, finalDir);
        return { backupDir: finalDir, manifest };
    } catch (error) { fs.rmSync(staging, { recursive: true, force: true }); throw error; }
}

function validMagic(file) { const magic = fs.readFileSync(file).subarray(0, 4).toString('ascii'); return ['OTTS', 'OTTX', 'OTTZ', 'OTTN'].includes(magic); }
function verifyDbMatchesManifest(db, manifest) {
    const snapshots = db.prepare('SELECT snapshot_id, room_id, world_id, rel_path, sha256, size_bytes FROM snapshots WHERE verified = 1').all();
    if (snapshots.length !== manifest.snapshots.length) throw new Error('Snapshot manifest does not match database.');
    const bySnapshot = new Map(manifest.snapshots.map((x) => [x.snapshot_id, x]));
    if (bySnapshot.size !== manifest.snapshots.length) throw new Error('Duplicate snapshot in backup manifest.');
    for (const row of snapshots) { const entry = bySnapshot.get(row.snapshot_id); if (!entry || entry.world_id !== row.world_id || entry.source_rel_path !== row.rel_path || entry.sha256 !== row.sha256 || Number(entry.size_bytes) !== Number(row.size_bytes)) throw new Error(`Snapshot manifest mismatch: ${row.snapshot_id}`); }
    const hasCloud = db.prepare("SELECT 1 AS yes FROM sqlite_master WHERE type='table' AND name='cloud_save_revisions'").get();
    const revisions = hasCloud ? db.prepare("SELECT revision_id, owner_id, slot, status, object_key, manifest_ref, sha256, size_bytes FROM cloud_save_revisions WHERE status != 'deleted'").all() : [];
    if (revisions.length !== manifest.cloud_revisions.length) throw new Error('Cloud revision manifest does not match database.');
    const byRevision = new Map(manifest.cloud_revisions.map((x) => [x.revision_id, x]));
    if (byRevision.size !== manifest.cloud_revisions.length) throw new Error('Duplicate cloud revision in backup manifest.');
    for (const row of revisions) { const entry = byRevision.get(row.revision_id); if (!entry || entry.sha256 !== row.sha256 || Number(entry.size_bytes) !== Number(row.size_bytes) || entry.source_object_key !== row.object_key || entry.source_manifest_ref !== row.manifest_ref) throw new Error(`Cloud revision manifest mismatch: ${row.revision_id}`); }
}
export async function verifyBackup({ backupDir, binaryPath = null, basesetPath = null, sampleSnapshotBoot = false, bootTimeoutMs = 15000, newgrfCacheDir = null } = {}) {
    const root = path.resolve(backupDir); walkNoSymlinks(root);
    const manifest = JSON.parse(fs.readFileSync(containedPath(root, 'backup-manifest.json'), 'utf8'));
    if (manifest.schema !== 1 || !Array.isArray(manifest.snapshots) || !Array.isArray(manifest.cloud_revisions)) throw new Error('Unsupported or invalid backup manifest.');
    const verifyFile = (entry) => {
        const file = containedPath(root, entry.rel_path); const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== Number(entry.size_bytes) || hashFile(file) !== entry.sha256) throw new Error(`Backup file verification failed: ${entry.rel_path}`);
        return file;
    };
    const dbPath = verifyFile(manifest.db);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    let integrity;
    try { integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check; if (integrity === 'ok') verifyDbMatchesManifest(db, manifest); } finally { db.close(); }
    if (integrity !== 'ok') throw new Error(`SQLite integrity check failed: ${integrity}`);
    for (const snapshot of manifest.snapshots) if (!validMagic(verifyFile(snapshot))) throw new Error(`Invalid OpenTTD save magic: ${snapshot.rel_path}`);
    for (const revision of manifest.cloud_revisions) {
        const blob = verifyFile({ rel_path: revision.object_key, sha256: revision.sha256, size_bytes: revision.size_bytes });
        verifyFile({ rel_path: revision.manifest_ref, sha256: revision.manifest_sha256, size_bytes: revision.manifest_size_bytes });
        if (!validMagic(blob)) throw new Error(`Invalid OpenTTD cloud save magic: ${revision.object_key}`);
    }
    const isolatedBoot = { attempted: false, ok: false };
    if (sampleSnapshotBoot) {
        if (!binaryPath || !basesetPath || !fs.existsSync(binaryPath) || !fs.existsSync(basesetPath) || manifest.snapshots.length === 0) throw new Error('sampleSnapshotBoot requires existing binaryPath, basesetPath, and at least one snapshot.');
        isolatedBoot.attempted = true;
        const { queryGameInfo } = await import('../room-service/game_query.mjs');
        const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'openttd-restore-'));
        let child; let exited = Promise.resolve(); let spawnError = null;
        try {
            const basesetDirs = [path.join(temp, 'baseset'), path.join(temp, '.openttd', 'baseset'), path.join(temp, 'xdg-data', 'openttd', 'baseset')];
            for (const dir of basesetDirs) { fs.mkdirSync(dir, { recursive: true }); fs.copyFileSync(basesetPath, path.join(dir, path.basename(basesetPath))); }
            if (newgrfCacheDir) for (const dir of [path.join(temp, 'newgrf'), path.join(temp, '.openttd', 'newgrf'), path.join(temp, 'xdg-data', 'openttd', 'newgrf')]) { fs.mkdirSync(dir, { recursive: true }); for (const name of fs.readdirSync(newgrfCacheDir)) { const source = path.join(newgrfCacheDir, name); const st = lstatMaybe(source); if (st?.isFile() && !st.isSymbolicLink() && /\.(grf|tar)$/i.test(name)) fs.copyFileSync(source, path.join(dir, name)); } }
            fs.mkdirSync(path.join(temp, 'save'), { recursive: true });
            const probe = net.createServer(); await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port; await new Promise((resolve) => probe.close(resolve));
            const cfg = path.join(temp, 'openttd.cfg'); fs.writeFileSync(cfg, `[misc]\ngraphicsset = "OpenGFX"\nsoundsset = "NoSound"\nmusicset = "NoMusic"\n\n[network]\nserver_game_type = local\nserver_port = ${port}\nserver_admin_port = 0\nmin_active_clients = 0\n`);
            const newest = [...manifest.snapshots].sort((a, b) => (b.created_at || 0) - (a.created_at || 0))[0];
            child = spawn(binaryPath, ['-D', `127.0.0.1:${port}`, '-g', verifyFile(newest), '-c', cfg, '-x'], { cwd: temp, env: { ...process.env, HOME: temp, XDG_DATA_HOME: path.join(temp, 'xdg-data'), XDG_CONFIG_HOME: temp }, stdio: 'ignore' });
            exited = new Promise((resolve) => { child.once('exit', resolve); child.once('error', (err) => { spawnError = err; resolve(err); }); });
            const deadline = Date.now() + bootTimeoutMs; let info = null;
            while (Date.now() < deadline && !spawnError && child.exitCode === null && child.signalCode === null) { try { info = await queryGameInfo({ host: '127.0.0.1', port, timeoutMs: 1500 }); if (info?.dedicated === true) break; } catch {} await new Promise((resolve) => setTimeout(resolve, 250)); }
            if (spawnError) throw spawnError;
            if (!info?.dedicated) throw new Error('Isolated snapshot boot did not become ready.');
            isolatedBoot.ok = true; isolatedBoot.serverRevision = info.serverRevision; isolatedBoot.mapWidth = info.mapWidth; isolatedBoot.mapHeight = info.mapHeight;
        } finally {
            if (child && child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1500))]); if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))]); } }
            fs.rmSync(temp, { recursive: true, force: true });
        }
    }
    return { ok: true, backupDir: root, dbIntegrity: 'ok', verifiedSnapshots: manifest.snapshots.length, verifiedCloudRevisions: manifest.cloud_revisions.length, isolatedBoot };
}

export function restoreBackup({ backupDir, dbPath, dataRoot, cloudSavesDir = null } = {}) {
    if (![backupDir, dbPath, dataRoot].every((x) => typeof x === 'string' && path.isAbsolute(x)) || dbPath === ':memory:') throw new Error('backupDir, dbPath, and dataRoot must be absolute paths.');
    const root = path.resolve(backupDir); const cloudRoot = path.resolve(cloudSavesDir ?? path.join(dataRoot, 'cloud-saves'));
    walkNoSymlinks(root);
    for (const target of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) if (lstatMaybe(target)) throw new Error(`Restore target already exists: ${target}`);
    for (const target of [dataRoot, cloudRoot]) { const st = lstatMaybe(target); if (st && (st.isSymbolicLink() || !st.isDirectory() || fs.readdirSync(target).length)) throw new Error(`Restore target must be an empty directory: ${target}`); }
    const manifest = JSON.parse(fs.readFileSync(containedPath(root, 'backup-manifest.json'), 'utf8'));
    if (manifest.schema !== 1 || !Array.isArray(manifest.snapshots) || !Array.isArray(manifest.cloud_revisions)) throw new Error('Unsupported or invalid backup manifest.');
    const checked = (entry) => { const file = containedPath(root, entry.rel_path); const st = fs.lstatSync(file); if (!st.isFile() || st.isSymbolicLink() || st.size !== Number(entry.size_bytes) || hashFile(file) !== entry.sha256) throw new Error(`Backup file verification failed: ${entry.rel_path}`); return file; };
    const sourceDb = checked(manifest.db); const db = new DatabaseSync(sourceDb, { readOnly: true });
    try { if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') throw new Error('SQLite integrity check failed.'); verifyDbMatchesManifest(db, manifest); } finally { db.close(); }
    for (const s of manifest.snapshots) if (!validMagic(checked(s))) throw new Error(`Invalid OpenTTD save magic: ${s.rel_path}`);
    for (const c of manifest.cloud_revisions) { if (!validMagic(checked({ rel_path: c.object_key, sha256: c.sha256, size_bytes: c.size_bytes }))) throw new Error(`Invalid OpenTTD cloud save magic: ${c.object_key}`); checked({ rel_path: c.manifest_ref, sha256: c.manifest_sha256, size_bytes: c.manifest_size_bytes }); }
    const dbTmp = path.join(path.dirname(dbPath), `.tmp-restore-db-${randomBytes(6).toString('hex')}`); const dataParent = path.dirname(dataRoot); const cloudParent = path.dirname(cloudRoot);
    const dataTmp = path.join(dataParent, `.tmp-restore-data-${randomBytes(6).toString('hex')}`); const cloudTmp = cloudRoot.startsWith(`${dataRoot}${path.sep}`) ? path.join(dataTmp, path.relative(dataRoot, cloudRoot)) : path.join(cloudParent, `.tmp-restore-cloud-${randomBytes(6).toString('hex')}`);
    const committed = [];
    try {
        fs.mkdirSync(dataParent, { recursive: true }); fs.mkdirSync(path.dirname(dbPath), { recursive: true }); fs.mkdirSync(dataTmp, { mode: 0o700 }); if (!cloudRoot.startsWith(`${dataRoot}${path.sep}`)) fs.mkdirSync(cloudParent, { recursive: true });
        copyVerified(sourceDb, dbTmp, manifest.db.sha256, manifest.db.size_bytes); const fd = fs.openSync(dbTmp, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        for (const s of manifest.snapshots) copyVerified(checked(s), containedPath(dataTmp, path.join('worlds', s.world_id, s.source_rel_path)), s.sha256, s.size_bytes);
        fs.mkdirSync(cloudTmp, { recursive: true, mode: 0o700 });
        for (const c of manifest.cloud_revisions) { copyVerified(checked({ rel_path: c.object_key, sha256: c.sha256, size_bytes: c.size_bytes }), containedPath(cloudTmp, c.source_object_key), c.sha256, c.size_bytes); copyVerified(checked({ rel_path: c.manifest_ref, sha256: c.manifest_sha256, size_bytes: c.manifest_size_bytes }), containedPath(cloudTmp, c.source_manifest_ref), c.manifest_sha256, c.manifest_size_bytes); }
        fs.renameSync(dbTmp, dbPath); committed.push(dbPath); fs.renameSync(dataTmp, dataRoot); committed.push(dataRoot); if (!cloudRoot.startsWith(`${dataRoot}${path.sep}`)) { fs.renameSync(cloudTmp, cloudRoot); committed.push(cloudRoot); }
    } catch (err) { for (const p of committed.reverse()) { try { fs.rmSync(p, { recursive: true, force: true }); } catch {} } fs.rmSync(dbTmp, { force: true }); fs.rmSync(dataTmp, { recursive: true, force: true }); if (!cloudRoot.startsWith(`${dataRoot}${path.sep}`)) fs.rmSync(cloudTmp, { recursive: true, force: true }); throw err; }
    return { ok: true, backupDir: root, dbPath, dataRoot, cloudSavesDir: cloudRoot, restoredSnapshots: manifest.snapshots.length, restoredCloudRevisions: manifest.cloud_revisions.length };
}

function parseNonNegativeInt(value, name) { if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value; if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value); throw new Error(`${name} must be a non-negative integer.`); }
export function pruneBackups({ backupRoot, keepRecent = 6, keepDaily = 7, staleTmpMs = 3600_000, now = Date.now() } = {}) {
    keepRecent = parseNonNegativeInt(keepRecent, 'keepRecent'); keepDaily = parseNonNegativeInt(keepDaily, 'keepDaily'); staleTmpMs = parseNonNegativeInt(staleTmpMs, 'staleTmpMs');
    const cleanedTmp = [];
    for (const entry of fs.readdirSync(backupRoot, { withFileTypes: true })) if (entry.name.startsWith('.tmp-backup-')) { const file = path.join(backupRoot, entry.name); const st = lstatMaybe(file); if (st && !st.isSymbolicLink() && now - st.mtimeMs > staleTmpMs) { fs.rmSync(file, { recursive: true, force: true }); cleanedTmp.push(entry.name); } }
    const entries = fs.readdirSync(backupRoot, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.startsWith('backup-'));
    const valid = entries.flatMap((entry) => { try { const dir = path.join(backupRoot, entry.name); walkNoSymlinks(dir); const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'backup-manifest.json'), 'utf8')); return [{ name: entry.name, created: Number(manifest.created_at) || 0, day: String(manifest.created_at_iso || '').slice(0, 10) }]; } catch { return []; } }).sort((a, b) => b.created - a.created || b.name.localeCompare(a.name));
    const kept = new Set(valid.slice(0, keepRecent).map((x) => x.name)); if (valid.length) kept.add(valid[0].name); const coveredDays = new Set(valid.slice(0, keepRecent).map((x) => x.day).filter(Boolean)); let additional = 0;
    for (const item of valid) if (!kept.has(item.name) && item.day && !coveredDays.has(item.day) && additional < keepDaily) { kept.add(item.name); coveredDays.add(item.day); additional++; }
    const deleted = [];
    for (const item of valid) if (!kept.has(item.name)) { fs.rmSync(path.join(backupRoot, item.name), { recursive: true, force: true }); deleted.push(item.name); }
    return { kept: [...kept], deleted, cleanedTmp };
}

export function parseCliArgs(argv) {
    const [command, ...rest] = argv; const args = { command };
    const allowed = { backup: ['db-path','data-root','cloud-saves-dir','backup-root'], verify: ['backup-dir','sample-snapshot-boot','binary-path','baseset-path','newgrf-cache-dir','boot-timeout-ms'], restore: ['backup-dir','db-path','data-root','cloud-saves-dir'], prune: ['backup-root','keep-recent','keep-daily'] };
    if (!allowed[command]) throw new Error('Usage: backup_and_restore.mjs <backup|verify|restore|prune> [options]');
    for (let i = 0; i < rest.length; i++) { const arg = rest[i]; if (!arg.startsWith('--')) throw new Error(`Unknown flag: ${arg}`); const [flag, inline] = arg.slice(2).split(/=(.*)/s, 2); if (!allowed[command].includes(flag)) throw new Error(`Unknown flag: ${arg}`); if (flag === 'sample-snapshot-boot') { if (inline !== undefined) throw new Error(`Flag --${flag} takes no value.`); args.sampleSnapshotBoot = true; continue; } const value = inline ?? rest[++i]; if (value === undefined || value === '' || value.startsWith('--')) throw new Error(`Flag --${flag} requires a value.`); args[flag.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value; }
    if (args.bootTimeoutMs !== undefined) { args.bootTimeoutMs = Number(args.bootTimeoutMs); if (!Number.isInteger(args.bootTimeoutMs) || args.bootTimeoutMs <= 0) throw new Error('--boot-timeout-ms must be a positive integer.'); }
    return args;
}
export async function runCli(argv) {
    const args = parseCliArgs(argv);
    if (args.command === 'backup') process.stdout.write(`${JSON.stringify(createBackup(args))}\n`);
    else if (args.command === 'verify') process.stdout.write(`${JSON.stringify(await verifyBackup(args))}\n`);
    else if (args.command === 'restore') process.stdout.write(`${JSON.stringify(restoreBackup(args))}\n`);
    else if (args.command === 'prune') process.stdout.write(`${JSON.stringify(pruneBackups(args))}\n`);
    else throw new Error('Usage: backup_and_restore.mjs <backup|verify|prune> [options]');
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runCli(process.argv.slice(2)).catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
