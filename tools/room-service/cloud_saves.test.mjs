import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRoomStore } from './store.mjs';
import { createRoomApiServer, sanitizeLogFields } from './api.mjs';
import { createCloudSaveService, resolveSafeChild } from './cloud_saves.mjs';

const ADMIN_SECRET = 'bootstrap-secret-123';

async function setup({ maxBytesPerSlot = 25 * 1024 * 1024, maxConflictsPerSlot = 2, maxTotalGlobalBytes = 2 * 1024 * 1024 * 1024, authRateLimitPerMin = 20, loginUsernameRateLimitPerMin = 10, trustProxy = false, storeOptions = {} } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openttd-cloud-save-'));
    const store = createRoomStore(storeOptions);
    const logs = [];
    const cloudSaves = createCloudSaveService({
        db: store.db,
        rootDir: path.join(root, 'private-cloud'),
        maxBytesPerSlot,
        maxConflictsPerSlot,
        maxTotalGlobalBytes,
    });
    const server = createRoomApiServer({
        store,
        cloudSaves,
        allowGuestSessions: true,
        allowServerAdminBootstrap: true,
        adminBootstrapSecret: ADMIN_SECRET,
        authRateLimitPerMin,
        loginUsernameRateLimitPerMin,
        trustProxy,
        log: (entry) => logs.push(entry),
    });
    await server.ready;
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    return {
        root,
        store,
        cloudSaves,
        server,
        logs,
        baseUrl,
        async close() {
            await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
            store.close();
            fs.rmSync(root, { recursive: true, force: true });
        },
    };
}

async function postJson(baseUrl, route, body = {}, headers = {}) {
    return fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
    });
}

async function register(baseUrl, username, password = 'very-secret-pass-1', displayName, admin = false) {
    const response = await postJson(baseUrl, '/api/auth/register', {
        username,
        password,
        password_confirm: password,
        ...(displayName === undefined ? {} : { display_name: displayName }),
        ...(admin ? { admin_secret: ADMIN_SECRET } : {}),
    });
    const body = await response.json();
    assert.equal(response.status, 201, JSON.stringify(body));
    return body;
}

async function upload(baseUrl, token, slot, body, options = {}) {
    const headers = {
        Authorization: `Bearer ${token}`,
        'x-save-name': encodeURIComponent(options.saveName ?? `slot-${slot}.sav`),
    };
    if (options.parent !== undefined) headers['x-parent-revision'] = options.parent;
    if (options.sha256 !== undefined) headers['x-save-sha256'] = options.sha256;
    if (options.metadata !== undefined) headers['x-save-meta'] = Buffer.from(JSON.stringify(options.metadata)).toString('base64url');
    return fetch(`${baseUrl}/api/cloud-saves/slots/${slot}`, { method: 'PUT', headers, body });
}

function payload(seed = 'save-data', magic = 'OTTS') {
    return Buffer.concat([Buffer.from(magic, 'ascii'), Buffer.from(seed)]);
}

function sha256(value) {
    return createHash('sha256').update(value).digest('hex');
}

function assertCloudSecurityHeaders(response) {
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
}

test('registered accounts log in on multiple devices, revoke one session, and preserve guest sessions', async (t) => {
    const ctx = await setup();
    t.after(() => ctx.close());
    const account = await register(ctx.baseUrl, 'RailUser_1', 'correct-horse-123', 'Rail User');
    assert.equal(account.user.username, 'RailUser_1');
    assert.equal(account.user.account_type, 'registered');
    const firstLoginResponse = await postJson(ctx.baseUrl, '/api/auth/login', { username: 'railuser_1', password: 'correct-horse-123', password_confirm: 'correct-horse-123' });
    const firstLogin = await firstLoginResponse.json();
    assert.equal(firstLoginResponse.status, 200);
    const secondLoginResponse = await postJson(ctx.baseUrl, '/api/auth/login', { username: 'RailUser_1', password: 'correct-horse-123' });
    const secondLogin = await secondLoginResponse.json();
    assert.equal(secondLoginResponse.status, 200);
    assert.equal(firstLogin.user.user_id, account.user.user_id);
    assert.equal(secondLogin.user.user_id, account.user.user_id);
    assert.notEqual(firstLogin.token, secondLogin.token);

    const duplicate = await postJson(ctx.baseUrl, '/api/auth/register', { username: 'railuser_1', password: 'correct-horse-123', password_confirm: 'correct-horse-123' });
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).code, 'USERNAME_TAKEN');
    const wrongPassword = await postJson(ctx.baseUrl, '/api/auth/login', { username: 'RailUser_1', password: 'wrong-password' });
    assert.equal(wrongPassword.status, 401);
    assert.equal((await wrongPassword.json()).code, 'INVALID_CREDENTIALS');

    const logout = await postJson(ctx.baseUrl, '/api/auth/logout', {}, { Authorization: `Bearer ${firstLogin.token}` });
    assert.equal(logout.status, 200);
    assert.deepEqual(await logout.json(), { ok: true });
    assert.equal(ctx.store.authenticateToken(firstLogin.token), null);
    assert.equal(ctx.store.authenticateToken(secondLogin.token).user_id, account.user.user_id);
    const revokedRequest = await fetch(`${ctx.baseUrl}/api/cloud-saves`, { headers: { Authorization: `Bearer ${firstLogin.token}` } });
    assert.equal(revokedRequest.status, 401);
    const activeRequest = await fetch(`${ctx.baseUrl}/api/cloud-saves`, { headers: { Authorization: `Bearer ${secondLogin.token}` } });
    assert.equal(activeRequest.status, 200);

    const guest = await postJson(ctx.baseUrl, '/api/auth/session', { display_name: 'Guest Player' });
    assert.equal(guest.status, 201);
    const guestBody = await guest.json();
    assert.equal(ctx.store.authenticateToken(guestBody.token).account_type, 'guest');
    assert.equal(guestBody.user.account_type, 'guest');
    assert.equal(guestBody.user.username, null);
    const guestHeaders = { Authorization: `Bearer ${guestBody.token}` };
    const guestList = await fetch(`${ctx.baseUrl}/api/cloud-saves`, { headers: guestHeaders });
    assert.equal(guestList.status, 403);
    assert.deepEqual(await guestList.json(), {
        code: 'REGISTERED_ACCOUNT_REQUIRED',
        error: 'Sign in with a registered account to use cloud saves.',
    });
    const guestUpload = await upload(ctx.baseUrl, guestBody.token, 1, payload('guest-save'));
    assert.equal(guestUpload.status, 403);
    assert.equal((await guestUpload.json()).code, 'REGISTERED_ACCOUNT_REQUIRED');
});

test('cloud upload validates slots, save magics, hashes, and removes oversize temporary files', async (t) => {
    const ctx = await setup({ maxBytesPerSlot: 1024 });
    t.after(() => ctx.close());
    const owner = await register(ctx.baseUrl, 'UploadUser');
    for (const slot of [1, 2, 3]) {
        const response = await upload(ctx.baseUrl, owner.token, slot, payload(`slot-${slot}`));
        assert.equal(response.status, 201);
        assertCloudSecurityHeaders(response);
    }
    const streamUploadToTemp = ctx.cloudSaves.streamUploadToTemp;
    let invalidSlotStreams = 0;
    ctx.cloudSaves.streamUploadToTemp = (...args) => {
        invalidSlotStreams++;
        return streamUploadToTemp(...args);
    };
    for (const slot of [0, 4]) {
        const response = await upload(ctx.baseUrl, owner.token, slot, payload('invalid-slot'));
        assert.equal(response.status, 400);
        assert.equal((await response.json()).code, 'INVALID_SLOT');
        assertCloudSecurityHeaders(response);
    }
    assert.equal(invalidSlotStreams, 0);
    for (const [magic, code] of [['NOPE', 'INVALID_SAVE_FORMAT'], ['OTTD', 'UNSUPPORTED_SAVE_CODEC']]) {
        const response = await upload(ctx.baseUrl, owner.token, 1, payload('bad-header', magic));
        assert.equal(response.status, 400);
        assert.equal((await response.json()).code, code);
    }
    const content = payload('hash-check');
    const mismatch = await upload(ctx.baseUrl, owner.token, 1, content, { sha256: '0'.repeat(64) });
    assert.equal(mismatch.status, 400);
    assert.equal((await mismatch.json()).code, 'SHA256_MISMATCH');

    const oversize = await upload(ctx.baseUrl, owner.token, 1, Buffer.concat([Buffer.from('OTTS'), Buffer.alloc(1021, 0x41)]));
    assert.equal(oversize.status, 413);
    assert.equal((await oversize.json()).code, 'PAYLOAD_TOO_LARGE');
    const tmpDir = path.join(ctx.root, 'private-cloud', '.tmp');
    assert.deepEqual(fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir) : [], []);
});

test('revision retention keeps current and previous backup and deletes pruned files', async (t) => {
    const ctx = await setup();
    t.after(() => ctx.close());
    const owner = await register(ctx.baseUrl, 'RevisionUser');
    const one = await (await upload(ctx.baseUrl, owner.token, 1, payload('revision-one'))).json();
    const two = await (await upload(ctx.baseUrl, owner.token, 1, payload('revision-two'), { parent: one.revision.revision_id })).json();
    const threeResponse = await upload(ctx.baseUrl, owner.token, 1, payload('revision-three'), { parent: two.revision.revision_id });
    const three = await threeResponse.json();
    assert.equal(threeResponse.status, 200);
    assert.deepEqual(three.pruned_revisions, [one.revision.revision_id]);
    const slot = (await (await fetch(`${ctx.baseUrl}/api/cloud-saves`, { headers: { Authorization: `Bearer ${owner.token}` } })).json()).slots[0];
    assert.equal(slot.current.revision_id, three.revision.revision_id);
    assert.equal(slot.backups.length, 1);
    assert.equal(slot.backups[0].revision_id, two.revision.revision_id);
    const pruned = ctx.store.db.prepare('SELECT status, object_key, manifest_ref FROM cloud_save_revisions WHERE revision_id = ?').get(one.revision.revision_id);
    assert.equal(pruned.status, 'deleted');
    assert.equal(fs.existsSync(path.join(ctx.root, 'private-cloud', pruned.object_key)), false);
    assert.equal(fs.existsSync(path.join(ctx.root, 'private-cloud', pruned.manifest_ref)), false);
});

test('multi-device uploads preserve conflict copies, handle empty-slot races, and enforce conflict caps', async (t) => {
    const ctx = await setup({ maxConflictsPerSlot: 2 });
    t.after(() => ctx.close());
    const firstDevice = await register(ctx.baseUrl, 'ConflictUser');
    const secondDeviceResponse = await postJson(ctx.baseUrl, '/api/auth/login', { username: 'ConflictUser', password: 'very-secret-pass-1' });
    const secondDevice = await secondDeviceResponse.json();
    const rev1 = await (await upload(ctx.baseUrl, firstDevice.token, 1, payload('base'))).json();
    const rev2 = await (await upload(ctx.baseUrl, firstDevice.token, 1, payload('device-a'), { parent: rev1.revision.revision_id })).json();
    const staleResponse = await upload(ctx.baseUrl, secondDevice.token, 1, payload('device-b'), { parent: rev1.revision.revision_id });
    const stale = await staleResponse.json();
    assert.equal(staleResponse.status, 409);
    assert.equal(stale.code, 'CLOUD_SAVE_CONFLICT');
    assert.equal(stale.current.revision_id, rev2.revision.revision_id);
    assert.equal(stale.conflict.status, 'conflict');

    const secondConflict = await (await upload(ctx.baseUrl, secondDevice.token, 1, payload('device-c'), { parent: rev1.revision.revision_id })).json();
    const conflictFile = ctx.store.db.prepare('SELECT object_key, manifest_ref FROM cloud_save_revisions WHERE revision_id = ?').get(stale.conflict.revision_id);
    const keepResponse = await postJson(ctx.baseUrl, `/api/cloud-saves/slots/1/conflicts/${stale.conflict.revision_id}/resolve`, { action: 'keep_current' }, { Authorization: `Bearer ${firstDevice.token}` });
    assert.equal(keepResponse.status, 200);
    assert.equal(fs.existsSync(path.join(ctx.root, 'private-cloud', conflictFile.object_key)), false);
    const useResponse = await postJson(ctx.baseUrl, `/api/cloud-saves/slots/1/conflicts/${secondConflict.conflict.revision_id}/resolve`, { action: 'use_conflict' }, { Authorization: `Bearer ${secondDevice.token}` });
    assert.equal(useResponse.status, 200);
    const resolved = await useResponse.json();
    assert.equal(resolved.current.revision_id, secondConflict.conflict.revision_id);
    assert.equal(resolved.current.status, 'current');
    assert.equal(resolved.backups.length, 1);
    assert.equal(resolved.backups[0].revision_id, rev2.revision.revision_id);
    assert.equal(ctx.store.db.prepare('SELECT status FROM cloud_save_revisions WHERE revision_id = ?').get(rev1.revision.revision_id).status, 'deleted');

    const emptyFirst = await (await upload(ctx.baseUrl, firstDevice.token, 2, payload('empty-race-a'), { parent: '' })).json();
    const emptySecondResponse = await upload(ctx.baseUrl, secondDevice.token, 2, payload('empty-race-b'), { parent: '' });
    const emptySecond = await emptySecondResponse.json();
    assert.equal(emptySecondResponse.status, 409);
    assert.equal(emptySecond.current.revision_id, emptyFirst.revision.revision_id);

    await upload(ctx.baseUrl, firstDevice.token, 3, payload('conflict-cap-current'));
    const staleParent = `csr_${'0'.repeat(24)}`;
    assert.equal((await upload(ctx.baseUrl, secondDevice.token, 3, payload('conflict-cap-one'), { parent: staleParent })).status, 409);
    assert.equal((await upload(ctx.baseUrl, secondDevice.token, 3, payload('conflict-cap-two'), { parent: staleParent })).status, 409);
    const beforeRejectedUpload = ctx.store.db.prepare("SELECT COUNT(*) AS count FROM cloud_save_revisions WHERE owner_id = ? AND slot = 3").get(firstDevice.user.user_id).count;
    const streamUploadToTemp = ctx.cloudSaves.streamUploadToTemp;
    let capStreams = 0;
    ctx.cloudSaves.streamUploadToTemp = (...args) => {
        capStreams++;
        return streamUploadToTemp(...args);
    };
    const capResponse = await upload(ctx.baseUrl, secondDevice.token, 3, payload('conflict-cap-three'), { parent: staleParent });
    assert.equal(capResponse.status, 409);
    assert.equal((await capResponse.json()).code, 'CONFLICT_LIMIT_REACHED');
    assert.equal(capStreams, 0);
    const afterRejectedUpload = ctx.store.db.prepare("SELECT COUNT(*) AS count FROM cloud_save_revisions WHERE owner_id = ? AND slot = 3").get(firstDevice.user.user_id).count;
    assert.equal(afterRejectedUpload, beforeRejectedUpload);
    assert.deepEqual(fs.existsSync(path.join(ctx.root, 'private-cloud', '.tmp')) ? fs.readdirSync(path.join(ctx.root, 'private-cloud', '.tmp')) : [], []);
});

test('cloud save operations stay isolated and empty slot deletion does not reveal other accounts', async (t) => {
    const ctx = await setup();
    t.after(() => ctx.close());
    const owner = await register(ctx.baseUrl, 'OwnerAlpha');
    const other = await register(ctx.baseUrl, 'OwnerBeta');
    const first = await (await upload(ctx.baseUrl, owner.token, 1, payload('isolation-current'))).json();
    const conflict = await (await upload(ctx.baseUrl, owner.token, 1, payload('isolation-conflict'), { parent: `csr_${'0'.repeat(24)}` })).json();

    const download = await fetch(`${ctx.baseUrl}/api/cloud-saves/slots/1/revisions/${first.revision.revision_id}/download`, { headers: { Authorization: `Bearer ${other.token}` } });
    assert.equal(download.status, 404);
    const resolve = await postJson(ctx.baseUrl, `/api/cloud-saves/slots/1/conflicts/${conflict.conflict.revision_id}/resolve`, { action: 'keep_current' }, { Authorization: `Bearer ${other.token}` });
    assert.equal(resolve.status, 404);
    const deleteSlot = await fetch(`${ctx.baseUrl}/api/cloud-saves/slots/1`, { method: 'DELETE', headers: { Authorization: `Bearer ${other.token}` } });
    assert.equal(deleteSlot.status, 200);
    assert.deepEqual(await deleteSlot.json(), { ok: true, slot: 1, deleted_count: 0 });
    const deleteRevision = await fetch(`${ctx.baseUrl}/api/cloud-saves/slots/1/revisions/${first.revision.revision_id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${other.token}` } });
    assert.equal(deleteRevision.status, 404);
    const listing = await (await fetch(`${ctx.baseUrl}/api/cloud-saves`, { headers: { Authorization: `Bearer ${other.token}` } })).json();
    assert.equal(listing.quota.used_slots, 0);
});

test('cloud responses use security headers, corrupt blobs fail closed, and logs redact secrets', async (t) => {
    const ctx = await setup();
    t.after(() => ctx.close());
    const password = 'logs-must-not-have-this-1';
    const owner = await register(ctx.baseUrl, 'SecurityUser', password);
    const content = payload('integrity-check');
    const uploadedResponse = await upload(ctx.baseUrl, owner.token, 1, content, {
        metadata: { newgrfs: ['grf-x'], 'x-save-meta': 'metadata-secret' },
    });
    assert.equal(uploadedResponse.status, 201);
    assertCloudSecurityHeaders(uploadedResponse);
    const uploaded = await uploadedResponse.json();
    const listingResponse = await fetch(`${ctx.baseUrl}/api/cloud-saves`, { headers: { Authorization: `Bearer ${owner.token}` } });
    assertCloudSecurityHeaders(listingResponse);
    assert.equal(listingResponse.status, 200);
    const downloaded = await fetch(`${ctx.baseUrl}/api/cloud-saves/slots/1/revisions/${uploaded.revision.revision_id}/download`, { headers: { Authorization: `Bearer ${owner.token}` } });
    assert.equal(downloaded.status, 200);
    assertCloudSecurityHeaders(downloaded);
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), content);
    assert.equal(downloaded.headers.get('x-save-revision'), uploaded.revision.revision_id);

    const row = ctx.store.db.prepare('SELECT object_key FROM cloud_save_revisions WHERE revision_id = ?').get(uploaded.revision.revision_id);
    fs.writeFileSync(path.join(ctx.root, 'private-cloud', row.object_key), payload('tampered-data'));
    const corruptResponse = await fetch(`${ctx.baseUrl}/api/cloud-saves/slots/1/revisions/${uploaded.revision.revision_id}/download`, { headers: { Authorization: `Bearer ${owner.token}` } });
    assert.equal(corruptResponse.status, 500);
    assert.equal((await corruptResponse.json()).code, 'CLOUD_SAVE_CORRUPT');
    assertCloudSecurityHeaders(corruptResponse);

    assert.deepEqual(sanitizeLogFields({ password_hash: 'hash-secret', password_salt: 'salt-secret', 'x-save-meta': 'header-secret' }), {
        password_hash: '[REDACTED]', password_salt: '[REDACTED]', 'x-save-meta': '[REDACTED]',
    });
    const logs = JSON.stringify(ctx.logs);
    assert.equal(logs.includes(password), false);
    assert.equal(logs.includes(owner.token), false);
});

test('admin orphan GC removes stale unreferenced objects and leaves active revisions downloadable', async (t) => {
    const ctx = await setup();
    t.after(() => ctx.close());
    const owner = await register(ctx.baseUrl, 'GcRegularUser');
    const admin = await register(ctx.baseUrl, 'GcAdminUser', 'administrator-password-1', undefined, true);
    const active = await (await upload(ctx.baseUrl, owner.token, 1, payload('active-save'))).json();
    const cloudRoot = path.join(ctx.root, 'private-cloud');
    const blobDir = path.join(cloudRoot, owner.user.user_id, 'blobs');
    const manifestDir = path.join(cloudRoot, owner.user.user_id, 'manifests');
    const orphanBlob = path.join(blobDir, 'orphan.sav');
    const orphanManifest = path.join(manifestDir, 'orphan.meta.json');
    const staleTemp = path.join(cloudRoot, '.tmp', 'up_stale.part');
    fs.writeFileSync(orphanBlob, Buffer.from('orphan-blob'));
    fs.writeFileSync(orphanManifest, Buffer.from('orphan-manifest'));
    fs.writeFileSync(staleTemp, Buffer.from('orphan-temp'));
    const stale = new Date(Date.now() - 10000);
    for (const filePath of [orphanBlob, orphanManifest, staleTemp]) fs.utimesSync(filePath, stale, stale);

    const denied = await postJson(ctx.baseUrl, '/api/admin/cloud-saves/gc', { grace_ms: 1000 }, { Authorization: `Bearer ${owner.token}` });
    assert.equal(denied.status, 403);
    assertCloudSecurityHeaders(denied);
    const gcResponse = await postJson(ctx.baseUrl, '/api/admin/cloud-saves/gc', { grace_ms: 1000 }, { Authorization: `Bearer ${admin.token}` });
    assert.equal(gcResponse.status, 200);
    assertCloudSecurityHeaders(gcResponse);
    const summary = await gcResponse.json();
    assert.equal(summary.deleted_blobs, 1);
    assert.equal(summary.deleted_manifests, 1);
    assert.equal(summary.deleted_tmp, 1);
    assert.ok(summary.freed_bytes >= Buffer.byteLength('orphan-bloborphan-manifestorphan-temp'));
    assert.equal(fs.existsSync(orphanBlob), false);
    assert.equal(fs.existsSync(orphanManifest), false);
    assert.equal(fs.existsSync(staleTemp), false);
    const activeDownload = await fetch(`${ctx.baseUrl}/api/cloud-saves/slots/1/revisions/${active.revision.revision_id}/download`, { headers: { Authorization: `Bearer ${owner.token}` } });
    assert.equal(activeDownload.status, 200);
    assertCloudSecurityHeaders(activeDownload);
});

test('demotion order keeps a recently promoted conflict when backup retention prunes older revisions', async (t) => {
    const ctx = await setup();
    t.after(() => ctx.close());
    const owner = await register(ctx.baseUrl, 'DemotionOrderUser');
    const first = await (await upload(ctx.baseUrl, owner.token, 1, payload('first-current'))).json();
    const conflictResponse = await upload(ctx.baseUrl, owner.token, 1, payload('early-conflict'), { parent: `csr_${'0'.repeat(24)}` });
    const conflict = await conflictResponse.json();
    assert.equal(conflictResponse.status, 409);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await (await upload(ctx.baseUrl, owner.token, 1, payload('later-current'), { parent: first.revision.revision_id })).json();
    assert.ok(conflict.conflict.created_at < second.revision.created_at);

    const resolved = await postJson(ctx.baseUrl, `/api/cloud-saves/slots/1/conflicts/${conflict.conflict.revision_id}/resolve`, { action: 'use_conflict' }, { Authorization: `Bearer ${owner.token}` });
    assert.equal(resolved.status, 200);
    const thirdResponse = await upload(ctx.baseUrl, owner.token, 1, payload('third-current'), { parent: conflict.conflict.revision_id });
    assert.equal(thirdResponse.status, 200);
    const third = await thirdResponse.json();
    const conflictRow = ctx.store.db.prepare('SELECT status, demoted_at FROM cloud_save_revisions WHERE revision_id = ?').get(conflict.conflict.revision_id);
    const secondRow = ctx.store.db.prepare('SELECT status FROM cloud_save_revisions WHERE revision_id = ?').get(second.revision.revision_id);
    assert.equal(third.revision.status, 'current');
    assert.equal(conflictRow.status, 'backup');
    assert.ok(Number.isInteger(conflictRow.demoted_at));
    assert.equal(secondRow.status, 'deleted');
});

test('keep_current refuses to discard the only remaining conflict copy', async (t) => {
    const ctx = await setup();
    t.after(() => ctx.close());
    const owner = await register(ctx.baseUrl, 'NoCurrentUser');
    const current = await (await upload(ctx.baseUrl, owner.token, 1, payload('only-current'))).json();
    const conflictResponse = await upload(ctx.baseUrl, owner.token, 1, payload('only-conflict'), { parent: `csr_${'0'.repeat(24)}` });
    const conflict = await conflictResponse.json();
    const deleted = await fetch(`${ctx.baseUrl}/api/cloud-saves/slots/1/revisions/${current.revision.revision_id}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${owner.token}` },
    });
    assert.equal(deleted.status, 200);

    const keep = await postJson(ctx.baseUrl, `/api/cloud-saves/slots/1/conflicts/${conflict.conflict.revision_id}/resolve`, { action: 'keep_current' }, { Authorization: `Bearer ${owner.token}` });
    assert.equal(keep.status, 409);
    assert.equal((await keep.json()).code, 'NO_CURRENT_REVISION');
    assert.equal(ctx.store.db.prepare('SELECT status FROM cloud_save_revisions WHERE revision_id = ?').get(conflict.conflict.revision_id).status, 'conflict');
    const file = ctx.store.db.prepare('SELECT object_key FROM cloud_save_revisions WHERE revision_id = ?').get(conflict.conflict.revision_id);
    assert.equal(fs.existsSync(path.join(ctx.root, 'private-cloud', file.object_key)), true);
});

test('global cloud storage cap rejects an upload that would exceed retained storage', async (t) => {
    const ctx = await setup({ maxTotalGlobalBytes: 8 });
    t.after(() => ctx.close());
    const owner = await register(ctx.baseUrl, 'GlobalQuotaUser');
    const response = await upload(ctx.baseUrl, owner.token, 1, payload('larger-than-global-cap'));
    assert.equal(response.status, 507);
    assert.equal((await response.json()).code, 'CLOUD_STORAGE_FULL');
    assert.equal(ctx.store.db.prepare("SELECT COUNT(*) AS count FROM cloud_save_revisions WHERE status != 'deleted'").get().count, 0);
    assert.deepEqual(fs.existsSync(path.join(ctx.root, 'private-cloud', '.tmp')) ? fs.readdirSync(path.join(ctx.root, 'private-cloud', '.tmp')) : [], []);
});

test('per-account upload concurrency guard releases its slots deterministically', async (t) => {
    const ctx = await setup();
    t.after(() => ctx.close());
    const owner = await ctx.store.registerAccount({ username: 'ConcurrentUploadUser', password: 'very-secret-pass-1' });
    const first = ctx.cloudSaves.beginUploadGuard({ ownerId: owner.user.user_id, slot: 1 });
    const second = ctx.cloudSaves.beginUploadGuard({ ownerId: owner.user.user_id, slot: 2 });
    assert.throws(() => ctx.cloudSaves.beginUploadGuard({ ownerId: owner.user.user_id, slot: 3 }), (error) => error.code === 'TOO_MANY_CONCURRENT_UPLOADS' && error.statusCode === 429);
    first.release();
    const third = ctx.cloudSaves.beginUploadGuard({ ownerId: owner.user.user_id, slot: 3 });
    second.release();
    third.release();
});

test('cloud blob, manifest, and parent directories are fsynced before upload metadata is committed', async (t) => {
    const ctx = await setup();
    t.after(() => ctx.close());
    const owner = await ctx.store.registerAccount({ username: 'DurableWriteUser', password: 'very-secret-pass-1' });
    async function* requestBody() { yield payload('durable-save'); }
    const uploaded = await ctx.cloudSaves.streamUploadToTemp(requestBody());
    const originalFsync = fs.fsyncSync;
    let fsyncCount = 0;
    fs.fsyncSync = (fd) => { fsyncCount++; return originalFsync(fd); };
    try {
        ctx.cloudSaves.commitUpload({
            ownerId: owner.user.user_id,
            slot: 1,
            saveName: 'durable.sav',
            buildId: 'phase-h',
            ...uploaded,
        });
    } finally {
        fs.fsyncSync = originalFsync;
    }
    assert.equal(fsyncCount, 4);
});

test('unexpected cloud filesystem errors map to HTTP 500', async (t) => {
    const ctx = await setup();
    t.after(() => ctx.close());
    const owner = await register(ctx.baseUrl, 'InternalErrorUser');
    ctx.cloudSaves.listSlots = () => { throw Object.assign(new Error('cloud storage failed'), { code: 'EIO' }); };
    const response = await fetch(`${ctx.baseUrl}/api/cloud-saves`, { headers: { Authorization: `Bearer ${owner.token}` } });
    assert.equal(response.status, 500);
    assert.equal((await response.json()).code, 'EIO');
});

test('orphan GC skips an actively written temporary upload even with zero grace', async (t) => {
    const ctx = await setup();
    t.after(() => ctx.close());
    const owner = await ctx.store.registerAccount({ username: 'ActiveTempUser', password: 'very-secret-pass-1' });
    let resumeUpload;
    const paused = new Promise((resolve) => { resumeUpload = resolve; });
    async function* requestBody() {
        yield payload('first-piece');
        await paused;
        yield Buffer.from('-second-piece');
    }
    const pendingUpload = ctx.cloudSaves.streamUploadToTemp(requestBody());
    let tempPath = null;
    for (let attempt = 0; attempt < 50 && !tempPath; attempt++) {
        const entries = fs.existsSync(path.join(ctx.root, 'private-cloud', '.tmp'))
            ? fs.readdirSync(path.join(ctx.root, 'private-cloud', '.tmp'))
            : [];
        if (entries.length) tempPath = path.join(ctx.root, 'private-cloud', '.tmp', entries[0]);
        else await new Promise((resolve) => setTimeout(resolve, 1));
    }
    assert.ok(tempPath, 'upload temp file should exist while the stream is paused');
    const old = new Date(Date.now() - 10000);
    fs.utimesSync(tempPath, old, old);
    ctx.cloudSaves.pruneOrphanObjects({ graceMs: 0 });
    assert.equal(fs.existsSync(tempPath), true);

    resumeUpload();
    const uploaded = await pendingUpload;
    const result = ctx.cloudSaves.commitUpload({
        ownerId: owner.user.user_id,
        slot: 1,
        saveName: 'active.sav',
        buildId: 'phase-h',
        ...uploaded,
    });
    assert.equal(result.status, 'synced');
    assert.equal(fs.existsSync(tempPath), false);
});

test('login throttles normalize usernames across IPs and auth actions have separate buckets', async (t) => {
    const ctx = await setup({ authRateLimitPerMin: 1, trustProxy: true });
    t.after(() => ctx.close());
    const firstSession = await postJson(ctx.baseUrl, '/api/auth/session', { display_name: 'Rate User' });
    assert.equal(firstSession.status, 201);
    const secondSession = await postJson(ctx.baseUrl, '/api/auth/session', { display_name: 'Rate User Two' });
    assert.equal(secondSession.status, 429);

    const registered = await register(ctx.baseUrl, 'BucketUser');
    const validLogin = await postJson(ctx.baseUrl, '/api/auth/login', { username: 'BucketUser', password: 'very-secret-pass-1' });
    assert.equal(validLogin.status, 200);
    assert.equal(registered.user.account_type, 'registered');

    await ctx.store.registerAccount({ username: 'ThrottleUser', password: 'very-secret-pass-1' });
    for (let attempt = 0; attempt < 10; attempt++) {
        const response = await postJson(ctx.baseUrl, '/api/auth/login', {
            username: attempt % 2 === 0 ? 'ThrottleUser' : 'throttleuser',
            password: 'incorrect-password',
        }, { 'X-Forwarded-For': `198.51.100.${attempt + 1}` });
        assert.equal(response.status, 401);
    }
    const limited = await postJson(ctx.baseUrl, '/api/auth/login', {
        username: 'THROTTLEUSER', password: 'incorrect-password',
    }, { 'X-Forwarded-For': '198.51.100.99' });
    assert.equal(limited.status, 429);
    assert.equal((await limited.json()).code, 'RATE_LIMITED');
    assert.equal(limited.headers.get('retry-after'), '60');
});

test('trusted proxy rate limits use the rightmost forwarded address', async (t) => {
    const ctx = await setup({ authRateLimitPerMin: 1, trustProxy: true });
    t.after(() => ctx.close());
    const first = await postJson(ctx.baseUrl, '/api/auth/session', { display_name: 'Proxy Rate One' }, { 'X-Forwarded-For': '1.1.1.1, 203.0.113.9' });
    const second = await postJson(ctx.baseUrl, '/api/auth/session', { display_name: 'Proxy Rate Two' }, { 'X-Forwarded-For': '2.2.2.2, 203.0.113.9' });
    assert.equal(first.status, 201);
    assert.equal(second.status, 429);
});

test('symlinks above cloud root are allowed while symlinks inside cloud root are rejected', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openttd-cloud-symlink-'));
    const store = createRoomStore();
    t.after(() => {
        store.close();
        fs.rmSync(root, { recursive: true, force: true });
    });
    const actualParent = path.join(root, 'actual-parent');
    const linkedParent = path.join(root, 'linked-parent');
    fs.mkdirSync(actualParent);
    fs.symlinkSync(actualParent, linkedParent, 'dir');
    const cloudRoot = path.join(linkedParent, 'cloud-saves');
    assert.doesNotThrow(() => createCloudSaveService({ db: store.db, rootDir: cloudRoot }));

    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(cloudRoot, 'inside-link'), 'dir');
    assert.throws(() => resolveSafeChild(cloudRoot, 'inside-link/file'), (error) => error.code === 'CLOUD_STORAGE_UNSAFE');
});

test('existing cloud revision databases gain the demoted_at column additively', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openttd-cloud-migration-'));
    const store = createRoomStore();
    t.after(() => {
        store.close();
        fs.rmSync(root, { recursive: true, force: true });
    });
    store.db.exec(`CREATE TABLE cloud_save_revisions (
        revision_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, slot INTEGER NOT NULL, status TEXT NOT NULL,
        parent_revision TEXT, save_name TEXT NOT NULL, build_id TEXT NOT NULL, sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL, codec TEXT NOT NULL, magic TEXT NOT NULL, manifest_ref TEXT NOT NULL,
        object_key TEXT NOT NULL, metadata_json TEXT NOT NULL, created_at INTEGER NOT NULL
    )`);
    createCloudSaveService({ db: store.db, rootDir: path.join(root, 'private-cloud') });
    const columns = store.db.prepare('PRAGMA table_info(cloud_save_revisions)').all().map((column) => column.name);
    assert.ok(columns.includes('demoted_at'));
});
