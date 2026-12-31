import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

function codedError(message, code, statusCode) {
    const error = new Error(message);
    error.code = code;
    error.statusCode = statusCode;
    return error;
}

function withTransaction(db, callback) {
    db.exec('BEGIN IMMEDIATE');
    try {
        const result = callback();
        db.exec('COMMIT');
        return result;
    } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
    }
}

function safeEqualHex(left, right) {
    if (typeof left !== 'string' || typeof right !== 'string' || !/^[a-f\d]{64}$/i.test(left) || !/^[a-f\d]{64}$/i.test(right)) return false;
    const a = Buffer.from(left, 'hex');
    const b = Buffer.from(right, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
}

function fsyncDirectoryBestEffort(dirPath) {
    let fd = null;
    try {
        fd = fs.openSync(dirPath, 'r');
        fs.fsyncSync(fd);
    } catch (error) {
        if (!['EINVAL', 'EPERM', 'EBADF', 'EROFS'].includes(error?.code)) throw error;
    } finally {
        if (fd !== null) {
            try { fs.closeSync(fd); } catch {}
        }
    }
}

export const CLOUD_SAVE_DEFAULTS = Object.freeze({
    maxSlotsPerAccount: 3,
    maxBytesPerSlot: 25 * 1024 * 1024,
    maxRevisionsPerSlot: 2,
    maxConflictsPerSlot: 2,
    maxTotalGlobalBytes: 2 * 1024 * 1024 * 1024,
    maxConcurrentUploadsPerOwner: 2,
    orphanGraceMs: 15 * 60 * 1000,
});

export const ALLOWED_SAVE_MAGICS = Object.freeze({
    OTTS: 'zstd',
    OTTX: 'lzma',
    OTTZ: 'zlib',
    OTTN: 'none',
});

export function assertSafeOwnerId(ownerId) {
    if (typeof ownerId !== 'string' || !/^[A-Za-z0-9_-]{3,48}$/.test(ownerId)) {
        throw codedError('Invalid cloud save owner.', 'INVALID_OWNER', 400);
    }
    return ownerId;
}

export function assertSafeRevisionId(revisionId) {
    if (typeof revisionId !== 'string' || !/^csr_[a-f0-9]{24}$/.test(revisionId)) {
        throw codedError('Invalid cloud save revision.', 'INVALID_REVISION', 400);
    }
    return revisionId;
}

function assertNoSymlinkSegments(baseRoot, targetPath) {
    const lexicalRoot = path.resolve(baseRoot);
    let resolvedRoot;
    try { resolvedRoot = fs.realpathSync(lexicalRoot); }
    catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        resolvedRoot = lexicalRoot;
    }
    const relativeTarget = path.relative(lexicalRoot, path.resolve(targetPath));
    if (relativeTarget === '..' || relativeTarget.startsWith(`..${path.sep}`) || path.isAbsolute(relativeTarget)) {
        throw codedError('Invalid cloud save storage path.', 'CLOUD_STORAGE_UNSAFE', 500);
    }
    const segments = relativeTarget.split(path.sep).filter(Boolean);
    let current = resolvedRoot;
    for (const segment of segments) {
        current = path.join(current, segment);
        try {
            if (fs.lstatSync(current).isSymbolicLink()) {
                throw codedError('Cloud save storage path contains a symbolic link.', 'CLOUD_STORAGE_UNSAFE', 500);
            }
        } catch (error) {
            if (error?.code === 'CLOUD_STORAGE_UNSAFE') throw error;
            if (error?.code === 'ENOENT') break;
            throw error;
        }
    }
}

export function resolveSafeChild(root, relPath) {
    const absoluteRoot = path.resolve(root);
    if (typeof relPath !== 'string' || relPath.length === 0) {
        throw codedError('Invalid cloud save storage path.', 'CLOUD_STORAGE_UNSAFE', 500);
    }
    const resolved = path.resolve(absoluteRoot, relPath);
    const rootWithSep = `${absoluteRoot}${path.sep}`;
    if (!resolved.startsWith(rootWithSep)) {
        throw codedError('Invalid cloud save storage path.', 'CLOUD_STORAGE_UNSAFE', 500);
    }
    assertNoSymlinkSegments(absoluteRoot, resolved);
    return resolved;
}

export function sanitizeSaveName(rawName, slot = 1) {
    if (typeof rawName !== 'string' || rawName.trim().length === 0) return `cloud_slot_${slot}.sav`;
    const trimmed = rawName.trim();
    if (trimmed.includes('..') || /[\u0000-\u001f\u007f]/.test(trimmed)) {
        throw codedError('Save name contains invalid characters.', 'INVALID_SAVE_NAME', 400);
    }
    const basename = trimmed.split(/[\\/]/).pop() ?? '';
    if (basename.includes('..') || /[\u0000-\u001f\u007f\\/]/.test(basename)) {
        throw codedError('Save name contains invalid characters.', 'INVALID_SAVE_NAME', 400);
    }
    let value = basename.trim();
    if (value.length === 0) return `cloud_slot_${slot}.sav`;
    if (!/\.sav$/i.test(value)) value += '.sav';
    if (value.length < 5 || value.length > 120 || basename.includes('..')) {
        throw codedError('Save name must contain 1 to 120 characters and use the .sav extension.', 'INVALID_SAVE_NAME', 400);
    }
    return value;
}

function validateSlot(slot, maxSlotsPerAccount) {
    if (!Number.isInteger(slot) || slot < 1 || slot > maxSlotsPerAccount) {
        throw codedError('Cloud save slot must be a supported slot number.', 'INVALID_SLOT', 400);
    }
}

function normalizeRelative(value) {
    return path.posix.normalize(String(value).replaceAll('\\', '/')).replace(/^\.\//, '');
}

export function createCloudSaveService(options = {}) {
    const {
        db,
        rootDir,
        now = () => Date.now(),
        maxSlotsPerAccount = CLOUD_SAVE_DEFAULTS.maxSlotsPerAccount,
        maxBytesPerSlot = CLOUD_SAVE_DEFAULTS.maxBytesPerSlot,
        maxRevisionsPerSlot = CLOUD_SAVE_DEFAULTS.maxRevisionsPerSlot,
        maxConflictsPerSlot = CLOUD_SAVE_DEFAULTS.maxConflictsPerSlot,
        maxTotalGlobalBytes = CLOUD_SAVE_DEFAULTS.maxTotalGlobalBytes,
        maxConcurrentUploadsPerOwner = CLOUD_SAVE_DEFAULTS.maxConcurrentUploadsPerOwner,
        orphanGraceMs = CLOUD_SAVE_DEFAULTS.orphanGraceMs,
    } = options;
    if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') throw new TypeError('createCloudSaveService requires a DatabaseSync instance.');
    if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir)) throw new TypeError('rootDir must be an absolute path.');
    if (!Number.isInteger(maxSlotsPerAccount) || maxSlotsPerAccount < 1 || maxSlotsPerAccount > 3) throw new TypeError('maxSlotsPerAccount must be an integer from 1 to 3.');
    if (!Number.isInteger(maxBytesPerSlot) || maxBytesPerSlot < 1024 || maxBytesPerSlot > 25 * 1024 * 1024) throw new TypeError('maxBytesPerSlot must be an integer from 1024 to 26214400.');
    if (!Number.isInteger(maxRevisionsPerSlot) || maxRevisionsPerSlot < 1) throw new TypeError('maxRevisionsPerSlot must be a positive integer.');
    if (!Number.isInteger(maxConflictsPerSlot) || maxConflictsPerSlot < 0) throw new TypeError('maxConflictsPerSlot must be a non-negative integer.');
    if (!Number.isSafeInteger(maxTotalGlobalBytes) || maxTotalGlobalBytes < 0) throw new TypeError('maxTotalGlobalBytes must be a non-negative safe integer.');
    let gcRuns = 0;
    let gcDeletedFiles = 0;
    let gcFreedBytes = 0;
    if (!Number.isInteger(maxConcurrentUploadsPerOwner) || maxConcurrentUploadsPerOwner < 1) throw new TypeError('maxConcurrentUploadsPerOwner must be a positive integer.');
    if (!Number.isInteger(orphanGraceMs) || orphanGraceMs < 0) throw new TypeError('orphanGraceMs must be a non-negative integer.');

    const safeRootDir = path.resolve(rootDir);
    fs.mkdirSync(safeRootDir, { recursive: true, mode: 0o700 });
    assertNoSymlinkSegments(safeRootDir, safeRootDir);
    db.exec(`
        CREATE TABLE IF NOT EXISTS cloud_save_revisions (
            revision_id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
            slot INTEGER NOT NULL CHECK(slot >= 1 AND slot <= 3),
            status TEXT NOT NULL CHECK(status IN ('current', 'backup', 'conflict', 'deleted')),
            parent_revision TEXT,
            save_name TEXT NOT NULL,
            build_id TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            codec TEXT NOT NULL,
            magic TEXT NOT NULL,
            manifest_ref TEXT NOT NULL,
            object_key TEXT NOT NULL,
            metadata_json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            demoted_at INTEGER
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_cloud_saves_one_current
            ON cloud_save_revisions(owner_id, slot) WHERE status = 'current';
        CREATE INDEX IF NOT EXISTS idx_cloud_saves_owner_slot
            ON cloud_save_revisions(owner_id, slot, status, created_at DESC);
    `);
    const revisionColumns = db.prepare('PRAGMA table_info(cloud_save_revisions)').all();
    if (!revisionColumns.some((column) => column.name === 'demoted_at')) {
        db.exec('ALTER TABLE cloud_save_revisions ADD COLUMN demoted_at INTEGER');
    }

    const activeTempPaths = new Set();
    const activeUploadsByOwner = new Map();

    function safePath(relPath) {
        return resolveSafeChild(safeRootDir, relPath);
    }

    function releaseTempPath(tempPath) {
        if (typeof tempPath === 'string') activeTempPaths.delete(path.resolve(tempPath));
    }

    function ensureDirectory(relPath) {
        const directory = safePath(relPath);
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        assertNoSymlinkSegments(safeRootDir, directory);
        return directory;
    }

    function formatRevision(row) {
        let metadata = {};
        try { metadata = JSON.parse(row.metadata_json); } catch {}
        return {
            revision_id: row.revision_id,
            owner_id: row.owner_id,
            slot: row.slot,
            status: row.status,
            parent_revision: row.parent_revision,
            save_name: row.save_name,
            build_id: row.build_id,
            sha256: row.sha256,
            size_bytes: row.size_bytes,
            codec: row.codec,
            magic: row.magic,
            manifest_ref: row.manifest_ref,
            metadata,
            created_at: row.created_at,
        };
    }

    function getRow(revisionId) {
        return db.prepare('SELECT * FROM cloud_save_revisions WHERE revision_id = ?').get(revisionId) ?? null;
    }

    function rowPaths(row) {
        return [safePath(row.object_key), safePath(row.manifest_ref)];
    }

    function unlinkPath(filePath) {
        try {
            const stat = fs.lstatSync(filePath);
            if (stat.isDirectory() && !stat.isSymbolicLink()) return;
            fs.unlinkSync(filePath);
        } catch {}
    }

    function unlinkRows(rows) {
        for (const row of rows) {
            if (!row) continue;
            try {
                for (const filePath of rowPaths(row)) unlinkPath(filePath);
            } catch {}
        }
    }

    function validateMagic(magic) {
        if (magic === 'OTTD') throw codedError('Legacy LZO save files are not supported.', 'UNSUPPORTED_SAVE_CODEC', 400);
        if (!Object.hasOwn(ALLOWED_SAVE_MAGICS, magic)) throw codedError('Save file format is not recognized.', 'INVALID_SAVE_FORMAT', 400);
        return ALLOWED_SAVE_MAGICS[magic];
    }

    async function streamUploadToTemp(req, { expectedSha256 = null } = {}) {
        ensureDirectory('.tmp');
        const tempPath = safePath(`.tmp/up_${randomBytes(12).toString('hex')}.part`);
        activeTempPaths.add(path.resolve(tempPath));
        let handle;
        let sizeBytes = 0;
        let firstBytes = Buffer.alloc(0);
        const hash = createHash('sha256');
        try {
            handle = await fs.promises.open(tempPath, 'wx', 0o600);
            for await (const rawChunk of req) {
                if (req?.aborted) throw codedError('Upload was interrupted.', 'UPLOAD_INTERRUPTED', 400);
                const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
                sizeBytes += chunk.length;
                if (sizeBytes > maxBytesPerSlot) throw codedError('Save upload exceeds the per-slot size limit.', 'PAYLOAD_TOO_LARGE', 413);
                if (firstBytes.length < 4) firstBytes = Buffer.concat([firstBytes, chunk.subarray(0, 4 - firstBytes.length)]);
                if (firstBytes.length === 4) validateMagic(firstBytes.toString('ascii'));
                hash.update(chunk);
                let offset = 0;
                while (offset < chunk.length) {
                    const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset, null);
                    if (bytesWritten <= 0) throw new Error('Unable to write uploaded save data.');
                    offset += bytesWritten;
                }
            }
            if (req?.aborted) throw codedError('Upload was interrupted.', 'UPLOAD_INTERRUPTED', 400);
            if (sizeBytes === 0) throw codedError('Save upload is empty.', 'EMPTY_UPLOAD', 400);
            const magic = firstBytes.toString('ascii');
            const codec = validateMagic(magic);
            const sha256 = hash.digest('hex');
            if (expectedSha256 !== null && expectedSha256 !== undefined && expectedSha256 !== '' && !safeEqualHex(sha256, expectedSha256)) {
                throw codedError('Uploaded save SHA-256 does not match the expected value.', 'SHA256_MISMATCH', 400);
            }
            await handle.close();
            handle = null;
            return { tempPath, sizeBytes, sha256, magic, codec };
        } catch (error) {
            try { await handle?.close(); } catch {}
            unlinkPath(tempPath);
            releaseTempPath(tempPath);
            throw error;
        }
    }

    function beginUploadGuard({ ownerId, slot, parentRevision = null } = {}) {
        assertSafeOwnerId(ownerId);
        validateSlot(slot, maxSlotsPerAccount);
        const normalizedParent = parentRevision === '' || parentRevision === null || parentRevision === undefined ? null : parentRevision;
        if (normalizedParent !== null) assertSafeRevisionId(normalizedParent);

        if ((activeUploadsByOwner.get(ownerId) ?? 0) >= maxConcurrentUploadsPerOwner) {
            throw codedError('Too many cloud save uploads are already active for this account.', 'TOO_MANY_CONCURRENT_UPLOADS', 429);
        }
        const globalUsedBytes = db.prepare("SELECT COALESCE(SUM(size_bytes), 0) AS total FROM cloud_save_revisions WHERE status != 'deleted'").get().total;
        if (globalUsedBytes >= maxTotalGlobalBytes) {
            throw codedError('Cloud save storage is full.', 'CLOUD_STORAGE_FULL', 507);
        }
        const current = db.prepare("SELECT revision_id FROM cloud_save_revisions WHERE owner_id = ? AND slot = ? AND status = 'current'").get(ownerId, slot) ?? null;
        if (current && normalizedParent !== current.revision_id) {
            const conflictCount = db.prepare("SELECT COUNT(*) AS count FROM cloud_save_revisions WHERE owner_id = ? AND slot = ? AND status = 'conflict'").get(ownerId, slot).count;
            if (conflictCount >= maxConflictsPerSlot) {
                throw codedError('Too many unresolved conflicts in this slot. Resolve existing conflicts before uploading again.', 'CONFLICT_LIMIT_REACHED', 409);
            }
        }

        activeUploadsByOwner.set(ownerId, (activeUploadsByOwner.get(ownerId) ?? 0) + 1);
        let released = false;
        return {
            release() {
                if (released) return;
                released = true;
                const activeCount = (activeUploadsByOwner.get(ownerId) ?? 1) - 1;
                if (activeCount > 0) activeUploadsByOwner.set(ownerId, activeCount);
                else activeUploadsByOwner.delete(ownerId);
            },
        };
    }

    function commitUploadUnchecked({ ownerId, slot, parentRevision = null, saveName, buildId, sha256, sizeBytes, magic, codec, tempPath, metadata = {} } = {}) {
        assertSafeOwnerId(ownerId);
        validateSlot(slot, maxSlotsPerAccount);
        if (typeof buildId !== 'string' || buildId.length < 1 || buildId.length > 80 || /[\u0000-\u001f\u007f]/.test(buildId)) {
            throw codedError('Save build identifier must contain 1 to 80 safe characters.', 'INVALID_BUILD_ID', 400);
        }
        const normalizedParent = parentRevision === '' || parentRevision === null || parentRevision === undefined ? null : parentRevision;
        if (normalizedParent !== null) assertSafeRevisionId(normalizedParent);
        const normalizedCodec = validateMagic(magic);
        if (codec !== normalizedCodec) throw codedError('Save codec does not match its file header.', 'INVALID_SAVE_FORMAT', 400);
        if (!Number.isInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > maxBytesPerSlot || !/^[a-f\d]{64}$/i.test(String(sha256))) {
            throw codedError('Save upload metadata is invalid.', 'INVALID_SAVE_METADATA', 400);
        }
        const normalizedSaveName = sanitizeSaveName(saveName, slot);
        if (typeof tempPath !== 'string') throw codedError('Uploaded save file is missing.', 'INVALID_UPLOAD', 400);
        const tempRelative = path.relative(safeRootDir, path.resolve(tempPath));
        if (!tempRelative.startsWith(`.tmp${path.sep}`)) throw codedError('Uploaded save file is outside temporary storage.', 'INVALID_UPLOAD', 400);
        const sourcePath = safePath(tempRelative);
        try {
            const sourceStat = fs.lstatSync(sourcePath);
            if (!sourceStat.isFile() || sourceStat.isSymbolicLink() || sourceStat.size !== sizeBytes) throw codedError('Uploaded save file is invalid.', 'INVALID_UPLOAD', 400);
        } catch (error) {
            if (error?.statusCode) throw error;
            throw codedError('Uploaded save file is missing.', 'INVALID_UPLOAD', 400);
        }

        const revisionId = `csr_${randomBytes(12).toString('hex')}`;
        const objectKey = `${ownerId}/blobs/${revisionId}.sav`;
        const manifestRef = `${ownerId}/manifests/${revisionId}.meta.json`;
        const blobPath = safePath(objectKey);
        const manifestPath = safePath(manifestRef);
        const manifestTempPath = safePath(`.tmp/man_${revisionId}.part`);
        ensureDirectory(`${ownerId}/blobs`);
        ensureDirectory(`${ownerId}/manifests`);
        const createdAt = now();
        const cleanMetadata = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
        const newgrfs = Array.isArray(cleanMetadata.newgrfs) ? cleanMetadata.newgrfs.slice(0, 256) : [];
        const manifest = {
            schema: 1,
            revision_id: revisionId,
            owner_id: ownerId,
            slot,
            parent_revision: normalizedParent,
            save_name: normalizedSaveName,
            build_id: buildId,
            sha256: String(sha256).toLowerCase(),
            size_bytes: sizeBytes,
            magic,
            codec: normalizedCodec,
            manifest_ref: manifestRef,
            newgrfs,
            created_at: createdAt,
        };
        let manifestJson = JSON.stringify(manifest);
        while (Buffer.byteLength(manifestJson) > 32 * 1024 && manifest.newgrfs.length > 0) {
            manifest.newgrfs.pop();
            manifestJson = JSON.stringify(manifest);
        }
        if (Buffer.byteLength(manifestJson) > 32 * 1024) throw codedError('Save metadata exceeds the manifest size limit.', 'INVALID_SAVE_METADATA', 400);
        let placedBlob = false;
        let placedManifest = false;
        let toUnlink = [];
        try {
            fs.writeFileSync(manifestTempPath, manifestJson, { flag: 'wx', mode: 0o600 });
            for (const filePath of [sourcePath, manifestTempPath]) {
                const fd = fs.openSync(filePath, 'r');
                try { fs.fsyncSync(fd); }
                finally { fs.closeSync(fd); }
            }
            fs.renameSync(sourcePath, blobPath);
            placedBlob = true;
            fs.renameSync(manifestTempPath, manifestPath);
            placedManifest = true;
            fsyncDirectoryBestEffort(path.dirname(blobPath));
            fsyncDirectoryBestEffort(path.dirname(manifestPath));
            const result = withTransaction(db, () => {
                if (!db.prepare('SELECT user_id FROM users WHERE user_id = ?').get(ownerId)) throw codedError('Cloud save owner was not found.', 'NOT_FOUND', 404);
                const globalUsedBytes = db.prepare("SELECT COALESCE(SUM(size_bytes), 0) AS total FROM cloud_save_revisions WHERE status != 'deleted'").get().total;
                if (globalUsedBytes + sizeBytes > maxTotalGlobalBytes) {
                    throw codedError('Cloud save storage is full.', 'CLOUD_STORAGE_FULL', 507);
                }
                const current = db.prepare("SELECT * FROM cloud_save_revisions WHERE owner_id = ? AND slot = ? AND status = 'current'").get(ownerId, slot) ?? null;
                const row = {
                    revision_id: revisionId,
                    owner_id: ownerId,
                    slot,
                    status: current && normalizedParent !== current.revision_id ? 'conflict' : 'current',
                    parent_revision: normalizedParent,
                    save_name: normalizedSaveName,
                    build_id: buildId,
                    sha256: String(sha256).toLowerCase(),
                    size_bytes: sizeBytes,
                    codec: normalizedCodec,
                    magic,
                    manifest_ref: manifestRef,
                    object_key: objectKey,
                    metadata_json: JSON.stringify(cleanMetadata),
                    created_at: createdAt,
                };
                if (!current) {
                    db.prepare(`INSERT INTO cloud_save_revisions (revision_id, owner_id, slot, status, parent_revision, save_name, build_id, sha256, size_bytes, codec, magic, manifest_ref, object_key, metadata_json, created_at)
                        VALUES (?, ?, ?, 'current', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
                        row.revision_id, row.owner_id, row.slot, row.parent_revision, row.save_name, row.build_id, row.sha256,
                        row.size_bytes, row.codec, row.magic, row.manifest_ref, row.object_key, row.metadata_json, row.created_at,
                    );
                    row.status = 'current';
                    return { status: 'synced', httpStatus: 201, slot, revision: formatRevision(row), pruned_revisions: [] };
                }
                if (normalizedParent === current.revision_id) {
                    db.prepare("UPDATE cloud_save_revisions SET status = 'backup', demoted_at = ? WHERE revision_id = ?").run(now(), current.revision_id);
                    db.prepare(`INSERT INTO cloud_save_revisions (revision_id, owner_id, slot, status, parent_revision, save_name, build_id, sha256, size_bytes, codec, magic, manifest_ref, object_key, metadata_json, created_at)
                        VALUES (?, ?, ?, 'current', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
                        row.revision_id, row.owner_id, row.slot, current.revision_id, row.save_name, row.build_id, row.sha256,
                        row.size_bytes, row.codec, row.magic, row.manifest_ref, row.object_key, row.metadata_json, row.created_at,
                    );
                    row.parent_revision = current.revision_id;
                    const backups = db.prepare("SELECT * FROM cloud_save_revisions WHERE owner_id = ? AND slot = ? AND status = 'backup' ORDER BY COALESCE(demoted_at, created_at) DESC, rowid DESC").all(ownerId, slot);
                    for (const old of backups.slice(Math.max(0, maxRevisionsPerSlot - 1))) {
                        db.prepare("UPDATE cloud_save_revisions SET status = 'deleted' WHERE revision_id = ?").run(old.revision_id);
                        toUnlink.push(old);
                    }
                    return {
                        status: 'synced', httpStatus: 200, slot, revision: formatRevision(row),
                        pruned_revisions: toUnlink.map((old) => old.revision_id),
                    };
                }
                const conflictCount = db.prepare("SELECT COUNT(*) AS count FROM cloud_save_revisions WHERE owner_id = ? AND slot = ? AND status = 'conflict'").get(ownerId, slot).count;
                if (conflictCount >= maxConflictsPerSlot) {
                    throw codedError('Too many unresolved conflicts in this slot. Resolve existing conflicts before uploading again.', 'CONFLICT_LIMIT_REACHED', 409);
                }
                db.prepare(`INSERT INTO cloud_save_revisions (revision_id, owner_id, slot, status, parent_revision, save_name, build_id, sha256, size_bytes, codec, magic, manifest_ref, object_key, metadata_json, created_at)
                    VALUES (?, ?, ?, 'conflict', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
                    row.revision_id, row.owner_id, row.slot, row.parent_revision, row.save_name, row.build_id, row.sha256,
                    row.size_bytes, row.codec, row.magic, row.manifest_ref, row.object_key, row.metadata_json, row.created_at,
                );
                row.status = 'conflict';
                return {
                    status: 'conflict', httpStatus: 409, code: 'CLOUD_SAVE_CONFLICT', slot,
                    current: formatRevision(current), conflict: formatRevision(row),
                    message: 'Cloud slot changed on another device. Both saves were preserved as a conflict copy.',
                };
            });
            unlinkRows(toUnlink);
            return result;
        } catch (error) {
            if (placedBlob) unlinkPath(blobPath);
            if (placedManifest) unlinkPath(manifestPath);
            unlinkPath(manifestTempPath);
            unlinkPath(sourcePath);
            throw error;
        }
    }

    function commitUpload(input = {}) {
        try {
            return commitUploadUnchecked(input);
        } catch (error) {
            if (typeof input?.tempPath === 'string') {
                try {
                    const relative = path.relative(safeRootDir, path.resolve(input.tempPath));
                    if (relative.startsWith(`.tmp${path.sep}`)) unlinkPath(safePath(relative));
                } catch {}
            }
            throw error;
        } finally {
            releaseTempPath(input?.tempPath);
        }
    }

    function listSlots(ownerId) {
        assertSafeOwnerId(ownerId);
        const rows = db.prepare("SELECT * FROM cloud_save_revisions WHERE owner_id = ? AND status != 'deleted' ORDER BY slot, created_at DESC, rowid DESC").all(ownerId);
        const slots = [];
        let totalBytesUsed = 0;
        let usedSlots = 0;
        for (let slot = 1; slot <= maxSlotsPerAccount; slot++) {
            const revisions = rows.filter((row) => row.slot === slot);
            const currentRow = revisions.find((row) => row.status === 'current') ?? null;
            const backups = revisions.filter((row) => row.status === 'backup').map(formatRevision);
            const conflicts = revisions.filter((row) => row.status === 'conflict').map(formatRevision);
            const slotBytes = revisions.reduce((sum, row) => sum + row.size_bytes, 0);
            totalBytesUsed += slotBytes;
            const state = conflicts.length > 0 ? 'conflict' : currentRow ? 'synced' : 'empty';
            if (state !== 'empty') usedSlots++;
            slots.push({
                slot,
                state,
                current: currentRow ? formatRevision(currentRow) : null,
                backups,
                conflicts,
                total_bytes: slotBytes,
            });
        }
        return {
            quota: {
                max_slots: maxSlotsPerAccount,
                used_slots: usedSlots,
                max_bytes_per_slot: maxBytesPerSlot,
                max_total_bytes: maxSlotsPerAccount * maxBytesPerSlot,
                max_revisions_per_slot: maxRevisionsPerSlot,
                max_conflicts_per_slot: maxConflictsPerSlot,
                max_retained_bytes_per_account: maxSlotsPerAccount * maxBytesPerSlot * (maxRevisionsPerSlot + maxConflictsPerSlot),
                total_bytes_used: totalBytesUsed,
            },
            slots,
        };
    }

    async function openRevisionForDownload({ ownerId, slot, revisionId } = {}) {
        assertSafeOwnerId(ownerId);
        validateSlot(slot, maxSlotsPerAccount);
        assertSafeRevisionId(revisionId);
        const row = db.prepare("SELECT * FROM cloud_save_revisions WHERE owner_id = ? AND slot = ? AND revision_id = ? AND status != 'deleted'").get(ownerId, slot, revisionId);
        if (!row) throw codedError('Cloud save revision was not found.', 'NOT_FOUND', 404);
        let filePath;
        try {
            filePath = safePath(row.object_key);
            const stat = fs.lstatSync(filePath);
            if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== row.size_bytes) throw new Error('Stored cloud save size is invalid.');
            const hash = createHash('sha256');
            for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
            const actualSha256 = hash.digest('hex');
            if (!safeEqualHex(actualSha256, row.sha256)) throw new Error('Stored cloud save digest is invalid.');
        } catch {
            throw codedError('Stored cloud save failed integrity verification.', 'CLOUD_SAVE_CORRUPT', 500);
        }
        return { revision: formatRevision(row), filePath };
    }

    function slotView(ownerId, slot) {
        return listSlots(ownerId).slots.find((item) => item.slot === slot);
    }

    function resolveConflict({ ownerId, slot, revisionId, action } = {}) {
        assertSafeOwnerId(ownerId);
        validateSlot(slot, maxSlotsPerAccount);
        assertSafeRevisionId(revisionId);
        if (!['keep_current', 'use_conflict'].includes(action)) throw codedError('Conflict action is invalid.', 'INVALID_ACTION', 400);
        let toUnlink = [];
        withTransaction(db, () => {
            const conflict = db.prepare("SELECT * FROM cloud_save_revisions WHERE owner_id = ? AND slot = ? AND revision_id = ? AND status = 'conflict'").get(ownerId, slot, revisionId);
            if (!conflict) throw codedError('Cloud save conflict was not found.', 'NOT_FOUND', 404);
            if (action === 'keep_current') {
                const current = db.prepare("SELECT revision_id FROM cloud_save_revisions WHERE owner_id = ? AND slot = ? AND status = 'current'").get(ownerId, slot) ?? null;
                if (!current) throw codedError('Cannot discard conflict copy when no current revision exists in this slot.', 'NO_CURRENT_REVISION', 409);
                db.prepare("UPDATE cloud_save_revisions SET status = 'deleted' WHERE revision_id = ?").run(revisionId);
                toUnlink = [conflict];
                return;
            }
            const current = db.prepare("SELECT * FROM cloud_save_revisions WHERE owner_id = ? AND slot = ? AND status = 'current'").get(ownerId, slot);
            if (current) db.prepare("UPDATE cloud_save_revisions SET status = 'backup', demoted_at = ? WHERE revision_id = ?").run(now(), current.revision_id);
            db.prepare("UPDATE cloud_save_revisions SET status = 'current' WHERE revision_id = ?").run(revisionId);
            const backups = db.prepare("SELECT * FROM cloud_save_revisions WHERE owner_id = ? AND slot = ? AND status = 'backup' ORDER BY COALESCE(demoted_at, created_at) DESC, rowid DESC").all(ownerId, slot);
            for (const old of backups.slice(Math.max(0, maxRevisionsPerSlot - 1))) {
                db.prepare("UPDATE cloud_save_revisions SET status = 'deleted' WHERE revision_id = ?").run(old.revision_id);
                toUnlink.push(old);
            }
        });
        unlinkRows(toUnlink);
        return slotView(ownerId, slot);
    }

    function deleteSlot({ ownerId, slot } = {}) {
        assertSafeOwnerId(ownerId);
        validateSlot(slot, maxSlotsPerAccount);
        let toUnlink = [];
        withTransaction(db, () => {
            toUnlink = db.prepare('SELECT * FROM cloud_save_revisions WHERE owner_id = ? AND slot = ? AND status != \'deleted\'').all(ownerId, slot);
            db.prepare("UPDATE cloud_save_revisions SET status = 'deleted' WHERE owner_id = ? AND slot = ? AND status != 'deleted'").run(ownerId, slot);
        });
        unlinkRows(toUnlink);
        return { ok: true, slot, deleted_count: toUnlink.length };
    }

    function deleteRevision({ ownerId, slot, revisionId } = {}) {
        assertSafeOwnerId(ownerId);
        validateSlot(slot, maxSlotsPerAccount);
        assertSafeRevisionId(revisionId);
        let deletedRow = null;
        withTransaction(db, () => {
            const row = db.prepare("SELECT * FROM cloud_save_revisions WHERE owner_id = ? AND slot = ? AND revision_id = ? AND status != 'deleted'").get(ownerId, slot, revisionId);
            if (!row) throw codedError('Cloud save revision was not found.', 'NOT_FOUND', 404);
            deletedRow = row;
            db.prepare("UPDATE cloud_save_revisions SET status = 'deleted' WHERE revision_id = ?").run(revisionId);
            if (row.status === 'current') {
                const backup = db.prepare("SELECT * FROM cloud_save_revisions WHERE owner_id = ? AND slot = ? AND status = 'backup' ORDER BY COALESCE(demoted_at, created_at) DESC, rowid DESC LIMIT 1").get(ownerId, slot);
                if (backup) db.prepare("UPDATE cloud_save_revisions SET status = 'current' WHERE revision_id = ?").run(backup.revision_id);
            }
        });
        unlinkRows([deletedRow]);
        return slotView(ownerId, slot);
    }

    function pruneOrphanObjects({ graceMs = orphanGraceMs } = {}) {
        gcRuns++;
        if (!Number.isInteger(graceMs) || graceMs < 0) throw codedError('grace_ms must be a non-negative integer.', 'INVALID_GRACE', 400);
        const cutoff = now() - graceMs;
        const active = new Set();
        for (const row of db.prepare("SELECT object_key, manifest_ref FROM cloud_save_revisions WHERE status != 'deleted'").all()) {
            active.add(normalizeRelative(row.object_key));
            active.add(normalizeRelative(row.manifest_ref));
        }
        const summary = { scanned: 0, deleted_blobs: 0, deleted_manifests: 0, deleted_tmp: 0, freed_bytes: 0 };
        const removeStaleFile = (filePath, relativePath, kind) => {
            let stat;
            try { stat = fs.lstatSync(filePath); } catch { return; }
            if (!stat.isFile() || stat.isSymbolicLink()) return;
            summary.scanned++;
            if (kind === 'tmp' && activeTempPaths.has(path.resolve(filePath))) return;
            if (stat.mtimeMs > cutoff || active.has(normalizeRelative(relativePath))) return;
            try {
                fs.unlinkSync(filePath);
                if (kind === 'blob') summary.deleted_blobs++;
                else if (kind === 'manifest') summary.deleted_manifests++;
                else summary.deleted_tmp++;
                summary.freed_bytes += stat.size;
            } catch {}
        };
        const tmpPath = safePath('.tmp');
        try {
            for (const entry of fs.readdirSync(tmpPath)) {
                try {
                    const relativePath = path.posix.join('.tmp', entry);
                    removeStaleFile(safePath(relativePath), relativePath, 'tmp');
                } catch {}
            }
        } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
        }
        let owners = [];
        try { owners = fs.readdirSync(safeRootDir, { withFileTypes: true }); } catch {}
        for (const ownerEntry of owners) {
            if (!ownerEntry.isDirectory() || ownerEntry.isSymbolicLink() || !/^[A-Za-z0-9_-]{3,48}$/.test(ownerEntry.name)) continue;
            for (const [directoryName, kind] of [['blobs', 'blob'], ['manifests', 'manifest']]) {
                const relativeDir = path.posix.join(ownerEntry.name, directoryName);
                let entries;
                try {
                    const absoluteDir = safePath(relativeDir);
                    const stat = fs.lstatSync(absoluteDir);
                    if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
                    entries = fs.readdirSync(absoluteDir);
                } catch { continue; }
                for (const entry of entries) {
                    const relativePath = path.posix.join(relativeDir, entry);
                    try { removeStaleFile(safePath(relativePath), relativePath, kind); } catch {}
                }
                try {
                    const absoluteDir = safePath(relativeDir);
                    if (fs.readdirSync(absoluteDir).length === 0) fs.rmdirSync(absoluteDir);
                } catch {}
            }
            try {
                const ownerPath = safePath(ownerEntry.name);
                if (fs.readdirSync(ownerPath).length === 0) fs.rmdirSync(ownerPath);
            } catch {}
        }
        try {
            if (fs.readdirSync(tmpPath).length === 0) fs.rmdirSync(tmpPath);
        } catch {}
        gcDeletedFiles += summary.deleted_blobs + summary.deleted_manifests + summary.deleted_tmp;
        gcFreedBytes += summary.freed_bytes;
        return summary;
    }

    function getMetricsSnapshot() {
        const used = db.prepare("SELECT COALESCE(SUM(size_bytes), 0) AS total FROM cloud_save_revisions WHERE status != 'deleted'").get().total;
        const counts = { current: 0, backup: 0, conflict: 0 };
        for (const row of db.prepare("SELECT status, COUNT(*) AS count FROM cloud_save_revisions WHERE status != 'deleted' GROUP BY status").all()) {
            if (Object.hasOwn(counts, row.status)) counts[row.status] = Number(row.count) || 0;
        }
        return { used_bytes: Number(used) || 0, global_cap_bytes: maxTotalGlobalBytes, revision_counts: counts, gc_runs: gcRuns, gc_deleted_files: gcDeletedFiles, gc_freed_bytes: gcFreedBytes };
    }

    return {
        getQuotaConfig: () => ({
            enabled: true,
            max_slots: maxSlotsPerAccount,
            max_bytes_per_slot: maxBytesPerSlot,
            max_total_bytes: maxSlotsPerAccount * maxBytesPerSlot,
            max_revisions_per_slot: maxRevisionsPerSlot,
            max_conflicts_per_slot: maxConflictsPerSlot,
            max_retained_bytes_per_account: maxSlotsPerAccount * maxBytesPerSlot * (maxRevisionsPerSlot + maxConflictsPerSlot),
        }),
        beginUploadGuard,
        streamUploadToTemp,
        commitUpload,
        listSlots,
        openRevisionForDownload,
        resolveConflict,
        deleteSlot,
        deleteRevision,
        pruneOrphanObjects,
        getMetricsSnapshot,
    };
}
