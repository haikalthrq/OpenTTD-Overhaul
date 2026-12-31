import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createBackup, verifyBackup, restoreBackup, pruneBackups, parseCliArgs } from './backup_and_restore.mjs';

test('backup snapshot verifies and tampering fails closed', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'g1-backup-test-'));
    try {
        const dbPath = path.join(root, 'rooms.sqlite'); const dataRoot = path.join(root, 'data'); const backupRoot = path.join(root, 'backups');
        fs.mkdirSync(path.join(dataRoot, 'worlds', 'world-a'), { recursive: true });
        const save = Buffer.concat([Buffer.from('OTTS'), Buffer.alloc(32)]); const savePath = path.join(dataRoot, 'worlds', 'world-a', 'save.sav'); fs.writeFileSync(savePath, save);
        const db = new DatabaseSync(dbPath);
        db.exec('CREATE TABLE snapshots(snapshot_id TEXT, room_id TEXT, world_id TEXT, rel_path TEXT, sha256 TEXT, size_bytes INTEGER, verified INTEGER, created_at INTEGER);');
        db.exec(`INSERT INTO snapshots VALUES('snap-a','room-a','world-a','save.sav','${(await import('node:crypto')).createHash('sha256').update(save).digest('hex')}',${save.length},1,100)`);
        db.close();
        const { backupDir } = createBackup({ dbPath, dataRoot, backupRoot, now: () => Date.UTC(2026, 0, 1) });
        const verified = await verifyBackup({ backupDir });
        assert.equal(verified.ok, true); assert.equal(verified.verifiedSnapshots, 1);
        fs.appendFileSync(path.join(backupDir, 'snapshots', 'world-a', 'snap-a.sav'), 'bad');
        await assert.rejects(verifyBackup({ backupDir }), /verification failed/);
        assert.deepEqual(pruneBackups({ backupRoot, keepRecent: 1, keepDaily: 0 }).deleted, []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('real dedicated binary boots a verified backup snapshot in isolation', { skip: !fs.existsSync('/mnt/openttd-build/build-server/openttd') || !fs.existsSync('/mnt/openttd-build/profile_c2/saves/map_256_zstd.sav') }, async (t) => {
    const binaryPath = '/mnt/openttd-build/build-server/openttd';
    const savePath = '/mnt/openttd-build/profile_c2/saves/map_256_zstd.sav';
    const candidates = [
        '/mnt/openttd-build/build-server/baseset/opengfx-7.1.tar',
        '/mnt/openttd-build/opengfx-7.1.tar',
        '/mnt/openttd-build/profile_c2/baseset/opengfx-7.1.tar',
    ];
    const basesetPath = candidates.find((file) => fs.existsSync(file));
    if (!basesetPath) { t.skip('No real opengfx-7.1.tar found under the expected build paths.'); return; }

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'g4-backup-boot-test-'));
    try {
        const dbPath = path.join(root, 'rooms.sqlite'); const dataRoot = path.join(root, 'data'); const backupRoot = path.join(root, 'backups');
        const worldDir = path.join(dataRoot, 'worlds', 'world-a'); fs.mkdirSync(worldDir, { recursive: true });
        fs.copyFileSync(savePath, path.join(worldDir, 'save.sav'));
        const save = fs.readFileSync(path.join(worldDir, 'save.sav'));
        const db = new DatabaseSync(dbPath);
        db.exec('CREATE TABLE snapshots(snapshot_id TEXT, room_id TEXT, world_id TEXT, rel_path TEXT, sha256 TEXT, size_bytes INTEGER, verified INTEGER, created_at INTEGER);');
        db.exec(`INSERT INTO snapshots VALUES('snap-a','room-a','world-a','save.sav','${(await import('node:crypto')).createHash('sha256').update(save).digest('hex')}',${save.length},1,100)`);
        db.close();
        const { backupDir } = createBackup({ dbPath, dataRoot, backupRoot });
        const verified = await verifyBackup({ backupDir, sampleSnapshotBoot: true, binaryPath, basesetPath, bootTimeoutMs: 30000 });
        assert.equal(verified.isolatedBoot.attempted, true);
        assert.equal(verified.isolatedBoot.ok, true);
        assert.ok(Boolean(verified.isolatedBoot.serverRevision));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('restore round trips into empty targets and refuses occupied or symlink targets', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'g1-restore-test-'));
    try {
        const dbPath = path.join(root, 'source.sqlite'); const dataRoot = path.join(root, 'source-data'); const backupRoot = path.join(root, 'backups');
        fs.mkdirSync(path.join(dataRoot, 'worlds', 'world-a'), { recursive: true });
        const save = Buffer.concat([Buffer.from('OTTS'), Buffer.alloc(32)]); fs.writeFileSync(path.join(dataRoot, 'worlds', 'world-a', 'save.sav'), save);
        const db = new DatabaseSync(dbPath); db.exec('CREATE TABLE snapshots(snapshot_id TEXT, room_id TEXT, world_id TEXT, rel_path TEXT, sha256 TEXT, size_bytes INTEGER, verified INTEGER, created_at INTEGER);'); db.prepare('INSERT INTO snapshots VALUES(?,?,?,?,?,?,1,100)').run('snap-a','room-a','world-a','save.sav',createHash('sha256').update(save).digest('hex'),save.length); db.close();
        const backupDir = createBackup({ dbPath, dataRoot, backupRoot }).backupDir;
        const restoredDb = path.join(root, 'restored.sqlite'); const restoredData = path.join(root, 'restored-data');
        const result = restoreBackup({ backupDir, dbPath: restoredDb, dataRoot: restoredData });
        assert.equal(result.restoredSnapshots, 1); assert.equal(new DatabaseSync(restoredDb, { readOnly: true }).prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
        assert.deepEqual(fs.readFileSync(path.join(restoredData, 'worlds', 'world-a', 'save.sav')), save);
        assert.throws(() => restoreBackup({ backupDir, dbPath: restoredDb, dataRoot: path.join(root, 'other') }), /already exists/);
        const symlink = path.join(root, 'symlink-target'); fs.symlinkSync(path.join(root, 'missing'), symlink);
        assert.throws(() => restoreBackup({ backupDir, dbPath: path.join(root, 'symlink-db'), dataRoot: symlink }), /empty directory/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('backup CLI flags and prune retention are strict', () => {
    assert.throws(() => parseCliArgs(['verify', '--db-path', '/tmp/db']), /Unknown flag/);
    assert.throws(() => parseCliArgs(['prune', '--keep-recent']), /requires a value/);
    assert.throws(() => parseCliArgs(['prune', '--keep-recent=']), /requires a value/);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'g1-prune-test-'));
    try {
        for (const value of ['', 'x', -1, 1.5]) assert.throws(() => pruneBackups({ backupRoot: root, keepRecent: value }), /non-negative integer/);
        const backupRoot = path.join(root, 'b'); fs.mkdirSync(backupRoot);
        for (let day = 1; day <= 4; day++) { const dir = path.join(backupRoot, `backup-${day}`); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'backup-manifest.json'), JSON.stringify({ created_at: day, created_at_iso: `2026-01-0${day}T00:00:00.000Z` })); }
        const out = pruneBackups({ backupRoot, keepRecent: 1, keepDaily: 2 }); assert.equal(out.kept.length, 3); assert.equal(out.deleted.length, 1);
        assert.equal(pruneBackups({ backupRoot, keepRecent: 0, keepDaily: 0 }).kept.length, 1);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('CLI accepts documented verify flags and rejects restore-only target flags', () => {
    const args = parseCliArgs(['verify', '--backup-dir', '/var/backups/openttd/b1', '--sample-snapshot-boot', '--binary-path', '/opt/openttd-overhaul/server/openttd', '--baseset-path', '/srv/openttd/builds/BUILD_ID/baseset/opengfx-7.1.tar', '--newgrf-cache-dir', '/srv/openttd/newgrf-cache']);
    assert.equal(args.command, 'verify');
    assert.equal(args.backupDir, '/var/backups/openttd/b1');
    assert.equal(args.sampleSnapshotBoot, true);
    assert.equal(args.basesetPath, '/srv/openttd/builds/BUILD_ID/baseset/opengfx-7.1.tar');
    assert.throws(() => parseCliArgs(['verify', '--backup-dir', '/b1', '--db-path', '/x']), /Unknown flag/);
});
