# Production Deployment

This runbook deploys the Unified Platform behind Caddy TLS. Keep the Linux Dedicated binary and browser bundle paired to the same clean source revision.

## 1. Prerequisites and paired build staging

Use a release host with Docker Compose, a DNS name pointed at it, and inbound TCP 80/443. Build the Linux Dedicated `openttd` binary and Emscripten web assets from the same committed revision. Commit all source changes first: staging rejects dirty or untracked trees unless the development-only `--allow-dirty` option is used.

`OPENTTD_SERVER_DIR` must point to the full Linux dedicated server directory: the `openttd` binary plus `lang/`, `baseset/` (including `openttd.grf`), `game/`, `ai/`, and `scripts/`. Do not configure it to a directory containing only the binary. Stage the web build with OpenGFX 7.1 and, optionally, OpenSFX 1.0.3:

```sh
node tools/stage-web-bundle.mjs \
  --build-dir /path/to/emscripten-build \
  --out-dir /srv/openttd/builds/BUILD_ID \
  --build-id BUILD_ID \
  --opengfx /path/to/opengfx-7.1.tar \
  --opensfx /path/to/opensfx-1.0.3.tar \
  --openmsx /path/to/openmsx-0.4.2.tar \
  --openmsx-tracks /path/to/openmsx-mp3-dir
```

Omit `--opensfx` when not staging optional sound assets. Do not use `--allow-dirty` for production. Confirm the staged `build-manifest.json` identifies the expected commit and source archive. The OpenMSX archive and track directory are optional. The site root `/` serves the original OpenTTD Title Screen, while `/lobby` opens the standalone Multiplayer Server List and can also be embedded by the game shell. Place the full matching Linux dedicated server directory at `/srv/openttd/server` (or the configured `OPENTTD_SERVER_DIR`).

The staging tool also creates precompressed `.br` and `.gz` sidecars for compressible `.wasm`, `.data`, `.js`, `.html`, `.json`, `.txt`, and `.tar` assets. The server serves these automatically with `Content-Encoding` and `Vary: Accept-Encoding` when the client supports them.

The root `/` is outside the `/builds/<id>/` Service Worker scope. Online visitors therefore enter the original Title Screen at `/`; full offline PWA launch and caching operate under `/builds/<id>/openttd.html`.

### Mobile Browser Support (Android & iOS Safari)

The lobby supports touch pan and pinch zoom, a Build-mode toggle, a virtual keyboard bridge, and automatic GUI scaling. Mobile build tools show a preview and confirmation bar before placing buildings. OpenMSX music plays through the Web Audio API and does not show an OS media notification card. iOS audio unlocks synchronously from the user's first touch, and `#btn-fullscreen` hides automatically on iPhone Safari. Phones are best suited to `256²` or `512²` maps; `1024²` maps can exceed mobile browser memory and trigger a reload.

To render an OpenMSX 0.4.2 MIDI track to MP3 with FluidSynth and FFmpeg, using the matching `FluidR3_GM.sf2` soundfont:

```sh
fluidsynth -ni /path/to/FluidR3_GM.sf2 /path/to/openmsx-0.4.2/track.mid -F /tmp/track.wav -r 44100
ffmpeg -i /tmp/track.wav -codec:a libmp3lame -q:a 2 /path/to/openmsx-mp3-dir/track.mp3
```

Use each track's MIDI filename as the MP3 basename expected by the staged OpenMSX assets.

After building the platform image, smoke-test its binary, linked shared libraries, and revision before going live:

```sh
docker compose --env-file /etc/openttd/openttd.env -f deploy/docker-compose.prod.yml run --rm --no-deps --entrypoint /opt/openttd-overhaul/server/openttd platform -h
```

## 2. Stage verified NewGRFs

Populate `OPENTTD_NEWGRF_CACHE` with the verified NewGRF files required by presets `p1-ogfx-rv` and `p2-multi-trucks`. Keep this cache read-only to the platform container. Confirm the files match the preset manifests before enabling those presets; unavailable or mismatched files should not be treated as staged.

## 3. Start the production stack

Create `/etc/openttd/openttd.env` from `deploy/env.example`, keep it outside the repository, and set the domain, build ID, host paths, and a fresh metrics token. Generate the token with `openssl rand -hex 32`; then set permissions with `chmod 0600 /etc/openttd/openttd.env`. Prepare the backup mount for the container user:

```sh
sudo install -d -o 10001 -g 10001 -m 0700 /srv/backups/openttd
sudo chown 10001:10001 /srv/backups/openttd
sudo chmod 0700 /srv/backups/openttd
```

Start the stack from the repository root. The example Caddyfile is mounted by default; set `OPENTTD_CADDYFILE=/etc/openttd/Caddyfile` in the env file to use a customized file:

```sh
docker compose --env-file /etc/openttd/openttd.env -f deploy/docker-compose.prod.yml up -d --build
docker compose --env-file /etc/openttd/openttd.env -f deploy/docker-compose.prod.yml ps
```

The platform listens only on the internal Docker network. Caddy terminates HTTPS and proxies HTTP and WebSocket traffic to it. The Caddy example sets `X-Frame-Options: SAMEORIGIN` so the same-origin embedded lobby works while cross-origin framing remains blocked. Check `https://${OPENTTD_DOMAIN}/api/health` after startup.

### Accounts, sessions, and Cloudflare Turnstile

Production requires registered accounts. `allowGuestSessions` is `false` by default. Login and registration set a 30-day `openttd_session` cookie with `HttpOnly` and `SameSite=Lax`, plus `Secure` on HTTPS. Cookie-authenticated mutations use same-origin CSRF checks.

Set `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET`, and `TURNSTILE_HOSTNAMES` in `/etc/openttd/openttd.env` to enable server-side Cloudflare Turnstile checks on registration and login.

Static `/builds/<build_id>/*` assets use `Cache-Control: public, max-age=31536000, immutable`, which works well with a Cloudflare Cache Rule for `/builds/*`. `/`, `openttd.html`, `sw.js`, and `build-manifest.json` remain `no-cache`.

Besides `deploy/docker-compose.prod.yml`, `tools/room-service/server.mjs` can run directly under `systemd` behind an existing Caddy reverse proxy. `EnvironmentFile=/etc/openttd/openttd.env` passes the secret and Turnstile environment variables (`OPENTTD_METRICS_TOKEN`, `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET`, and `TURNSTILE_HOSTNAMES`). `ExecStart` must pass the CLI flags `--listen-host`, `--listen-port`, `--trust-proxy`, `--db-path`, `--data-root`, `--cloud-saves-dir`, `--binary-path`, `--baseset-path`, `--newgrf-cache-dir`, `--build-id`, `--build-dir`, `--allowed-origins`, and the room and cloud limits, because `server.mjs` reads those settings from CLI flags rather than environment variables.

## 4. Observability and alerting

Monitor `/api/health` from outside the host and alert on failed or prolonged unhealthy responses. Unauthenticated health responses contain only minimal liveness fields: `ok`, `service`, `uptime_sec`, `expected_revision`, and `default_build_id`. Detailed `rooms` and `cloud_saves` counts and `/metrics` require `Authorization: Bearer $OPENTTD_METRICS_TOKEN`; obtain them from the private container network. The public Caddy endpoint deliberately returns 403 for `/metrics`.

Set alerts against host/container RSS approaching the 4 GiB limit, active rooms approaching `OPENTTD_MAX_RUNNING_ROOMS`, cloud storage approaching `OPENTTD_CLOUD_SAVE_MAX_GLOBAL_BYTES`, and rising rejected WebSocket upgrades. Investigate sustained growth before limits are reached.

## 5. Off-host backup, retention, and restore checks

Backups contain user account hashes and session records in `room-service.sqlite`. Restrict the backup directory with `chmod 0700`, use encrypted transport, and encrypt backups at rest with a tool such as age, GPG, Restic, or Borg. Run backup, verification, and pruning inside the platform container so commands use the deployed paths and mounted backup directory:

```sh
docker compose --env-file /etc/openttd/openttd.env -f deploy/docker-compose.prod.yml exec -T platform node /opt/openttd-overhaul/tools/ops/backup_and_restore.mjs backup \
  --db-path /var/lib/openttd/room-service.sqlite \
  --data-root /var/lib/openttd/room-data \
  --cloud-saves-dir /var/lib/openttd/cloud-saves \
  --backup-root /var/backups/openttd
docker compose --env-file /etc/openttd/openttd.env -f deploy/docker-compose.prod.yml exec -T platform node /opt/openttd-overhaul/tools/ops/backup_and_restore.mjs verify \
  --backup-dir /var/backups/openttd/REPLACE_WITH_SNAPSHOT \
  --sample-snapshot-boot \
  --binary-path /opt/openttd-overhaul/server/openttd \
  --baseset-path /srv/openttd/builds/BUILD_ID/baseset/opengfx-7.1.tar \
  --newgrf-cache-dir /srv/openttd/newgrf-cache
docker compose --env-file /etc/openttd/openttd.env -f deploy/docker-compose.prod.yml exec -T platform node /opt/openttd-overhaul/tools/ops/backup_and_restore.mjs prune --backup-root /var/backups/openttd --keep-recent 6 --keep-daily 7
```

Schedule backups and pruning after successful backups. After a backup has passed verification and pruning, synchronize it off-host with `rsync -a --delete --exclude='.tmp-backup-*' /srv/backups/openttd/ backup-host:/srv/backups/openttd/`; this excludes partial staging directories and keeps off-host storage bounded.

For disaster recovery, first ensure the host backup directory (`$OPENTTD_BACKUP_ROOT`, mounted at `/var/backups/openttd`) contains the verified backup directory `BACKUP_NAME`. Stop the stack:

```sh
docker compose --env-file /etc/openttd/openttd.env -f deploy/docker-compose.prod.yml down
```

Replace the damaged `openttd_data` volume with a clean empty volume after confirming an off-host verified copy exists. For example, remove `<compose-project>_openttd_data`; Compose will recreate an empty volume owned by `10001:10001` from the image's `/var/lib/openttd`:

```sh
docker volume rm <compose-project>_openttd_data
```

Run the one-shot restore container into the empty `/var/lib/openttd` volume:

```sh
docker compose --env-file /etc/openttd/openttd.env -f deploy/docker-compose.prod.yml run --rm --no-deps --entrypoint node platform \
  /opt/openttd-overhaul/tools/ops/backup_and_restore.mjs restore \
  --backup-dir /var/backups/openttd/BACKUP_NAME \
  --db-path /var/lib/openttd/room-service.sqlite \
  --data-root /var/lib/openttd/room-data \
  --cloud-saves-dir /var/lib/openttd/cloud-saves
```

Start the stack and verify `/api/health` and `/metrics`:

```sh
docker compose --env-file /etc/openttd/openttd.env -f deploy/docker-compose.prod.yml up -d
```

Run isolated restore verification on a schedule and retain its output with the backup records. Never point verification or restore at live production paths.

## 6. GPLv2 Corresponding Source verification

Before publishing a release, verify the live build ID maps to an immutable staged bundle whose manifest pins the matching 40-character source commit and HTTPS source archive. Confirm that the public corresponding-source archive contains all source and build inputs needed to rebuild the paired binaries, and that a clean checkout of that revision rebuilds with the matching revision string and no dirty-tree marker. Inspect the release archive, build logs, and deployment artifacts for credentials or other secrets; publish none. Follow the source and asset obligations in `GOAL.md` §3.2 and `docs/THIRD_PARTY_ASSETS.md`.
