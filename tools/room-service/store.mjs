import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { getPresetById, validateRoomCreateOptions } from './presets.mjs';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const randomHex = (bytes = 8) => randomBytes(bytes).toString('hex');
const opaque = (prefix) => `${prefix}_${randomHex(24)}`;
const scryptAsync = promisify(scrypt);

function codedError(message, code, statusCode) {
    const error = new Error(message);
    error.code = code;
    error.statusCode = statusCode;
    return error;
}

function safeEqualHex(left, right) {
    if (typeof left !== 'string' || typeof right !== 'string' || !/^[a-f\d]{64}$/i.test(left) || !/^[a-f\d]{64}$/i.test(right)) return false;
    return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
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

const USER_COLUMNS = 'user_id, display_name, is_server_admin, created_at, expires_at';

export function sanitizePublicError(rawError) {
    if (rawError === null || rawError === undefined || rawError === '') return null;
    const value = String(rawError);
    const hasFilesystemPath = /(?:^|[\s("'])(?:\/[A-Za-z0-9._-]+){2,}|[A-Za-z]:\\/.test(value);
    const hasStackTrace = /(?:^|\n)\s*at\s+[^\n]+|(?:^|\n)\s*[A-Za-z]*Error:\s*/.test(value);
    if (hasFilesystemPath || hasStackTrace) return 'Internal server error. Please contact the server administrator.';
    return value.slice(0, 160);
}

export function createRoomStore(options = {}) {
    const {
        dbPath = ':memory:',
        now = () => Date.now(),
        maxRoomsPerOwner = 5,
        maxTotalRooms = 16,
        ticketTtlMs = 60000,
        sessionTtlMs = 30 * 24 * 60 * 60 * 1000,
        defaultBuildId = 'phase-e-dev',
    } = options;
    const db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(`
        CREATE TABLE IF NOT EXISTS users (
            user_id TEXT PRIMARY KEY,
            display_name TEXT NOT NULL,
            is_server_admin INTEGER NOT NULL DEFAULT 0,
            token_hash TEXT NOT NULL UNIQUE,
            created_at INTEGER NOT NULL,
            expires_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS rooms (
            room_id TEXT PRIMARY KEY,
            world_id TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            visibility TEXT NOT NULL CHECK(visibility IN ('public','private')),
            owner_id TEXT NOT NULL REFERENCES users(user_id),
            preset_id TEXT NOT NULL,
            preset_revision TEXT NOT NULL,
            build_id TEXT NOT NULL,
            world_generation INTEGER NOT NULL DEFAULT 1,
            map_width INTEGER NOT NULL,
            map_height INTEGER NOT NULL,
            landscape TEXT NOT NULL,
            starting_year INTEGER NOT NULL,
            max_players INTEGER NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('creating','starting','ready','saving','sleeping','error','stopped')),
            invite_token_hash TEXT,
            invite_version INTEGER NOT NULL DEFAULT 0,
            server_host TEXT,
            server_port INTEGER,
            clients_on INTEGER NOT NULL DEFAULT 0,
            companies_on INTEGER NOT NULL DEFAULT 0,
            spectators_on INTEGER NOT NULL DEFAULT 0,
            last_active_at INTEGER NOT NULL,
            last_snapshot_id TEXT,
            has_been_ready INTEGER NOT NULL DEFAULT 0,
            source_snapshot_id TEXT,
            last_error TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            deleted_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS idempotency_keys (
            owner_id TEXT NOT NULL REFERENCES users(user_id),
            idempotency_key TEXT NOT NULL,
            request_hash TEXT NOT NULL,
            room_id TEXT NOT NULL REFERENCES rooms(room_id),
            status_code INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (owner_id, idempotency_key)
        );
        CREATE TABLE IF NOT EXISTS room_memberships (
            room_id TEXT NOT NULL REFERENCES rooms(room_id) ON DELETE CASCADE,
            user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
            room_role TEXT NOT NULL CHECK(room_role IN ('owner','player','spectator')),
            company_id INTEGER,
            granted_invite_version INTEGER,
            joined_at INTEGER NOT NULL,
            PRIMARY KEY (room_id, user_id)
        );
        CREATE TABLE IF NOT EXISTS session_tickets (
            ticket_id TEXT PRIMARY KEY,
            ticket_hash TEXT NOT NULL UNIQUE,
            room_id TEXT NOT NULL REFERENCES rooms(room_id) ON DELETE CASCADE,
            user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
            purpose TEXT NOT NULL CHECK(purpose IN ('query','join')),
            effective_role TEXT NOT NULL CHECK(effective_role IN ('room_owner','server_admin','player','spectator')),
            world_generation INTEGER NOT NULL,
            build_id TEXT NOT NULL,
            expires_at INTEGER NOT NULL,
            consumed_at INTEGER,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS snapshots (
            snapshot_id TEXT PRIMARY KEY,
            room_id TEXT NOT NULL REFERENCES rooms(room_id) ON DELETE CASCADE,
            world_id TEXT NOT NULL,
            world_generation INTEGER NOT NULL,
            filename TEXT NOT NULL,
            rel_path TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            trigger TEXT NOT NULL CHECK(trigger IN ('autosave','pre_sleep','manual','pre_migration','download')),
            verified INTEGER NOT NULL DEFAULT 0,
            manifest_json TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS world_locks (
            world_id TEXT PRIMARY KEY,
            holder_id TEXT NOT NULL,
            acquired_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
        );
    `);

    const snapMeta = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'snapshots'").get();
    if (snapMeta && typeof snapMeta.sql === 'string' && !snapMeta.sql.includes("'download'")) {
        db.exec('PRAGMA foreign_keys = OFF;');
        try {
            withTransaction(db, () => {
                db.exec(`
                    CREATE TABLE snapshots_migrated (
                        snapshot_id TEXT PRIMARY KEY,
                        room_id TEXT NOT NULL REFERENCES rooms(room_id) ON DELETE CASCADE,
                        world_id TEXT NOT NULL,
                        world_generation INTEGER NOT NULL,
                        filename TEXT NOT NULL,
                        rel_path TEXT NOT NULL,
                        sha256 TEXT NOT NULL,
                        size_bytes INTEGER NOT NULL,
                        trigger TEXT NOT NULL CHECK(trigger IN ('autosave', 'pre_sleep', 'manual', 'pre_migration', 'download')),
                        verified INTEGER NOT NULL DEFAULT 0,
                        manifest_json TEXT NOT NULL,
                        created_at INTEGER NOT NULL
                    );
                    INSERT INTO snapshots_migrated (snapshot_id, room_id, world_id, world_generation, filename, rel_path, sha256, size_bytes, trigger, verified, manifest_json, created_at)
                    SELECT snapshot_id, room_id, world_id, world_generation, filename, rel_path, sha256, size_bytes, trigger, verified, manifest_json, created_at FROM snapshots;
                    DROP TABLE snapshots;
                    ALTER TABLE snapshots_migrated RENAME TO snapshots;
                    CREATE INDEX IF NOT EXISTS idx_snapshots_room_created ON snapshots(room_id, created_at DESC);
                `);
            });
        } finally {
            db.exec('PRAGMA foreign_keys = ON;');
        }
    }

    function ensureColumn(tableName, columnName, definition) {
        const columns = db.prepare(`PRAGMA table_info(${tableName})`).all();
        if (!columns.some((column) => column.name === columnName)) {
            db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
        }
    }
    ensureColumn('users', 'expires_at', 'INTEGER');
    ensureColumn('users', 'username', 'TEXT');
    ensureColumn('users', 'username_norm', 'TEXT');
    ensureColumn('users', 'password_hash', 'TEXT');
    ensureColumn('users', 'password_salt', 'TEXT');
    ensureColumn('rooms', 'has_been_ready', 'INTEGER NOT NULL DEFAULT 0');
    ensureColumn('rooms', 'source_snapshot_id', 'TEXT');
    ensureColumn('rooms', 'deleted_at', 'INTEGER');
    ensureColumn('room_memberships', 'granted_invite_version', 'INTEGER');

    db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_norm
            ON users(username_norm) WHERE username_norm IS NOT NULL;
        CREATE TABLE IF NOT EXISTS user_sessions (
            session_id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
            token_hash TEXT UNIQUE NOT NULL,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            revoked_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id);
    `);

    const roomById = db.prepare('SELECT * FROM rooms WHERE room_id = ?');
    const membershipByIds = db.prepare('SELECT room_id, user_id, room_role, company_id, granted_invite_version, joined_at FROM room_memberships WHERE room_id = ? AND user_id = ?');
    const publicFields = [
        'room_id', 'world_id', 'name', 'visibility', 'owner_id', 'preset_id', 'preset_revision', 'build_id',
        'world_generation', 'map_width', 'map_height', 'landscape', 'starting_year', 'max_players', 'status',
        'invite_version', 'clients_on', 'companies_on', 'spectators_on', 'last_active_at', 'last_snapshot_id', 'has_been_ready', 'source_snapshot_id',
        'created_at', 'updated_at',
    ];

    function getRoomInternal(roomId) {
        return roomById.get(roomId) ?? null;
    }

    function toPublicRoomView(room, { viewerUser = null, membership = null } = {}) {
        if (!room) return null;
        const result = {};
        for (const field of publicFields) result[field] = room[field];
        result.has_active_invite = Boolean(room.invite_token_hash);
        result.last_error = sanitizePublicError(room.last_error);
        result.viewer_role = viewerUser?.user_id === room.owner_id
            ? 'room_owner'
            : viewerUser?.is_server_admin
                ? 'server_admin'
                : membership?.room_role ?? null;
        result.viewer_company_id = membership?.company_id ?? null;
        return result;
    }

    function createUserSession({ displayName, isServerAdmin = false }) {
        if (typeof displayName !== 'string' || displayName.trim().length < 2 || displayName.trim().length > 32 || /[\u0000-\u001f\u007f]/.test(displayName)) {
            throw new TypeError('displayName must contain 2 to 32 characters and no control characters.');
        }
        const user_id = `u_${randomHex()}`;
        const token = opaque('sess');
        const created_at = now();
        const expires_at = created_at + sessionTtlMs;
        const token_hash = sha256(token);
        withTransaction(db, () => {
            db.prepare('INSERT INTO users (user_id, display_name, is_server_admin, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
                .run(user_id, displayName.trim(), isServerAdmin ? 1 : 0, token_hash, created_at, expires_at);
            db.prepare('INSERT INTO user_sessions (session_id, user_id, token_hash, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)')
                .run(`us_${randomHex()}`, user_id, token_hash, created_at, expires_at);
        });
        return {
            user: { user_id, username: null, display_name: displayName.trim(), account_type: 'guest', is_server_admin: Boolean(isServerAdmin), created_at, expires_at },
            token,
        };
    }

    function validateDisplayName(value, fallback = null) {
        const displayName = value === undefined && fallback !== null ? fallback : value;
        if (typeof displayName !== 'string' || displayName.trim().length < 2 || displayName.trim().length > 32 || /[\u0000-\u001f\u007f]/.test(displayName)) {
            throw codedError('displayName must contain 2 to 32 characters and no control characters.', 'INVALID_DISPLAY_NAME', 400);
        }
        return displayName.trim();
    }

    function registeredUserView(row) {
        return {
            user_id: row.user_id,
            username: row.username,
            display_name: row.display_name,
            account_type: 'registered',
            is_server_admin: Boolean(row.is_server_admin),
            created_at: row.created_at,
            expires_at: row.expires_at,
        };
    }

    async function registerAccount({ username, password, displayName, isServerAdmin = false } = {}) {
        if (typeof username !== 'string' || username.trim().length < 3 || username.trim().length > 24 || !/^[A-Za-z0-9][A-Za-z0-9_.-]{2,23}$/.test(username.trim())) {
            throw codedError('username must contain 3 to 24 letters, numbers, dots, underscores, or hyphens.', 'INVALID_USERNAME', 400);
        }
        if (typeof password !== 'string' || password.length < 8 || password.length > 128 || password.includes('\u0000')) {
            throw codedError('password must contain 8 to 128 characters and no NUL character.', 'INVALID_PASSWORD', 400);
        }
        const normalizedUsername = username.trim();
        const usernameNorm = normalizedUsername.toLowerCase();
        const normalizedDisplayName = validateDisplayName(displayName, normalizedUsername);
        const salt = randomBytes(16).toString('hex');
        const passwordHash = (await scryptAsync(password, salt, 64, { N: 16384, r: 8, p: 1 })).toString('hex');
        const user_id = `u_${randomHex()}`;
        const token = opaque('sess');
        const token_hash = sha256(token);
        const created_at = now();
        const expires_at = created_at + sessionTtlMs;
        const user = withTransaction(db, () => {
            if (db.prepare('SELECT user_id FROM users WHERE username_norm = ?').get(usernameNorm)) {
                throw codedError('Username is already registered.', 'USERNAME_TAKEN', 409);
            }
            db.prepare(`INSERT INTO users (user_id, display_name, is_server_admin, token_hash, created_at, expires_at, username, username_norm, password_hash, password_salt)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
                user_id, normalizedDisplayName, isServerAdmin ? 1 : 0, token_hash, created_at, expires_at,
                normalizedUsername, usernameNorm, passwordHash, salt,
            );
            db.prepare('INSERT INTO user_sessions (session_id, user_id, token_hash, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)')
                .run(`us_${randomHex()}`, user_id, token_hash, created_at, expires_at);
            return registeredUserView({ user_id, username: normalizedUsername, display_name: normalizedDisplayName, is_server_admin: isServerAdmin, created_at, expires_at });
        });
        return { user, token };
    }

    async function authenticateAccount({ username, password } = {}) {
        if (typeof username !== 'string' || username.trim().length === 0 || typeof password !== 'string' || password.length === 0) {
            throw codedError('username and password are required.', 'INVALID_CREDENTIALS', 401);
        }
        const usernameNorm = username.trim().toLowerCase();
        const row = db.prepare('SELECT user_id, username, display_name, username_norm, password_hash, password_salt, is_server_admin, created_at FROM users WHERE username_norm = ?').get(usernameNorm);
        if (!row || !row.password_hash) {
            await scryptAsync(password, '0'.repeat(32), 64, { N: 16384, r: 8, p: 1 });
            throw codedError('Invalid username or password.', 'INVALID_CREDENTIALS', 401);
        }
        const computed = await scryptAsync(password, row.password_salt, 64, { N: 16384, r: 8, p: 1 });
        const expected = Buffer.from(row.password_hash, 'hex');
        if (expected.length !== computed.length || !timingSafeEqual(computed, expected)) {
            throw codedError('Invalid username or password.', 'INVALID_CREDENTIALS', 401);
        }
        const token = opaque('sess');
        const token_hash = sha256(token);
        const created_at = now();
        const expires_at = created_at + sessionTtlMs;
        withTransaction(db, () => {
            db.prepare('INSERT INTO user_sessions (session_id, user_id, token_hash, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)')
                .run(`us_${randomHex()}`, row.user_id, token_hash, created_at, expires_at);
        });
        return {
            user: registeredUserView({ ...row, created_at: row.created_at, expires_at }),
            token,
        };
    }

    function revokeSessionToken(rawToken) {
        if (typeof rawToken !== 'string' || rawToken.length < 8 || rawToken.length > 512) return false;
        const tokenHash = sha256(rawToken);
        return withTransaction(db, () => {
            const session = db.prepare('SELECT session_id FROM user_sessions WHERE token_hash = ?').get(tokenHash);
            const legacy = db.prepare('SELECT user_id FROM users WHERE token_hash = ?').get(tokenHash);
            if (!session && !legacy) return false;
            if (session) {
                db.prepare('UPDATE user_sessions SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL').run(now(), session.session_id);
            }
            if (legacy) {
                db.prepare('UPDATE users SET token_hash = ? WHERE user_id = ? AND token_hash = ?').run(sha256(opaque('revoked')), legacy.user_id, tokenHash);
            }
            return true;
        });
    }

    function authenticateToken(rawToken) {
        if (typeof rawToken !== 'string' || rawToken.length < 8 || rawToken.length > 512) return null;
        const tokenHash = sha256(rawToken);
        const session = db.prepare(`SELECT s.session_id, s.token_hash AS session_token_hash, s.expires_at AS session_expires_at, s.revoked_at,
            u.user_id, u.username, u.username_norm, u.display_name, u.is_server_admin, u.created_at
            FROM user_sessions s JOIN users u ON u.user_id = s.user_id WHERE s.token_hash = ?`).get(tokenHash);
        if (session) {
            if (!safeEqualHex(session.session_token_hash, tokenHash) || session.revoked_at !== null || session.session_expires_at <= now()) return null;
            return {
                user_id: session.user_id,
                username: session.username ?? null,
                display_name: session.display_name,
                account_type: session.username_norm ? 'registered' : 'guest',
                is_server_admin: Boolean(session.is_server_admin),
                created_at: session.created_at,
            };
        }
        const row = db.prepare(`SELECT ${USER_COLUMNS}, username, username_norm, token_hash FROM users WHERE token_hash = ?`).get(tokenHash);
        if (!row || !safeEqualHex(row.token_hash, tokenHash) || (row.expires_at !== null && row.expires_at <= now())) return null;
        return {
            user_id: row.user_id,
            username: row.username ?? null,
            display_name: row.display_name,
            account_type: row.username_norm ? 'registered' : 'guest',
            is_server_admin: Boolean(row.is_server_admin),
            created_at: row.created_at,
        };
    }

    function createRoomIdempotent({ ownerId, idempotencyKey, options: rawOptions, buildId = defaultBuildId }) {
        if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 1 || idempotencyKey.length > 128 || !/^[\x21-\x7e]+$/.test(idempotencyKey)) {
            throw new TypeError('Idempotency-Key must contain 1 to 128 printable ASCII characters without whitespace.');
        }
        const normalized = validateRoomCreateOptions(rawOptions);
        const preset = getPresetById(normalized.preset_id);
        const canonicalHash = sha256(JSON.stringify({ options: normalized, buildId }));
        return withTransaction(db, () => {
            const existingKey = db.prepare('SELECT request_hash, room_id FROM idempotency_keys WHERE owner_id = ? AND idempotency_key = ?').get(ownerId, idempotencyKey);
            if (existingKey) {
                if (existingKey.request_hash !== canonicalHash) throw codedError('Idempotency key was already used with a different request.', 'IDEMPOTENCY_CONFLICT', 409);
                return { room: getRoomInternal(existingKey.room_id), inviteToken: null, replayed: true };
            }
            const owner = db.prepare('SELECT is_server_admin FROM users WHERE user_id = ?').get(ownerId);
            if (!owner) throw codedError('User not found.', 'USER_NOT_FOUND', 404);
            const count = db.prepare("SELECT COUNT(*) AS count FROM rooms WHERE owner_id = ? AND status != 'stopped'").get(ownerId).count;
            if (count >= maxRoomsPerOwner) throw codedError('Room quota exceeded.', 'ROOM_QUOTA_EXCEEDED', 429);
            const globalCount = db.prepare("SELECT COUNT(*) AS count FROM rooms WHERE status != 'stopped'").get().count;
            if (globalCount >= maxTotalRooms) throw codedError('Global active room capacity reached.', 'GLOBAL_ROOM_LIMIT_EXCEEDED', 429);
            if (normalized.source_snapshot_id !== null) {
                const snapshot = db.prepare(`SELECT s.verified, r.owner_id FROM snapshots s JOIN rooms r ON r.room_id = s.room_id WHERE s.snapshot_id = ?`).get(normalized.source_snapshot_id);
                if (!snapshot) throw codedError('Snapshot not found.', 'SNAPSHOT_NOT_FOUND', 404);
                if (!snapshot.verified) throw codedError('Snapshot is not verified.', 'SNAPSHOT_NOT_FOUND', 404);
                if (snapshot.owner_id !== ownerId && !owner.is_server_admin) throw codedError('Snapshot is not available to this user.', 'FORBIDDEN', 403);
            }
            const room_id = `rm_${randomHex()}`;
            const world_id = `w_${randomHex()}`;
            const created_at = now();
            let inviteToken = null;
            let invite_token_hash = null;
            let invite_version = 0;
            if (normalized.visibility === 'private') {
                inviteToken = opaque('inv');
                invite_token_hash = sha256(inviteToken);
                invite_version = 1;
            }
            const room = {
                room_id, world_id, name: normalized.name, visibility: normalized.visibility,
                owner_id: ownerId, preset_id: preset.id, preset_revision: preset.preset_revision,
                build_id: buildId, world_generation: 1, map_width: normalized.map_width,
                map_height: normalized.map_height, landscape: normalized.landscape,
                starting_year: normalized.starting_year, max_players: normalized.max_players,
                status: 'creating', invite_token_hash, invite_version, server_host: null, server_port: null,
                clients_on: 0, companies_on: 0, spectators_on: 0, last_active_at: created_at,
                last_snapshot_id: null, has_been_ready: 0, source_snapshot_id: normalized.source_snapshot_id,
                last_error: null, created_at, updated_at: created_at, deleted_at: null,
            };
            db.prepare(`INSERT INTO rooms (${Object.keys(room).join(', ')}) VALUES (${Object.keys(room).map(() => '?').join(', ')})`).run(...Object.values(room));
            db.prepare('INSERT INTO room_memberships (room_id, user_id, room_role, company_id, granted_invite_version, joined_at) VALUES (?, ?, ?, NULL, NULL, ?)')
                .run(room_id, ownerId, 'owner', created_at);
            db.prepare('INSERT INTO idempotency_keys (owner_id, idempotency_key, request_hash, room_id, status_code, created_at) VALUES (?, ?, ?, ?, ?, ?)')
                .run(ownerId, idempotencyKey, canonicalHash, room_id, 201, created_at);
            return { room, inviteToken, replayed: false };
        });
    }

    function listVisibleRooms(viewerUser = null) {
        const rooms = db.prepare("SELECT * FROM rooms WHERE status != 'stopped' AND deleted_at IS NULL ORDER BY created_at DESC, room_id").all();
        return rooms.filter((room) => {
            if (viewerUser?.is_server_admin) return true;
            if (room.visibility === 'public') return true;
            if (!viewerUser) return false;
            const membership = membershipByIds.get(room.room_id, viewerUser.user_id);
            if (!membership) return false;
            return !(room.visibility === 'private' && membership.granted_invite_version !== null && membership.granted_invite_version !== room.invite_version);
        }).map((room) => toPublicRoomView(room, {
            viewerUser,
            membership: viewerUser ? membershipByIds.get(room.room_id, viewerUser.user_id) : null,
        }));
    }

    function resolveRoomAccess(roomId, viewerUser, { inviteToken = null } = {}) {
        const room = getRoomInternal(roomId);
        if (!room || room.deleted_at !== null || room.status === 'stopped') return { allowed: false, room: null, effectiveRole: null, membership: null, viaInvite: false, reason: 'not_found' };
        if (viewerUser && room.owner_id === viewerUser.user_id) return { allowed: true, room, effectiveRole: 'room_owner', membership: membershipByIds.get(roomId, viewerUser.user_id) ?? null, viaInvite: false, reason: null };
        if (viewerUser?.is_server_admin) return { allowed: true, room, effectiveRole: 'server_admin', membership: membershipByIds.get(roomId, viewerUser.user_id) ?? null, viaInvite: false, reason: null };
        const membership = viewerUser ? membershipByIds.get(roomId, viewerUser.user_id) ?? null : null;
        const membershipRevoked = room.visibility === 'private' && membership?.granted_invite_version !== null && membership?.granted_invite_version !== undefined && membership.granted_invite_version !== room.invite_version;
        if (!membershipRevoked && membership && (membership.room_role === 'player' || membership.room_role === 'spectator')) {
            return { allowed: true, room, effectiveRole: membership.room_role, membership, viaInvite: false, reason: null };
        }
        if (room.visibility === 'public') {
            return { allowed: true, room, effectiveRole: viewerUser ? 'player' : null, membership: null, viaInvite: false, reason: null };
        }
        if (typeof inviteToken === 'string' && room.invite_token_hash) {
            const matches = safeEqualHex(room.invite_token_hash, sha256(inviteToken));
            if (matches) return { allowed: true, room, effectiveRole: viewerUser ? 'player' : null, membership, viaInvite: true, reason: null };
        }
        return { allowed: false, room: null, effectiveRole: null, membership: null, viaInvite: false, reason: 'forbidden' };
    }

    function setRoomMembership({ roomId, userId, roomRole, companyId = null }) {
        if (!['player', 'spectator'].includes(roomRole)) throw codedError('room_role must be player or spectator.', 'INVALID_ROLE', 400);
        if (companyId !== null && (!Number.isInteger(companyId) || companyId < 0)) throw new TypeError('companyId must be null or a non-negative integer.');
        const room = getRoomInternal(roomId);
        if (!room) throw codedError('Room not found.', 'NOT_FOUND', 404);
        const existing = membershipByIds.get(roomId, userId);
        if (existing?.room_role === 'owner') throw codedError('Room owner role cannot be replaced.', 'FORBIDDEN', 403);
        db.prepare(`INSERT INTO room_memberships (room_id, user_id, room_role, company_id, granted_invite_version, joined_at)
            VALUES (?, ?, ?, ?, NULL, ?) ON CONFLICT(room_id, user_id) DO UPDATE SET room_role = excluded.room_role, company_id = excluded.company_id, granted_invite_version = NULL`)
            .run(roomId, userId, roomRole, companyId, now());
        return membershipByIds.get(roomId, userId);
    }

    function assertInviteActor(roomId, actorUser) {
        const room = getRoomInternal(roomId);
        if (!room) throw codedError('Room not found.', 'NOT_FOUND', 404);
        if (!(actorUser?.user_id === room.owner_id || actorUser?.is_server_admin)) throw codedError('Only the room owner or a server admin can manage invites.', 'FORBIDDEN', 403);
        if (room.visibility !== 'private') throw codedError('Invite tokens are available only for private rooms.', 'INVALID_STATE', 409);
        return room;
    }

    function rotateInviteToken(roomId, actorUser) {
        const room = assertInviteActor(roomId, actorUser);
        const inviteToken = opaque('inv');
        withTransaction(db, () => {
            db.prepare('UPDATE rooms SET invite_token_hash = ?, invite_version = invite_version + 1, updated_at = ? WHERE room_id = ?')
                .run(sha256(inviteToken), now(), roomId);
            db.prepare("DELETE FROM session_tickets WHERE room_id = ? AND consumed_at IS NULL AND effective_role NOT IN ('room_owner', 'server_admin')").run(roomId);
        });
        return { room: getRoomInternal(room.room_id), inviteToken };
    }

    function revokeInviteToken(roomId, actorUser) {
        const room = assertInviteActor(roomId, actorUser);
        withTransaction(db, () => {
            db.prepare('UPDATE rooms SET invite_token_hash = NULL, invite_version = invite_version + 1, updated_at = ? WHERE room_id = ?').run(now(), roomId);
            db.prepare("DELETE FROM session_tickets WHERE room_id = ? AND consumed_at IS NULL AND effective_role NOT IN ('room_owner', 'server_admin')").run(roomId);
        });
        return { room: getRoomInternal(room.room_id) };
    }

    function removeRoomMembership(roomId, targetUserId, actorUser) {
        const room = getRoomInternal(roomId);
        if (!room) throw codedError('Room not found.', 'NOT_FOUND', 404);
        if (!(actorUser?.user_id === room.owner_id || actorUser?.is_server_admin)) throw codedError('Only the room owner or a server admin can manage members.', 'FORBIDDEN', 403);
        if (targetUserId === room.owner_id) throw codedError('The room owner cannot be removed.', 'INVALID_ROLE', 400);
        return withTransaction(db, () => {
            db.prepare('DELETE FROM room_memberships WHERE room_id = ? AND user_id = ?').run(roomId, targetUserId);
            db.prepare('DELETE FROM session_tickets WHERE room_id = ? AND user_id = ? AND consumed_at IS NULL').run(roomId, targetUserId);
            return true;
        });
    }

    function deleteRoom(roomId, actorUser) {
        return withTransaction(db, () => {
            const room = getRoomInternal(roomId);
            if (!room) throw codedError('Room not found.', 'NOT_FOUND', 404);
            if (!(actorUser?.user_id === room.owner_id || actorUser?.is_server_admin)) throw codedError('Only the room owner or a server admin can delete this room.', 'FORBIDDEN', 403);
            const timestamp = now();
            db.prepare('DELETE FROM session_tickets WHERE room_id = ? AND consumed_at IS NULL').run(roomId);
            db.prepare('DELETE FROM room_memberships WHERE room_id = ? AND user_id != ?').run(roomId, room.owner_id);
            db.prepare("UPDATE rooms SET status = 'stopped', deleted_at = ?, invite_token_hash = NULL, server_host = NULL, server_port = NULL, clients_on = 0, companies_on = 0, spectators_on = 0, updated_at = ? WHERE room_id = ?")
                .run(timestamp, timestamp, roomId);
            return getRoomInternal(roomId);
        });
    }

    function updateRoomState(roomId, patch) {
        const allowed = new Set(['status', 'server_host', 'server_port', 'clients_on', 'companies_on', 'spectators_on', 'last_active_at', 'last_snapshot_id', 'last_error', 'world_generation', 'has_been_ready']);
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new TypeError('patch must be an object.');
        const normalizedPatch = { ...patch };
        if (normalizedPatch.status === 'ready') normalizedPatch.has_been_ready = 1;
        const entries = Object.entries(normalizedPatch);
        for (const [key] of entries) if (!allowed.has(key)) throw new TypeError(`Cannot update room field: ${key}`);
        if (entries.length === 0) return getRoomInternal(roomId);
        const values = [...entries.map(([, value]) => value), now(), roomId];
        db.prepare(`UPDATE rooms SET ${entries.map(([key]) => `${key} = ?`).join(', ')}, updated_at = ? WHERE room_id = ?`).run(...values);
        return getRoomInternal(roomId);
    }

    function pruneExpiredTickets() {
        const timestamp = now();
        db.prepare('DELETE FROM session_tickets WHERE expires_at <= ? AND consumed_at IS NULL').run(timestamp);
        db.prepare('DELETE FROM session_tickets WHERE consumed_at IS NOT NULL AND expires_at <= ?').run(timestamp - 60 * 60 * 1000);
    }

    function issueSessionTickets({ roomId, userId, effectiveRole, membershipRole = null, viaInvite = false, inviteVersion = null, requestedPurpose = 'both', ttlMs }) {
        const room = getRoomInternal(roomId);
        if (!room) throw codedError('Room not found.', 'NOT_FOUND', 404);
        if (!['room_owner', 'server_admin', 'player', 'spectator'].includes(effectiveRole)) throw new TypeError('effectiveRole is invalid.');
        if (!['both', 'query', 'join'].includes(requestedPurpose)) throw new TypeError('requestedPurpose is invalid.');
        const expires_at = now() + (ttlMs ?? ticketTtlMs);
        const purposes = requestedPurpose === 'both' ? ['query', 'join'] : [requestedPurpose];
        const tokens = {};
        withTransaction(db, () => {
            pruneExpiredTickets();
            const roleToStore = membershipRole ?? effectiveRole;
            if (roleToStore === 'player' || roleToStore === 'spectator') {
                const existing = membershipByIds.get(roomId, userId);
                if (!existing) {
                    const grantedVersion = viaInvite ? (inviteVersion ?? room.invite_version) : null;
                    db.prepare('INSERT INTO room_memberships (room_id, user_id, room_role, company_id, granted_invite_version, joined_at) VALUES (?, ?, ?, NULL, ?, ?)')
                        .run(roomId, userId, roleToStore, grantedVersion, now());
                } else if (existing.room_role !== 'owner' && !(existing.granted_invite_version === null || existing.granted_invite_version === room.invite_version)) {
                    db.prepare('UPDATE room_memberships SET room_role = ?, granted_invite_version = ? WHERE room_id = ? AND user_id = ?')
                        .run(roleToStore, viaInvite ? (inviteVersion ?? room.invite_version) : null, roomId, userId);
                }
            }
            for (const purpose of purposes) {
                const rawToken = opaque(purpose === 'query' ? 'qt' : 'jt');
                const ticketId = `t_${randomHex()}`;
                db.prepare(`INSERT INTO session_tickets (ticket_id, ticket_hash, room_id, user_id, purpose, effective_role, world_generation, build_id, expires_at, consumed_at, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`)
                    .run(ticketId, sha256(rawToken), roomId, userId, purpose, effectiveRole, room.world_generation, room.build_id, expires_at, now());
                tokens[`${purpose}_ticket`] = rawToken;
            }
        });
        return {
            room_id: room.room_id, build_id: room.build_id, world_generation: room.world_generation,
            role: effectiveRole, query_ticket: tokens.query_ticket ?? null, join_ticket: tokens.join_ticket ?? null, expires_at,
        };
    }

    function consumeSessionTicket({ rawToken, expectedPurpose, expectedRoomId = null }) {
        return withTransaction(db, () => {
            if (typeof rawToken !== 'string' || !['query', 'join'].includes(expectedPurpose)) return { ok: false, reason: 'invalid_ticket' };
            const tokenHash = sha256(rawToken);
            const row = db.prepare('SELECT * FROM session_tickets WHERE ticket_hash = ?').get(tokenHash);
            if (!row || !safeEqualHex(row.ticket_hash, tokenHash)) return { ok: false, reason: 'invalid_ticket' };
            if (row.purpose !== expectedPurpose) return { ok: false, reason: 'wrong_purpose' };
            if (expectedRoomId !== null && row.room_id !== expectedRoomId) return { ok: false, reason: 'wrong_room' };
            if (row.consumed_at !== null) return { ok: false, reason: 'already_consumed' };
            if (row.expires_at <= now()) return { ok: false, reason: 'expired' };
            const changed = db.prepare('UPDATE session_tickets SET consumed_at = ? WHERE ticket_id = ? AND consumed_at IS NULL').run(now(), row.ticket_id).changes;
            if (changed !== 1) return { ok: false, reason: 'already_consumed' };
            return { ok: true, ticket: {
                ticket_id: row.ticket_id, room_id: row.room_id, user_id: row.user_id,
                purpose: row.purpose, effective_role: row.effective_role,
                world_generation: row.world_generation, build_id: row.build_id,
            } };
        });
    }

    function recordSnapshot(snapshot) {
        const value = {
            snapshot_id: snapshot.snapshot_id ?? `sn_${randomHex()}`,
            room_id: snapshot.room_id,
            world_id: snapshot.world_id,
            world_generation: snapshot.world_generation,
            filename: snapshot.filename,
            rel_path: snapshot.rel_path,
            sha256: snapshot.sha256,
            size_bytes: snapshot.size_bytes,
            trigger: snapshot.trigger,
            verified: snapshot.verified ? 1 : 0,
            manifest_json: typeof snapshot.manifest_json === 'string' ? snapshot.manifest_json : JSON.stringify(snapshot.manifest_json ?? {}),
            created_at: snapshot.created_at ?? now(),
        };
        db.prepare(`INSERT INTO snapshots (${Object.keys(value).join(', ')}) VALUES (${Object.keys(value).map(() => '?').join(', ')})`).run(...Object.values(value));
        return db.prepare('SELECT * FROM snapshots WHERE snapshot_id = ?').get(value.snapshot_id);
    }

    function listSnapshots(roomId) {
        return db.prepare('SELECT * FROM snapshots WHERE room_id = ? ORDER BY created_at DESC, snapshot_id').all(roomId);
    }

    function getLatestVerifiedSnapshot(roomId) {
        return db.prepare('SELECT * FROM snapshots WHERE room_id = ? AND verified = 1 ORDER BY created_at DESC, snapshot_id DESC LIMIT 1').get(roomId) ?? null;
    }

    function getSnapshotById(snapshotId) {
        return db.prepare('SELECT * FROM snapshots WHERE snapshot_id = ?').get(snapshotId) ?? null;
    }

    function acquireWorldLock(worldId, holderId, ttlMs = 30000) {
        return withTransaction(db, () => {
            const timestamp = now();
            db.prepare('DELETE FROM world_locks WHERE expires_at <= ?').run(timestamp);
            try {
                db.prepare('INSERT INTO world_locks (world_id, holder_id, acquired_at, expires_at) VALUES (?, ?, ?, ?)')
                    .run(worldId, holderId, timestamp, timestamp + ttlMs);
                return true;
            } catch (error) {
                if (String(error.message).includes('UNIQUE constraint failed')) return false;
                throw error;
            }
        });
    }

    function renewWorldLock(worldId, holderId, ttlMs = 30000) {
        const result = db.prepare('UPDATE world_locks SET expires_at = ? WHERE world_id = ? AND holder_id = ? AND expires_at > ?')
            .run(now() + ttlMs, worldId, holderId, now());
        return result.changes === 1;
    }

    function releaseWorldLock(worldId, holderId) {
        return db.prepare('DELETE FROM world_locks WHERE world_id = ? AND holder_id = ?').run(worldId, holderId).changes === 1;
    }

    function getMetricsSnapshot() {
        const roomsByStatus = Object.fromEntries(['ready', 'starting', 'sleeping', 'saving', 'error', 'stopped'].map((status) => [status, 0]));
        for (const row of db.prepare('SELECT status, COUNT(*) AS count FROM rooms WHERE deleted_at IS NULL GROUP BY status').all()) {
            if (Object.hasOwn(roomsByStatus, row.status)) roomsByStatus[row.status] = Number(row.count) || 0;
        }
        const activeClients = db.prepare("SELECT COALESCE(SUM(clients_on), 0) AS total FROM rooms WHERE deleted_at IS NULL AND status IN ('ready', 'saving')").get().total;
        const verifiedSnapshots = db.prepare('SELECT COUNT(*) AS total FROM snapshots WHERE verified = 1').get().total;
        return { rooms_by_status: roomsByStatus, active_clients: Number(activeClients) || 0, verified_snapshots: Number(verifiedSnapshots) || 0 };
    }

    return {
        db,
        getSessionTtlMs: () => sessionTtlMs,
        getMetricsSnapshot,
        close: () => db.close(),
        createUserSession,
        registerAccount,
        authenticateAccount,
        revokeSessionToken,
        authenticateToken,
        createRoomIdempotent,
        getRoomInternal,
        toPublicRoomView,
        listVisibleRooms,
        resolveRoomAccess,
        setRoomMembership,
        rotateInviteToken,
        revokeInviteToken,
        removeRoomMembership,
        deleteRoom,
        updateRoomState,
        issueSessionTickets,
        consumeSessionTicket,
        recordSnapshot,
        listSnapshots,
        getLatestVerifiedSnapshot,
        getSnapshotById,
        acquireWorldLock,
        renewWorldLock,
        releaseWorldLock,
    };
}
