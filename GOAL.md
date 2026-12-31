# GOAL — OpenTTD Overhaul (Fork Web JGRPP)

**Kajian kelayakan, keputusan arsitektur, dan rencana eksekusi · 27 Desember 2026**  
**Status:** Layak untuk prototipe (*GO — Prototype First*), belum teruji untuk produksi  
**Repositori:** [haikalthrq/OpenTTD-Overhaul](https://github.com/haikalthrq/OpenTTD-Overhaul) (fork dari [JGRennison/OpenTTD-patches](https://github.com/JGRennison/OpenTTD-patches))  
**Baseline terkunci:** Branch `web-main` dari tag [jgrpp-0.74.0](https://github.com/JGRennison/OpenTTD-patches/releases/tag/jgrpp-0.74.0) (commit `025f4755c066816e045b7d53b169b9f35ff430e7`)

---

## 1. Visi Produk & Keputusan Inti

Pengalaman yang dituju sederhana dari sisi pemain: seseorang membuka website di browser desktop, menekan **Create Room**, memilih preset/aturan, lalu membagikan tautan. Temannya membuka tautan di browser baru, melihat daftar & ukuran konten yang dibutuhkan, menekan **Unduh & Gabung** sekali, lalu keduanya bermain di dunia JGRPP yang sama dengan fitur custom milik proyek ini. Pemilik room boleh menutup tab tanpa mengeluarkan pemain lain, dan besok mereka dapat melanjutkan dunia yang sama. Pemain solo dapat bermain offline setelah persiapan awal, menyimpan lokal dengan andal, mengekspor `.sav`, atau mencadangkannya ke cloud save terbatas.

### Empat Tujuan Utama (Berbasis JGRPP)

1. **Menambah fitur sendiri/custom** di atas basis JGR's Patch Pack (JGRPP).
2. **Multiplayer stabil**: hosted, online, dan **Create Room** dengan pemulihan dunia.
3. **NewGRF seamless 1 klik** bagi client untuk menyesuaikan kebutuhan konten host (seperti alur OpenTTD asli, tetapi diringkas menjadi satu tombol konfirmasi).
4. **Fully playable via browser** dengan dukungan **local/offline save** dan **cloud save terbatas**.

### Keputusan Arsitektur untuk Versi Pertama (v1 — Beta Managed Desktop)

- **Gunakan [JGRennison/OpenTTD-patches](https://github.com/JGRennison/OpenTTD-patches) sebagai upstream langsung**, mulai dari tag [jgrpp-0.74.0](https://github.com/JGRennison/OpenTTD-patches/commit/025f4755c066816e045b7d53b169b9f35ff430e7) — bukan fork [embeddedt/OpenTTD-modded](https://github.com/embeddedt/OpenTTD-modded).
- **Bangun dua artefak berpasangan dari commit yang sama:** klien **WebAssembly (WASM)** untuk browser pemain dan **Linux Dedicated Server** untuk setiap room aktif.
- **Fokus multiplayer v1 pada Managed Hosted Room:** tombol **Create Room** meminta backend menyalakan satu proses/container dedicated server Linux terisolasi yang dijembatani gateway WSS-to-TCP.
- **Ruang lingkup di luar v1 (ditunda ke v2+):**
  - *Host murni dari tab browser PC pemain tanpa install* (risiko teknis sangat tinggi: rombak listener C++ ke relay/WebRTC, browser tab sleep, bottleneck uplink saat transfer peta).
  - *Join ke seluruh server publik JGRPP pihak ketiga secara universal* (bertentangan langsung dengan Tujuan #1 karena modifikasi simulasi/revisi C++ memutus pemeriksaan versi exact; jika kelak diinginkan, perlu dual-build client terpisah dan gateway terkurasi agar tidak menjadi open TCP proxy).
  - *Self-host via PC/VPS pemain* (masuk jalur v2 dengan paket container + konektor keluar terautentikasi).
  - *Kesetaraan penuh ponsel/tablet (touch UI)* dan *layanan 24 jam penuh untuk setiap room gratis*.
- **Eksperimen penentu (Kill-Test / Spike #1):** Sebelum membangun akun, desain lobby penuh, atau cloud save, buktikan terlebih dahulu bahwa **dua browser berbeda (Chrome & Firefox)** dapat terhubung ke **satu dedicated server Linux** lewat **satu gateway WSS-to-TCP tetap**, bermain 60 menit memakai fitur khas JGRPP, lalu putus-sambung dan reload dari save **tanpa desync**.

> **Catatan Kejujuran Status:** Dokumen ini disusun berdasarkan audit source code, rilis, workflow CI, dan proyek pembanding pada 26–27 Desember 2026. Belum ada kompilasi WASM/native, sesi multiplayer nyata, benchmark VPS, atau uji langsung BaNaNaS dari origin produksi. Seluruh target angka kapasitas, kuota, dan durasi adalah patokan awal yang wajib direvisi setelah data eksperimen tersedia.

### Matriks Kelayakan (Feasibility Scorecard)

| Sasaran | Kelayakan | Dasar & Batas Realistis |
|---|---|---|
| Fitur custom di website (lobby, preset, UX overlay) | **Tinggi** | Terpisah dari simulasi C++; bisa berevolusi cepat tanpa memutus save/protokol. |
| Perubahan gameplay C++ (fitur kecil–menengah) | **Tinggi–Menengah** | Kendali penuh di fork. Perubahan simulasi wajib deterministik (`DoCommand`) dan terversi di format save. |
| Single-player desktop di browser (Chrome/Edge/Firefox) | **Tinggi** *(prototipe)* | Toolchain Emscripten, SDL2, dan IDBFS sudah ada. Audio default mati (`-mnull -snull`) dan bootstrap offline perlu pekerjaan tambahan. |
| Multiplayer antarbrowser via Dedicated Server sendiri | **Menengah–Tinggi** *(setelah Spike #1 lolos)* | Jalur WSS-to-TCP punya preseden kuat. Determinisme WASM32 vs Linux x86_64 pada JGRPP 0.74.0 adalah hal #1 yang harus dibuktikan. |
| Create Room privat/publik, undangan, sleep/wake | **Menengah–Tinggi** *(pasca-Spike #1)* | Butuh orchestrator proses, isolasi resource, kunci penulis tunggal per dunia, dan snapshot otomatis. |
| NewGRF 1 klik untuk preset/paket BaNaNaS terverifikasi | **Menengah–Tinggi** | Engine mendukung exact `GRFID + MD5` dan `wss://bananas-server.openttd.org/`. Perlu uji kecepatan fallback WSS vs tambah HTTP client Emscripten. |
| NewGRF 1 klik untuk semua file lokal/privat host | **Tidak bisa dijamin** | File privat/hilang atau tanpa izin redistribusi tidak boleh di-mirror otomatis; sediakan impor file lokal manual. |
| Save lokal andal, ekspor/impor `.sav` | **Tinggi** | IDBFS sudah terpasang; wajib perbaiki error handling `FS.syncfs`, cegah konflik multi-tab, dan samakan codec `zstd`/`lzma`. |
| Main solo offline sejati setelah persiapan awal | **Menengah–Tinggi** | Butuh Service Worker untuk bundle engine + `OpenGFX` + bahasa + dependensi dunia agar bebas bootstrap online. |
| Cloud save terbatas (upload manual + deteksi konflik) | **Tinggi** | Mudah dibangun di backend dengan kuota slot/ukuran ketat dan pemisahan objek privat per akun. |
| Self-host dari PC/VPS pemain (Docker + konektor) | **Menengah** *(target v2)* | Memerlukan container server + konektor keluar terautentikasi; room berhenti saat mesin host mati. |
| Host murni dari tab browser / join semua server publik lain | **Rendah** *(di luar v1)* | Biaya engineering besar dan bertabrakan dengan isolasi revisi fork custom. |
| Mobile/touch setara desktop | **Belum terbukti** *(di luar v1)* | Jalur UX, input, dan anggaran RAM terpisah; jangan dijanjikan di beta desktop. |

---

## 2. Bukti Source Code, Proyek Pembanding & Temuan Audit

### 2.1 Evaluasi Upstream & Proyek Pembanding

| Sumber / Referensi | Temuan Terverifikasi | Implikasi Proyek |
|---|---|---|
| [JGRPP v0.74.0](https://github.com/JGRennison/OpenTTD-patches/releases/tag/jgrpp-0.74.0) (`025f4755c0`) | Rilis 6 Des 2026. Cabang `jgrpp` di upstream dan di `haikalthrq/OpenTTD-Overhaul` sudah maju ke `b6d3d32de5` (25 Des 2026). Patchpack adalah versi game terpisah; save tidak kompatibel dengan vanilla. | Kunci `web-main` pada tag `jgrpp-0.74.0` agar build selalu bisa direproduksi, sementara branch `jgrpp` dibiarkan bersih sebagai cermin upstream. |
| [embeddedt/OpenTTD-modded](https://github.com/embeddedt/OpenTTD-modded/blob/28c2587a6295ecf41e92b0a9e40f05c201be90d2/README.md) | Berbasis JGRPP 0.59.1, memiliki [demo web](https://embeddedt.github.io/OpenTTD-modded/), tetapi **resmi dihentikan pemeliharaannya pada 2026** karena berat mengikuti refactor upstream. `os/emscripten/pre.js`-nya identik dengan JGRPP. | Jangan jadikan induk repo. Pelajari/port fitur berguna satu per satu dengan kredit—khususnya **default mouse scroll RMB tanpa pointer lock untuk web** dan referensi CI [.github/workflows/deploy.yml](https://github.com/embeddedt/OpenTTD-modded/blob/stock_jgr/.github/workflows/deploy.yml). |
| [nettyks/transport-tycoon-web](https://github.com/nettyks/transport-tycoon-web) | Mendokumentasikan topologi HTTPS + WSS proxy + TCP dedicated, namun workflow build-nya sebenarnya checkout `OpenTTD/OpenTTD` vanilla, bukan JGRPP. | Berguna sebagai referensi arsitektur gateway, bukan bukti stabilitas JGRPP WASM. |
| [Port komunitas Ake](https://ake.neocities.org/games/openttd/main) | Pernah mem-port JGRPP 0.63.3 ke browser dengan catatan keterbatasan multiplayer, audio, font, dan kontrol ponsel. | Preseden bahwa JGRPP bisa berjalan di browser; ukuran/kinerja lama tidak mewakili 0.74.0. |
| [montytorr/openttd](https://github.com/montytorr/openttd) | Menjalankan GUI di server lewat KasmVNC (video streaming). | Bukan pola yang tepat: boros CPU/bandwidth server, latensi tinggi, dan tidak mendukung offline play. |
| Issue historis JGRPP ([#401](https://github.com/JGRennison/OpenTTD-patches/issues/401), [#447](https://github.com/JGRennison/OpenTTD-patches/issues/447), [#149](https://github.com/JGRennison/OpenTTD-patches/issues/149)) | Laporan desync lintas-platform dan saat join (sudah ditutup di versi lama). | Jadikan referensi skenario uji regresi multiplayer, bukan asumsi bug masih ada di 0.74.0. |

### 2.2 Peta Kode Kritis untuk Engineer Pertama (Tag `jgrpp-0.74.0`)

| Lokasi Kode | Perilaku Aktual yang Diverifikasi | Implikasi & Tindak Lanjut |
|---|---|---|
| [CMakeLists.txt L437–489](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/CMakeLists.txt#L437-L489) | Heap awal 32 MiB (`ALLOW_MEMORY_GROWTH=1`), ekspor `_main` dan `_em_openttd_add_server`, preload `english.lng` + docs, `-lidbfs.js`, **tanpa `-pthread`**. | Ukur puncak RAM nyata. Jika butuh Bahasa Indonesia, tambahkan file `.lng` + uji rendering font (FreeType/FontConfig tidak dikompilasi di Emscripten). |
| [os/emscripten/Dockerfile](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/os/emscripten/Dockerfile), [os/emscripten/cmake](https://github.com/JGRennison/OpenTTD-patches/tree/jgrpp-0.74.0/os/emscripten/cmake), [ci-emscripten.yml](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/.github/workflows/ci-emscripten.yml) | Memakai `emscripten/emsdk:6.0.1` + custom port `liblzma.py`. Hanya ada `FindLibLZMA`, `FindPNG`, `FindSDL2`, `FindZLIB` — **tidak ada `ZSTD`**. Workflow CI memakai `workflow_call` (tidak otomatis jalan di push). | Keberadaan YAML tidak menjamin build hijau—wajib tes kompilasi lokal dulu. Selesaikan gap `zstd` vs `lzma` untuk kompatibilitas save server ↔ browser. |
| [os/emscripten/pre.js](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/os/emscripten/pre.js) & [shell.html](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/os/emscripten/shell.html) | Argumen `-mnull -snull -vsdl` (musik & suara mati). Redirect `content.openttd.org:3978` → `wss://bananas-server.openttd.org/`. Memakai polyfill internal `SOCKFS.websocket_sock_ops.createPeer`. `FS.syncfs(false, ...)` **mengabaikan parameter `err`**. `shell.html` mengunduh base graphics saat startup. | Isolasi adaptor `SOCKFS` (rawan berubah saat naik versi SDK). Tangani error `FS.syncfs` agar tidak terjadi *silent data loss*. Preload/cache `OpenGFX` agar tidak gagal saat offline. |
| [src/network/core/CMakeLists.txt](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/src/network/core/CMakeLists.txt), [http_none.cpp](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/src/network/core/http_none.cpp), [network_content.cpp L571–589](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/src/network/network_content.cpp#L571-L589) | **Temuan Audit Kritis:** Build Emscripten tidak memakai `libcurl` dan me-link `http_none.cpp`, yang langsung memanggil `callback->OnFailure()` untuk semua request HTTP. Akibatnya download BaNaNaS selalu jatuh ke protokol fallback lama lewat `wss://bananas-server.openttd.org/`. | Download BaNaNaS dapat jalan tanpa masalah CORS HTTP, tetapi jalur fallback WSS jauh lebih lambat dari HTTP CDN. Uji kecepatan fallback dulu; jika lambat untuk preset besar, implementasikan `http_emscripten.cpp` (via `fetch` + CORS/proxy sah). |
| [src/network/network_gui.cpp L466–474, L610–615](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/src/network/network_gui.cpp#L610-L615) & [network.cpp L1587](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/src/network/network.cpp#L1587) | Pada `__EMSCRIPTEN__`, tombol *Search Internet*, *Search LAN*, *Add Server*, dan *Start Server* dinonaktifkan. Daftar server diisi via `em_openttd_add_server`. | Bangun lobby di website luar. Untuk auto-join 1 klik setelah konten siap, tambahkan fungsi ekspor C++ khusus join (bukan hanya `NetworkAddServer`). |
| [network_game_info.cpp L103–120](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/src/network/core/network_game_info.cpp#L103-L120) & [network_server.cpp L705–707, L1037–1044, L1221](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/src/network/network_server.cpp#L1037-L1044) | `IsNetworkCompatibleVersion` mewajibkan kecocokan penuh untuk tagged release (atau hash suffix jika untagged). Server mengecek versi NewGRF engine dan flag `supports_zstd` klien saat transfer peta. | Jangan matikan validasi versi atau memalsukan revisi. Gunakan pasangan biner dari commit yang sama; gunakan nama tag singkat yang unik karena panjang string revisi jaringan dibatasi engine. |
| [network_client.cpp L927–956](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/src/network/network_client.cpp#L927-L956) & [newgrf_config.cpp](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/src/newgrf_config.cpp) | Klien mencocokkan NewGRF dengan exact `GRFID + MD5` (`CalcGRFMD5Sum` memakai `GRFGetSizeOfDataSection`, bukan MD5 arsip `.tar.gz`). | Jangan ganti paket otomatis ke "versi terbaru" hanya karena nama sama. Gunakan scanner bawaan engine untuk verifikasi sebelum join. |
| [src/sl/saveload.cpp L3663–3950](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/src/sl/saveload.cpp#L3945-L3950) | Memanggil `openttd_syncfs()` setelah save selesai; mendukung `zstd` pada native Linux (30× lebih cepat dari `lzma`), namun absen pada build Emscripten standar. | Samakan codec save lintas platform: set `savegame_format = lzma` untuk save yang dibagikan ke browser, ATAU tambahkan port `zstd` ke Emscripten SDK agar browser bisa membuka autosave native secara langsung. |
| [src/thread.h L99–135](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/src/thread.h#L99-L135) & [src/video/sdl2_v.cpp L1024–1061](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/src/video/sdl2_v.cpp#L1024-L1061) | **Temuan Audit Kritis:** Tanpa `-pthread`, `StartNewThread` menangkap `std::system_error` dan fallback ke main thread. Loop web memakai callback Emscripten yang bisa di-throttle browser saat tab tidak aktif. | Ukur stutter/freeze akibat CargoDist (Linkgraph) dan autosave pada peta 512²/1024² di single-thread, serta ukur batas ketertinggalan tick saat tab disembunyikan 1/5/15 menit. |

---

## 3. Tata Kelola Fork, Alur Git & Kepatuhan Lisensi (GPLv2)

### 3.1 Alur Git untuk `haikalthrq/OpenTTD-Overhaul`

Repo [haikalthrq/OpenTTD-Overhaul](https://github.com/haikalthrq/OpenTTD-Overhaul) sudah merupakan fork GitHub dari `JGRennison/OpenTTD-patches`. Terapkan pemisahan tanggung jawab berikut agar pemeliharaan jangka panjang tidak bernasib seperti `embeddedt`:

1. **Pisahkan repo engine dan repo layanan web:**
   - `OpenTTD-Overhaul` (repo ini): kode C++ engine, build Emscripten, adaptor JS/WASM tipis, dan patch gameplay.
   - Repo terpisah (mis. `openttd-overhaul-web`, dibuat setelah Spike #1 lolos): frontend lobby, API room, orchestrator container, gateway WSS, auth, dan cloud save.
2. **Konvensi branch:**
   - `jgrpp`: cermin upstream murni — **jangan pernah di-commit manual**.
   - `web-main`: branch utama produk yang dimulai dari tag `jgrpp-0.74.0` (`025f4755c066816e045b7d53b169b9f35ff430e7`).
   - `spike/*`, `feat/*`, `fix/*`: pisahkan commit menurut tema (build, web-shell, jaringan, save, gameplay) agar mudah di-review dan di-merge saat upgrade upstream.
3. **Setup lokal:**

```bash
git clone https://github.com/haikalthrq/OpenTTD-Overhaul.git
cd OpenTTD-Overhaul
git remote add upstream https://github.com/JGRennison/OpenTTD-patches.git
git remote add reference https://github.com/embeddedt/OpenTTD-modded.git
git fetch upstream --tags
git fetch reference stock_jgr --no-tags
git rev-parse 'jgrpp-0.74.0^{commit}'
# Harus 025f4755c066816e045b7d53b169b9f35ff430e7
git switch web-main
```

4. **Mengambil patch dari `embeddedt`:** Cari commit spesifik dengan `git log reference/stock_jgr -- <path>`, audit dependensi & lisensinya, lalu port minimal (atau `git cherry-pick -x <SHA>` jika mandiri) sambil mempertahankan kredit penulis dan referensi commit. Jangan pernah merge seluruh branch `stock_jgr`.
5. **Upgrade ke rilis JGRPP baru:** Fetch tag baru dari `upstream`, buat branch integrasi dari `web-main`, merge tag pilihan, baca `jgrpp-changelog.md`, jalankan matriks tes & migrasi save salinan sebelum dipromosikan. Jangan melakukan sinkronisasi otomatis ke produksi dan hindari rebase branch publik.
6. **Penamaan rilis:** Gunakan tag singkat unik (mis. `overhaul-0.1.0`) dan catat tag induk, SHA commit, versi SDK, checksum artefak, daftar aset, serta status kompatibilitas save di setiap GitHub Release.

### 3.2 Daftar Periksa Kepatuhan GPLv2 & Audit Aset Sebelum Publikasi

Acuan: [COPYING.md](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/COPYING.md), [README bagian Licensing](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/README.md#30-licensing), dan [teks GPLv2 pasal 1–3](https://opensource.org/license/gpl-2.0) (panduan operasional teknis, bukan nasihat hukum formal).

- **WASM = distribusi binary:** Saat browser mengunduh `.wasm` + glue `.js`, pemain menerima executable hasil kompilasi di bawah GPLv2. Wajib sediakan tautan **"Source Code (GPLv2) untuk versi ini"** di halaman main menuju arsip sumber rilis persis yang sedang live (memuat seluruh modifikasi lokal, glue JS terkait, definisi antarmuka, dan skrip build). Tautan ke branch upstream yang bergerak **tidak cukup**.
- **Pertahankan atribusi & penanda perubahan:** Pertahankan seluruh header copyright, teks lisensi, penyangkalan jaminan, dan `CREDITS.md`. Tandai file yang dimodifikasi beserta tanggal perubahannya.
- **Rebranding jujur:** Gunakan nama, logo, domain, dan deskripsi sendiri. Nyatakan secara jelas sebagai *"Independent community fork based on JGR's Patch Pack & OpenTTD"*. Jangan mengklaim dukungan resmi.
- **Pemisahan backend:** Layanan backend independen (API room, auth, gateway WSS) yang berkomunikasi lewat protokol jaringan tidak otomatis menjadi karya turunan GPLv2 selama tidak menautkan/menyalin kode GPL ke dalamnya. Meski begitu, membuka skrip launcher/gateway bila memungkinkan tetap menjadi praktik paling aman.
- **Audit aset terpisah (Wajib sebelum live):** Gunakan base set bebas ([OpenGFX](https://www.openttd.org/downloads/opengfx-releases/latest), OpenSFX, OpenMSX) dengan versi terkunci. **Dilarang keras** membundel aset komersial *Transport Tycoon Deluxe* asli atau me-rehost NewGRF/font pihak ketiga ke CDN sendiri tanpa memeriksa hak redistribusinya.
- **Tabel inventaris aset wajib:** `nama | versi | asal | penulis | lisensi | hak mirror | kewajiban source | bukti | status`. Paket dengan status belum jelas dilarang masuk ke CDN.
- **Verifikasi sebelum rilis publik:** Unduh arsip source dari halaman GitHub Release menggunakan profil anonim, bangun ulang di mesin/container bersih, cocokkan versi yang dilaporkan game, dan pastikan arsip bebas dari secret, konfigurasi produksi, atau save pribadi.

---

## 4. Arsitektur Sistem & Model Eksekusi

### 4.1 Di Mana Game Berjalan?

**Simulasi dan rendering berjalan di perangkat pemain (browser WASM + SDL2).** Server dedicated Linux menjalankan simulasi yang sama untuk mengoordinasikan urutan perintah dan frame tick (lockstep deterministik). Gateway **tidak** mengirim stream video—hanya meneruskan aliran byte biner WebSocket ↔ TCP.

| Mode | Simulasi Dunia | Rendering | Jika Pembuat Room Menutup Tab | Status Target |
|---|---|---|---|---|
| **Solo Offline** | Browser pemain | Browser pemain | Lanjut dari save lokal terakhir yang terverifikasi | **v1 (Wajib)** |
| **Managed Hosted Room** | Dedicated server Linux + tiap klien browser | Browser masing-masing | Pemain lain tetap bermain; room auto-sleep saat kosong | **v1 (Wajib)** |
| **Self-Host (Docker/CLI)** | Server Linux di PC/VPS operator + klien | Browser masing-masing | Berhenti saat mesin operator mati | **v2 (Opsional)** |
| **External Public JGRPP** | Server operator pihak ketiga + klien standar | Browser masing-masing | Mengikuti operator (butuh build kompatibel terpisah) | **v2+ (Opsional)** |
| **Host dari Tab Browser** | Tab browser host + relay/WebRTC + tamu | Browser masing-masing | Sesi terhenti; sangat rentan tab sleep & uplink | **Di luar v1** |

### 4.2 Komponen Sistem Minimal

| Komponen | Tanggung Jawab | Implementasi Ringan untuk Mulai |
|---|---|---|
| **Web Shell & Lobby** | Pemilihan mode, undangan room, pratinjau & unduhan NewGRF, canvas game, ekspor/impor save | HTML/TypeScript statis bertanda versi `/builds/<build_id>/` |
| **Room API** | Validasi kuota, status room, kepemilikan, tiket sesi, cloud save metadata | 1 layanan Go atau Node.js + SQLite (naik ke PostgreSQL bila multi-host) |
| **Process Orchestrator** | Menyiapkan volume/config terisolasi, menyalakan & mematikan container/proses dedicated, snapshot | Docker/systemd supervisor dengan limit CPU, RAM, PID, dan disk per room |
| **WSS-to-TCP Gateway** | Menjembatani stream biner WebSocket dari browser ke TCP privat dedicated server sesuai tiket | Layanan Go/Node terpisah (atau `websockify` saat Spike #1); bukan reverse proxy HTTP biasa |
| **Linux Dedicated Server** | Menjadwalkan perintah, menjaga konsistensi simulasi, menulis snapshot dunia | Binary JGRPP dari commit yang persis sama dengan WASM |
| **Storage & Backup** | Snapshot room, backup luar-host, cloud save solo | Volume lokal terisolasi + object storage/backup off-host |

### 4.3 Siklus Hidup Room (Managed Hosted)

1. **Create (`POST /rooms`):** Pemilik memilih nama, visibilitas (publik/privat), ukuran peta, batas pemain, preset konten tervalidasi, dan dunia baru atau snapshot. Wajib memakai **idempotency key** agar klik ganda tidak melahirkan dua container.
2. **Starting:** Kunci satu penulis (*single-writer lock*) untuk `world_id`, siapkan direktori & config dari template yang diizinkan, muat dunia/snapshot dengan build pasangan. Status `ready` hanya aktif setelah **query game** mengembalikan revisi & daftar konten yang cocok (PID hidup saja belum cukup).
3. **Ready (`GET /rooms/{id}`):** Menampilkan metadata aman. Link undangan privat bisa dicabut/dirotasi; untuk room privat, matikan registrasi ke Game Coordinator publik dan tutup akses TCP langsung dari internet. Pisahkan hak *pemilik room*, *admin server*, *pemain*, *spectator*, dan *pemilik perusahaan in-game*.
4. **Join (`POST /rooms/{id}/sessions`):** Launcher memastikan build & NewGRF cocok, lalu menukar sesi HTTPS dengan tiket singkat berjangka pendek. **Pisahkan kuota/tiket untuk koneksi query dan koneksi join** agar query info server tidak menghabiskan tiket satu kali pakai untuk bermain. Jangan menaruh password/token permanen di URL atau log.
5. **Playing:** Pemilik keluar tidak mematikan server. Jika koneksi klien putus, tampilkan alasan jelas, minta tiket baru, lalu rejoin sesuai protokol (jangan menjanjikan resume socket lama).
6. **Idle → Saving → Sleeping:** Setelah jumlah pemain dari server menjadi nol selama masa tunggu (mis. 10 menit), blokir join baru sementara, minta save, tunggu verifikasi penulisan snapshot + manifest, lalu hentikan proses. Jika ada join bersamaan, antrekan atau batalkan sleep secara aman.
7. **Wake & Crash Recovery:** Kunci penulis tunggal mencegah dua proses memuat save yang sama. Jika server crash, hentikan loop restart tak terbatas, pulihkan snapshot terakhir yang terverifikasi, dan laporkan estimasi progres yang mungkin hilang. Jangan pernah menimpa dunia gagal-muat dengan peta kosong ber-ID sama.

### 4.4 Keamanan & Persyaratan Operasi

- Wajib **HTTPS** dan **WSS**; validasi header `Origin` dan tiket sesi saat WebSocket Upgrade mengikuti [OWASP WebSocket Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html).
- Perlakukan WebSocket sebagai aliran byte berurutan (1 frame WS ≠ 1 paket OpenTTD). WebSocket tidak punya backpressure otomatis: batasi antrean per koneksi, pantau `bufferedAmount`, dan putuskan klien terlalu lambat secara bersih.
- **Anti-SSRF:** Gateway hanya boleh meneruskan ke endpoint dedicated server internal yang terdaftar oleh orchestrator—**dilarang menerima alamat host/port TCP bebas dari browser**. Port Admin Network tetap 100% privat.
- Jalankan proses dedicated sebagai non-root dengan batas CPU/RAM/disk/proses. Perlakukan file `.sav` unggahan pemain sebagai input tidak tepercaya (uji muat di proses terisolasi sebelum mengganti dunia aktif).
- Sajikan `.wasm` dengan MIME `application/wasm` dan kompresi Brotli/Gzip. **Jangan** mengaktifkan header COOP/COEP (`crossOriginIsolated`) untuk build single-thread; aktifkan hanya jika kelak menguji build `-pthread` setelah mengaudit kompatibilitas semua resource eksternal.

---

## 5. Resep Build & Eksperimen Penentu (Spike #1 & #2)

### 5.1 Build Pasangan dari Commit yang Sama

Jalankan dari root repo bersih `OpenTTD-Overhaul` pada Linux/WSL2 (pastikan `git status --short` bersih dan catat `git rev-parse HEAD`).

**Target 1 — Linux Dedicated Server:**
```bash
# Pastikan dependensi native di COMPILING.md sudah terpasang
cmake -S . -B build-server -DOPTION_DEDICATED=ON -DCMAKE_BUILD_TYPE=Release
cmake --build build-server -j 2 --target openttd
./build-server/openttd -h
./build-server/openttd -D 127.0.0.1:3979 -c "$PWD/room-test/openttd.cfg"
```

**Target 2 — Browser Client (WASM via Emscripten 6.0.1):**
```bash
set -eu
docker build -t jgrpp-emsdk:6.0.1 os/emscripten
docker run --rm -v "$PWD:/src" -w /src -u "$(id -u):$(id -g)" \
  jgrpp-emsdk:6.0.1 bash -ec '
    cmake -S . -B build-host -DOPTION_TOOLS_ONLY=ON
    cmake --build build-host --target tools -j 2
    emcmake cmake -S . -B build-web -DHOST_BINARY_DIR=/src/build-host \
      -DCMAKE_BUILD_TYPE=Release -DOPTION_USE_ASSERTS=OFF
    cmake --build build-web --target openttd -j 2
  '
python3 -m http.server 8000 --bind 127.0.0.1 --directory build-web
```

> **Catatan:** Jika container dijalankan berbeda jaringan dengan server, loopback `127.0.0.1` merujuk ke masing-masing container—gunakan jaringan privat Docker dan nama service. Turunkan `-j` jika RAM terbatas. Buat juga profil build diagnostic (`-DOPTION_USE_ASSERTS=ON`) terpisah untuk debugging.

### 5.2 Kriteria Lulus Kill-Test Multiplayer

1. **Kontrol baseline:** Buktikan dulu 1 klien desktop native dari commit sama bisa masuk ke dedicated server lokal tanpa error.
2. **Gateway tetap:** Pasang relay WSS-to-TCP (mis. `websockify` atau relay biner sederhana) yang meneruskan satu endpoint tetap `wss://.../ws/test` ke `127.0.0.1:3979`.
3. **Integrasi `pre.js`:** Tambahkan `add_server("127.0.0.1:3979")` pada `openttd_server_list` dan petakan pasangan host/port itu di `Module['websocket'].url` ke endpoint WSS uji (pertahankan rute BaNaNaS). Log argumen aktual callback karena resolusi alamat dapat berbeda.
4. **Sesi uji 60 menit:** Buka di **Chrome** dan **Firefox** (profil bersih), peta 256×256 tanpa NewGRF/AI/GameScript:
   - Verifikasi urutan query → cek revisi → autentikasi → transfer peta → masuk company → kirim perintah.
   - Bangun jalur kereta, aktifkan fitur khas JGRPP (realistic braking, programmable signals, CargoDist), putuskan satu browser lalu reconnect, dan restart server dari save.
5. **Debugging jika desync:** Jalankan dengan `-d desync=1` sesuai [docs/debugging_desyncs.md](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/docs/debugging_desyncs.md). Simpan save awal, `commands-out.log`, SHA kedua build, dan nomor frame pertama yang menyimpang. Isolasi urutan: *native vs native* → *native vs WASM* → *dua WASM*.

**Keputusan gerbang:** Jika desync berulang pada baseline bersih, **hentikan seluruh ekspansi fitur** sampai akar masalahnya ditemukan.

---

## 6. Desain NewGRF 1-Klik ("Unduh & Gabung")

### 6.1 Batas Janji & Realitas Jalur Unduhan

- **Janji produk:** Tombol **Unduh & Gabung** 1 klik dijamin untuk **preset dan paket yang tersedia di BaNaNaS (atau paket berlisensi redistribusi sah yang telah lulus uji dari profil browser kosong)**. Sebelum tombol ditekan, UI menampilkan daftar paket, total ukuran unduhan, sumber, dan opsi batal.
- **Paket privat/lokal host:** Jika host menggunakan NewGRF yang tidak ada di BaNaNaS atau tidak memiliki hak redistribusi, sistem **tidak boleh** mengunggah file host secara otomatis ke publik atau menghapus NewGRF dari save berjalan. Tampilkan nama paket, `GRFID`, versi, alasan, dan sediakan **tombol impor file `.grf`/`.tar` lokal** bagi pemain yang memiliki salinan sah.
- **Strategi transport konten (hasil audit `http_none.cpp`):**
  - Tahap awal: uji jalur built-in `wss://bananas-server.openttd.org/` (fallback protokol lama yang otomatis dipakai Emscripten karena `http_none.cpp`).
  - Jika kecepatan fallback WSS tidak memadai untuk preset 20–50 MiB, implementasikan `http_emscripten.cpp` menggunakan `fetch` / `emscripten_fetch` (setelah memverifikasi kebijakan CORS mirror BaNaNaS atau menggunakan proxy/CDN hanya untuk paket yang izin distribusinya terverifikasi).

### 6.2 Kontrak Manifest Room

Manifest dihasilkan dari konfigurasi efektif dunia yang **sudah berhasil dimuat server** (bukan daftar seluruh isi folder host). Urutan array menyatakan urutan pemuatan:

```json
{
  "schema": 1,
  "room_id": "<room-id>",
  "build_id": "<fork-commit-and-profile>",
  "world_generation": 7,
  "preset_revision": "<immutable-id>",
  "newgrfs": [
    {
      "grfid": "<8-hex>",
      "engine_md5": "<32-hex>",
      "params": [0, 1],
      "source": "bananas",
      "download_bytes": 123456,
      "license_ref": "<package-license>"
    }
  ]
}
```

> Catatan: Simpan urutan byte `GRFID` konsisten dengan engine dan uji round-trip-nya. `engine_md5` adalah hasil `CalcGRFMD5Sum` (bagian data section) untuk kompatibilitas engine; jika melayani arsip sendiri, tambahkan `sha256` arsip terpisah untuk integritas transfer.

### 6.3 Algoritme 1 Klik & Kasus Uji Wajib

1. Cek `build_id` dan `world_generation`; arahkan ke bundle build yang tepat bila berbeda.
2. Tunggu `FS.syncfs(true)` selesai, lalu bandingkan setiap `{grfid, engine_md5}` lewat scanner internal engine. Pisahkan status: *sudah ada*, *GRFID sama tapi versi berbeda*, *hilang*, dan *tidak dapat diunduh otomatis*.
3. Cari versi exact + dependensi melalui resolver konten bawaan. Cek sisa kuota penyimpanan (`StorageManager.estimate`) untuk arsip, ekstraksi, dan save. Tampilkan satu ringkasan persetujuan.
4. Setelah 1 klik, unduh hanya paket yang kurang ke direktori staging (batasi konkurensi, dukung batal & retry dengan backoff, tolak URL arbitrer dan path traversal saat ekstraksi).
5. Pindahkan paket utuh ke direktori konten, pertahankan versi lama yang masih dipakai save lain, panggil `FS.syncfs(false)` dan tunggu callback sukses.
6. Rescan lewat engine, verifikasi ulang exact `GRFID + MD5`, dan cek apakah `world_generation` berubah saat download berlangsung (jika berubah, batalkan join lama dan tampilkan perubahan).
7. Minta tiket sesi baru dan lanjutkan join normal; biarkan pemeriksaan server tetap menjadi otoritas final.
8. Jika gagal sebagian, pertahankan paket yang sudah valid dan laporkan paket mana yang gagal beserta aksi pemulihannya (retry / impor lokal).

**Kasus uji wajib (Preset P0–P3):**
- `P0` (nol NewGRF), `P1` (1 paket bebas terverifikasi), `P2` (multi-paket + dependensi + parameter non-default), `P3` (negatif: versi hilang / file privat).
- Uji wajib: profil kosong → kunjungan kedua (0 unduhan ulang), `GRFID` sama dengan `MD5` beda, versi lama tidak tampil di katalog terbaru, koneksi putus di tengah download, kuota penuh, host ganti preset saat download, dan mode offline saat cache sudah hangat.

---

## 7. Save Lokal, Offline Sejati (PWA) & Cloud Save Terbatas

Pisahkan dengan tegas 3 kelas data agar tombol "Bersihkan Cache" tidak pernah menghapus progres pemain:
1. **Save Solo Pribadi:** file `.sav` di IDBFS browser (opsional sinkron ke cloud).
2. **Snapshot Room Bersama:** milik server dedicated (hanya ditulis server, tidak bisa ditimpa klien).
3. **Cache Engine & Konten:** bundle WASM/JS/data, base set, dan NewGRF yang bisa diunduh ulang.

### 7.1 Save Lokal yang Andal

- Bungkus `FS.syncfs(true/false)` di `/home/web_user/.openttd` dengan antrean penulis tunggal (*single-writer queue*) dan penanganan `err` eksplisit.
- Jika pembacaan awal `FS.syncfs(true)` gagal, **jangan pernah menulis balik direktori kosong** yang dapat menimpa data IndexedDB lama.
- Bedakan indikator UI secara jujur: *Menyimpan…*, *Tersimpan di perangkat*, *Gagal menyimpan*, dan *Tersinkron ke cloud*.
- Terapkan kunci lintas tab (mis. Web Locks API / `BroadcastChannel`) agar dua tab tidak menulis slot save yang sama secara bersamaan.
- Panggil `navigator.storage.persist()` bila didukung, tetapi tetap tampilkan peringatan jujur bahwa browser dapat menghapus site data (kuota penuh, ganti origin/domain, atau mode incognito).
- Sediakan tombol **Ekspor `.sav`** (beserta file metadata JSON berisi versi build, daftar NewGRF, dan codec kompresi) dan **Impor `.sav`** ke slot baru tanpa menimpa file lama bila gagal.
- **Wajib selesaikan gap `zstd` vs `lzma`:** Uji buka-simpan silang antara autosave dedicated server Linux dan browser WASM; pilih antara memaksa codec `lzma` untuk file yang diekspor/dibagikan atau menambahkan port `zstd` ke Emscripten.

### 7.2 Offline Sejati (PWA)

- Gunakan **Service Worker** untuk meng-cache bundle per versi (`/builds/<build_id>/`: HTML, JS, WASM, `.data`, bahasa, font) beserta `OpenGFX` dan aset lokal yang diizinkan.
- Pastikan mode solo **tidak memblokir startup** menunggu API login, daftar room, atau bootstrap download online ketika aset lokal sudah lengkap. Jangan pernah meng-cache respons auth, tiket room, atau endpoint save privat.
- Tampilkan status **"Siap Offline"** hanya setelah seluruh inventaris dependensi terverifikasi. Saat upgrade versi, unduh seluruh bundle baru sampai utuh sebelum mengganti versi aktif.
- **Uji wajib offline:** tutup semua tab → matikan jaringan sepenuhnya → buka ulang URL dari nol → muat dunia modded → main → simpan → tutup browser → buka ulang dan verifikasi progres utuh.

### 7.3 Cloud Save Terbatas & Snapshot Room

- **Kuota awal solo beta:** 3 slot per akun, maksimal **15–25 MiB per slot**, menyimpan **2 revisi** (terbaru + 1 cadangan sebelumnya). Revisi angka setelah mengukur ukuran save peta 512²/1024² nyata.
- **Alur manual dulu:** Pemain menekan unggah/pulihkan secara eksplisit; server menyimpan metadata (`owner_id`, `slot`, `parent_revision`, `build_id`, `sha256`, `size_bytes`, `manifest_ref`) di object storage privat. Jika dua perangkat mengubah `parent_revision` yang sama, simpan keduanya sebagai salinan konflik dan minta pemain memilih—jangan *merge* biner dan jangan overwrite diam-diam.
- **Snapshot room hosted:** Autosave server tiap **5 menit**, sebelum shutdown/sleep, dan sebelum migrasi build. Contoh retensi: 6 snapshot terbaru + 1 harian selama 7 hari, ditambah minimal 1 salinan backup di luar host VPS utama. Uji restore secara berkala di proses terisolasi.

---

## 8. Strategi Fitur Custom & Pengalaman Bermain

### 8.1 Urutan Prioritas Tempat Perubahan

Pilih mekanisme perubahan yang paling kecil risikonya terhadap kompatibilitas dan maintenance upstream:

| Jenis Fitur | Lokasi Perubahan | Uji Wajib |
|---|---|---|
| Lobby, daftar room, preset, statistik web, cloud save | Website & Backend (repo terpisah) | Hak akses, privasi, perpindahan build |
| Shortcut, panel favorit stasiun, overlay HUD | UI Klien (JS/C++ non-simulasi) | Tidak menyentuh state simulasi atau checksum jaringan |
| Kendaraan, industri, kargo, objek baru | NewGRF / GameScript (jika cukup) | Kompatibilitas manifest 1 klik |
| Aturan ekonomi, infrastruktur, pathfinding, sinyal baru | Engine C++ (`DoCommand`) | Determinisme penuh (tanpa jam browser/random JS/urutan HTTP), konsisten di semua klien |
| Data dunia baru yang bertahan pasca-reload | Engine C++ + [savegame_format.md](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/docs/savegame_format.md) | Versioning save, nilai default untuk save lama, uji save/load & late-join lintas WASM–native |

**Saran fitur custom pertama:** Mulai dengan satu perubahan UI klien yang terlihat jelas (mis. panel bookmark/favorit stasiun per dunia) untuk memvalidasi alur patch + build, baru dilanjutkan dengan satu fitur gameplay C++ kecil yang melewati `DoCommand` dan diuji dua pemain sekaligus.

### 8.2 Target Pengalaman Bermain (Desktop Pertama)

- **Browser target v1:** Desktop Chrome, Edge, dan Firefox (catat versi OS & browser). Safari diuji menyusul; ponsel/tablet tidak diklaim di v1.
- **Kontrol & input:** Port patch **default klik kanan (RMB) scroll tanpa pointer lock** dari `embeddedt`. Uji drag rel panjang, zoom scroll, hotkey yang bentrok dengan shortcut browser (`Ctrl+W`, `Ctrl+T`, dll.), input teks/chat, fullscreen, resize, high-DPI, serta mouse & touchpad.
- **Audio:** Karena default Emscripten mematikan suara (`-mnull -snull`), jalankan eksperimen terpisah untuk driver audio SDL2 + OpenSFX + aktivasi WebAudio pasca-interaksi pertama + mute/resume. Jika belum stabil di beta, beri label transparan *"Audio belum tersedia"*.
- **Performa single-thread:** Profilkan waktu startup, puncak RAM, long tasks main-thread, dan durasi tick pada peta 256²/512²/1024² dengan CargoDist aktif sebelum mempertimbangkan `-pthread`.

---

## 9. Rencana Pengujian, Urutan Eksekusi & Kapasitas

### 9.1 Matriks Pengujian & Kriteria Rilis Beta

| Kategori | Cara Mengukur | Ambang Lulus Awal (Beta) |
|---|---|---|
| **Build & Lisensi** | Build bersih WASM + native dari tag & arsip source rilis | Kedua target hijau, revisi cocok, source publik bisa dibangun ulang |
| **Kontrol Desktop** | Chrome/Edge & Firefox: bangun rel/jalan, sinyal, depot, order, chat, zoom, RMB drag, fullscreen, resize | Seluruh alur inti lancar tanpa error fatal konsol |
| **Kinerja** | Peta 256² & 512² (baru & save sibuk late-game), ukur 30 menit | Median ≥30 FPS saat navigasi di laptop referensi dan tidak makin tertinggal tick server |
| **Join Reliability** | 100 percobaan terotomasi (konten siap, map ≤2 MiB, RTT 80 ms, 10 Mbps) | ≥99 sukses, p95 ≤15 detik dari klik sampai bisa mengirim perintah |
| **Stabilitas Multiplayer** | 2 lalu 4 pemain (perangkat terpisah): 3 sesi × 2 jam + 1 sesi 8 jam dengan fitur JGRPP aktif | 0 desync tak terduga dan 0 crash |
| **Gangguan Jaringan & Tab** | RTT 30/100/200 ms, loss 1–3%, putus 15 detik, refresh saat transfer, tab background 1/5/15 menit | Pulih sinkron atau rejoin bersih dengan pesan jelas, tanpa dunia ganda |
| **NewGRF 1 Klik** | Seluruh kasus `P0–P3` dari profil kosong & cache hangat | `P0–P2` masuk 1 klik pasca-persetujuan; `P3` gagal dengan alasan akurat |
| **Save & Offline** | 20 siklus save–tutup–buka–load, uji kuota penuh, dua tab, dan cold-start offline penuh | 0 kehilangan save terkonfirmasi, tidak ada sukses palsu, ekspor terbaca di profil baru |
| **Recovery & Isolasi** | Kill server saat autosave, wake bersamaan, restore backup; akun kedua uji akses room/save privat | 1 proses per dunia, maks kehilangan progres ≤5 menit, 0 kebocoran akses/token di log |

**Otomasi QA:** Gunakan Playwright untuk profil bersih, uji dua browser, mode offline, dan API room. Karena UI game berupa `<canvas>`, tambahkan *diagnostic hook* khusus test (hanya aktif di build/flag uji) untuk membaca nomor tick, status koneksi, jumlah kendaraan, hasil scan GRF, dan selesainya `FS.syncfs`.

### 9.2 Urutan Eksekusi & Estimasi Usaha

Perkiraan perencanaan untuk 1 developer penuh waktu (C++, Linux, web) dengan ketidakpastian tinggi—**hitung ulang setelah Fase A–B selesai**:

| Fase | Target yang Dapat Didemokan | Estimasi Hari Kerja |
|---|---|---:|
| **A. Baseline** | Branch `web-main` terkunci di `jgrpp-0.74.0`, build native & WASM hijau, main solo + daftar lisensi | 2–5 |
| **B. Kill-Test Multiplayer** | 1 gateway WSS-to-TCP tetap, Chrome + Firefox di 1 dedicated Linux, 60 menit stabil + reconnect | 5–12 |
| **C. Save, Codec & Offline** | Perbaikan `FS.syncfs`, ekspor/impor `.sav`, keselarasan `zstd`/`lzma`, PWA offline cold-start | 4–8 |
| **D. NewGRF 1 Klik** | Manifest room, tombol **Unduh & Gabung**, uji `P0–P3`, fallback impor lokal (+ evaluasi `http_emscripten.cpp`) | 5–12 |
| **E. Create Room & Lobby** | Backend room (idempoten, publik/privat), tiket terpisah, auto-sleep/wake, snapshot & restore | 7–15 |
| **F. Fitur Custom & UX Web** | Patch RMB scroll `embeddedt`, audio eksperimen, fitur custom pertama (UI + 1 gameplay C++) | 3–8 |
| **G. Soak Test & Rilis Beta** | Soak test 8 jam, observabilitas, backup luar-host, arsip source GPLv2, beta tertutup | 5–12 |
| **Total Beta Managed Desktop** | **Inti v1 (tanpa cloud solo & self-host)** | **31–72** |
| **H. Cloud Save Terbatas** | 3 slot/akun, deteksi konflik revisi, kuota & pembersihan objek yatim | +4–10 |
| **J. Title Screen Asli & Musik OpenMSX** | Root `/` langsung memuat Main Menu OpenTTD asli (`opntitle.dat`) dengan tombol *Multiplayer* membuka overlay Server List, plus driver musik Emscripten + OpenMSX 0.4.2 (GPLv2) on-demand streaming | +2–4 |
| **K. Audio Original & Kompatibilitas Mobile (Android/iOS)** | Musik loop/auto-next/shuffle default, OpenSFX efek klik & suara `On` by default, unlock audio sinkron Safari/iOS, kontrol sentuh (pan, pinch-zoom, mode Build/Pan, long-press), keyboard virtual mobile, auto GUI-scale, & HUD/modal responsif | +3–6 |
| **I. Jalur v2 (Opsional)** | Paket Self-Host (Docker + konektor keluar) / Dual-client eksternal | +8–20 |

> **Gerbang Keputusan Utama:** Fase **A–B (7–17 hari kerja)** menentukan kelayakan seluruh investasi proyek. Jangan melompat ke Fase E atau H sebelum Fase B terverifikasi hijau.

### 9.2.1 Spesifikasi Fase J: Main Menu OpenTTD Original & Musik OpenMSX

- **Title Screen Original di `/` + Overlay Multiplayer:** Root `/` menyajikan klien WASM OpenTTD dengan `<base href="/builds/<defaultBuildId>/">` sehingga pengunjung langsung melihat Main Menu OpenTTD asli (`opntitle.dat` hidup dengan kereta/kendaraan berjalan). Klik **Multiplayer** di menu C++ OpenTTD (`WID_SGI_PLAY_NETWORK`) membuka overlay jendela **Multiplayer Server List** (`/lobby?embed=1` via same-origin `<dialog>` + `X-Frame-Options: SAMEORIGIN`); tautan `/lobby` standalone dan `#invite=` tetap didukung penuh, sementara scope Service Worker tetap terisolasi di `/builds/<buildId>/`.
- **Musik OpenMSX 0.4.2 (GPLv2) & Emscripten Music Driver:** Karena musik TTD 1995 berhak cipta dan OpenTTD/JGRPP tidak memiliki driver MIDI bawaan untuk Emscripten (`null_m` / `NoMusic`, dan `BaseMusic::search_in_tars = false`), ditambahkan `MusicDriver_Emscripten` (`src/music/emscripten_m.{cpp,h}`) yang terhubung ke Jukebox/Soundtrack OpenTTD (`PlaySong`, `StopSong`, `IsSongPlaying`, `SetVolume`). Paket `openmsx-0.4.2.tar` (GPLv2, ~137 KB) diekstrak ke MEMFS `/baseset/openmsx-0.4.2/` agar 31 judul lagu & playlist muncul di Jukebox, sementara audio hasil pra-render dari MIDI OpenMSX 0.4.2 menggunakan FluidSynth + SoundFont bebas lisensi (`fluid-soundfont-gm`, MIT) di-stream per lagu on-demand (`music/openmsx-0.4.2/*.mp3`) untuk kompatibilitas lintas browser (Chrome, Firefox, Safari/iOS) tanpa membebani unduhan awal.
- **Kepatuhan Lisensi & Uji:** Atribusi OpenMSX 0.4.2 (GPL-2.0-only) dan FluidR3 GM SoundFont (MIT) dicatat di `docs/THIRD_PARTY_ASSETS.md`, `os/emscripten/THIRD_PARTY_NOTICES.txt`, dan `build-manifest.json`; diverifikasi lewat unit test, TRIAD Visual + Binary Audit, build bersih berpasangan (tanpa `-m`), dan E2E live lintas browser sebelum deploy ke produksi.

### 9.2.2 Spesifikasi Fase K: Audio Original & Kompatibilitas Mobile (Android & iOS)

- **Perbaikan Musik OpenMSX (Loop, Auto-Next & Shuffle Default):** `MusicDriver_Emscripten::PlaySong` meneruskan flag `song.loop` sehingga lagu tema Main Menu (`ThemeOnly`) berulang mulus. State machine `<audio>` membedakan fase `loading` vs `ended` agar lagu in-game otomatis berlanjut ke track berikutnya (`CheckStatus() -> Next()`) tanpa berhenti setelah 1 lagu; `music.shuffle` aktif secara default saat OpenMSX diinisialisasi di browser.
- **Sound Effect (OpenSFX) `On` by Default & Unlock Sinkron Safari/iOS:** Efek suara OpenSFX 1.0.3 (klik tombol, kereta, lonceng, kas) aktif secara default (tetap bisa dimatikan via tombol HUD `Sound` dan disimpan di `localStorage`). Listener unlock audio dipasang pada fase `capture: true` (`pointerdown`, `touchstart`, `touchend`, `mousedown`, `click`, `keydown`) dengan panggilan `play()`/`resume()` sinkron agar lolos kebijakan autoplay Chrome, Firefox, Android, maupun Safari iOS pada sentuhan/klik pertama di atas `<canvas>`.
- **Kompatibilitas Mobile Android & iOS:**
  - Viewport `viewport-fit=cover` + `touch-action: none` pada `<canvas>` + safe-area inset (`env(safe-area-inset-*)`) dan unit `100dvh`.
  - Jembatan gestur sentuh (`window.openttdMobile`): 1-jari tap (klik kiri), 1-jari geser peta (mode *Pan*) atau drag bangun rel/jalan (mode *Build* yang bisa diganti dari HUD mobile), 2-jari *pinch-to-zoom* (sintesis event wheel), dan *long-press* (klik kanan/tooltip).
  - Jembatan keyboard virtual mobile: hook C++ `EditBoxGainedFocus`/`EditBoxLostFocus` + `em_openttd_send_text_input`/`em_openttd_send_key` terhubung ke `<input id="mobile-kbd-input">` & tombol HUD keyboard mobile.
  - Auto GUI-scale (`em_openttd_set_gui_scale`) pada layar sempit, sembunyikan otomatis tombol `#btn-fullscreen` bila Fullscreen API tidak didukung (iPhone Safari), HUD & semua modal (`#lobby-overlay-dialog`, `#saves-dialog`, `#bookmarks-dialog`, `#newgrf-join-dialog`, `/lobby`) responsif pada orientasi portrait (`390×844`) & landscape (`844×390`), serta peringatan ramah memori untuk peta `1024×1024` di perangkat mobile.

### 9.3 Mengukur Kapasitas VPS & Biaya Secara Empiris

Jangan menebak jumlah room per VPS hanya dari besar RAM. Simulasi CPU single-core, lonjakan kompresi saat join/save, I/O disk snapshot, dan bandwidth keluar dapat menjadi bottleneck lebih awal.

- **Prosedur benchmark:** Jalankan 1, 2, 4, lalu 8 room memakai save late-game yang identik di VPS target (sambil layanan lain di VPS tetap berjalan). Catat durasi tick p95, CPU per core, RSS puncak saat map transfer/save, I/O disk, dan bandwidth keluar. Hentikan penambahan room saat kecepatan simulasi mulai turun konsisten.
- **Contoh kalkulasi kasar (untuk diuji ulang dengan angka nyata):**
  - *Cloud solo:* 100 akun × 3 slot × 2 revisi × 25 MiB = ~14,65 GiB (sebelum backup).
  - *Snapshot room:* 100 room × 13 snapshot × 5 MiB = ~6,35 GiB.
  - *Bandwidth map transfer:* 20 pemain × 3 kali join × peta 12 MiB = 720 MiB trafik keluar sebelum paket permainan reguler.
  - Untuk pemain Indonesia, bandingkan RTT nyata region Jakarta vs Singapura sebelum memilih host produksi.

### 9.4 Backlog Eksperimen Empiris (P0–P2) & Rencana Minggu Pertama

Riset baca kode sudah cukup; sisa pertanyaan berikut **hanya bisa ditutup lewat eksekusi nyata**:

| Prioritas | Pertanyaan Empiris | Bukti Penutup |
|---|---|---|
| **P0** | Apakah `jgrpp-0.74.0` langsung sukses kompilasi di `emsdk:6.0.1` tanpa error? | Log build Docker, daftar artefak, ukuran transfer, sesi solo di profil bersih |
| **P0** | Apakah query & join JGRPP berjalan bersih lewat WSS-to-TCP tanpa patch protokol besar? | Log gateway berurutan, handshake sukses, 2 browser aktif 60 menit |
| **P0** | Apakah WASM32 dan Linux x86_64 100% deterministik pada save JGRPP sibuk? | Hasil soak test, replay, dan log `-d desync=1` bila gagal |
| **P0** | Seberapa cepat fallback `wss://bananas-server.openttd.org/` (`http_none.cpp`) dan apakah perlu `http_emscripten.cpp`? | Benchmark unduhan 1 paket kecil & 1 preset 20–50 MiB dari origin browser |
| **P0** | Seberapa parah stutter single-thread (CargoDist/autosave) dan bagaimana kompatibilitas `zstd`/`lzma`? | Profil FPS/tick 512² & 1024² + uji round-trip save native ↔ WASM |
| **P0** | Apakah save manual & autosave benar-benar konsisten masuk IndexedDB tanpa gagal diam-diam? | 20 siklus save/reload, uji offline cold-start, kuota penuh, dan 2 tab |
| **P1** | Berapa menit tab background bertahan sebelum putus dari server (Page Visibility API)? | Uji nyata tab minimize/background 1, 5, dan 15 menit di Chrome & Firefox |
| **P1** | Berapa kapasitas room & biaya bulanan realistis pada VPS target? | Kurva beban 1/2/4/8 room + pengukuran bandwidth aktual |
| **P2** | Apakah audio SDL2 + OpenSFX stabil di browser, dan apakah self-host/mobile layak untuk v2? | Uji perangkat fisik, audit lisensi aset suara, dan uji konektor NAT |

**Rencana Kerja Minggu Pertama:**
- **Hari 1:** Pastikan `web-main` terkunci di `jgrpp-0.74.0`, siapkan dependensi native & Docker, verifikasi dedicated Linux bisa di-join klien native.
- **Hari 2:** Build WASM bersih, ukur ukuran artefak, waktu boot, input, RAM, dan jalur save lokal.
- **Hari 3:** Pasang relay WSS-to-TCP tujuan tetap, petakan `pre.js`, dan buktikan query server sampai.
- **Hari 4:** Jalankan uji 2 browser (Chrome & Firefox) selama 60 menit + fitur JGRPP + tab background + reconnect.
- **Hari 5:** Uji 1 paket NewGRF via BaNaNaS WSS, uji kompatibilitas save server ↔ browser, lalu tulis laporan hasil Spike #1 untuk memutuskan revisi estimasi sebelum masuk Fase C–E.

---

## 10. Log Keputusan (Decision Log)

| Keputusan | Status | Kapan Perlu Dibuka Kembali |
|---|---|---|
| Basis `JGRennison/OpenTTD-patches` (bukan `embeddedt`) & 4 tujuan utama produk | **Ditetapkan** | Hanya jika ruang lingkup produk berubah |
| Kunci baseline di tag `jgrpp-0.74.0` (`025f4755c0`) pada branch `web-main`; `jgrpp` tetap bersih | **Ditetapkan** | Saat upgrade terencana ke rilis JGRPP berikutnya |
| Arsitektur v1: WASM lokal + Managed Linux Dedicated Server (Create Room) + Solo Offline | **Ditetapkan** | Jika Spike #1 membuktikan WASM–native tidak dapat disinkronkan |
| Tunda *Host dari Tab Browser*, *External Public Proxy*, *Self-Host*, dan *Mobile Touch* ke v2+ | **Rekomendasi** | Setelah Beta v1 stabil dan terukur kapasitas/permintaannya |
| NewGRF 1 klik dijamin untuk preset terverifikasi; impor manual untuk file lokal/privat host | **Rekomendasi** | Jika muncul skema distribusi legal baru untuk paket non-BaNaNaS |
| Uji fallback BaNaNaS WSS (`http_none.cpp`) dulu sebelum menulis `http_emscripten.cpp` | **Hipotesis Teknis** | Jika benchmark menunjukkan fallback WSS terlalu lambat / sering timeout |
| Samakan codec save (`lzma` atau tambah port `zstd` ke Emscripten) | **Wajib Diputuskan di Fase C** | Setelah benchmark kecepatan save server & ukuran port `zstd` di WASM |
| Kuota cloud solo (3 slot × 15–25 MiB × 2 revisi), target performa & kapasitas VPS | **Asumsi Awal** | Setelah data ukuran save nyata dan benchmark VPS tersedia |
| Root `/` menyajikan Main Menu OpenTTD asli + tombol *Multiplayer* membuka overlay `/lobby?embed=1` (`X-Frame-Options: SAMEORIGIN`) | **Ditetapkan (Fase J)** | Jika perlu landing page pemasaran terpisah di atas game |
| Musik browser memakai OpenMSX 0.4.2 (GPLv2) via `MusicDriver_Emscripten` + streaming MP3 on-demand hasil render FluidR3 GM (MIT) | **Ditetapkan (Fase J)** | Jika synth MIDI WebAudio native lebih ringan & setara lintas Safari/iOS |
| Musik OpenMSX (loop/auto-next/shuffle) dan OpenSFX (efek klik & suara) aktif `On` by default dengan unlock sinkron fase capture | **Ditetapkan (Fase K)** | Jika bandwidth awal 13 MiB OpenSFX perlu di-lazy-load di jaringan lambat |
| Dukungan mobile Android & iOS aktif (touch pan/pinch/mode Build, keyboard virtual C++↔JS, auto GUI-scale, HUD/modal responsif) | **Ditetapkan (Fase K)** | Saat riset ulang batas memori WebAssembly iOS Safari untuk peta besar |

---

**Kriteria Akhir untuk Membuka Beta Privat:** Pemain kedua dari profil browser bersih dapat membuka tautan room, menerima build dan preset NewGRF yang tepat dalam satu klik persetujuan, bermain stabil bersama pemilik, keluar, dan kembali ke dunia yang sama setelah server tidur. Pemain solo dapat memulihkan save saat offline penuh. Setiap build yang didistribusikan ke browser memiliki arsip source GPLv2 dan pemberitahuan lisensi/aset yang lengkap serta teruji dapat dibangun ulang.
