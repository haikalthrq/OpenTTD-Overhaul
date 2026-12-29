export const ROOM_MANIFEST_SCHEMA = 1;
export const VALID_NEWGRF_SOURCES = Object.freeze(['bananas', 'redistributable', 'private', 'local']);
export const MAX_NEWGRFS = 255;
export const MAX_NEWGRF_PARAMS = 128;

const UINT32_MAX = 0xffffffff;

function fail(fieldName, reason) {
    throw new TypeError(`${fieldName} ${reason}`);
}

export function normalizeHex(value, expectedLen, fieldName) {
    if (typeof value !== 'string' || value.length !== expectedLen || !/^[0-9a-f]+$/i.test(value)) {
        fail(fieldName, `must be exactly ${expectedLen} hexadecimal characters`);
    }
    const normalized = value.toLowerCase();
    if (fieldName === 'grfid' && (normalized === '00000000' || normalized === 'ffffffff')) {
        fail(fieldName, 'must not be reserved');
    }
    if (fieldName === 'engine_md5' && /^0+$/.test(normalized)) {
        fail(fieldName, 'must not be all zeroes');
    }
    return normalized;
}

export function grfIdHexToUniqueId(grfidHex) {
    const normalized = normalizeHex(grfidHex, 8, 'grfid');
    return Number.parseInt(normalized, 16) >>> 0;
}

export function uniqueIdToGrfIdHex(uniqueId) {
    if (!Number.isSafeInteger(uniqueId) || uniqueId < 0 || uniqueId > UINT32_MAX) {
        fail('uniqueId', 'must be an unsigned 32-bit integer');
    }
    return uniqueId.toString(16).padStart(8, '0');
}

function safeIdentifier(value, fieldName) {
    if (typeof value !== 'string' || value.trim() === '' || value.length > 128) {
        fail(fieldName, 'must be a non-empty string of at most 128 characters');
    }
    if (/[\u0000-\u001f\u007f]/.test(value) || /[\\/]/.test(value) || value === '.' || value === '..' || value.includes('..')) {
        fail(fieldName, 'contains control characters or path traversal');
    }
    return value;
}

function nonEmptyString(value, fieldName) {
    if (typeof value !== 'string' || value.trim() === '') fail(fieldName, 'must be a non-empty string');
    return value;
}

function uint32(value, fieldName) {
    if (!Number.isSafeInteger(value) || value < 0 || value > UINT32_MAX) {
        fail(fieldName, 'must be an unsigned 32-bit integer');
    }
    return value;
}

function safeNonNegativeInteger(value, fieldName) {
    if (!Number.isSafeInteger(value) || value < 0) fail(fieldName, 'must be a safe non-negative integer');
    return value;
}

function safeArchivePath(value) {
    if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('..') || value.includes('\\') || /%2e|%2f|%5c/i.test(value) || /[\u0000-\u001f\u007f]/.test(value) || value.includes('//')) {
        fail('archive_url', 'must be a safe same-origin absolute path');
    }
    try {
        const decoded = decodeURIComponent(value);
        if (/[\u0000-\u001f\u007f]/.test(decoded) || decoded.includes('\\') || decoded.includes('//') || decoded.split('/').includes('..')) {
            fail('archive_url', 'must be a safe same-origin absolute path');
        }
    } catch {
        fail('archive_url', 'must be a safe same-origin absolute path');
    }
    return value;
}

function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const child of Object.values(value)) deepFreeze(child);
    }
    return value;
}

export function validateRoomManifest(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('manifest', 'must be an object');
    if (input.schema !== ROOM_MANIFEST_SCHEMA) fail('schema', `must equal ${ROOM_MANIFEST_SCHEMA}`);

    const room_id = safeIdentifier(input.room_id, 'room_id');
    const build_id = safeIdentifier(input.build_id, 'build_id');
    const preset_revision = safeIdentifier(input.preset_revision, 'preset_revision');
    const world_generation = safeNonNegativeInteger(input.world_generation, 'world_generation');
    if (!Array.isArray(input.newgrfs)) fail('newgrfs', 'must be an array');
    if (input.newgrfs.length > MAX_NEWGRFS) fail('newgrfs', `must contain at most ${MAX_NEWGRFS} entries`);

    const seenGrfIds = new Set();
    const newgrfs = input.newgrfs.map((raw, index) => {
        const prefix = `newgrfs[${index}]`;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(prefix, 'must be an object');
        const grfid = normalizeHex(raw.grfid, 8, 'grfid');
        if (seenGrfIds.has(grfid)) fail('newgrfs', `contains duplicate grfid ${grfid}`);
        seenGrfIds.add(grfid);
        const engine_md5 = normalizeHex(raw.engine_md5, 32, 'engine_md5');
        if (!Array.isArray(raw.params) || raw.params.length > MAX_NEWGRF_PARAMS) {
            fail(`${prefix}.params`, `must be an array of at most ${MAX_NEWGRF_PARAMS} values`);
        }
        const params = raw.params.map((param, paramIndex) => uint32(param, `${prefix}.params[${paramIndex}]`));
        if (!VALID_NEWGRF_SOURCES.includes(raw.source)) fail(`${prefix}.source`, 'is not a valid NewGRF source');
        const download_bytes = safeNonNegativeInteger(raw.download_bytes, `${prefix}.download_bytes`);
        const license_ref = nonEmptyString(raw.license_ref, `${prefix}.license_ref`);
        const item = { grfid, engine_md5, params, source: raw.source, download_bytes, license_ref };

        if (Object.hasOwn(raw, 'name')) {
            if (typeof raw.name !== 'string') fail(`${prefix}.name`, 'must be a string');
            item.name = raw.name;
        }
        if (raw.sha256 !== undefined) item.sha256 = normalizeHex(raw.sha256, 64, 'sha256');
        if (Object.hasOwn(raw, 'archive_url')) {
            if (raw.source !== 'redistributable' || raw.sha256 === undefined) {
                fail(`${prefix}.archive_url`, 'requires redistributable source and sha256');
            }
            item.archive_url = safeArchivePath(raw.archive_url);
        }
        return item;
    });

    return deepFreeze({ schema: ROOM_MANIFEST_SCHEMA, room_id, build_id, world_generation, preset_revision, newgrfs });
}

function parseUint32List(value, fieldName) {
    const trimmed = value.trim();
    if (trimmed === '') return [];
    return trimmed.split(/[\s,]+/).map((part, index) => {
        if (!/^\d+$/.test(part)) fail(`${fieldName}[${index}]`, 'must be a decimal uint32');
        const parsed = Number(part);
        return uint32(parsed, `${fieldName}[${index}]`);
    });
}

export function parseNewGrfConfigSection(cfgText) {
    if (typeof cfgText !== 'string') fail('cfgText', 'must be a string');
    const lines = cfgText.split(/\r?\n/);
    let inNewGrf = false;
    let foundSection = false;
    const result = [];
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
        const section = line.match(/^\[([^\]]+)\]$/);
        if (section) {
            if (inNewGrf) break;
            if (!foundSection && section[1].trim().toLowerCase() === 'newgrf') {
                foundSection = true;
                inNewGrf = true;
            }
            continue;
        }
        if (!inNewGrf) continue;
        let content = line;
        if (content.startsWith('"')) {
            let closing = -1;
            for (let i = 1; i < content.length; i++) {
                if (content[i] === '\\') { i++; continue; }
                if (content[i] === '"') { closing = i; break; }
            }
            if (closing < 0 || !/^\s*=/.test(content.slice(closing + 1))) fail('newgrf line', 'must contain a quoted key followed by =');
            content = content.slice(1, closing).replace(/\\([\\"])/g, '$1') + content.slice(closing + 1);
        }
        const equals = content.indexOf('=');
        if (equals < 0) fail('newgrf line', 'must contain =');
        const left = content.slice(0, equals).trim();
        const right = content.slice(equals + 1).trim();
        const identity = left.split('|');
        if (identity.length !== 3) fail('newgrf identity', 'must contain grfid|md5|filename');
        const grfid = normalizeHex(identity[0].trim(), 8, 'grfid');
        const engine_md5 = normalizeHex(identity[1].trim(), 32, 'engine_md5');
        const filename = identity[2].trim();
        if (filename === '') fail('filename', 'must be non-empty');
        result.push({ grfid, engine_md5, filename, params: parseUint32List(right, 'params') });
    }
    return result;
}

export function generateRoomManifest({ roomId, buildId, worldGeneration, presetRevision, activeNewgrfs, metadataByKey = {} }) {
    if (!Array.isArray(activeNewgrfs)) fail('activeNewgrfs', 'must be an array');
    const lookup = (key) => metadataByKey instanceof Map ? metadataByKey.get(key) : metadataByKey?.[key];
    const newgrfs = activeNewgrfs.map((active) => {
        const grfid = normalizeHex(active.grfid, 8, 'grfid');
        const engine_md5 = normalizeHex(active.engine_md5, 32, 'engine_md5');
        const metadata = lookup(`${grfid}:${engine_md5}`) ?? lookup(grfid) ?? {};
        const entry = {
            grfid,
            engine_md5,
            params: active.params ?? [],
            source: metadata.source ?? 'private',
            download_bytes: metadata.download_bytes ?? 0,
            license_ref: metadata.license_ref ?? 'unknown-unverified',
        };
        const name = metadata.name ?? active.name;
        if (name !== undefined) entry.name = name;
        if (metadata.sha256 !== undefined) entry.sha256 = metadata.sha256;
        if (metadata.archive_url !== undefined) entry.archive_url = metadata.archive_url;
        return entry;
    });
    return validateRoomManifest({
        schema: ROOM_MANIFEST_SCHEMA,
        room_id: roomId,
        build_id: buildId,
        world_generation: worldGeneration,
        preset_revision: presetRevision,
        newgrfs,
    });
}

export function classifyManifestAgainstLocal(manifest, localGrfs) {
    const canonical = validateRoomManifest(manifest);
    if (!Array.isArray(localGrfs)) fail('localGrfs', 'must be an array');
    const items = canonical.newgrfs.map((entry) => {
        const localMatches = localGrfs
            .filter((local) => local && typeof local === 'object' && String(local.grfid ?? '').toLowerCase() === entry.grfid)
            .map((local) => ({ ...local }));
        const exact = localMatches.some((local) => local.invalid !== true && String(local.engine_md5 ?? '').toLowerCase() === entry.engine_md5);
        const hasDifferentLocalVersion = localMatches.some((local) => String(local.engine_md5 ?? '').toLowerCase() !== entry.engine_md5);
        const hasInvalidExact = localMatches.some((local) => local.invalid === true && String(local.engine_md5 ?? '').toLowerCase() === entry.engine_md5);
        let status;
        let canAutoDownload = false;
        if (exact) {
            status = 'installed';
        } else if (hasInvalidExact) {
            status = 'invalid_local';
        } else if (entry.source === 'private' || entry.source === 'local') {
            status = 'manual_only';
        } else if (hasDifferentLocalVersion) {
            status = 'different_version';
            canAutoDownload = true;
        } else {
            status = 'missing';
            canAutoDownload = true;
        }
        return { ...entry, status, canAutoDownload, hasDifferentLocalVersion, localMatches };
    });
    const summary = {
        total: items.length,
        installed: 0,
        different_version: 0,
        missing: 0,
        manual_only: 0,
        invalid_local: 0,
        auto_download_count: 0,
        auto_download_bytes: 0,
        can_auto_join: true,
    };
    for (const item of items) {
        summary[item.status] += 1;
        if (item.canAutoDownload) {
            summary.auto_download_count += 1;
            summary.auto_download_bytes += item.download_bytes;
        }
        if (item.status === 'manual_only' || item.status === 'invalid_local') summary.can_auto_join = false;
    }
    return { ok: true, summary, items };
}
