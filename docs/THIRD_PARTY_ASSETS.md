# Third-Party Assets & GPLv2 Inventory

This document satisfies the mandatory asset and licensing inventory defined in [`GOAL.md`](../GOAL.md) Section 3.2 for **OpenTTD Overhaul** (an independent community fork based on JGR's Patch Pack & OpenTTD).

> **Operational Notice:** This inventory is a technical compliance record, not formal legal advice. Any asset whose license, attribution, or redistribution right is unclear **must not** be staged into a published bundle or mirrored to a CDN.

---

## 1. Asset & Dependency Inventory

| nama | versi | asal | penulis | lisensi | hak mirror | kewajiban source | bukti | status |
|---|---|---|---|---|---|---|---|---|
| **OpenTTD** | Base of `jgrpp-0.74.0` | https://github.com/OpenTTD/OpenTTD (via upstream JGRPP) | OpenTTD Team & contributors (`CREDITS.md`) | `GPL-2.0-only` | Ya (dengan kepatuhan GPLv2) | Wajib sediakan arsip source persis versi yang dirilis + semua modifikasi lokal & skrip build | `COPYING.md`, `CREDITS.md`, tag `jgrpp-0.74.0` (`025f4755c066816e045b7d53b169b9f35ff430e7`) | **APPROVED** |
| **JGR's Patch Pack (JGRPP)** | `0.74.0` | https://github.com/JGRennison/OpenTTD-patches/releases/tag/jgrpp-0.74.0 | Jonathan G. Rennison (`JGRennison`) & contributors | `GPL-2.0-only` | Ya (dengan kepatuhan GPLv2) | Wajib sediakan arsip source persis versi yang dirilis (termasuk seluruh patch lokal fork) | `COPYING.md`, `jgrpp-changelog.md`, commit `025f4755c066816e045b7d53b169b9f35ff430e7` | **APPROVED** |
| **OpenGFX** | `7.1` | https://www.openttd.org/downloads/opengfx-releases/7.1 | OpenGFX Team / OpenTTD community | `GPL-2.0-only` | Ya (pinned SHA-256) | Wajib cantumkan atribusi & tautan source OpenGFX 7.1 yang sesuai | `opengfx-7.1.tar`, `5,335,040` bytes, SHA-256 `87b287d4e9cad5f04e4f7c78ab6016a50f7a19c3b4c4bd8cc00aa273b15d60be`, staged via `tools/stage-web-bundle.mjs` | **APPROVED** |
| **liblzma (XZ Utils)** | `5.4.6` *(note: embedded `config_h` macro still prints `5.4.0`)* | https://github.com/tukaani-project/xz/releases/download/v5.4.6/xz-5.4.6.tar.xz | Lasse Collin & Tukaani Project contributors | `Public Domain` *(note: `os/emscripten/ports/liblzma.py` metadata still lists `LGPL-2.1`)* | Ya (kompilasi ke WASM) | Pertahankan notice Public Domain / atribusi & tautan/arsip source XZ Utils `5.4.6` beserta port script | `os/emscripten/ports/liblzma.py`, `os/emscripten/THIRD_PARTY_NOTICES.txt`, SHA-512 `495cc890d25c075c927c907b77e60d86dd8a4c377cea5b1172c8e916984149a7bb5fb32db25091f7219346b83155b47e4bc0404cc8529d992014cd7ed0c278b7` | **APPROVED** |
| **zstd (Zstandard)** | `1.5.7` | https://github.com/facebook/zstd/releases/download/v1.5.7/zstd-1.5.7.tar.gz | Meta Platforms, Inc. & affiliates / Yann Collet & Zstandard contributors | `BSD-3-Clause` / `GPL-2.0-only` (dual) | Ya (kompilasi ke WASM) | Pertahankan notice hak cipta verbatim BSD-3-Clause & tautan/arsip source zstd `1.5.7` beserta port script | `os/emscripten/ports/zstd.py`, `os/emscripten/cmake/FindZSTD.cmake`, `os/emscripten/THIRD_PARTY_NOTICES.txt`, SHA-512 `b4de208f179b68d4c6454139ca60d66ed3ef3893a560d6159a056640f83d3ee67cdf6ffb88971cdba35449dba4b597eaa8b4ae908127ef7fd58c89f40bf9a705` | **APPROVED** |
| **Emscripten port: SDL2** | `2.32.10` (`emscripten/emsdk:6.0.1`, `-sUSE_SDL=2`) | https://github.com/libsdl-org/SDL (via Emscripten Ports) | Sam Lantinga & SDL contributors | `Zlib` | Ya (linked into WASM binary) | Pertahankan notice lisensi SDL2; rebuild reproducible lewat `emsdk:6.0.1` | `os/emscripten/Dockerfile`, `os/emscripten/cmake/FindSDL2.cmake`, `os/emscripten/THIRD_PARTY_NOTICES.txt` | **APPROVED** |
| **Emscripten port: zlib** | `1.3.2` (`emscripten/emsdk:6.0.1`, `-sUSE_ZLIB=1`) | https://github.com/madler/zlib (via Emscripten Ports) | Jean-loup Gailly & Mark Adler | `Zlib` | Ya (linked into WASM binary) | Pertahankan notice lisensi zlib; rebuild reproducible lewat `emsdk:6.0.1` | `os/emscripten/Dockerfile`, `os/emscripten/cmake/FindZLIB.cmake`, `os/emscripten/THIRD_PARTY_NOTICES.txt` | **APPROVED** |
| **Emscripten port: libpng** | `1.6.58` (`emscripten/emsdk:6.0.1`, `-sUSE_LIBPNG=1`) | https://www.libpng.org/pub/png/libpng.html (via Emscripten Ports) | Glenn Randers-Pehrson, Cosmin Truta & libpng contributors | `libpng` (`Libpng` / `PNG Reference Library License v2`) | Ya (linked into WASM binary) | Pertahankan notice lisensi libpng; rebuild reproducible lewat `emsdk:6.0.1` | `os/emscripten/Dockerfile`, `os/emscripten/cmake/FindPNG.cmake`, `os/emscripten/THIRD_PARTY_NOTICES.txt` | **APPROVED** |
| **OpenTTD TrueType Fonts** (`OpenTTD-Mono.ttf`, `OpenTTD-Sans.ttf`, `OpenTTD-Serif.ttf`, `OpenTTD-Small.ttf`) | `v0.9.1` | https://github.com/OpenTTD/OpenTTD-TTF | Richard Wheeler (`Zephyris`) | `SIL Open Font License 1.1` *(embedded in all four `.ttf` files; `media/baseset/OpenTTD-font.md` also notes `GPL-2.0`)* | Ya (bundled in `openttd.data`) | Pertahankan atribusi & lisensi font di `THIRD_PARTY_NOTICES.txt` dan source repo | `media/baseset/OpenTTD-*.ttf`, `media/baseset/OpenTTD-font.md`, `os/emscripten/THIRD_PARTY_NOTICES.txt` | **APPROVED** |

---

## 2. Explicit Prohibitions (BANNED Assets)

1. **Commercial *Transport Tycoon Deluxe* (TTD) assets are strictly banned.** Original copyrighted TTD graphics, sound effects, and music (`trg1r.grf`, `trgc*.grf`, `trgh*.grf`, `trgi*.grf`, `trgt*.grf`, `sample.cat`, `*.gm`, and equivalent DOS/Windows files) must **never** be bundled into `openttd.data`, staged by `tools/stage-web-bundle.mjs`, committed to this repository, or mirrored on any project CDN.
2. **Unverified NewGRFs, fonts, AIs, GameScripts, and base sets are banned from mirroring.** Third-party content whose redistribution license has not been individually verified and recorded in the table above as `APPROVED` must **never** be automatically uploaded, rehosted, or cached onto a project CDN. Players who hold legitimate local copies may import them manually.

---

## 3. Pre-Release GPLv2 Checklist (WASM Binary Distribution)

Because downloading `openttd.wasm` and glue `openttd.js` distributes compiled GPLv2 executables to players:

- [ ] Publish an exact tagged source archive matching the live `build_id` (including all local edits, `os/emscripten/*`, `CMakeLists.txt`, `tools/stage-web-bundle.mjs`, and port definitions). A link to a moving branch is insufficient.
- [ ] Stage with an immutable source link: `tools/stage-web-bundle.mjs --source-commit <40-hex> --source-url <https archive URL>` (default: `git rev-parse HEAD` and the GitHub archive of that commit). The values are recorded as `corresponding_source` in `build-manifest.json`, stamped into the staged `THIRD_PARTY_NOTICES.txt`, and bound to the footer link. Both staging and the web shell only accept an `https` URL without credentials or fragment, whose path ends in `.tar.gz`, `.tgz`, `.tar.xz` or `.zip` and contains the exact 40-hex lowercase commit; tag-only (`/archive/refs/tags/...`) URLs, binary downloads and release assets that do not name that commit are rejected. Commit and push first: staging **fails** (exit 1) when the git working tree has uncommitted or untracked changes. Staging also **fails** unless `<build-dir>/generated/rev.cpp` reports an unmodified tree at that same commit and `openttd.wasm` embeds the commit hash and revision string, so rebuild after committing. `--allow-dirty` is for local development previews only; it sets `corresponding_source.dirty_working_tree` in `build-manifest.json` and stamps a `[DEVELOPMENT BUILD — DIRTY WORKING TREE]` notice, and such a bundle must not be published.
- [ ] Link **"Source Code (GPLv2)" and OpenGFX 7.1 (GPLv2) attribution visibly in the web UI (see `os/emscripten/shell.html` footer).
- [ ] Preserve all copyright headers, `COPYING.md`, `CREDITS.md`, warranty disclaimers, and modification dates.
- [ ] Clearly identify the deployment as an *independent community fork based on JGR's Patch Pack & OpenTTD* without claiming official endorsement.
- [ ] Keep separate backend services (room API, auth, WSS gateway) clean of linked/copied GPLv2 engine code.
- [ ] Verify the published source archive downloads anonymously, contains no secrets/saves/production configs, and rebuilds cleanly in an isolated container matching the live version string.
