# Phase D Empirical Verification Report — One-Click NewGRF

**Baseline:** `jgrpp-0.74.0` (`025f4755c066816e045b7d53b169b9f35ff430e7`)  
**Branch:** `feat/phase-d-newgrf-1click`

## 1. Executive Summary

Phase D delivered D1 Room Manifest v1 and the C++/WASM bridge, D2 the one-click resolver and “Unduh & Gabung” consent modal, and D3 local `.grf`/`.tar` fallback, an empirical BaNaNaS WSS benchmark, and the full P0–P3 E2E suite. The recorded Playwright run passed all nine cases. The benchmark supports keeping the built-in WSS transport for v1.

## 2. Delivered Components

- **D1** (`22670b3fe`): `tools/room-manifest/manifest.mjs`, `src/network/network_emscripten_bridge.cpp`, `src/newgrf_config.{h,cpp}`, the M6 `http_response_index == -2` guard in `src/network/network_content.cpp`, and `window.openttdNewGRF` in `os/emscripten/pre.js`.
- **D2** (`d8a43f70f`, `470853a47`): `checkStorageQuota()`, `prepareRoomJoin()`, `executeRoomJoin()`, `<dialog id="newgrf-join-dialog">`, `<progress id="newgrf-progress-bar">`, and the C++ `lookup_still_active` and `download_generation` guards.
- **D3**: `importLocalNewGRF()` with quota checking, USTAR validation, atomic `.part` rename, SHA-256 deduplication, `flushStorage()` rollback and `rescanNewGRFs()`; inline `<form id="newgrf-manual-import-form">`; `tools/ws-gateway/benchmark_bananas_wss.mjs`, `tools/ws-gateway/phase_d_e2e.mjs`, and `tools/ws-gateway/phase_d_tools.test.mjs`.

## 3. Empirical BaNaNaS WSS Benchmark

The live catalog queried directly over `wss://bananas-server.openttd.org/` contained **1,314 NewGRFs**. Measurements used the built-in WSS path via `http_none.cpp`.

| Preset | Packages and size | Lookup | Download | Flush | Rescan + verify | Total execute |
|---|---|---:|---:|---:|---:|---:|
| P1 | OpenGFX+ Road Vehicles 0.4.1, `4f472b32`, 110,834 B, GPL v2 | 1,118 ms | 718 ms | 12 ms | 33 ms | 0.76 s |
| P2 | ISR/DWE-style Objects `504a0013` (1,267,711 B), CZTR Truck set `4d490203` (22,850,005 B), transitive ISR-style dock `504a0103` (18,382 B); total 24,136,098 B / 23.02 MiB | 557 ms | 12,998 ms | 122 ms | 47 ms | 13.17 s |

P1's warm second visit made **0 re-downloads**. P2 achieved **1.748 MiB/s** with **0 errors**. A 62 s consent idle test recorded `preIdleDisconnected: true` and successful recovery.

The architectural decision for `GOAL.md` §6.1 is **`keep_builtin_wss`**: the measured built-in WSS path comfortably exceeds the ≤60 s / ≥0.5 MiB/s target for 20–50 MiB presets. `http_emscripten.cpp` (`fetch`) is not needed for v1.

## 4. Playwright E2E Verification

The recorded run passed **9/9** cases:

| Case | Result | Time |
|---|---|---:|
| `P0_zero_newgrf_live_join` | PASS | 1.42 s |
| `P1_empty_profile_and_warm_cache_2nd_visit` | PASS | 8.25 s |
| `P2_multi_package_dependency_and_params` | PASS | 14.67 s |
| `P3_private_manual_import_ui_recovery` | PASS | 1.96 s |
| `same_grfid_different_md5_preserves_old` | PASS | 3.46 s |
| `interrupted_download_partial_preservation` | PASS | 3.27 s |
| `quota_insufficient_blocks_cleanly` | PASS | 0.89 s |
| `world_generation_changed_mid_download` | PASS | 1.19 s |
| `offline_warm_cache_zero_network` | PASS | 2.44 s |

## 5. Security, Licensing and Isolation

Host private NewGRFs are never automatically uploaded. Redistributable downloads enforce same-origin requests with `redirect: 'error'`, SHA-256 and `download_bytes` checks. TAR validation rejects traversal and symlinks. A `cache: 'no-store'` `world_generation` check runs before connection. Both downloads and local imports preserve 32 MiB of save headroom. Linux dedicated and WASM builds use paired revision verification.

## 6. Verification and Independent Review

Verification included unit tests, paired Docker Linux and Emscripten WASM builds, the WSS benchmark and the nine-case Playwright suite above. Independent TRIAD Visual (`codex`, `gpt-6.3-astra`) and Binary (`claude-sonnet-5-6[1m]`) reviews covered D1, D2 and D3. Final D3 polish addresses the four LOW Binary R2 notes with regression coverage.
