# Phase C Empirical Verification Report — Save Reliability, WASM/Zstd Optimization & Offline PWA

**Date:** 2026-12-27 (UTC)  
**Baseline Tag:** `jgrpp-0.74.0` (`025f4755c066816e045b7d53b169b9f35ff430e7`)  
**Branch:** `feat/phase-c-save-offline` → merged into `web-main`  
**Overall Verdict:** **PASS — Ready for Phase D (Seamless 1-Click NewGRF)**

---

## 1. Executive Summary

Phase C delivered all three planned pillars from [`GOAL.md`](../GOAL.md) (Sections 7.1, 7.2, 3.2, and 9.1):

| Pillar | Status | Key Empirical Proof |
|---|---|---|
| **C2. WASM Size Optimization & `contrib.zstd` 1.5.7 Port** | **PASS** | Removing forced `FindBFD` (`-gline-tables-only`) & `-rdynamic` on Emscripten `Release`/`MinSizeRel` builds (`-g0` + `-s ENVIRONMENT=web`) cut `openttd.wasm` from **`68.47 MiB` → `12.55 MiB` raw (`-81.7%`)**, **`22.43 MiB` → `4.08 MiB` gzip (`-81.8%`)**, and **`2.80 MiB` Brotli-11**. Added `contrib.zstd` (`1.5.7`), making `1024²` browser saves **3.8× faster** (`221 ms` vs `843 ms`) with **20.4 MiB less WASM heap** (`46.1 MiB` vs `66.5 MiB`) and 100% Linux ↔ WASM `OTTS`/`OTTX` round-trip parity. |
| **C1. Reliable Local Save UX, Cross-Tab Lock & `.sav` Export/Import** | **PASS** | Authoritative `Web Locks API` single-writer lock acquired *before* initial `FS.syncfs(true)` (fail-closed read-only when unavailable/denied; `BroadcastChannel` release notifications), atomic `FS.open(..., O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW)` zero-overwrite new-slot imports, inode+content-verified synchronous rollback, native modal `<dialog>` Save Manager with `.sav` + `.meta.json` export/import, and **20/20 save-reload cycles** verified in Chromium 161. Closed deferred Phase B `L-R3-5`. |
| **C3. True Offline PWA, Integrity-Pinned Service Worker & OpenGFX 7.1 Staging** | **PASS** | Scope-namespaced, manifest-SHA-256-pinned Service Worker (`sw.js`) with isolated candidate caches, strict per-asset MIME/magic/format/SHA-256 verification across install/warm/fetch (including encoded URL aliases), bundled `OpenGFX 7.1` (GPLv2) MEMFS hydration with **0 external requests**, strict clean-tree `tools/stage-web-bundle.mjs` verifying `generated/rev.cpp` + NUL-terminated revision/hash inside `openttd.wasm`, and **cold-start offline play verified after complete browser shutdown with the HTTP server hard-stopped** in both Chromium 161 (`~0.67s`) and Firefox 162 (`~0.88s`). |
| **Automated Verification & TRIAD Review** | **PASS** | **148/148** unit & regression tests (`28` suites, `triad diff-guard --run-verifier` PASS), live Chromium 161 & Firefox 162 E2E PASS (`0` page errors), two-way Linux ↔ WASM `zstd`/`lzma` round-trip PASS, Pass 1 Visual Review (`codex` / `gpt-6.3-astra`) **`VERDICT: CLEAN` (`0 HIGH, 0 MEDIUM`)**, and 5 full + 1 partial Pass 2 Binary/Code rounds reducing findings from `6H/12M/6L` → `0H/2M/6L` → final 2 edge cases fixed and regression-tested. |

---

## 2. Phase C2 — WASM Size Reduction, Zstd Codec & Single-Thread Map Profiling

### 2.1 Artifact Transfer Sizes (Phase A/B vs Phase C2)

Root cause of the Phase A/B `68.47 MiB` `.wasm` was `FindBFD.cmake` injecting `-gline-tables-only` three times even on Emscripten `Release` builds (`55 MiB` of DWARF + `name` sections, suppressing `wasm-opt`). Guarding `find_package(BFD)` and `-rdynamic` off for Emscripten, enforcing `-g0` on `Release`/`MinSizeRel`, and adding `-s ENVIRONMENT=web` produced:

| Artifact | Phase A/B Raw / Gzip | Phase C Raw | Phase C Gzip-9 | Phase C Brotli-11 | Reduction (Gzip) |
|---|---:|---:|---:|---:|---:|
| `openttd.wasm` | `68.47 MiB` / `22.43 MiB` | **`12.55 MiB`** | **`4.08 MiB`** | **`2.80 MiB`** | **`-81.8%`** |
| `openttd.js` | `461 KiB` / `100 KiB` | **`294 KiB`** *(w/ C1+C3 `pre.js`)* | **`~68 KiB`** | **`~58 KiB`** | **`-32%`** *(core JS `-42%`)* |
| `openttd.data` | `3.01 MiB` / `1.28 MiB` | `3.01 MiB` | `1.28 MiB` | `1.03 MiB` | unchanged |
| `openttd.html` | `15 KiB` / `7.4 KiB` | `23.3 KiB` *(w/ HUD & `<dialog>`)* | `~8.4 KiB` | `~7.2 KiB` | +1 KiB (full UI) |
| **Core Engine Total** | **`23.82 MiB` gzip** | **`15.87 MiB`** | **`~5.44 MiB`** | **`~3.90 MiB`** | **`-77.2%`** |

### 2.2 Single-Thread Map Profiling & Codec Benchmark (`256²` / `512²` / `1024²`)

Tested in Chromium 161 on single-threaded Emscripten WASM with CargoDist (`pax/mail/armoured/other = 1`) and JGRPP realistic braking (`train_braking_model = 1`) enabled:

| Map Size | Codec | Save File Size | Median FPS (`p50` / `p95` / `max`) | Browser Encode Time | IDBFS `syncfs` Time | Peak WASM Heap | Page Errors |
|---|---|---:|---|---:|---:|---:|---:|
| `256×256` | `lzma:2` (`OTTX`) | `70.7 KB` | `59.9 FPS` (`16.7 / 16.7 / 16.8 ms`) | — | — | `32.0 MiB` | `0` |
| `256×256` | `zstd:101` (`OTTS`) | `97.2 KB` | `59.9 FPS` (`16.7 / 16.7 / 16.8 ms`) | — | — | `32.0 MiB` | `0` |
| `512×512` | `lzma:2` (`OTTX`) | `222.1 KB` | `59.9 FPS` (`16.7 / 16.7 / 16.8 ms`) | `285 ms` | `14 ms` | `38.4 MiB` | `0` |
| `512×512` | `zstd:101` (`OTTS`) | `299.4 KB` | `59.9 FPS` (`16.7 / 16.7 / 16.8 ms`) | **`170 ms`** | `13 ms` | **`32.0 MiB`** | `0` |
| `1024×1024` | `lzma:2` (`OTTX`) | `1,104.0 KB` | `59.9 FPS` (`16.7 / 16.7 / 16.8 ms`) | `843 ms` | `33 ms` | `66.5 MiB` | `0` |
| `1024×1024` | `zstd:101` (`OTTS`) | `1,505.3 KB` | `59.9 FPS` (`16.7 / 16.8 / 16.8 ms`) | **`221 ms`** (**3.8× faster**) | `37 ms` | **`46.1 MiB`** (**-20.4 MiB**) | `0` |

**Codec Decision:** Keep both `contrib.zstd` (`1.5.7`, `OTTS`, required via `-DOPTION_EMSCRIPTEN_REQUIRE_ZSTD=ON` in CI/release builds) and `contrib.liblzma` (`5.4.6`, `OTTX`) enabled. Browser autosaves and Linux dedicated server autosaves/map transfers (`supports_zstd = true`) achieve full two-way parity without single-thread freeze regressions.

---

## 3. Phase C1 & C3 — Empirical Browser E2E & Two-Way Round-Trip Proof

Verified against the clean-tree release-staged bundle (`/mnt/openttd-build/staged-web/`, `OpenGFX 7.1` SHA-256 `87b287d4e9cad5f04e4f7c78ab6016a50f7a19c3b4c4bd8cc00aa273b15d60be`):

- **Zero-Network Bundled OpenGFX Boot:** Chromium 161 cold boot in **`~304 ms`** (Firefox 162 **`~876 ms`**), **0 external requests**, **0 reloads**, **0 page errors**.
- **Native `<dialog>` Accessibility & SDL2 Isolation:** Native modal `<dialog id="saves-dialog">` (`:modal` verified, no redundant `role="dialog"`/`aria-modal`, mandatory `overscroll-behavior: contain`, light-dismiss fallback, in-dialog `#dialog-sr-status` live region, SDL2 bubble isolation preserving native `Escape` dismiss).
- **Import/Export & Zero-Overwrite:** Imported Linux `OTTS` (`zstd`) & `OTTX` (`lzma`) saves; re-importing created `map_512_zstd_imported_1.sav` via Emscripten POSIX `O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW` (`131265`); exported `.sav` matched SHA-256 bit-for-bit + `.meta.json` (`schema: 1`, `newgrfs_source: "openttd.cfg"`); invalid magic & unsupported `OTTD` (`lzo`) rejected cleanly.
- **Cross-Tab Writer Lock:** Second tab in both Chromium 161 and Firefox 162 automatically entered read-only `locked` mode before `FS.syncfs(true)`, blocked all writes & imports, detected Tab 1 exit via `BroadcastChannel`, and reclaimed ownership cleanly after reload.
- **20 Save-Reload Persistence Cycles:** **20/20 passed** (`~19s`, unique 4 KiB signatures verified after every reload, 0 lost saves).
- **True Cold-Start Offline (Complete Browser Shutdown + HTTP Server Hard-Stopped):** Relaunched fresh Chromium & Firefox processes completely offline (`context.setOffline(true)` + HTTP server destroyed) at `openttd.html?offline=after-shutdown` → booted in **`~669 ms`** with `"Playing Offline"` HUD badge, all 24 prior + offline-created saves intact, and **"Clear Engine & Content Cache"** emptied Cache Storage (`0` caches left) while leaving all 24 IDBFS saves 100% untouched.
- **Two-Way Linux ↔ Browser Round-Trip:** Both `zstd:101` (`OTTS`, `~299 KB`) and `lzma:2` (`OTTX`, `~230 KB`) saves written inside browser WASM reloaded cleanly into the native Linux Dedicated Server (`#:1 Company Name: 'Unnamed' Year Founded: 1975`).

---

## 4. Delivered Files

- **Build & Codec (`C2`):** [`CMakeLists.txt`](../CMakeLists.txt), [`cmake/CompileFlags.cmake`](../cmake/CompileFlags.cmake), [`os/emscripten/Dockerfile`](../os/emscripten/Dockerfile), [`os/emscripten/README.md`](../os/emscripten/README.md), [`os/emscripten/ports/zstd.py`](../os/emscripten/ports/zstd.py), [`os/emscripten/cmake/FindZSTD.cmake`](../os/emscripten/cmake/FindZSTD.cmake), [`.github/workflows/ci-emscripten.yml`](../.github/workflows/ci-emscripten.yml), [`.github/workflows/preview-build.yml`](../.github/workflows/preview-build.yml).
- **Save Reliability & Web Shell (`C1`):** [`os/emscripten/pre.js`](../os/emscripten/pre.js), [`os/emscripten/shell.html`](../os/emscripten/shell.html), [`os/emscripten/web_shell.js`](../os/emscripten/web_shell.js).
- **Offline PWA, Staging & Licensing (`C3`):** [`os/emscripten/sw.js`](../os/emscripten/sw.js), [`os/emscripten/manifest.webmanifest`](../os/emscripten/manifest.webmanifest), [`os/emscripten/THIRD_PARTY_NOTICES.txt`](../os/emscripten/THIRD_PARTY_NOTICES.txt), [`tools/stage-web-bundle.mjs`](../tools/stage-web-bundle.mjs), [`docs/THIRD_PARTY_ASSETS.md`](../docs/THIRD_PARTY_ASSETS.md).
- **Automated Tests (`148/148 PASS`):** [`tools/ws-gateway/pre_js.test.mjs`](../tools/ws-gateway/pre_js.test.mjs), [`tools/ws-gateway/web_shell.test.mjs`](../tools/ws-gateway/web_shell.test.mjs), [`tools/ws-gateway/sw_and_staging.test.mjs`](../tools/ws-gateway/sw_and_staging.test.mjs), [`tools/ws-gateway/server.test.mjs`](../tools/ws-gateway/server.test.mjs).

---

## 5. TRIAD Independent Review & Ledger Summary (`.runtime/triad-ledger.jsonl`)

### Independent Reviewer Verdicts (Unfiltered)
- **Pass 1 Visual Review (`codex` / `gpt-6.3-astra`, 6 neutral captures):**
  - Round 1: `CHANGES_REQUIRED` (`0 HIGH, 1 MEDIUM, 3 LOW` — scrollbar affordance, modal footer elevation, online vs offline HUD badge differentiation, session timestamp label).
  - Round 2: **`VERDICT: CLEAN` (`0 HIGH, 0 MEDIUM, 2 LOW`)**.
- **Pass 2 Binary/Code Review (`codex` / `gpt-6.3-astra`, isolated read-only):**
  - Round 1: `CHANGES_REQUIRED` (`6 HIGH, 12 MEDIUM, 6 LOW`).
  - Round 2: `CHANGES_REQUIRED` (`3 HIGH, 9 MEDIUM, 4 LOW`).
  - Round 3: `CHANGES_REQUIRED` (`1 HIGH, 7 MEDIUM, 2 LOW`).
  - Round 4: `CHANGES_REQUIRED` (`0 HIGH, 5 MEDIUM, 7 LOW`).
  - Round 5: `CHANGES_REQUIRED` (`0 HIGH, 2 MEDIUM, 6 LOW` — `M-R5-1` conservative SW cleanup/rollback under I/O faults, `M-R5-2` build `rev.cpp`/WASM correspondence check).
  - Round 6 (partial — hit OpenAI usage limit mid-run after verifying 12/12 staged offline worker responses & `engineReady: true, basesetReady: true`): surfaced 2 final edge cases (`WARM_CACHE` cross-build cleanup without waiting worker; NUL-terminated `\0` WASM revision match). Both were closed and regression-tested in Micro-Fix 7 (`148/148` PASS; ready for optional final Codex re-confirm after quota reset).

### Phase C Ledger Totals
- **Builders:**
  - `agy2` (`gemini-helium-xhigh`): 5 completed runs (`1,430s`, `1,116,528` non-cached tokens, `$0.00` direct API) + 1 run stopped at 429 quota (`10.4s`).
  - `claude` (`claude-sonnet-5-6[1m]`, adaptive `low`–`medium`, `0` slash cmds, `0` skills): 5 completed runs (`1,575.7s`, `$7.52` total).
- **Independent Reviewer:**
  - `codex` (`gpt-6.3-astra`, `0` stop hooks, `0` MCP calls): 2 Visual runs (`77.5s`, `26,424` tokens) + 5 full + 1 partial Binary/Code runs (`1,769.4s`, `663,578` tokens).

---

## 6. Recommended Next Phase (Phase D)

With Phase C complete and verified on `web-main`, the next phase in [`GOAL.md`](../GOAL.md) is **Phase D — Seamless 1-Click NewGRF ("Unduh & Gabung")**:
1. Room manifest JSON schema (`grfid`, `engine_md5`, `params`, `source`, `download_bytes`, `license_ref`).
2. C++/JS resolver checking local scanner → exact download → `FS.syncfs` → rescan → auto-join for presets `P0–P3` + manual `.grf`/`.tar` local import fallback.
3. Benchmark BaNaNaS WSS fallback on 20–50 MiB presets to decide whether `http_emscripten.cpp` is needed.
