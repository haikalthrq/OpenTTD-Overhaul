# Phase A & Phase B Empirical Verification Report — OpenTTD Overhaul

**Date:** 2026-12-26 – 2026-12-27 (UTC)  
**Baseline Tag:** `jgrpp-0.74.0` (`025f4755c066816e045b7d53b169b9f35ff430e7`)  
**Branch:** `spike/phase-ab-multiplayer` → merged into `web-main`  
**Overall Verdict:** **GO — Proceed to Phase C (Save Reliability, Codec Strategy & Offline PWA)**

---

## 1. Executive Summary

Both **Phase A (Baseline Pair Build & Solo Browser Verification)** and **Phase B (Kill-Test Multiplayer over Fixed-Target WSS-to-TCP Gateway)** passed all gate criteria defined in [`GOAL.md`](../GOAL.md) with zero unexpected desyncs, zero browser page errors, and `VERDICT: CLEAN` (`0 HIGH`, `0 MEDIUM`) from isolated cross-family code review.

| Gate | Status | Key Empirical Proof |
|---|---|---|
| **A1. Linux Dedicated Server Build** | **PASS** | Compiled cleanly on Debian 13 (`trixie`) via GCC 14.2.0 (`jgrpp-0.74.0-2-g0cc4b53bd`, OpenGFX 7.1 GPLv2). Native-to-native control handshake (`ClientJoin` → `ServerMapBegin`) verified. |
| **A2. Emscripten 6.0.1 WASM Build** | **PASS** | Compiled cleanly on first attempt via `emscripten/emsdk:6.0.1` + `contrib.liblzma` into `/mnt/openttd-build/build-web` (`21m32s` cold; `47s` incremental with `/mnt/openttd-build/emsdk-cache`). |
| **A3. Solo Browser Boot & IDBFS** | **PASS** | Chromium 161 (`10.20s` cold / `1.02s` warm) & Firefox 162 (`12.86s` cold / `1.17s` warm) booted via `wss://bananas-server.openttd.org/` (`OpenGFX2_Classic-0.9.tar`, `10.85 MiB` at `~1.35 MiB/s`), persisted in IDBFS (`newWS=0` on warm reload). |
| **A4. Native ↔ WASM Savegame Parity** | **PASS** | Default JGRPP Linux disk saves use `OTTX` (`lzma`), not `zstd`, and loaded cleanly into Emscripten WASM (256×256 world rendered at 5th Jan 1970). |
| **B1. Fixed-Target RFC 6455 Gateway + `pre.js` + `shell.html`** | **PASS** | Zero-dependency Node.js binary WS↔TCP gateway (`tools/ws-gateway/server.mjs`), strict `pre.js` config/routing/debug validation + serialized `FS.syncfs`, persistent `shell.html` storage error banner, and 1-line upstream `src/debug.cpp` OOB guard. **47/47 unit & integration tests PASS.** |
| **B2. TLS/WSS & Multiplayer Query** | **PASS** | Live Chromium handshake over TLS `wss://127.0.0.1:18083/ws/test` succeeded (`76 KiB` map transfer); Multiplayer GUI `TCPQueryConnecter` returned green compatible status in `41–81 ms`. |
| **B3. 60-Minute Two-Browser Active Soak Test** | **PASS** | Chromium 161 (Company #2) + Firefox 162 (Company #3) + `SoakRailAI` (`T:2, R:2` with JGRPP realistic braking, PBS signals, CargoDist, `sync_freq=100`) ran **60.05 minutes** (`1970` → `22 Dec 1974`): **0 desyncs**, **0 page errors**, **0 double-`FS.syncfs` warnings**, T=20m Firefox disconnect/rejoin **PASS**, T=40m server `save` + restart + dual rejoin **PASS**, `7.67 MB` relayed cleanly. |
| **B4. 1-NewGRF Multiplayer Check** | **PASS** | `OpenGFX+ Landscape 1.1.2` (`4F472B34`, MD5 `136D889FDAEAA3491F8320248A04425C`, `5.20 MB`): missing NewGRF rejected cleanly (`NewGRF mismatch`); with exact `.tar` installed in IDBFS, Chromium + Firefox both joined simultaneously. |
| **B5. Cross-Family TRIAD Code Review** | **PASS** | Audited independently by Claude Code (`claude-sonnet-5-6[1m]`) and Codex CLI (`gpt-6.3-astra`, 3 rounds), closing all HIGH/MEDIUM findings including an upstream JGRPP `src/debug.cpp` OOB write, ending with **`VERDICT: CLEAN` (0 HIGH, 0 MEDIUM)**. |

---

## 2. Build Toolchain & Artifact Measurements

- **Host environment:** Debian GNU/Linux 13 (`trixie`), 4 vCPU, 54 GiB RAM, Docker 26.1.5, Node.js `v22.23.4`, Python 3.13.5.
- **Storage layout:** Source repo on persistent `/` (`/home/Uniserver/projects/OpenTTD-Overhaul`); all disposable builds, Emscripten cache, `ccache`, Playwright browsers, and soak scratch on Azure ephemeral SSD `/mnt/openttd-build/` (keeping `/` usage minimal).
- **Linux Dedicated Server (`jgrpp-linux-builder:trixie`, GCC 14.2.0, Ninja + ccache):**
  - Linked libraries: `PNG 1.6.48`, `ZLIB 1.3.1`, `LibLZMA 5.8.1`, `LZO 2.10`, `ZSTD 1.5.7`, `CURL 8.14.1` (OpenSSL 3.5.10), `Threads`.
  - Cold compile: `18m30s` (`-j 2` shared with WASM build); incremental rebuild: `~3s`.
  - Binary size: `85 MiB` (unstripped Release).
- **Browser WASM Client (`jgrpp-emsdk:6.0.1`, `emcc 6.0.1`, `contrib.liblzma`):**
  - Linked ports: `liblzma`, `SDL2`, `zlib`, `libpng`, `IDBFS` (`ZSTD`, `LZO`, `Freetype`, `HarfBuzz`, `ICU`, `libcurl`, and `-pthread` absent, matching code audit).
  - Cold compile: `21m32s` (`-j 2`); incremental rebuild with `/mnt/openttd-build/emsdk-cache`: `47s`.

| Artifact | Raw Size | Gzip Size | Notes |
|---|---:|---:|---|
| `openttd.html` | `13.8 KiB` → `15 KiB` | `7.4 KiB` | Added persistent `#syncfs-error` alert + `onSyncFsError` |
| `openttd.js` | `448 KiB` → `461 KiB` | `100 KiB` | Embeds `os/emscripten/pre.js` (`18.3 KiB`) |
| `openttd.data` | `3.01 MiB` | `1.28 MiB` | Preloaded `baseset`, `english.lng`, scripts, docs |
| `openttd.wasm` | `68.47 MiB` | `22.43 MiB` | Contains DWARF debug info (`-Wlimited-postlink-optimizations`); stripping DWARF (`-g0`) is a high-value Phase C size optimization |

---

## 3. Key Empirical Findings (Closing `GOAL.md` P0 Questions)

1. **Emscripten 6.0.1 `SOCKFS` polyfill works out-of-the-box**, and `Sec-WebSocket-Protocol: binary` negotiation on the gateway is **mandatory** for Chromium and Firefox handshakes.
2. **BaNaNaS WSS fallback (`http_none.cpp`) is faster than feared:** Cold bootstrap downloaded `10.85 MiB` (`6f676678-OpenGFX2_Classic-0.9.tar`) over `wss://bananas-server.openttd.org/` in ~8 seconds (`~1.35 MiB/s`, 7,457 WS frames) with zero CORS issues. `http_emscripten.cpp` can remain optional for Phase D unless large presets (>50 MiB) stall.
3. **Concurrent `FS.syncfs` race reproduced and fixed:** Unmodified `pre.js` triggered `warning: 2 FS.syncfs operations in flight at once` during cold bootstrap on both Chromium and Firefox. Adding serialized flush queueing + load-failure protection in `os/emscripten/pre.js` reduced this to `0` warnings across all Phase B runs.
4. **Savegame codec parity clarified (`src/sl/saveload.cpp:3848`):** Default JGRPP Linux disk saves use `OTTX` (`lzma`), which WASM already supports via `contrib.liblzma`. Only explicitly forcing `zstd` (`OTTS`) or network map dumps for `supports_zstd` clients uses `zstd`.
5. **Single-thread fallback verified:** WASM cleanly logged `Failed to start load read thread, reading non-threaded` with no crashes on 256×256 saves; 512²/1024² late-game profiling remains queued for Phase C.
6. **Fresh profile `-n` direct-join requirement:** OpenTTD's `NetworkValidateOurClientName()` rejects an empty default `client_name`, so web room links for brand-new browser profiles will need a default/prompted nickname written to `openttd.cfg` before auto-join (to be wired cleanly in the Phase E launcher).
7. **Upstream JGRPP security bug caught & patched (`src/debug.cpp:259`):** Independent Codex audit discovered that `SetDebugString()` omitted `return;` on `DebugLevelID::END`, causing an out-of-bounds write into `_debug_levels[DebugLevelID::END]` on unknown debug categories. Patched with a 1-line `return;` in `src/debug.cpp` and guarded on the browser side with an exact 18-category allowlist in `os/emscripten/pre.js`.
8. **OpenTTD `[newgrf]` config & byte order nuance:** Confirmed `[newgrf]` entries require `<BIG_ENDIAN_GRFID>|<ENGINE_MD5>|<tar_filename>/<inner_path.grf> =` in the first `[newgrf]` section (duplicate sections are ignored by `IniFile::GetGroup`).

---

## 4. 60-Minute Two-Browser Soak Test Telemetry

- **Setup:** Linux Dedicated Server (`jgrpp-0.74.0-2-g0cc4b53bd-m`, 256×256, `train_braking_model = 1`, CargoDist `pax/mail/armoured = 1`, `sync_freq = 100`, `-d net=3,desync=1`) + `tools/ws-gateway/server.mjs` (`127.0.0.1:18082/ws/test`, strict Origin allowlist) + **Chromium 161** (`ChromeTester`, Company #2) + **Firefox 162** (`FirefoxTester`, Company #3) + `SoakRailAI` (`SoakRailCorp`, Company #1, operating trains with PBS signals + realistic braking and town buses).
- **Duration:** `2026-12-26T23:02:02Z` → `2026-12-27T00:02:48Z` (**60.05 minutes**, advancing `1970` → `22nd Dec 1974`).

| Milestone / Metric | Observed Result |
|---|---|
| Part 1 — TLS/WSS (`wss://`) browser join & map transfer | **PASS** (`299 B` up / `76,051 B` down, `0` rejected upgrades) |
| Multiplayer GUI Server Query (`TCPQueryConnecter`) | **PASS** (`41–81 ms`, green compatible dot) |
| Lockstep Desyncs (`~1,200` checks at `sync_freq = 100`) | **0** |
| Browser Page Errors (Chromium / Firefox) | **0 / 0** |
| Concurrent `FS.syncfs` Warnings | **0** |
| T = 20m — Mid-soak Firefox disconnect & rejoin (`#3`) | **PASS** (Chromium unaffected; Firefox rejoined cleanly) |
| T = 40m — Server `save` + shutdown + restart `-g` + dual rejoin | **PASS** (`soak_checkpoint_40m.sav` loaded; both browsers rejoined `#2`/`#3`) |
| Final Vehicle Activity (`SoakRailCorp`) | `T:2, R:2` active trains & buses running continuously |
| Total Gateway Traffic Relayed | `87,907 B` client→server / `7,672,675 B` server→client (`totalConnections: 6`, `rejectedUpgrades: 0`) |

---

## 5. Delivered Code & TRIAD Orchestration Ledger

### Files Changed / Added
- [`src/debug.cpp`](../src/debug.cpp): 1-line `return;` preventing OOB write on unknown debug category in `SetDebugString()`.
- [`os/emscripten/pre.js`](../os/emscripten/pre.js): Validated URL/`OPENTTD_CONFIG` gateway routing (preserving BaNaNaS unconditionally), strict 18-category debug allowlist, `try/finally` `SOCKFS.createPeer` guard, serialized `FS.syncfs` queue with load-failure protection and storage-specific bootstrap error handling.
- [`os/emscripten/shell.html`](../os/emscripten/shell.html): Persistent `#syncfs-error` alert + `Module.onSyncFsError(err, phase)` and storage-specific `onBootstrapFailed('storage')` guidance.
- [`tools/ws-gateway/server.mjs`](../tools/ws-gateway/server.mjs): Zero-dependency RFC 6455 fixed-target binary WebSocket↔TCP gateway (anti-SSRF, `Sec-WebSocket-Protocol: binary`, slab-backed `ByteQueue`, unified Client→TCP & independent outbound payload/wire backpressure, pre-upgrade/TLS handshake tracking & shutdown cleanup, graceful TCP `finish` drain, structured JSON logs).
- [`tools/ws-gateway/server.test.mjs`](../tools/ws-gateway/server.test.mjs) & [`tools/ws-gateway/pre_js.test.mjs`](../tools/ws-gateway/pre_js.test.mjs): **47/47 automated tests PASS** (`node --test`).

### TRIAD Ledger Summary (`.runtime/triad-ledger.jsonl`)
- **Builder (`agy2`, `gemini-helium-xhigh`):** 5 runs (`1,348s` total, `872,957` non-cached tokens, `$0.00` direct API under subscription).
- **Independent Cross-Family Reviewers:**
  - Claude Code (`claude-sonnet-5-6[1m]`, Round 1): 1 live run (`$0.73`, 0 slash cmds, 0 skills) — uncovered 1 HIGH + 4 MEDIUM.
  - Codex CLI (`gpt-6.3-astra`, Rounds 2–4): 3 live runs (`277,673` tokens, 0 stop hooks, 0 MCP calls) — uncovered upstream `src/debug.cpp` OOB + gateway backpressure/EOF edge cases, closing at **`VERDICT: CLEAN` (`0 HIGH`, `0 MEDIUM`)**.

---

## 6. Recommended Next Phase (Phase C)

With Phase A & B verified **GO**, the next planned slices in [`GOAL.md`](../GOAL.md) are:
1. **C1 — Save UX & Export/Import:** Cross-tab lock (`Web Locks` / `BroadcastChannel`), visible save status indicator, and `.sav` + metadata JSON export/import.
2. **C2 — WASM Size & Codec Optimization:** Benchmark `-g0` release stripping (expected to cut `68.5 MiB` raw / `22.4 MiB` gzip significantly) and confirm `lzma` standardization vs optional `zstd` port, plus 512²/1024² single-thread profiling.
3. **C3 — True Offline PWA:** Service Worker caching `/builds/<build_id>/` + bundled `OpenGFX` for cold-start offline solo play.
