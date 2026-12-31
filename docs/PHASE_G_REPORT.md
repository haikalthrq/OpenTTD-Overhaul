# Phase G — Beta Verification, Observability, Off-Host Backup/Restore, Production Packaging & GPLv2 Release Readiness

**Baseline:** Phase H `90ba4b325` on `web-main`  
**Feature branch:** `feat/phase-g-beta-ops-release`

Phase G adds beta verification, bounded operational telemetry, off-host backup and recovery, and a production container/runbook. Zero UI/HTML/CSS files changed in Phase G; the Visual Pass was skipped per TRIAD Workflow §0.

## 1. Delivered Components

1. **Observability (`tools/room-service/metrics.mjs`, `server.mjs`, `api.mjs`, `store.mjs`, `cloud_saves.mjs`, `metrics.test.mjs`):** Prometheus text exposition at `GET/HEAD /metrics` uses fail-closed constant-time Bearer authentication via `--metrics-token`, with `OPENTTD_METRICS_TOKEN` as the environment fallback. When no token is configured, access is restricted at the socket level to `127.0.0.1`, `::1`, and `::ffff:127.0.0.1`; `X-Forwarded-For` is ignored. Bounded-cardinality metrics cover `openttd_process_uptime_seconds`, `openttd_process_rss_bytes`, `openttd_rooms`, `openttd_active_clients`, `openttd_snapshots_verified`, `openttd_ws_connections_active`, `openttd_ws_connections_inflight`, `openttd_ws_connections_total`, `openttd_ws_upgrades_rejected_total`, `openttd_ws_bytes_relayed_total`, `openttd_cloud_saves_bytes_used`, `openttd_cloud_saves_bytes_cap`, `openttd_cloud_saves_revisions`, `openttd_cloud_saves_gc_*_total`, and `openttd_http_requests_total`. `Number.isFinite` sanitization prevents invalid values; secrets, paths, and usernames are not exposed. Unauthenticated `GET /api/health` returns only `ok`, `service`, `uptime_sec`, `expected_revision`, and `default_build_id`, with zero DB queries. Detailed `rooms` and `cloud_saves` counts require metrics authentication and use a 5s TTL cache.
2. **Off-Host Backup, Verify, Restore & Prune (`tools/ops/backup_and_restore.mjs`, `backup_and_restore.test.mjs`):** Backup uses online SQLite `VACUUM INTO`; SHA-256 and size verified copies of verified snapshots (recording `source_rel_path`); and copies of non-deleted cloud save revisions and manifests. Dangling and live symlinks are refused with `lstatSync`; backup publication uses atomic directory rename. `verify` checks SHA-256 and size, SQLite `PRAGMA integrity_check`, a 1:1 DB-to-manifest cross-check, and OpenTTD save magics (`OTTS`/`OTTX`/`OTTZ`/`OTTN`). Optional `--sample-snapshot-boot` fails closed against an isolated dedicated server, supports `--newgrf-cache-dir`, handles spawn errors, and awaits `SIGTERM`→`SIGKILL` cleanup. `restore` enforces an empty target, refuses symlinks, verifies the full DB, manifests, and hashes, and uses atomic staging with rollback on mid-restore failure. `prune` validates per-command CLI flags and non-negative integer retention values, always retains the newest valid backup, keeps `keepRecent` plus `keepDaily` additional distinct calendar days, and cleans stale `.tmp-backup-*` directories.
3. **Production Packaging & Runbook (`deploy/Dockerfile.platform`, `deploy/docker-compose.prod.yml`, `deploy/Caddyfile.example`, `deploy/env.example`, `docs/DEPLOYMENT.md`, `.gitignore`):** Runtime uses `node:22-trixie-slim` (Debian 13 Trixie ABI matching `jgrpp-linux-builder:trixie`) with JGRPP dedicated runtime libraries `libpng16-16t64`, `zlib1g`, `liblzma5`, `liblzo2-2`, `libzstd1`, `libcurl4t64`, and `ca-certificates`. It runs as non-root UID/GID `10001:10001`, with `/var/lib/openttd` and `/var/backups/openttd` pre-owned. Compose is hardened with `read_only: true`, `cap_drop: ALL`, `no-new-privileges`, `pids_limit: 512`, `mem_limit: 4g`, required `${VAR:?}` variables, a full server directory mount via `OPENTTD_SERVER_DIR`, a backup volume mount, and `OPENTTD_METRICS_TOKEN` passed via environment. Caddy TLS uses `OPENTTD_DOMAIN`, blocks external `/metrics*` with 403, and sets zero COOP/COEP headers.
4. **Cross-Browser Firefox Audio Fix (`os/emscripten/pre.js`, `tools/ws-gateway/pre_js.test.mjs`):** Real Firefox testing found an unbounded `await ctx.resume()` hang that left `#btn-sound` at `Sound: Loading…` when an asynchronous OpenSFX download outlived user activation or lacked a host audio sink. The fix bounds the wait with `settleWithTimeout(promise, 1500)`, clears timers, absorbs late rejections, and exposes `audioResumePending` cleanly.

## 2. Empirical Verification Results

**Pre-release development gate:** `triad diff-guard --run-verifier`: **PASS** (`356 pass, 0 fail`; `1` skipped external OpenGFX unit check, covered live in G4).

**Container smoke test:** `docker build -f deploy/Dockerfile.platform` on `node:22-trixie-slim` completed in `10.7s`. Verified `uid=10001(openttd)`, writable `/var/lib/openttd` and `/var/backups/openttd`, `node v22.24.0`, and clean `/opt/openttd-overhaul/server/openttd -h` execution. `docker compose config --quiet` and `caddy:2-alpine caddy validate` both passed.

**Live Phase G Beta Suite: 5/5 PASS.**

| Case | Verified result |
|---|---|
| `G1` Cross-Browser Parity (Chromium + Firefox) | Join: Chromium `538ms`, Firefox `620ms`. Both verified OpenSFX SDL2 audio activate/mute/resume, non-pointer-locking RMB scroll, Bookmarks, Company Reserve DoCommand (`85000` / `70000`), Cloud Saves dialog, and `0` page errors. |
| `G2` Multiplayer Disruption & Recovery | Firefox WebSocket disconnect → banner → fresh-ticket rejoin; Chromium visibility recovery; room sleep/wake with `2` verified snapshots and `0` desyncs. |
| `G3` Join Reliability & Latency | `20/20` consecutive clean-profile joins; `p50 = 510ms`, `p95 = 535ms`, `max = 564ms` (Beta gate: `<= 15,000ms`). |
| `G4` Observability, Backup, Isolated Boot & Restore | `/metrics` 401/200 authentication enforced; unauthenticated `/api/health` redacted; authenticated health `rooms.ready = 1`; `2` snapshots and `1` cloud revision verified and restored round-trip; isolated dedicated snapshot boot passed. |
| `G5` VPS Capacity Curve (4 vCPU, 54.9 GiB RAM host) | 1 room: `35.1 MiB` total RSS (`35.1 MiB` max), query `p50=54ms / p95=60ms`; 2 rooms: `67.3 MiB` total RSS (`35.1 MiB` max), `p50=52ms / p95=54ms`; 4 rooms: `134.3 MiB` total RSS (`35.1 MiB` max), `p50=47ms / p95=53ms`. A `1024x1024` map probe (`1,524,594` bytes) booted in `253ms` at `44.7 MiB` RSS. |

Clean release paired builds (zero `-m`), clean GPLv2 source archive rebuild (`G6`), and full clean release regression (`G1–G5` + `H` + `F` + `E`) are executed immediately upon committing this release revision.

## 3. Independent TRIAD Binary Audit Summary (`cycle_id: phase-g-v1`)

- **Pass 1 Binary** (`claude-sonnet-5-6[1m]`, full scope, `184.8s`): `CHANGES_REQUIRED` (`7H / 4M / 10L`). Findings included the Bookworm/Trixie ABI mismatch, single-binary mount, `/var/lib/openttd` permissions, missing Caddy `OPENTTD_DOMAIN`, missing `restore` command and strict CLI/prune validation, `OPENTTD_METRICS_TOKEN` environment fallback, dangling symlink check, and health/metrics refinements. All were resolved in `phase_g_revfix_ops` and `phase_g_revfix_deploy`.
- **Pass 2 Binary Delta** (`claude-sonnet-5-6[1m]`, delta scope, `46.6s`): `CHANGES_REQUIRED` (`0H / 2M / 4L`). It confirmed all 7 HIGHs and 4 original MEDIUMs resolved, and flagged two `docs/DEPLOYMENT.md` `verify` flag/placeholder leftovers (`M-new-1`, `M-new-2`), missing HTTP `/metrics` and `/api/health` auth unit tests (`L10 residual`), restore rollback (`L-new-1`), disaster recovery wording (`L-new-2`), and a `readdirSync` `ENOENT` race (`L-new-3`). All 6 were closed in `phase_g_revfix_p2` and verified by `356 pass, 0 fail`. Pass 3 was intentionally not invoked per the TRIAD 2-pass cap.

## 4. Beta Readiness Boundary

Verified on a Linux host: Chromium and Firefox parity; disruption, rejoin, sleep, and wake; `20/20` join latency; capacity curve; backup, verify, restore, and isolated boot; Docker Trixie runtime and Caddyfile validation; and GPLv2 clean archive rebuildability.

The following remain outside automated Linux CI scope and require verification during public Beta launch on the target VPS: Safari/macOS and iOS WebKit manual checks; a multi-hour real human multiplayer soak under real WAN latency and packet loss; real public DNS and Let's Encrypt ACME certificate issuance; and off-host encrypted backup replication to the operator's remote target.
