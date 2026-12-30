# Phase F Empirical Verification Report — Browser UX, SDL2 WebAudio + OpenSFX 1.0.3, Server-Side Spectator Lock & First Custom C++/UI Features

**Baseline:** `JGRennison/OpenTTD-patches` `jgrpp-0.74.0`, product branch `web-main` (branched from `b9ec22bdf`)  
**Feature branch:** `feat/phase-f-ux-audio-custom`

## 1. Executive Summary

Phase F delivered all four planned components: F1 browser UX and SDL2 + OpenSFX 1.0.3 WebAudio; F2a C++ server-side spectator lock, closing Phase E §5; F2b per-world Location & Station Bookmarks client UI with zero simulation state; and F3 deterministic `Commands::SetCompanyReserve` with JGRPP `SLXI` persistence. The work uses authentic OpenTTD/JGRPP English copy and classic 0px beveled OpenTTD UI styling.

Independent TRIAD reviews unanimously signed off with **`VERDICT: PASS` (`0 HIGH / 0 MEDIUM / 0 LOW`)** on both Visual (`codex` `gpt-6.3-astra`) and Binary (`claude` `claude-sonnet-5-6[1m]`) audits.

## 2. Delivered Components

1. **F1 — Browser UX Polish & SDL2 + OpenSFX 1.0.3 WebAudio:** Non-pointer-locking RMB viewport and smallmap drag scrolling (`src/window.cpp`, `src/smallmap_gui.cpp`, `src/video/sdl2_v.cpp`), crediting `embeddedt/OpenTTD-modded` commit `883e4ea32`. A classic 30px `#browser-topbar` is docked above `#canvas` (`top: 30px; height: calc(100% - 30px)`) with zero overlap over the native OpenTTD toolbar, canvas cursor hiding (`ottd-cursor-active`), fullscreen toggle, and guarded browser shortcuts. `SoundDriver_SDL` is hardened (`src/sound/sdl2_s.cpp`, `src/sound/sdl_s.h`, `CMakeLists.txt`); cold-start audio is deferred (`-vsdl` without `-snull -mnull`), keeping `SoundDriver_Null` until the user clicks `Sound: Off`. OpenSFX 1.0.3 is staged and cached on demand after SHA-256 verification (`13,291,520` bytes, SHA-256 `531a243c5f0742e34d53704263302bbb847a3dc1e618831097ee940088b7b879`) via `tools/stage-web-bundle.mjs --opensfx`. Service Worker `WARM_CACHE` optional asset handling (`os/emscripten/sw.js`), reload mute persistence (`os/emscripten/web_shell.js`), and CC BY-SA 3.0 / GPL-2.0-or-later / CDDL-1.1 notices (`os/emscripten/THIRD_PARTY_NOTICES.txt`, `docs/THIRD_PARTY_ASSETS.md`) are included.
2. **F2a — Server-Side C++ Spectator Lock (Closing Phase E §5):** A dedicated `network.spectator_port` listener (`src/settings_type.h`, `src/table/settings/network_settings.ini`, `src/network/core/tcp_listen.h`, `src/network/network.cpp`, `src/network/network_server.h`, `src/network/network_server.cpp`) uses OS-kernel `getsockname()` detection and fail-closed `spectator_locked = true` enforcement across `ReceiveClientIdentify`, `ReceiveClientCommand`, and `ReceiveClientMove`. It is compatible with OpenTTD 14 / JGRPP 0.74.0 X25519 + ChaCha20-Poly1305 encryption. Server console commands `lock_spectator` and hardened `move` (`src/console_cmds.cpp`), Emscripten bridge `em_openttd_connect_game_as` (`src/network/network_emscripten_bridge.cpp`), 1-based `#<company>` suffix alignment in `os/emscripten/pre.js`, and Room Service `spectatorPort` allocation with fail-closed `503 spectator_port_unavailable` routing (`tools/room-service/config_template.mjs`, `orchestrator.mjs`, `server.mjs`) are included.
3. **F2b — Per-World Location & Station Bookmarks (Client-Only UI, Zero Sim State):** Read-only C++ Emscripten bridge functions `em_openttd_get_world_view_json` and `em_openttd_scroll_to_tile` (`src/network/network_emscripten_bridge.cpp`), client `localStorage` persistence keyed by `world_key`, and classic OpenTTD `Colours::LightBlue` `<dialog id="bookmarks-dialog">` (`os/emscripten/shell.html`, `os/emscripten/web_shell.js`) with upper-left square close button and full keyboard focus visibility.
4. **F3 — Deterministic `Commands::SetCompanyReserve` + JGRPP `SLXI` Savegame Versioning:** New multiplayer-synchronized `Commands::SetCompanyReserve` (`src/command_type.h`, `src/company_cmd.h`, `src/company_cmd.cpp`, `src/company_base.h`) persists `CompanyProperties::cash_reserve` (clamped `[0, MAX_COMPANY_CASH_RESERVE]`) via `XSLFI_OVERHAUL_COMPANY_RESERVE` (`XSCF_NULL`, version 1) in `src/sl/extended_ver_sl.h`, `src/sl/extended_ver_sl.cpp`, and `SLE_CONDVAR_X` in `src/sl/company_sl.cpp`. A deterministic spending guard in `CheckCompanyHasMoney` (`ExpensesType::Construction | NewVehicles | Property`) and `GetAvailableMoneyForConstruction()` / `GetAvailableMoneyForConstruction(CompanyID)` covers `CMD_NO_TEST` paths (`src/terraform_cmd.cpp`, `src/landscape.cpp`, `src/object_cmd.cpp` `CmdBuildObjectArea` and `CmdPurchaseLandArea`, `src/road_cmd.cpp`, `src/vehicle_cmd.cpp` `CmdDepotMassAutoReplace` and `CmdCloneVehicleFromTemplate`, `src/train_cmd.cpp` `CmdTemplateReplaceVehicle`, `src/tbtr_template_vehicle.cpp`, `src/vehicle.cpp`), while preserving `GetAvailableMoneyForCommand()` for loan repayment in `src/misc_cmd.cpp`. Server/client console command `company_reserve` (`src/console_cmds.cpp`) and in-game controls inside `#bookmarks-dialog` (automatically disabled for spectators) are included.

## 3. Automated Unit, Integration & Live Playwright E2E Verification

Paired Docker builds completed with zero compile/link errors: Linux Dedicated (`jgrpp-linux-builder:trixie`, `85M` binary) and Emscripten WASM (`jgrpp-emsdk:6.0.1`, `13M` `openttd.wasm`, `3.15M` `openttd.data`, `5.33M` OpenGFX 7.1, `13.29M` optional OpenSFX 1.0.3).

`triad diff-guard --run-verifier`: **PASS** (`317/317` unit tests across `37` suites, `0` failures, `0` forbidden/protected violations).

Live Phase F Playwright E2E passed **5/5**:

| Case | Verified result |
|---|---|
| `F1_rmb_scroll_no_pointer_lock_and_ux` | `scrollMode: 2`, viewport `(128, 138) -> (128, 145)` (`7` tiles), `pointerLock: false` |
| `F2_sdl2_opensfx_webaudio_lifecycle` | cold driver `null` -> active `sdl` + OpenSFX; `running` -> muted `suspended` -> resumed `running` |
| `F3_per_world_bookmarks_and_jump` | `worldKey: d49269c8-2f837914-256x256`, saved `(128, 145)`, panned `(131, 159)`, jumped back `(128, 145)` (`distFromTarget: 0`) |
| `F4_cpp_server_spectator_lock_and_adversarial_rejection` | dedicated `spectatorPort` enforced `legitSpectatorCompany: 255` and `tamperedSpectatorRejected: true` |
| `F5_docommand_saveload_latejoin_and_old_save_compat` | initial, reloaded, and late-join reserve `95000`; post-late-join reserve `60000`; `oldPrePhaseFSaveLoadedCleanly: true`; `desyncs: 0` |

Live Phase E regression Playwright E2E passed **6/6**: `lobby_boot_sign_in_solo`, `create_room_modal_validation_preset`, `private_invite_isolation_rotation`, `client_launch_live_join`, `sleep_wake_fresh_ticket_rejoin`, and `zero_secret_leakage` (`40` log entries, `0` secret/ticket leaks).

## 4. Independent TRIAD Review Convergence & Ledger Telemetry

Cycle: `phase-f-v1` (single directed Builder `codex2` `gpt-6-luna`, read-only directed Investigator `agy2` `gemini-helium-xhigh`, Pola B isolated Reviewers).

**Visual Audits (`codex` `gpt-6.3-astra`, 5 desktop 1280×800 captures):** Pass 1: `CHANGES_REQUIRED` (`2 HIGH`, `6 MEDIUM`, `5 LOW`), resolved via 30px `#browser-topbar`, upper-left close button, unclipped bookmark input, `£` formatting, and lighter backdrop. Pass 2 Delta: `CHANGES_REQUIRED` (`0 HIGH`, `0 MEDIUM`, `1 LOW`: disabled reserve input CSS specificity). Pass 3 Delta (`--allow-extra-pass`, user-approved): **`VERDICT: PASS` (`0 HIGH`, `0 MEDIUM`, `0 LOW`)**.

**Binary Audits (`claude` `claude-sonnet-5-6[1m]`):** Pass 1: `CHANGES_REQUIRED` (`1 HIGH` `B-H1` `CMD_NO_TEST` reserve bypass, `2 MEDIUM` `B-M1`/`B-M2`, `14 LOW`). Pass 2 Delta: `CHANGES_REQUIRED` (`1 HIGH`, `CmdPurchaseLandArea`; `2 MEDIUM`, `B-L4` 1-based `#company` off-by-one and `CMD_NO_TEST` vehicle/template paths). Pass 3 Delta (`--allow-extra-pass`, user-approved): **`VERDICT: PASS` (`0 HIGH`, `0 MEDIUM`, `0 LOW`)**.

**Ledger Summary** (`.runtime/triad-ledger-phase-f.jsonl`, prior to report/finalization):

| Role | Runs | Time | Tokens / cost |
|---|---:|---:|---:|
| Investigator (`agy2` Gemini Helium) | 1 | 109.6s | 142,104 tok |
| Builder (`codex2` GPT-6 Luna) | 18 | 4,378.2s | 1,109,289 tok |
| Reviewer Visual (`codex` GPT-6.3 Astra) | 3 | 85.9s | 38,998 tok |
| Reviewer Binary (`claude` Sonnet 5.6) | 3 | 556.0s | 5,623,877 tok, API-equivalent `$2.48` (list-rate estimate, not actual subscription billing) |

## 5. Savegame Compatibility & Operational Notes

**One-way savegame upgrade (`XSLFI_OVERHAUL_COMPANY_RESERVE`):** Pre-Phase-F / stock JGRPP 0.74.0 saves load cleanly with `cash_reserve = 0`. Saves written by Phase F embed `XSLFI_OVERHAUL_COMPANY_RESERVE` (`XSCF_NULL`) in the `SLXI` chunk, so older stock JGRPP 0.74.0 builds without this feature will fail closed when opening Phase F saves.

**Mass autoreplace dry-run gate note:** `CmdDepotMassAutoReplace` gates each vehicle on a dry-run estimate; in edge cases where NewGRF callbacks cause actual replacement cost to exceed the dry-run estimate, a single replacement could dip slightly into the reserve.

**Release hygiene:** Final release bundle staging is verified clean (no `--allow-dirty`, zero `-m` revision suffix) with paired GPLv2 Corresponding Source URL pinned to the committed revision, plus OpenGFX 7.1 and optional OpenSFX 1.0.3 hashes and notices.
