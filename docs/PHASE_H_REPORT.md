# Phase H Empirical Verification Report — Limited Cloud Saves, Multi-Device Conflict Preservation & Orphan Object GC

**Baseline:** `jgrpp-0.74.0` (`web-main` commit `0b1ed3e1f`)  
**Feature branch:** `feat/phase-h-cloud-saves`

## 1. Executive Summary

Phase H closes Goal #4 (`GOAL.md` §7.1, §7.3, §9.2) with explicit manual cloud saves: 3 slots per registered account, a 25 MiB hard cap per slot, and 2 retained revisions per slot ordered by `demoted_at`. `parent_revision` preserves multi-device conflicts and supports explicit resolution. Upload and restore use fail-closed SHA-256 verification. Object storage is private per account with orphan garbage collection. Solo play degrades to zero-network offline operation.

## 2. Delivered Components

1. **Multi-Device Registered Auth (`tools/room-service/store.mjs`, `api.mjs`):** Async `scrypt` password hashing, `timingSafeEqual`, and timing-equalized unknown-user work; independent multi-device bearer tokens in `user_sessions`; `POST /api/auth/{register,login,logout}`; separate bounded rate-limit buckets (`auth:session`, `auth:register`, `auth:login`); per-username login throttling; opt-in `--trust-proxy` rightmost `X-Forwarded-For` parsing; and a strict `account_type === 'registered'` gate (`403 REGISTERED_ACCOUNT_REQUIRED`) on `/api/cloud-saves*`, while guest `/api/auth/session` remains backward compatible for Phase E rooms.
2. **Cloud Save Storage & GC (`tools/room-service/cloud_saves.mjs`, `api.mjs`, `server.mjs`):** `cloud_save_revisions` SQLite table, partial unique index `idx_cloud_saves_one_current`, and additive `demoted_at` migration; private per-account `<root>/<owner_id>/{blobs,manifests}/` storage with strict path containment and inside-root symlink refusal; pre-stream `beginUploadGuard` for slot bounds, per-account concurrency, conflict, and global disk caps; streaming upload validation for OpenTTD magics (`OTTS`/`OTTX`/`OTTZ`/`OTTN`, rejecting `OTTD`/LZO), size, and SHA-256; file and parent-directory `fsync` before DB commit; `409 CLOUD_SAVE_CONFLICT` preservation (up to `maxConflictsPerSlot = 2`); `keep_current` / `use_conflict` resolution, with `keep_current` rejected as `409 NO_CURRENT_REVISION` when no current revision exists; non-blocking asynchronous SHA-256 verification on download; cross-account 404 isolation and oracle-free `deleteSlot`; and `pruneOrphanObjects()` protecting `activeTempPaths`, wired to startup and periodic GC timers plus admin `POST /api/admin/cloud-saves/gc`.
3. **Classic OpenTTD Cloud Saves UI (`os/emscripten/shell.html`, `os/emscripten/web_shell.js`, `os/emscripten/sw.js`):** Integrated `#cloud-saves-section` inside `#saves-dialog` in the classic dark-grey beveled OpenTTD theme; explicit Sign in / Register / Sign out controls (guests see the auth form); live quota (`used/3 slots`), bytes-used, and 2-revisions-per-slot displays; per-account, per-slot `parent_revision` in `localStorage`, updated only on explicit upload, current restore, `use_conflict`, or slot/current delete, never on refresh or backup deletion; two-step inline `#cloud-confirm-bar` cleared on sign-out and close; fail-closed SHA-256 verification with pure-JS fallback when `crypto.subtle` is absent; non-overwriting `window.openttdStorage.importSave()` restore; bounded `<= 4096` `X-Save-Meta` header; honest `#storage-cloud-state-text` status; and verified Service Worker bypass (`sw_and_staging.test.mjs`).

## 3. Automated Unit, Integration & Live Playwright E2E Verification

`triad diff-guard --run-verifier`: **PASS (`346/346` unit tests across `39` suites, `0` failures, `0` forbidden/protected violations)**. This includes 18 new backend tests (`tools/room-service/cloud_saves.test.mjs`), 10 new Cloud Saves UI tests (`tools/ws-gateway/web_shell.test.mjs`), and Service Worker cloud-bypass tests (`tools/ws-gateway/sw_and_staging.test.mjs`).

Live Playwright E2E: **15/15 PASS**.

- **Phase H (4/4 PASS):** `H1_register_upload_and_revisions` verified zero startup cloud calls, 3-slot quota, and 2-revision retention. `H2_cross_device_restore_and_conflict_resolution` verified restore in a separate browser context without local overwrite, real two-device `409 CLOUD_SAVE_CONFLICT` preservation, and `Use conflict copy` resolution. `H3_cross_account_isolation_and_orphan_gc` verified `404` cross-account isolation, `403` non-admin GC, admin GC deleting orphan blob/manifest/tmp while preserving the active revision, and `0` secret leaks. `H4_offline_mode_zero_cloud_calls` verified `Offline — unavailable`, local saves, and offline readiness.
- **Phase F regression (5/5 PASS, 0 desyncs)** and **Phase E regression (6/6 PASS, 0 secret leaks)**.

## 4. Independent TRIAD Review & Hardening Summary (`cycle_id: phase-h-v1`)

- Investigator (`agy2` Gemini Helium): 1 run (`83.4s`, `163,982` tok, 0 mutations).
- Builder (`codex2` GPT-6 Luna, single directed non-parallel): 8 runs prior to report (`3,174.4s`, `616,314` tok).
- Pass 1 Visual (`codex` `gpt-6.3-astra`, 23.6s, 10,650 tok, 4 desktop 1280×800 captures): **`VERDICT: PASS`** (`0 HIGH`, `0 MEDIUM`, `4 LOW`); `LOW-01..03` field symmetry, metadata weight, and conflict spacing were subsequently polished.
- Pass 1 Binary (`claude` `claude-sonnet-5-6[1m]`, 158.4s, API-eq `$0.70`): `CHANGES_REQUIRED` (`4 HIGH`, `6 MEDIUM`, `7 LOW`); all addressed and tested.
- Pass 2 Binary Delta (`claude` `claude-sonnet-5-6[1m]`, 63.4s, API-eq `$0.44`, user-approved `--allow-extra-pass` due to Pass 1 cache-read token budget): `CHANGES_REQUIRED` (`1 HIGH` backup delete parent overwrite, `1 MEDIUM` `X-Forwarded-For` rightmost hop, `5 LOW` strict header checksum, conflict-state preservation, confirm-bar reset on sign-out, bounded rate-limit maps, parent directory `fsync`); all 7 items closed and regression-tested (`346/346` PASS).

## 5. Operational & Security Notes for Phase G

- Single-hop `--trust-proxy` assumes one trusted reverse proxy (for example, nginx or Caddy) appending the real peer IP to `X-Forwarded-For`.
- Production deployment should set explicit `--cloud-saves-dir` on persistent backed-up storage, `--cloud-save-max-global-bytes`, and TLS/HTTPS so `crypto.subtle` hardware-accelerated SHA-256 is active alongside the pure-JS fallback.
- Final release staging is verified clean (no `--allow-dirty`, zero `-m` revision suffix) with paired GPLv2 Corresponding Source URL pinned to the committed SHA.
