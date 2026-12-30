# Phase E Empirical Verification Report — Create Room, Process Orchestrator, Ticketed WSS Gateway & Web Lobby

**Baseline:** `jgrpp-0.74.0` (`025f4755c066816e045b7d53b169b9f35ff430e7`)  
**Branch:** `feat/phase-e-create-room-lobby`

## 1. Executive Summary

Phase E delivered a zero-dependency Node.js v22 Managed Hosted Room backend using built-in `node:sqlite` (`tools/room-service/`), a Process Orchestrator with a live TCP `ServerGameInfo` readiness gate, verified snapshots, idle auto-sleep/wake and crash recovery, and a continuous-framing, ticketed anti-SSRF WSS-to-TCP gateway (`tools/ws-gateway/server.mjs`). It also delivered the Indonesian desktop Web Lobby (`tools/web-lobby/`) and thin browser client ticket handoff with reconnect overlay (`os/emscripten/{pre.js,web_shell.js,shell.html}`).

The backend and lobby are staged under `tools/room-service/` and `tools/web-lobby/` for single-branch integration and clean E2E verification with paired builds. The backend remains decoupled from GPLv2 C++ engine code over network and process boundaries (`GOAL.md` §3.2, §4.2) and can be split into standalone `openttd-overhaul-web` at any time.

## 2. Delivered Components

- **E1 — Room API, Presets & SQLite Store:** `tools/room-service/{presets.mjs,store.mjs,api.mjs,store_and_api.test.mjs}`. Validated presets (`p0-vanilla`, `p1-ogfx-rv`, `p2-multi-trucks`) share `candidateNewgrfNames`. Transactional `POST /api/rooms` supports `Idempotency-Key` (`201`/`200`/`409`), per-owner and global active-room caps (`429`), per-IP auth rate limits (`429` + `Retry-After`), and expiring session tokens. Public/private isolation returns `404` for unauthorized private rooms. Invite rotation and revocation invalidate prior invite-granted memberships (`granted_invite_version`) and unconsumed tickets; member removal uses `DELETE /api/rooms/:id/members/:userId`, and deletion uses `DELETE /api/rooms/:id` with `deleted_at`. Roles are explicitly separated (`room_owner`, `server_admin`, `player`, `spectator`, `company_owner`); downgrade-only `role_preference` does not permanently lock public players out. Short-lived, single-use `query_ticket` and `join_ticket`, default same-origin enforcement, and `sanitizePublicError` path scrubbing are included.
- **E2 — Process Orchestrator & Snapshot Lifecycle:** `tools/room-service/{game_query.mjs,config_template.mjs,orchestrator.mjs,orchestrator.test.mjs}`. The live TCP `ServerGameInfo` parser (`v1..v7`) verifies `dedicated === true`, paired `serverRevision`, and the NewGRF manifest before `ready`. Templated `openttd.cfg` sets `server_game_type = local` and `server_admin_port = 0`, with sanitized INI. A single-writer SQLite `world_id` lock, per-world operation serialization, and `reconcileOnStartup()` protect lifecycle operations. Non-root execution uses `prlimit` (`--fsize`, `--nofile`); the Docker non-root container spec applies `--cpus`, `--memory`, `--pids-limit`, `--read-only`, `--cap-drop=ALL`, and `uid/gid > 0`.

  Initial baseline snapshots, five-minute autosaves, and `pre_sleep` snapshots require both exact filename stdout confirmation (`Map successfully saved to`) and disk stability/SHA-256 verification. Sleep transitions `idle → saving → sleeping` after a live query and activity re-check; concurrent wake requests are queued. Wake and crash recovery try verified snapshots newest-to-oldest, refuse blank-map fallback once `has_been_ready === 1` (`world_id` protection), and seed restores with `source_snapshot_id`. Restart-loop halt, `EPIPE` stdin guard, and immediate target clearing on lock-renewal loss are included.
- **E3 — Ticketed Anti-SSRF Gateway, Unified Server, Web Lobby & Client Handoff:** `tools/ws-gateway/server.mjs`, `tools/room-service/server.mjs`, `tools/web-lobby/{index.html,lobby.css,lobby.js}`, `os/emscripten/{pre.js,web_shell.js,shell.html}`, and `gateway_integration.test.mjs`, `lobby.test.mjs`, `client_handoff.test.mjs`, `phase_e_e2e.mjs`. The gateway uses a loopback-allowlisted target resolver and continuous OpenTTD packet-header framing filter. `clientPacketFilter` rejects any non-`ClientGameInfo` packet on `query` tickets for the whole connection, including a second packet. `expectedRevision` is derived automatically from the dedicated binary and fails closed; TLS CLI flags are `--tls-cert` and `--tls-key`. Async Brotli quality-4/Gzip `.wasm` compression serves `application/wasm` with `Vary: Accept-Encoding` and zero COOP/COEP headers.

  The Modern Web Guidance dark-mode Indonesian Lobby includes `<dialog closedby="any">`, post-interaction `:user-invalid` and ARIA sync, `Kelola Ruang` warning/destructive separation, honest localhost invite framing, and zero `innerHTML`. The thin WASM client provides the `window.openttdRoomSession` router, `#room=` handoff, compact multiplayer HUD (`Terhubung`/`Terputus | Lobi | Simpanan`), and centered recovery card.

## 3. Automated Unit, Integration & Live Playwright E2E Verification

`triad diff-guard --run-verifier`: **PASS — 294/294 tests** (35 suites, 0 failed, 0 skipped, 0 workspace mutations), covering full Phase B/C/D regression and all Phase E suites.

The live six-case Playwright E2E (`tools/room-service/phase_e_e2e.mjs`) against paired Linux dedicated server and Emscripten WASM client passed **6/6**, with 0 unexpected browser errors in every case. The real `query_ticket` and `join_ticket` log-redaction audit covered 8 captured secrets, 4 ticket values, and 39 log entries.

| Case | Result |
|---|---|
| `lobby_boot_sign_in_solo` | PASS |
| `create_room_modal_validation_preset` | PASS |
| `private_invite_isolation_rotation` | PASS |
| `client_launch_live_join` | PASS |
| `sleep_wake_fresh_ticket_rejoin` | PASS |
| `zero_secret_leakage` | PASS |

## 4. Independent TRIAD 2-Pass Review & Hardening Summary

The builder was a single non-parallel `codex2` `gpt-6-luna` (`directed`, `high..max` adaptive, `low` for mechanical fixes). Pass 1 Visual (`codex` `gpt-6.3-astra`) found 2 HIGH, 8 MEDIUM, and 6 LOW findings; all were resolved. Pass 2 Visual Delta verified 0 HIGH, 0 MEDIUM, and 1 LOW (`N-01`, Create Room modal vertical fit/scroll cue); it was resolved so all Create Room fields and the footer fit cleanly within `1280×800`.

Pass 1 Binary (`claude-sonnet-5-6[1m]`) found 7 HIGH, 8 MEDIUM, and 8 LOW findings; all were hardened. Pass 2 Binary Delta verified closure of R1 findings and found 1 HIGH (`N1`, deleted room wakeable), 2 MEDIUM (`N2`, spectator lock-in on public room; `N3`, multi-packet query ticket bypass), and 3 LOW (`N4–N6`). All six were closed with dedicated regression tests; final verification passed **294/294** and **6/6** E2E.

## 5. Known Operational Scope Notes for Next Phases

Server-side C++ enforcement that locks spectator tickets strictly to `COMPANY_SPECTATOR`, including against modified clients, belongs to Phase F when engine patches resume; client-side `#255` routing is active in Phase E. Production deployment should run behind TLS (`--tls-cert`/`--tls-key` or reverse proxy), set explicit `--allowed-origins`, and stage verified NewGRFs via `--newgrf-cache-dir` for `p1-ogfx-rv` and `p2-multi-trucks`.
