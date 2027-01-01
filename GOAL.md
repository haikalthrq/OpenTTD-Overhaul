# GOAL — OpenTTD Overhaul (Fork Web JGRPP)

**Kajian kelayakan, keputusan arsitektur, dan rencana eksekusi · 1 Januari 2027**<br>
**Status:** Live di produksi (`https://openttd.haikalathaya.cv`) — Fase A–P selesai & terverifikasi<br>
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

> **Status bukti:** Audit baseline kode/rilis dilakukan 26–27 Desember 2026. Fase A–P kini telah diimplementasikan, diuji, dan live di produksi (`https://openttd.haikalathaya.cv`). Progres historis desktop v1 lalu mobile Fase K/L dicatat di §10.

### Kelayakan ringkas

UI/web, gameplay C++ kecil–menengah, save lokal, cloud save, dan room terkelola layak diprototipekan. Multiplayer baru layak setelah bukti determinisme WASM32–Linux x86_64; NewGRF otomatis hanya untuk paket terverifikasi; solo offline memerlukan PWA. Self-host adalah target v2, sedangkan host dari tab dan join universal server publik berbiaya tinggi/di luar v1. Mobile dibangun bertahap pada K–L; kapasitas dan RAM harus diukur. Semua perubahan simulasi deterministik dan terversi di save.

---

## 2. Bukti Source Code, Proyek Pembanding & Temuan Audit

### 2.1 Audit Upstream, Pembanding & Kode Kritis

- `web-main` harus tetap berbasis `jgrpp-0.74.0` (`025f4755c066816e045b7d53b169b9f35ff430e7`); branch upstream `jgrpp` bergerak sampai `b6d3d32de5` per 25 Desember 2026 dan dipertahankan sebagai mirror bersih. JGRPP adalah varian game tersendiri; save tidak kompatibel dengan vanilla.
- `embeddedt/OpenTTD-modded` berbasis JGRPP 0.59.1, dihentikan pada 2026, dan `pre.js`-nya identik dengan JGRPP. Gunakan hanya sebagai referensi/port terpilih beratribusi: RMB scroll tanpa pointer lock dan CI `deploy.yml`; jangan jadikan induk atau merge seluruh `stock_jgr`. `nettyks/transport-tycoon-web` memberi referensi topologi HTTPS/WSS/TCP tetapi membangun vanilla; Ake memberi preseden JGRPP 0.63.3 web yang bukan tolok ukur performa kini; `montytorr/openttd` memakai KasmVNC/video streaming dan bukan arsitektur sasaran. Issue desync historis JGRPP #401/#447/#149 adalah skenario regresi, bukan bukti bug masih ada.
- Emscripten baseline memakai `emsdk:6.0.1`, custom `liblzma.py`, FindLibLZMA/PNG/SDL2/ZLIB (tanpa ZSTD), `-lidbfs.js`, heap awal 32 MiB dengan `ALLOW_MEMORY_GROWTH=1`, ekspor `_main`/`_em_openttd_add_server`, preload `english.lng` + docs, dan tanpa `-pthread`. CI `workflow_call` tidak otomatis jalan saat push. Bahasa Indonesia perlu `.lng`; font harus diuji karena FreeType/FontConfig tidak dikompilasi.
- `pre.js` memakai `-mnull -snull -vsdl`, redirect BaNaNaS ke `wss://bananas-server.openttd.org/`, dan polyfill `SOCKFS.websocket_sock_ops.createPeer`. `shell.html` mengunduh base graphics saat startup. Audit menemukan callback error `FS.syncfs(false, ...)` diabaikan; isolasi adaptor SOCKFS yang rentan perubahan SDK, cek error syncfs, dan cache OpenGFX. Tanpa `-pthread`, `StartNewThread` menangkap `std::system_error` lalu fallback ke main thread; callback web bisa di-throttle saat tab tersembunyi.
- **BaNaNaS:** build Emscripten tidak memakai libcurl dan menautkan `http_none.cpp`, yang memanggil `OnFailure()` untuk HTTP; konten jatuh ke fallback protokol WSS. Ukur dahulu; jika lambat untuk preset 20–50 MiB, pertimbangkan `http_emscripten.cpp` berbasis fetch/emscripten_fetch hanya dengan CORS/proxy sah. Di `__EMSCRIPTEN__`, Search Internet/LAN, Add Server, Start Server dinonaktifkan; lobby eksternal mengisi daftar via `em_openttd_add_server`. Auto-join memerlukan ekspor C++ khusus, bukan sekadar `NetworkAddServer`.
- `IsNetworkCompatibleVersion` memerlukan exact tagged release (atau hash suffix jika untagged); server juga memeriksa versi NewGRF engine dan `supports_zstd`. Jangan bypass/memalsukan pemeriksaan; pakai pasangan biner satu commit dan tag singkat unik karena batas panjang revisi jaringan.
- NewGRF dicocokkan sebagai exact `GRFID + MD5`; `CalcGRFMD5Sum` memakai data section (`GRFGetSizeOfDataSection`), bukan MD5 arsip. Jangan mengganti paket karena nama sama; scanner engine otoritatif. Native Linux mendukung `zstd` (sekitar 30× lebih cepat dari `lzma`) sedangkan Emscripten standar tidak; `saveload.cpp` memanggil `openttd_syncfs()` setelah save. Uji lintas WASM/native dan tetapkan `lzma` untuk file bersama atau port `zstd`.
- Referensi audit tetap: [CMakeLists](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/CMakeLists.txt), [Emscripten source](https://github.com/JGRennison/OpenTTD-patches/tree/jgrpp-0.74.0/os/emscripten), [network content](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/src/network/network_content.cpp), [save/load](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/src/sl/saveload.cpp), [debugging desync](https://github.com/JGRennison/OpenTTD-patches/blob/jgrpp-0.74.0/docs/debugging_desyncs.md).

---

## 3. Tata Kelola Fork, Alur Git & Kepatuhan Lisensi (GPLv2)

### 3.1 Alur Git untuk `haikalthrq/OpenTTD-Overhaul`

Repo engine `OpenTTD-Overhaul` adalah fork GitHub dari JGRPP; kode layanan web dipisah di direktori `tools/` untuk menjaga batas kode dan upgrade upstream. Kebijakan atribusi patch dari `embeddedt/OpenTTD-modded` dicatat pada commit `883e4ea32`: cherry-pick saja, audit, dan pertahankan kredit/rujukan. Rincian operasional:

1. **Pisahkan kode engine dan layanan web:**
   - `OpenTTD-Overhaul` (repo ini): kode C++ engine, build Emscripten, adaptor JS/WASM tipis, dan patch gameplay.
   - Web lobby, room API, WS gateway, dan ops scripts berada di bawah `tools/` dalam repo ini, terpisah rapi dari biner engine C++ GPLv2 dan build tree agar rilis berpasangan tetap sinkron.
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
- Tautan sumber per rilis harus immutable: `https://github.com/haikalthrq/OpenTTD-Overhaul/archive/<commit>.tar.gz`.
- **Pertahankan atribusi & penanda perubahan:** Pertahankan seluruh header copyright, teks lisensi, penyangkalan jaminan, dan `CREDITS.md`. Tandai file yang dimodifikasi beserta tanggal perubahannya.
- **Rebranding jujur:** Gunakan nama, logo, domain, dan deskripsi sendiri. Nyatakan secara jelas sebagai *"Independent community fork based on JGR's Patch Pack & OpenTTD"*. Jangan mengklaim dukungan resmi.
- **Pemisahan backend:** Layanan backend independen (API room, auth, gateway WSS) yang berkomunikasi lewat protokol jaringan tidak otomatis menjadi karya turunan GPLv2 selama tidak menautkan/menyalin kode GPL ke dalamnya. Meski begitu, membuka skrip launcher/gateway bila memungkinkan tetap menjadi praktik paling aman.
- **Audit aset terpisah (Wajib sebelum live):** kunci OpenGFX 7.1 (GPLv2), OpenSFX 1.0.3 (Sampling Plus 1.0), OpenMSX 0.4.2 (GPLv2), dan FluidR3 GM SoundFont (MIT; via FluidSynth LGPL-2.1). **Nol** aset komersial *Transport Tycoon Deluxe* dan nol mirroring NewGRF/font pihak ketiga yang hak redistribusinya belum diverifikasi.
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
- **Snapshot room hosted:** Autosave server tiap **5 menit**, sebelum shutdown/sleep, dan sebelum migrasi build. Retensi: 6 snapshot terbaru + 7 snapshot harian + minimal 1 salinan off-host. Uji restore secara berkala di proses terisolasi.

---

## 8. Strategi Fitur Custom & Pengalaman Bermain

### 8.1 Urutan Prioritas Tempat Perubahan

Pilih mekanisme perubahan yang paling kecil risikonya terhadap kompatibilitas dan maintenance upstream:

| Jenis Fitur | Lokasi Perubahan | Uji Wajib |
|---|---|---|
| Lobby, daftar room, preset, statistik web, cloud save | Website & Backend (`tools/` di repo ini) | Hak akses, privasi, perpindahan build |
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
| **K. Audio Original & Kompatibilitas Mobile (Android/iOS)** | Musik loop/auto-next/shuffle default, OpenSFX `On`, unlock audio sinkron, touch, keyboard, auto GUI-scale, HUD/modal responsif | +3–6 |
| **L. Startup/CDN & Hybrid Compact Mobile HUD** | Cache immutable + sidecars lossless, SW single-flight, SFX deferred, progress nyata, HUD ringkas dan panduan landscape | +4–8 |
| **M. Web Audio Music Engine & Startup Musik Instan** | Migrasi OpenMSX ke Web Audio API murni (nol kartu media OS), unlock gesture dini, prefetch paralel title track, penundaan cold OpenSFX, dan cache MP3 terverifikasi di SW | +2–3 |
| **N. Kontrol Mobile Natural & Perbaikan Input** | Dropdown mobile tanpa auto-keyboard, konfirmasi build ghost preview, scroll daftar UI, 2-finger pan di mode Build, batas zoom-out dinamis, dan perbaikan Backspace/Delete IME | +2–4 |
| **O. Akun Wajib, Cookie 30 Hari, Turnstile & Unduh Save Room** | Gerbang akun wajib (Username + Password + Confirm Password), cookie HttpOnly 30 hari + CSRF, Cloudflare Turnstile pada Register/Login, fallback Solo Offline via profil lokal ter-cache, dan unduh `.sav` room untuk Host & seluruh pemain room | +2–4 |
| **P. QA Hardening (Issues #1–#5)** | Self-healing IDBFS + status persistensi jujur per file, normalisasi wheel zoom + cooldown, peringatan depot/station terputus & deteksi kendaraan terjebak cepat, state-machine loading monoton 3-fase, dan tata letak window/tooltip/world-gen layar sempit | +2–4 |
| **I. Jalur v2 (Opsional)** | Paket Self-Host (Docker + konektor keluar) / Dual-client eksternal | +8–20 |

> **Gerbang Keputusan Utama:** Fase **A–B (7–17 hari kerja)** menentukan kelayakan seluruh investasi proyek. Jangan melompat ke Fase E atau H sebelum Fase B terverifikasi hijau.

### 9.2.1 Spesifikasi Fase J: Main Menu OpenTTD Original & Musik OpenMSX

- `/` menjalankan main menu asli (`opntitle.dat`) dengan `<base href="/builds/<defaultBuildId>/">`. Tombol C++ `WID_SGI_PLAY_NETWORK` membuka server list dalam same-origin `<dialog>` menuju `/lobby?embed=1` dengan `X-Frame-Options: SAMEORIGIN`; standalone `/lobby` dan `#invite=` tetap tersedia. Scope SW tetap `/builds/<buildId>/`.
- Musik TTD 1995 berhak cipta tidak digunakan. Driver baru `MusicDriver_Emscripten` (`src/music/emscripten_m.{cpp,h}`) menghubungkan `PlaySong`, `StopSong`, `IsSongPlaying`, `SetVolume` ke Jukebox karena Emscripten memakai `null_m`/`NoMusic` dan `BaseMusic::search_in_tars = false`. `openmsx-0.4.2.tar` (GPLv2, ~137 KB) diekstrak ke MEMFS `/baseset/openmsx-0.4.2/` (31 lagu/playlist); MP3 hasil render MIDI OpenMSX via FluidSynth + FluidR3 GM (MIT) di-stream per lagu (`music/openmsx-0.4.2/*.mp3`) demi kompatibilitas Chrome/Firefox/Safari iOS dan boot ringan.
- Catat OpenMSX GPL-2.0-only dan FluidR3 GM MIT di `docs/THIRD_PARTY_ASSETS.md`, `os/emscripten/THIRD_PARTY_NOTICES.txt`, `build-manifest.json`. Gerbang Fase J: unit test, TRIAD Visual + Binary Audit, build WASM/native berpasangan (tanpa `-m`), E2E lintas browser sebelum produksi.

### 9.2.2 Spesifikasi Fase K: Audio Original & Kompatibilitas Mobile (Android & iOS)

- `MusicDriver_Emscripten::PlaySong` meneruskan `song.loop` untuk tema `ThemeOnly`; state `<audio>` memisahkan `loading`/`ended` agar `CheckStatus() -> Next()` auto-next; `music.shuffle` aktif default.
- OpenSFX 1.0.3 (klik, kereta, lonceng, kas) `On` default, dapat dimatikan via HUD `Sound` dan disimpan di `localStorage`. Unlock listener pada `capture: true` untuk `pointerdown`, `touchstart`, `touchend`, `mousedown`, `click`, `keydown`, memanggil `play()`/`resume()` sinkron saat interaksi pertama di canvas untuk Chrome/Firefox/Android/Safari iOS.
- Viewport `viewport-fit=cover`, canvas `touch-action:none`, safe-area `env(safe-area-inset-*)`, `100dvh`. `window.openttdMobile`: tap satu jari=klik kiri; drag satu jari=Pan atau Build; pinch dua jari=sintesis wheel; long-press=klik kanan/tooltip.
- Keyboard virtual: hook C++ `EditBoxGainedFocus`/`EditBoxLostFocus`, `em_openttd_send_text_input`/`em_openttd_send_key`, `<input id="mobile-kbd-input">`, tombol HUD. Jika `_gui_scale_cfg == -1`, set auto GUI scale ke `-150` via `em_openttd_set_gui_scale`; sembunyikan `#btn-fullscreen` jika API tidak didukung (iPhone Safari); modal (`#lobby-overlay-dialog`, `#saves-dialog`, `#bookmarks-dialog`, `#newgrf-join-dialog`, `/lobby`) responsif pada 390×844 dan 844×390. Peringatan memori ramah untuk peta 1024×1024.


### 9.2.3 Spesifikasi Fase L: Startup/CDN Mobile, HUD Ringkas & Panduan Landscape

#### Startup cepat tanpa kehilangan kualitas

- **Cache immutable:** aset statis `/builds/<build_id>/*` (`.wasm`, `.data`, `.js`, `.css`, `.tar`, `.mp3`, `.png`, `.ico`) memakai `Cache-Control: public, max-age=31536000, immutable` dan `ETag`; `If-None-Match` cocok memberi `304`. `/`, `openttd.html`, `sw.js`, `build-manifest.json` tetap `no-cache`. Cloudflare Cache Rule mencache `/builds/*` di edge; target `cf-cache-status: HIT` untuk `.wasm` dan `.data`.
- **Sidecar lossless:** `tools/stage-web-bundle.mjs` membuat `.br` dan `.gz` untuk aset kompresibel `.wasm`, `.data`, `.js`, `.html`, `.json`, serta `opengfx-7.1.tar`, `opensfx-1.0.3.tar`, `openmsx-0.4.2.tar`. `tools/room-service/server.mjs` melayani sidecar cocok dengan `Content-Encoding` + `Vary: Accept-Encoding`; hilangkan latency Brotli origin dan kurangi wire transfer `.tar` sekitar 2.4 MB tanpa kehilangan kualitas.
- **Service Worker `os/emscripten/sw.js`:** install hanya precache shell ringan (`openttd.html`, `web_shell.js`, `manifest.webmanifest`, `build-manifest.json`), lalu `skipWaiting()` dan `clients.claim()`. Intersep aset berat (`openttd.js`, `.wasm`, `.data`, tiga `.tar` baseset) dengan map single-flight (deduplikasi request), verifikasi SHA-256, dan tulis ke Cache API pada pass pertama: nol byte diunduh dua kali serta tiap file segera offline-persistent. Setelah top-off pasca-boot lengkap, promosikan completion marker `__openttd_engine_complete__` secara atomik.
- **OpenSFX deferred (13 MB):** Title Screen tampil segera setelah `wasm + data + opengfx` siap pada cold visit; unduh `opensfx-1.0.3.tar` di background tanpa blocking. `Sound: Loading…` berubah otomatis menjadi `Sound: On`; cache membuat aktivasi kunjungan ulang instan.
- **Preload/progres:** `<link rel="preload">` untuk `openttd.wasm`, `openttd.data`, `baseset/opengfx-7.1.tar`. Ganti teks statis `(2 / 42) Loading ... / Preparing game ...` dengan progress bar berisi persentase, MB terunduh, dan tahap `Engine → Graphics → Starting`.

#### Hybrid Compact Mobile HUD (`<= 720px` / touch) & landscape

- Desktop `> 720px` non-touch mempertahankan HUD klasik penuh dengan bevel horizontal. Mobile `<= 720px` atau coarse pointer bebas scroll horizontal dan tombol terpotong; bar atas 38px portrait, 32–34px landscape.
- Kiri: `☰ Menu` membuka drawer/dropdown bevel OpenTTD dengan target sentuh 44px berisi `Servers`, `Saves`, `Bookmarks`, `Sound: On/Off`, `Music: On/Off`, dan status storage/sync. Peringatan storage merah pindah ke menu bersama indikator ringkas agar tidak menutup canvas.
- Kontrol utama selalu terlihat dan satu tap: `Pan`/`Build`, `Keys`, serta `⛶` Fullscreen Android. Sembunyikan Fullscreen otomatis di iPhone Safari bila API tidak tersedia.
- Pada touch portrait (`pointer: coarse` + `orientation: portrait`), tampilkan prompt non-blocking: **“Rotate your device to landscape for the best OpenTTD experience”**. `Enter Landscape & Fullscreen` memanggil `requestFullscreen()` + `screen.orientation.lock('landscape')` di Android; sembunyikan aksi jika Fullscreen/Orientation Lock tidak didukung. `Continue in Portrait` menutup prompt untuk sesi lewat `sessionStorage`. Prompt hilang segera saat landscape. Tombol `⛶` juga mencoba `screen.orientation.lock('landscape')` secara senyap.

### 9.2.4 Spesifikasi Fase M: Web Audio Music Engine (Zero OS Media Card) & Startup Musik Instan Mobile

- **Engine Web Audio murni (`os/emscripten/pre.js`):** Ganti `HTMLAudioElement` (`new Audio()`) dengan `AudioContext` terpisah (`musicCtx`, terpisah dari `Module.SDL2.audioContext`), `GainNode`, dan `AudioBufferSourceNode` via `decodeAudioData`; simpan hanya 1 decoded `AudioBuffer` aktif. Hilangkan kartu media player, tombol Pause, dan progress bar di Notification Center/Lock Screen Android/iOS; kontrol volume musik iOS Safari lewat `GainNode`, loop title gapless, serta `visibilitychange` untuk suspend/resume saat tab diminimize.
- **Unlock gesture dini:** Listener fase capture untuk `pointerdown`, `touchstart`, `touchend`, `mousedown`, `click`, dan `keydown` langsung memanggil `musicCtx.resume()` saat `openmsx.enabled` aktif, sebelum `activateOpenMSX()` selesai agar tap pertama saat loading tidak terbuang.
- **Startup musik instan mobile (`web_shell.js` + `pre.js` + `sw.js`):** Saat preferensi musik aktif, prefetch paralel `baseset/openmsx-0.4.2.tar` dan `music/openmsx-0.4.2/tttheme2.mp3` sejak `init()`; reuse pada `enableOpenMSX()`/`playSong()` tanpa unduh atau hash ulang. Tunda unduhan cold `opensfx-1.0.3.tar` (13 MB) sampai title music siap, dengan timeout pengaman 3.5 detik, dan geser background `WARM_CACHE` ke 4 detik agar bandwidth tidak berebut. Untuk request yang terjadi saat Service Worker mengontrol halaman, `sw.js` memverifikasi SHA-256 dan meng-cache track MP3 OpenMSX non-`Range` (`warmName`, fail-closed), sehingga reload terkontrol, kunjungan ulang, dan pemutaran offline atas track yang sudah di-cache mulai instan tanpa roundtrip jaringan. Kunjungan pertama yang benar-benar baru, sebelum Service Worker mengambil kendali, mengandalkan prefetch paralel dan cache edge Cloudflare.

### 9.2.5 Spesifikasi Fase N: Kontrol Mobile Natural, Konfirmasi Build, Batas Zoom-Out & Perbaikan Dropdown/Keyboard

- **Dropdown filterable mobile (Rel/Jalan/Trem & 16 dropdown lain):** Pada `__EMSCRIPTEN__` saat perangkat touch aktif, `DropdownWindow` di `src/dropdown.cpp` tidak otomatis memfokuskan `WID_DM_FILTER` saat dibuka agar keyboard virtual tidak muncul otomatis dan me-resize/menutup dropdown; kotak filter tetap dapat diketuk manual untuk mencari.
- **Backspace & Delete keyboard virtual (`src/network/network_emscripten_bridge.cpp`, `os/emscripten/web_shell.js`):** Perbaiki urutan argumen `HandleKeypress(keycode, 0)`, tambahkan aksi `WKC_DELETE`, serta tangani `beforeinput` (`deleteContentBackward`/`deleteContentForward`) dan sentinel zero-width untuk IME Android (Gboard/SwiftKey) dengan deduplikasi terhadap `keydown`.
- **Konfirmasi sebelum membangun di mobile (`_thd` Ghost Preview):** Tap satu jari di peta saat tool konstruksi aktif pada touch device memindahkan posisi preview (`mousemove`) dan menampilkan bar konfirmasi bevel OpenTTD (`✓ Build Here` / `✕ Cancel`) di bawah layar sehingga bangunan seperti bandara/stasiun/depot tidak terbeli tanpa sengaja; pan/zoom membatalkan koordinat preview basi.
- **Scrolling daftar UI, 2-Finger Pan & Smart Build Mode (`pre.js` + `em_openttd_get_touch_context`):** Geseran satu jari di atas jendela UI yang memiliki scrollbar diubah menjadi scroll daftar (`wheel`) tanpa menggeser peta; 2 jari mendukung **pan + pinch-zoom** serentak di mode `Pan` maupun `Build`; di mode `Build` saat tidak ada tool konstruksi aktif, geser satu jari otomatis menggeser peta.
- **Batas zoom-out dinamis sesuai ukuran peta (`src/viewport.cpp`, `src/main_gui.cpp`):** `GetEffectiveMaxZoom()` membatasi zoom-out maksimum secara dinamis berdasarkan dimensi peta vs viewport (berhenti begitu seluruh peta muat dengan margin ~15%, minimal `Out2x`) dan langsung melakukan `ClampViewportToMap()` saat zoom-out agar kamera tidak terlempar ke area hitam.

### 9.2.6 Spesifikasi Fase O: Akun Wajib (Opsi 1), Cookie HttpOnly 30 Hari, Turnstile & Unduh Save Room

- **Gerbang akun wajib (Opsi 1):** Pengunjung yang belum masuk pada `/` dan `/lobby` melihat jendela bevel OpenTTD klasik `Sign In` / `Register` dengan `Username`, `Password`, dan `Confirm Password`. Sesi anonim/guest (`/api/auth/session`) dinonaktifkan secara default di produksi (`allowGuestSessions: false`, mengembalikan `403 GUEST_SESSIONS_DISABLED`).
- **Sesi terpadu Cookie `HttpOnly` 30 hari + CSRF:** Login dan registrasi menerbitkan cookie `openttd_session` berumur 30 hari (`HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`, ditambah `; Secure` di HTTPS/produksi), tersimpan sebagai hash di SQLite `user_sessions` dan dicabut saat `Sign out`. Permintaan mutasi berautentikasi cookie wajib lolos proteksi CSRF (`Origin`/`Referer` same-origin dan menolak `Sec-Fetch-Site: cross-site`). Frontend tidak menyimpan token mentah di `localStorage`/`sessionStorage`; hanya profil non-rahasia (`localStorage['openttd.auth.profile']`) yang di-cache agar pemain yang pernah masuk tetap dapat bermain **Solo Offline** saat tanpa koneksi.
- **Cloudflare Turnstile (Register & Login saja):** Mode `managed`, render eksplisit, dan reset token sekali-pakai setiap submit/error/pindah tab. Verifikasi kanonis server-side `siteverify` (`success === true`, `action === 'register' | 'login'`, `hostname` di allowlist `TURNSTILE_HOSTNAMES`, timeout 10 detik, *fail-closed*). Tanpa bypass berbasis username di produksi; pengujian CI/lokal menggunakan mock `turnstileVerifyUrl` atau konfigurasi tanpa secret di lingkungan uji lokal.
- **Unduh `.sav` Room untuk Host & Pemain Room (`GET /api/rooms/:id/save`):** Otorisasi melalui `resolveRoomAccess` (pemilik room, admin, anggota room, pemain room publik, dan pemegang tautan undangan privat; `404` untuk pihak tidak berwenang pada room privat). Saat room `ready`, snapshot segar diambil (coalescing + jendela pakai ulang 15 detik) atau menyajikan snapshot terverifikasi terbaru dengan validasi containment & non-symlink serta `Content-Disposition: attachment`. Tombol **Download save (.sav)** tersedia di panel info server `/lobby` dan modal `Saves` saat berada di dalam room.

### 9.2.7 Spesifikasi Fase P: QA Hardening (Resiliensi Storage, Input Wheel, Konektivitas Jalan, Boot Monoton & Layar Sempit)

- **Self-healing IDBFS & status save jujur (`pre.js` + `shell.html` + `web_shell.js`):** Bungkus `IDBFS.getDB` untuk eviksi otomatis handle mati melalui `onclose`/`onversionchange` dan auto-retry 2× pada error koneksi (`InvalidStateError`/`AbortError`/closing). Klasifikasikan error secara akurat (kuota, koneksi, izin) tanpa menyalahkan kuota keliru; lacak persistensi per file (`persisted` vs `In memory only`) di dialog `Saves`.
- **Normalisasi wheel zoom & cooldown viewport (`src/video/sdl2_v.cpp` + `src/main_gui.cpp`):** Akumulator float `preciseY` khusus `__EMSCRIPTEN__` memakai ambang `±1.0` per step dan reset saat arah berbalik atau idle >200 ms. Terapkan cooldown minimal ~100 ms antar-step zoom viewport tanpa memperlambat scroll daftar UI, serta hormati `scrollwheel_multiplier`.
- **Validasi konektivitas depot/station & deteksi kendaraan terjebak cepat (`src/road_func.h`, `src/road_cmd.cpp`, `src/road_gui.cpp`, `src/depot_gui.cpp`, `src/vehicle_gui.cpp`, `src/roadveh_cmd.cpp`):** Helper bersama `IsRoadEntranceConnected(...)` memberi peringatan non-blocking saat road/tram depot atau road stop terpasang tanpa jalan penghubung, termasuk di jendela depot. Deteksi kendaraan yang terjebak di depot buntu (`cur_speed = 0`) dan tampilkan `Trapped: depot/road not connected`, bukan kecepatan palsu 30 km/h; hasil deterministik tanpa mengubah format savegame.
- **Monotonic single-writer boot progress (`shell.html` + `pre.js`):** `window.openttdBootProgress` menjadi satu-satunya pengendali dan penulis DOM untuk bar, persen, serta counter tiga fase: `0–55%` Engine & Data, `55–85%` Base Graphics, `85–100%` Storage & Startup. Gunakan ukuran uncompressed dari manifest dengan clamp ketat `0..100%` dan hapus konflik penulis legacy `/ 42`.
- **Tata letak window, tooltip & World Generation di viewport sempit (`src/window.cpp`, `src/misc_gui.cpp`, `src/genworld_gui.cpp`):** Clamp bagian bawah window terhadap `GetMainViewBottom()`, gunakan penempatan minimum-overlap/berseberangan saat `_screen.width < 1024`, dan buat tooltip *click-through* di `FindWindowFromPt` agar tidak memblokir tombol seperti `Go To`. Rapikan baris border World Generation dengan `SetPIP` dan lebar natural label arah agar teks tidak tumpang tindih.

### 9.3 Mengukur Kapasitas VPS & Biaya Secara Empiris

Jangan menebak jumlah room per VPS hanya dari besar RAM. Simulasi CPU single-core, lonjakan kompresi saat join/save, I/O disk snapshot, dan bandwidth keluar dapat menjadi bottleneck lebih awal.

- **Prosedur benchmark:** Jalankan 1, 2, 4, lalu 8 room memakai save late-game yang identik di VPS target (sambil layanan lain di VPS tetap berjalan). Catat durasi tick p95, CPU per core, RSS puncak saat map transfer/save, I/O disk, dan bandwidth keluar. Hentikan penambahan room saat kecepatan simulasi mulai turun konsisten.
- **Contoh kalkulasi kasar (untuk diuji ulang dengan angka nyata):**
  - *Cloud solo:* 100 akun × 3 slot × 2 revisi × 25 MiB = ~14,65 GiB (sebelum backup).
  - *Snapshot room:* 100 room × 13 snapshot × 5 MiB = ~6,35 GiB.
  - *Bandwidth map transfer:* 20 pemain × 3 kali join × peta 12 MiB = 720 MiB trafik keluar sebelum paket permainan reguler.
  - Untuk pemain Indonesia, bandingkan RTT nyata region Jakarta vs Singapura sebelum memilih host produksi.

### 9.4 Eksperimen Empiris P0–P2 & Minggu Pertama

| Prioritas | Pertanyaan/bukti penutup |
|---|---|
| **P0** | Build `emsdk:6.0.1` bersih (log, artefak, ukuran, solo profil kosong); query/join WSS-to-TCP tanpa patch protokol besar (handshake + 2 browser 60 menit); determinisme WASM/native pada save sibuk (soak/replay, `-d desync=1` bila gagal). |
| **P0** | Ukur fallback BaNaNaS WSS (`http_none.cpp`) pada paket kecil dan preset 20–50 MiB; putuskan perlu tidaknya `http_emscripten.cpp`. Profil stutter CargoDist/autosave 512²/1024² dan round-trip `zstd`/`lzma`. |
| **P0** | Buktikan IndexedDB konsisten: 20 save/reload, cold-start offline, kuota penuh, dua tab. |
| **P1** | Tab background 1/5/15 menit di Chrome/Firefox; kapasitas/biaya VPS melalui benchmark 1/2/4/8 room serta bandwidth. |
| **P2** | Stabilitas SDL2/OpenSFX di perangkat fisik, audit lisensi suara, kelayakan self-host/mobile v2 dan konektor NAT. |

**Minggu pertama:** hari 1 baseline + dependensi dan join native; hari 2 build WASM/ukur boot-input-RAM-save; hari 3 gateway tetap dan query; hari 4 dua browser 60 menit dengan fitur JGRPP/background/reconnect; hari 5 BaNaNaS WSS, round-trip save, laporan Spike #1 dan revisi estimasi C–E.

---

## 10. Log Keputusan (Decision Log)

| Keputusan | Status | Kapan Perlu Dibuka Kembali |
|---|---|---|
| Basis `JGRennison/OpenTTD-patches` (bukan `embeddedt`) & 4 tujuan utama produk | **Ditetapkan** | Hanya jika ruang lingkup produk berubah |
| Kunci baseline di tag `jgrpp-0.74.0` (`025f4755c0`) pada branch `web-main`; `jgrpp` tetap bersih | **Ditetapkan** | Saat upgrade terencana ke rilis JGRPP berikutnya |
| Arsitektur v1: WASM lokal + Managed Linux Dedicated Server (Create Room) + Solo Offline | **Ditetapkan** | Jika Spike #1 membuktikan WASM–native tidak dapat disinkronkan |
| Tunda *Host dari Tab Browser*, *External Public Proxy*, dan *Self-Host* ke v2+; mobile/touch berkembang pada K–L | **Rekomendasi** | Setelah Beta v1 stabil dan terukur kapasitas/permintaannya |
| NewGRF 1 klik dijamin untuk preset terverifikasi; impor manual untuk file lokal/privat host | **Rekomendasi** | Jika muncul skema distribusi legal baru untuk paket non-BaNaNaS |
| Uji fallback BaNaNaS WSS (`http_none.cpp`) dulu sebelum menulis `http_emscripten.cpp` | **Terverifikasi (Fase D)** | Jika benchmark menunjukkan fallback WSS terlalu lambat / sering timeout |
| Samakan codec save (`lzma` atau tambah port `zstd` ke Emscripten) | **Ditetapkan (Fase C — port zstd aktif)** | Setelah benchmark kecepatan save server & ukuran port `zstd` di WASM |
| Kuota cloud solo (3 slot × 15–25 MiB × 2 revisi), target performa & kapasitas VPS | **Ditetapkan (Fase G–H — 3 slot × 25 MiB × 2 revisi)** | Setelah data ukuran save nyata dan benchmark VPS tersedia |
| Root `/` menyajikan Main Menu OpenTTD asli + tombol *Multiplayer* membuka overlay `/lobby?embed=1` (`X-Frame-Options: SAMEORIGIN`) | **Ditetapkan (Fase J)** | Jika perlu landing page pemasaran terpisah di atas game |
| Musik browser memakai OpenMSX 0.4.2 (GPLv2) via `MusicDriver_Emscripten` + streaming MP3 on-demand hasil render FluidR3 GM (MIT) | **Ditetapkan (Fase J)** | Jika synth MIDI WebAudio native lebih ringan & setara lintas Safari/iOS |
| Musik OpenMSX (loop/auto-next/shuffle), OpenSFX `On`, dan unlock sinkron fase capture | **Ditetapkan (Fase K)** | Jika butuh tuning audio lintas browser |
| Sejarah scope: dokumen awal menarget desktop v1 dan menunda touch; Fase K menetapkan kompatibilitas Android/iOS, Fase L menambah startup cepat, HUD ringkas, dan panduan landscape | **Ditetapkan (K–L)** | Berdasarkan hasil uji perangkat, startup, dan batas RAM |
| Cache immutable, sidecar `.br`/`.gz`, SW single-flight + SHA-256/marker atomik, OpenSFX deferred, serta HUD/prompt Fase L | **Ditetapkan (Fase L)** | Setelah pengukuran boot, cache edge, dan uji Android/iOS |
| Pemutar musik OpenMSX bermigrasi ke Web Audio API murni (tanpa HTMLAudioElement / OS MediaSession card) dengan prefetch paralel title track, penundaan cold OpenSFX, dan cache MP3 terverifikasi di SW | **Ditetapkan (Fase M)** | Jika ada batasan RAM perangkat sangat rendah yang menuntut streaming terkompresi |
| Kontrol mobile natural (dropdown tanpa auto-keyboard, konfirmasi build ghost preview, scroll daftar UI, 2-finger pan di mode Build, batas zoom-out dinamis, dan perbaikan Backspace/Delete IME) | **Ditetapkan (Fase N)** | Berdasarkan umpan balik uji perangkat HP pasca-deploy |
| Dukungan mobile Android & iOS aktif (touch pan/pinch/mode Build, keyboard virtual C++↔JS, auto GUI-scale, HUD/modal responsif) | **Ditetapkan (Fase K)** | Saat riset ulang batas memori WebAssembly iOS Safari untuk peta besar |
| Akun terdaftar wajib untuk semua pemain (Opsi 1), sesi cookie HttpOnly 30 hari + CSRF, Cloudflare Turnstile pada Register & Login, fallback Solo Offline, dan unduh .sav room untuk Host & pemain | **Ditetapkan (Fase O)** | Jika kelak dibutuhkan mode guest terbatas atau OAuth pihak ketiga |
| Pola sistemik Fase P untuk seluruh kelas isu QA #1–#5 (self-healing IDBFS + persistensi per-file, akumulator wheel zoom, validasi konektivitas jalan & deteksi terjebak cepat, boot state-machine monoton, dan window/tooltip/world-gen responsif layar sempit) | **Ditetapkan (Fase P)** | Jika terjadi perubahan besar pada backend storage browser atau mesin GUI upstream |

---

**Kriteria Akhir untuk Membuka Beta Privat:** Pemain kedua dari profil browser bersih dapat membuka tautan room, menerima build dan preset NewGRF yang tepat dalam satu klik persetujuan, bermain stabil bersama pemilik, keluar, dan kembali ke dunia yang sama setelah server tidur. Pemain solo dapat memulihkan save saat offline penuh. Setiap build yang didistribusikan ke browser memiliki arsip source GPLv2 dan pemberitahuan lisensi/aset yang lengkap serta teruji dapat dibangun ulang.
