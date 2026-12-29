import assert from 'node:assert/strict';
import test from 'node:test';
import {
    MAX_NEWGRFS,
    MAX_NEWGRF_PARAMS,
    ROOM_MANIFEST_SCHEMA,
    classifyManifestAgainstLocal,
    generateRoomManifest,
    grfIdHexToUniqueId,
    normalizeHex,
    parseNewGrfConfigSection,
    uniqueIdToGrfIdHex,
    validateRoomManifest,
} from './manifest.mjs';

const MD5_A = '0123456789abcdef0123456789abcdef';
const MD5_B = 'fedcba9876543210fedcba9876543210';

function entry(overrides = {}) {
    return {
        grfid: 'a1b2c3d4',
        engine_md5: MD5_A,
        params: [],
        source: 'bananas',
        download_bytes: 0,
        license_ref: 'bananas:fixture',
        ...overrides,
    };
}

function manifest(newgrfs = []) {
    return {
        schema: ROOM_MANIFEST_SCHEMA,
        room_id: 'room-1',
        build_id: 'build-abc',
        world_generation: 7,
        preset_revision: 'preset-r1',
        newgrfs,
    };
}

test('P0 manifest with no NewGRFs validates and classifies as joinable', () => {
    const checked = validateRoomManifest(manifest());
    assert.equal(checked.newgrfs.length, 0);
    assert.equal(Object.isFrozen(checked), true);
    assert.deepEqual(classifyManifestAgainstLocal(checked, []).summary, {
        total: 0, installed: 0, different_version: 0, missing: 0, manual_only: 0, invalid_local: 0,
        auto_download_count: 0, auto_download_bytes: 0, can_auto_join: true,
    });
});

test('P1 exact redistributable entry is missing locally and contributes byte estimate', () => {
    const result = classifyManifestAgainstLocal(manifest([entry({ download_bytes: 1234 })]), []);
    assert.equal(result.summary.missing, 1);
    assert.equal(result.summary.auto_download_count, 1);
    assert.equal(result.summary.auto_download_bytes, 1234);
    assert.equal(result.summary.can_auto_join, true);
    assert.equal(result.items[0].canAutoDownload, true);
});

test('P2 preserves manifest order, parameters and dependency-like entries', () => {
    const first = entry({ params: [0, 9], download_bytes: 100 });
    const second = entry({ grfid: '01020304', engine_md5: MD5_B, source: 'redistributable', params: [7], download_bytes: 200, sha256: 'a'.repeat(64), archive_url: '/archives/second.tar' });
    const checked = validateRoomManifest(manifest([first, second]));
    assert.deepEqual(checked.newgrfs.map((item) => item.grfid), ['a1b2c3d4', '01020304']);
    assert.deepEqual(checked.newgrfs[0].params, [0, 9]);
    assert.equal(classifyManifestAgainstLocal(checked, [{ grfid: first.grfid, engine_md5: first.engine_md5 }]).summary.installed, 1);
});

test('P3 private and local entries require manual handling and block automatic join', () => {
    const entries = [entry({ source: 'private' }), entry({ grfid: '01020304', source: 'local' })];
    const result = classifyManifestAgainstLocal(manifest(entries), []);
    assert.equal(result.summary.manual_only, 2);
    assert.equal(result.summary.auto_download_count, 0);
    assert.equal(result.summary.can_auto_join, false);
    assert.equal(result.items.every((item) => item.canAutoDownload === false), true);
});

test('GRFID byte-order conversion round-trips unsigned values', () => {
    for (const hex of ['00000001', '01020304', '89abcdef', 'fffffeff']) {
        assert.equal(uniqueIdToGrfIdHex(grfIdHexToUniqueId(hex)), hex);
    }
    assert.equal(grfIdHexToUniqueId('01020304'), 0x01020304);
    assert.equal(uniqueIdToGrfIdHex(0xffffffff), 'ffffffff');
    assert.throws(() => uniqueIdToGrfIdHex(-1), /unsigned 32-bit/);
});

test('normalizeHex is strict and rejects reserved identifiers and empty engine digests', () => {
    assert.equal(normalizeHex('A1B2C3D4', 8, 'grfid'), 'a1b2c3d4');
    for (const bad of ['1234567', '123456789', '12xz5678', '00000000', 'ffffffff', 12345678]) {
        assert.throws(() => normalizeHex(bad, 8, 'grfid'));
    }
    assert.throws(() => normalizeHex('0'.repeat(32), 32, 'engine_md5'));
});

test('manifest rejects unsafe identifiers, counts, params, hashes and byte sizes', () => {
    for (const key of ['room_id', 'build_id', 'preset_revision']) {
        for (const value of ['', 'x'.repeat(129), '../room', 'safe\u0001id', 'a/b']) {
            assert.throws(() => validateRoomManifest({ ...manifest(), [key]: value }), new RegExp(key));
        }
    }
    assert.throws(() => validateRoomManifest({ ...manifest(), world_generation: -1 }), /world_generation/);
    assert.throws(() => validateRoomManifest({ ...manifest(), world_generation: Number.MAX_SAFE_INTEGER + 1 }), /world_generation/);
    assert.throws(() => validateRoomManifest(manifest([entry({ params: [0x100000000] })])), /unsigned 32-bit integer/);
    assert.throws(() => validateRoomManifest(manifest([entry({ params: Array(MAX_NEWGRF_PARAMS + 1).fill(0) })])), /params/);
    assert.throws(() => validateRoomManifest(manifest([entry({ download_bytes: 1.5 })])), /download_bytes/);
    assert.throws(() => validateRoomManifest(manifest([entry({ sha256: 'a'.repeat(63) })])), /sha256/);
    assert.throws(() => validateRoomManifest(manifest(Array.from({ length: MAX_NEWGRFS + 1 }, (_, i) => entry({ grfid: i.toString(16).padStart(8, '0') || '01020304' })))), /at most/);
});

test('manifest rejects duplicate GRFIDs and unsupported source values', () => {
    assert.throws(() => validateRoomManifest(manifest([entry(), entry({ engine_md5: MD5_B })])), /duplicate grfid/);
    assert.throws(() => validateRoomManifest(manifest([entry({ source: 'http' })])), /source/);
});

test('archive URL requires redistributable source, SHA-256 and safe same-origin path', () => {
    const good = entry({ source: 'redistributable', sha256: 'b'.repeat(64), archive_url: '/packages/mod.tar' });
    assert.equal(validateRoomManifest(manifest([good])).newgrfs[0].archive_url, '/packages/mod.tar');
    for (const archive_url of ['https://evil.test/mod.tar', 'http://evil.test/mod.tar', '//evil.test/mod.tar', '/x/../mod.tar', '/x//mod.tar', '/%2e%2e/mod.tar', '/file%00.tar', '/file%0a.tar', '/%2f%2fevil']) {
        assert.throws(() => validateRoomManifest(manifest([entry({ ...good, archive_url })])), /archive_url/);
    }
    assert.throws(() => validateRoomManifest(manifest([entry({ archive_url: '/mod.tar', sha256: 'b'.repeat(64) })])), /redistributable/);
    assert.throws(() => validateRoomManifest(manifest([entry({ ...good, sha256: undefined })])), /requires/);
});

test('canonical manifest and nested arrays are frozen copies', () => {
    const original = manifest([entry({ params: [3] })]);
    const checked = validateRoomManifest(original);
    assert.notEqual(checked, original);
    assert.equal(Object.isFrozen(checked.newgrfs), true);
    assert.equal(Object.isFrozen(checked.newgrfs[0].params), true);
    assert.throws(() => checked.newgrfs[0].params.push(4), TypeError);
});

test('parseNewGrfConfigSection reads only the first section and preserves order', () => {
    const cfg = [
        '[misc]', 'x = y', '[newgrf]', '; comment', '# comment',
        ` ${'A1B2C3D4'}|${MD5_A}|one.grf = 0, 1 4294967295`,
        `${'01020304'}|${MD5_B}|two.tar = 7`,
        '[network]', `${'11111111'}|${MD5_A}|ignored.grf = 3`,
        '[newgrf]', `${'22222222'}|${MD5_B}|also-ignored.grf = 4`,
    ].join('\n');
    assert.deepEqual(parseNewGrfConfigSection(cfg), [
        { grfid: 'a1b2c3d4', engine_md5: MD5_A, filename: 'one.grf', params: [0, 1, 4294967295] },
        { grfid: '01020304', engine_md5: MD5_B, filename: 'two.tar', params: [7] },
    ]);
    assert.deepEqual(parseNewGrfConfigSection('[other]\nx=y'), []);
});

test('parseNewGrfConfigSection rejects malformed identities and parameter values', () => {
    assert.throws(() => parseNewGrfConfigSection(`[newgrf]\nnot-a-grf = 1`));
    assert.throws(() => parseNewGrfConfigSection(`[newgrf]\na1b2c3d4|${MD5_A}|a.grf = -1`));
    assert.throws(() => parseNewGrfConfigSection(`[newgrf]\na1b2c3d4|${MD5_A}|a.grf = 4294967296`));
});

test('parseNewGrfConfigSection accepts quoted keys', () => {
    assert.deepEqual(parseNewGrfConfigSection(`[newgrf]\n"A1B2C3D4|${MD5_A}|my pack/one.grf" = 1 2`), [
        { grfid: 'a1b2c3d4', engine_md5: MD5_A, filename: 'my pack/one.grf', params: [1, 2] },
    ]);
});

test('generateRoomManifest uses exact metadata first and marks unknown content private', () => {
    const activeNewgrfs = [
        { grfid: 'A1B2C3D4', engine_md5: MD5_A, params: [4], name: 'Known' },
        { grfid: '01020304', engine_md5: MD5_B, params: [] },
    ];
    const generated = generateRoomManifest({
        roomId: 'room', buildId: 'build', worldGeneration: 4, presetRevision: 'rev', activeNewgrfs,
        metadataByKey: {
            [`a1b2c3d4:${MD5_A}`]: { source: 'redistributable', download_bytes: 512, license_ref: 'license-1', sha256: 'c'.repeat(64), archive_url: '/safe/a.tar' },
        },
    });
    assert.equal(generated.newgrfs[0].source, 'redistributable');
    assert.equal(generated.newgrfs[0].download_bytes, 512);
    assert.equal(generated.newgrfs[1].source, 'private');
    assert.equal(generated.newgrfs[1].license_ref, 'unknown-unverified');
});

test('classifier identifies exact installed, different version, missing and manual-only entries', () => {
    const entries = [
        entry(),
        entry({ grfid: '01020304', source: 'bananas', download_bytes: 100 }),
        entry({ grfid: '11121314', source: 'redistributable', download_bytes: 250 }),
        entry({ grfid: '21222324', source: 'private', download_bytes: 300 }),
    ];
    const locals = [
        { grfid: entries[0].grfid, engine_md5: MD5_A },
        { grfid: entries[1].grfid, engine_md5: MD5_B },
        { grfid: entries[0].grfid, engine_md5: MD5_B, invalid: true },
    ];
    const result = classifyManifestAgainstLocal(manifest(entries), locals);
    assert.deepEqual(result.items.map((item) => item.status), ['installed', 'different_version', 'missing', 'manual_only']);
    assert.equal(result.items[1].hasDifferentLocalVersion, true);
    assert.equal(result.items[1].localMatches.length, 1);
    assert.equal(result.items[3].canAutoDownload, false);
    assert.deepEqual(result.summary, {
        total: 4, installed: 1, different_version: 1, missing: 1, manual_only: 1, invalid_local: 0,
        auto_download_count: 2, auto_download_bytes: 350, can_auto_join: false,
    });
});

test('invalid local exact entries do not count as installed', () => {
    const checked = classifyManifestAgainstLocal(manifest([entry()]), [{ grfid: 'a1b2c3d4', engine_md5: MD5_A, invalid: true }]);
    assert.equal(checked.items[0].status, 'invalid_local');
    assert.equal(checked.summary.invalid_local, 1);
    assert.equal(checked.summary.can_auto_join, false);
});
