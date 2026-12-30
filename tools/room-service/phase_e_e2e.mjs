#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createUnifiedPlatformServer } from './server.mjs';
import { queryGameInfo } from './game_query.mjs';

const DEFAULTS = Object.freeze({
    binary: '/mnt/openttd-build/build-server/openttd',
    stagedDir: '/mnt/openttd-build/staged-web-e',
    baseset: '/mnt/openttd-build/staged-web-e/baseset/opengfx-7.1.tar',
    buildId: null,
    screenshotsDir: '/mnt/openttd-build/artifacts/phase-e/screenshots',
    outJson: '/mnt/openttd-build/artifacts/phase-e/e2e-results.json',
});

const CASE_DEFINITIONS = [
    ['lobby_boot_sign_in_solo', 'Lobby boot, session sign-in, and solo offline link'],
    ['create_room_modal_validation_preset', 'Create room modal, validation, and preset preview'],
    ['private_invite_isolation_rotation', 'Private room invite, isolation, and rotation'],
    ['client_launch_live_join', 'Lobby client launch, ticketed join, and live WASM connection'],
    ['sleep_wake_fresh_ticket_rejoin', 'Sleep, verified snapshot, wake, and fresh-ticket rejoin'],
    ['zero_secret_leakage', 'Structured log secret leakage audit'],
];

export function parseArgs(argv) {
    const args = { ...DEFAULTS, help: false, buildIdExplicit: false };
    const names = new Map([
        ['--binary', 'binary'], ['--staged-dir', 'stagedDir'], ['--baseset', 'baseset'],
        ['--build-id', 'buildId'], ['--screenshots-dir', 'screenshotsDir'], ['--out-json', 'outJson'],
    ]);
    for (let index = 0; index < argv.length; index += 1) {
        const raw = argv[index];
        if (raw === '--help' || raw === '-h') {
            args.help = true;
            continue;
        }
        const equalsAt = raw.indexOf('=');
        const flag = equalsAt === -1 ? raw : raw.slice(0, equalsAt);
        const key = names.get(flag);
        if (!key) throw new Error(`Unknown argument: ${flag}`);
        const value = equalsAt === -1 ? argv[++index] : raw.slice(equalsAt + 1);
        if (value === undefined || value.length === 0) throw new Error(`Missing value for ${flag}`);
        args[key] = value;
        if (key === 'buildId') args.buildIdExplicit = true;
    }
    return args;
}

function helpText() {
    return [
        'Usage: node tools/room-service/phase_e_e2e.mjs [options]',
        '',
        'Options:',
        '  --binary <path>             Dedicated OpenTTD server binary',
        '  --staged-dir <path>         Staged web build directory',
        '  --baseset <path>            OpenGFX baseset archive',
        '  --build-id <id>             Override build-manifest.json build_id',
        '  --screenshots-dir <path>    Screenshot output directory',
        '  --out-json <path>           Structured result JSON path',
        '  --help                      Show this help',
    ].join('\n');
}

function expectedRevisionFromBinary(binaryPath) {
    let output = '';
    try {
        output = execFileSync(binaryPath, ['-h'], {
            encoding: 'utf8',
            timeout: 20000,
            maxBuffer: 4 * 1024 * 1024,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
    } catch (error) {
        output = `${error?.stdout ?? ''}\n${error?.stderr ?? ''}`;
        if (!output.trim()) throw error;
    }
    const match = /\bOpenTTD\s+([^\s]+)/i.exec(output);
    if (!match) throw new Error(`Could not extract the OpenTTD revision from ${binaryPath} -h output.`);
    return match[1];
}

function cardFor(page, roomName) {
    return page.locator('#rooms-grid .room-card').filter({ hasText: roomName });
}

async function waitForRoomStatus(page, roomName, expectedLabel, timeoutMs = 240000) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
        try {
            const card = cardFor(page, roomName);
            if (await card.count()) {
                const label = (await card.locator('.status-badge').first().innerText()).trim();
                if (label === expectedLabel) return;
                if (label === 'Bermasalah' || label === 'Dihentikan') {
                    throw new Error(`Room ${roomName} entered terminal status ${label}.`);
                }
            }
            await page.locator('#btn-refresh-rooms').click({ timeout: 5000 });
            await page.waitForTimeout(750);
        } catch (error) {
            lastError = error;
            if (/terminal status/.test(error.message)) throw error;
            await page.waitForTimeout(500).catch(() => {});
        }
    }
    throw new Error(`Timed out waiting for ${roomName} to show ${expectedLabel}.${lastError ? ` Last issue: ${lastError.message}` : ''}`);
}

async function waitForRoomDisconnectBanner(page, timeoutMs = 20000) {
    await page.waitForFunction(() => {
        const banner = document.querySelector('#room-disconnect-banner');
        return Boolean(banner && !banner.hidden);
    }, null, { timeout: timeoutMs });
}

async function readSessionSecrets(contexts) {
    const secrets = new Set();
    for (const context of contexts.filter(Boolean)) {
        for (const page of context.pages()) {
            try {
                const found = await page.evaluate(() => {
                    const values = [];
                    for (let index = 0; index < sessionStorage.length; index += 1) {
                        const value = sessionStorage.getItem(sessionStorage.key(index));
                        if (!value) continue;
                        values.push(value);
                        try {
                            const parsed = JSON.parse(value);
                            const visit = (item) => {
                                if (!item || typeof item !== 'object') return;
                                for (const [key, child] of Object.entries(item)) {
                                    if (typeof child === 'string' && /token|ticket/i.test(key)) values.push(child);
                                    else if (child && typeof child === 'object') visit(child);
                                }
                            };
                            visit(parsed);
                        } catch {}
                    }
                    return values.filter((value) => /^(?:sess|inv|qt|jt)_/.test(value));
                });
                for (const secret of found) if (secret.length >= 8) secrets.add(secret);
            } catch {}
        }
    }
    return [...secrets];
}

function roomIdFromInviteUrl(value) {
    const match = /#invite=(rm_[0-9a-f]+)\.(inv_[0-9a-f]+)/i.exec(value);
    assert.ok(match, 'Invite URL did not match the room invite format.');
    return { roomId: match[1], inviteToken: match[2] };
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
        process.stdout.write(`${helpText()}\n`);
        return 0;
    }

    const report = {
        ok: false,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        revision: null,
        buildId: args.buildIdExplicit ? args.buildId : null,
        cases: [],
        screenshots: [],
        summary: { total: CASE_DEFINITIONS.length, passed: 0, failed: 0 },
    };
    let platform;
    let browser;
    let contextA;
    let contextB;
    let dataRoot;
    let pageA;
    let pageB;
    let currentCaseSignals = null;
    const capturedLogs = [];
    const inviteSecrets = new Set();
    const ticketSecrets = new Set();
    let ticketResponseDrain = Promise.resolve();
    const screenshot = async (page, name) => {
        const filename = path.join(args.screenshotsDir, name);
        await fs.promises.mkdir(args.screenshotsDir, { recursive: true });
        await page.screenshot({ path: filename, fullPage: true });
        report.screenshots.push(filename);
    };
    const observePage = (page) => {
        page.on('pageerror', (error) => {
            currentCaseSignals?.push({ type: 'pageerror', message: error?.stack || String(error) });
        });
        page.on('console', (message) => {
            const text = message.text();
            if (message.type() === 'error' && !text.includes('dbg: [net:0] Setting reuse-port mode failed: Protocol not available')) {
                currentCaseSignals?.push({ type: 'console.error', message: text });
            }
        });
    };
    const runCase = async (index, action) => {
        const [id, name] = CASE_DEFINITIONS[index];
        const started = Date.now();
        const signals = [];
        currentCaseSignals = signals;
        let details = {};
        let ok = false;
        try {
            details = (await action()) ?? {};
            assert.equal(signals.length, 0, `Unexpected browser errors: ${JSON.stringify(signals)}`);
            ok = true;
        } catch (error) {
            details = { ...details, error: error?.stack || String(error) };
        }
        report.cases.push({ id, name, ok, durationMs: Date.now() - started, details, browserErrors: signals });
        currentCaseSignals = null;
        process.stdout.write(`[e2e] ${ok ? 'PASS' : 'FAIL'} ${id} (${Date.now() - started}ms)\n`);
    };

    try {
        const stagedDir = path.resolve(args.stagedDir);
        const binaryPath = path.resolve(args.binary);
        const basesetPath = path.resolve(args.baseset);
        const manifestPath = path.join(stagedDir, 'build-manifest.json');
        const buildManifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
        const buildId = args.buildIdExplicit ? args.buildId : buildManifest.build_id;
        assert.equal(typeof buildId, 'string', 'build-manifest.json must contain a build_id.');
        assert.ok(buildId.length > 0, 'build_id must not be empty.');
        report.buildId = buildId;
        report.revision = expectedRevisionFromBinary(binaryPath);

        dataRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'phase-e-e2e-'));
        platform = createUnifiedPlatformServer({
            listenHost: '127.0.0.1',
            listenPort: 0,
            dbPath: path.join(dataRoot, 'rooms.sqlite'),
            dataRoot,
            binaryPath,
            basesetPath,
            expectedRevision: report.revision,
            defaultBuildId: buildId,
            buildsMap: { [buildId]: stagedDir },
            allowedOrigins: [],
            allowSmallMapForTest: false,
            healthPollIntervalMs: 500,
            idleTimeoutMs: 600000,
            autosaveIntervalMs: 600000,
            log: (...entry) => capturedLogs.push(entry.length === 1 ? entry[0] : entry),
        });
        const address = await platform.listen();
        const baseUrl = `http://127.0.0.1:${address.port}`;

        const requireFromPlaywright = createRequire('/mnt/openttd-build/pw/package.json');
        const { chromium } = requireFromPlaywright('playwright');
        browser = await chromium.launch({
            headless: true,
            env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: '/mnt/openttd-build/pw-browsers' },
        });
        contextA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        pageA = await contextA.newPage();
        pageA.setDefaultTimeout(20000);
        observePage(pageA);
        pageA.on('response', (response) => {
            try {
                const request = response.request();
                const pathname = new URL(response.url()).pathname;
                if (request.method() !== 'POST' || !/^\/api\/rooms\/[^/]+\/sessions$/.test(pathname)) return;
                ticketResponseDrain = ticketResponseDrain.then(async () => {
                    if (!response.ok()) return;
                    const data = await response.json();
                    for (const value of [data?.query_ticket, data?.join_ticket]) {
                        if (typeof value === 'string' && value.length > 0) ticketSecrets.add(value);
                    }
                }).catch(() => {});
            } catch {}
        });
        await pageA.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
        await pageA.locator('#btn-solo-offline').waitFor({ state: 'visible' });

        let publicRoomId = null;
        let privateRoomId = null;
        let oldInviteToken = null;
        let rotatedInviteToken = null;

        await runCase(0, async () => {
            await pageA.waitForFunction((expectedHref) => document.querySelector('#btn-solo-offline')?.getAttribute('href') === expectedHref, `/builds/${buildId}/openttd.html`);
            assert.equal(await pageA.locator('#btn-solo-offline').getAttribute('href'), `/builds/${buildId}/openttd.html`);
            await pageA.locator('#player-name-input').fill('Kondektur Alpha');
            await pageA.locator('#btn-save-session').click();
            await pageA.waitForFunction(() => document.querySelector('#session-status-chip')?.textContent.includes('Kondektur Alpha'));
            const sessionChip = await pageA.locator('#session-status-chip').evaluate((element) => ({
                text: element.textContent.trim(),
                clipped: element.scrollWidth > element.clientWidth,
            }));
            assert.match(sessionChip.text, /Kondektur Alpha/);
            assert.equal(sessionChip.clipped, false, 'Signed-in name is clipped in the session chip.');
            await pageA.locator('#btn-edit-name').waitFor({ state: 'visible' });
            assert.equal(await pageA.locator('#btn-edit-name').innerText(), 'Ubah Nama');
            await screenshot(pageA, '01_lobby_home.png');
            return { soloHref: await pageA.locator('#btn-solo-offline').getAttribute('href') };
        });

        await runCase(1, async () => {
            await pageA.locator('#btn-open-create-room').click();
            await pageA.waitForFunction(() => document.querySelector('#create-room-dialog')?.hasAttribute('open'));
            await pageA.locator('#room-preset-select').selectOption('p1-ogfx-rv');
            assert.equal(await pageA.locator('#room-name-input').getAttribute('aria-invalid'), 'false');
            const submitBox = await pageA.locator('#btn-submit-create-room').boundingBox();
            assert.ok(submitBox, 'Create room submit button has no viewport bounding box.');
            assert.ok(submitBox.y + submitBox.height <= 800, 'Create room submit button extends below the 800px viewport.');
            const preview = await pageA.locator('#preset-preview-box').innerText();
            assert.match(preview, /OpenGFX\+ Road Vehicles/);
            assert.match(preview, /GPL-2\.0-only/);
            assert.match(preview, /108,2 KiB|108\.2 KiB|110,8 kB|110\.8 kB/i);
            const ownerToken = await pageA.evaluate(() => JSON.parse(sessionStorage.getItem('openttd.lobby.session')).token);
            const unavailablePresetResponse = await fetch(`${baseUrl}/api/rooms`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${ownerToken}`,
                    'Content-Type': 'application/json',
                    'Idempotency-Key': 'phase-e-p1-unavailable-probe',
                },
                body: JSON.stringify({ name: 'Unavailable P1 Probe', preset_id: 'p1-ogfx-rv' }),
            });
            assert.equal(unavailablePresetResponse.status, 422, 'Unavailable p1-ogfx-rv preset was not rejected with HTTP 422.');
            await screenshot(pageA, '02_create_room_modal.png');
            await pageA.locator('#room-preset-select').selectOption('p0-vanilla');
            await pageA.locator('#btn-submit-create-room').click();
            await pageA.waitForFunction(() => document.querySelector('#create-room-dialog')?.open && document.querySelector('#room-name-input')?.getAttribute('aria-invalid') === 'true');
            await pageA.locator('#room-name-input').fill('Jalur Jawa Publik');
            await pageA.locator('#room-visibility-public').check();
            await pageA.locator('#room-map-size-select').selectOption('256');
            await pageA.locator('#room-max-players-input').fill('8');
            await pageA.locator('#btn-submit-create-room').click();
            await pageA.waitForFunction(() => !document.querySelector('#create-room-dialog')?.open);
            await waitForRoomStatus(pageA, 'Jalur Jawa Publik', 'Siap');
            const card = cardFor(pageA, 'Jalur Jawa Publik');
            publicRoomId = await card.locator('[data-room-id]').first().getAttribute('data-room-id');
            assert.match(publicRoomId, /^rm_[0-9a-f]+$/i);
            return { roomId: publicRoomId, status: 'Siap', preview };
        });

        await runCase(2, async () => {
            await pageA.locator('#btn-open-create-room').click();
            await pageA.locator('#create-room-dialog').waitFor({ state: 'visible' });
            await pageA.locator('#room-name-input').fill('Ekspres Privat Nusantara');
            await pageA.locator('#room-visibility-private').check();
            await pageA.locator('#room-preset-select').selectOption('p0-vanilla');
            await pageA.locator('#room-map-size-select').selectOption('256');
            await pageA.locator('#btn-submit-create-room').click();
            await pageA.waitForFunction(() => !document.querySelector('#create-room-dialog')?.open);
            await pageA.waitForFunction(() => {
                const callout = document.querySelector('#created-invite-callout');
                return Boolean(callout && !callout.hidden && document.querySelector('#created-invite-url')?.value);
            });
            const oldInviteUrl = await pageA.locator('#created-invite-url').inputValue();
            const oldInvite = roomIdFromInviteUrl(oldInviteUrl);
            privateRoomId = oldInvite.roomId;
            oldInviteToken = oldInvite.inviteToken;
            inviteSecrets.add(oldInviteToken);
            await waitForRoomStatus(pageA, 'Ekspres Privat Nusantara', 'Siap');
            const ownerCardText = await cardFor(pageA, 'Ekspres Privat Nusantara').innerText();
            assert.match(ownerCardText, /Pemilik/);
            assert.match(ownerCardText, /Sedang/);
            assert.doesNotMatch(ownerCardText, /temperate/);
            await screenshot(pageA, '03_lobby_rooms_active.png');

            contextB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
            pageB = await contextB.newPage();
            pageB.setDefaultTimeout(20000);
            observePage(pageB);
            await pageB.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
            await pageB.locator('#player-name-input').fill('Masinis Beta');
            await pageB.locator('#btn-save-session').click();
            await pageB.waitForFunction(() => document.querySelector('#session-status-chip')?.textContent.includes('Masinis Beta'));
            await pageB.waitForFunction(() => [...document.querySelectorAll('#rooms-grid .room-card h3')].some((heading) => heading.textContent.trim() === 'Jalur Jawa Publik'));
            assert.equal(await pageB.locator('#rooms-grid .room-card h3').getByText('Ekspres Privat Nusantara', { exact: true }).count(), 0);

            await pageB.goto(oldInviteUrl, { waitUntil: 'domcontentloaded' });
            await pageB.waitForFunction(() => {
                const panel = document.querySelector('#invite-panel');
                return Boolean(!location.href.includes('#invite=') && panel && !panel.hidden && document.querySelector('#invite-room-name')?.textContent.includes('Ekspres Privat Nusantara'));
            });
            const inviteFacts = await pageB.locator('#invite-room-facts').innerText();
            assert.match(inviteFacts, /JGRPP Standar/);
            assert.doesNotMatch(inviteFacts, /p0-vanilla/);
            await screenshot(pageB, '04_private_invite_view.png');

            const privateCard = cardFor(pageA, 'Ekspres Privat Nusantara');
            await privateCard.locator('[data-action="rotate"]').click();
            await pageA.waitForFunction((previousUrl) => {
                const input = document.querySelector('#created-invite-url');
                return Boolean(input && input.value && input.value !== previousUrl);
            }, oldInviteUrl);
            const rotatedInviteUrl = await pageA.locator('#created-invite-url').inputValue();
            const rotatedInvite = roomIdFromInviteUrl(rotatedInviteUrl);
            rotatedInviteToken = rotatedInvite.inviteToken;
            inviteSecrets.add(rotatedInviteToken);
            assert.notEqual(rotatedInviteUrl, oldInviteUrl);
            const oldInviteResponse = await fetch(`${baseUrl}/api/rooms/${encodeURIComponent(privateRoomId)}`, { headers: { 'X-Room-Invite': oldInviteToken } });
            const oldInviteStatus = oldInviteResponse.status;
            assert.equal(oldInviteStatus, 404, 'Rotated invite token still accessed the private room.');
            return { publicRoomId, privateRoomId, secondAccountPrivateRoomVisible: false, oldInviteStatus, rotatedInviteChanged: true };
        });

        await runCase(3, async () => {
            assert.ok(publicRoomId, 'Public room was not created.');
            const publicCard = cardFor(pageA, 'Jalur Jawa Publik');
            const expectedPath = `/builds/${buildId}/openttd.html`;
            await Promise.all([
                pageA.waitForURL((url) => url.pathname === expectedPath && url.hash === `#room=${publicRoomId}`, { timeout: 30000 }),
                publicCard.locator('[data-action="join"]').click(),
            ]);
            const launchUrl = pageA.url();
            assert.equal(new URL(launchUrl).pathname, expectedPath);
            assert.equal(new URL(launchUrl).hash, `#room=${publicRoomId}`);
            assert.doesNotMatch(launchUrl, /invite|token|ticket/i);
            await pageA.waitForFunction(() => {
                const dialog = document.querySelector('#newgrf-join-dialog');
                const confirm = document.querySelector('#newgrf-confirm-btn');
                return Boolean(dialog?.open && confirm && !confirm.disabled && confirm.textContent.trim() === 'Gabung Ruang');
            }, null, { timeout: 90000 });
            await screenshot(pageA, '05_client_join_modal.png');
            await pageA.locator('#newgrf-confirm-btn').click();
            await pageA.waitForFunction(() => !document.querySelector('#newgrf-join-dialog')?.open, null, { timeout: 90000 });
            await pageA.waitForFunction(() => {
                const st = window.openttdNewGRF?.getNetworkStatus?.();
                return Boolean(st && (st.connected === true || (st.networking === true && Number(st.own_client_id) > 0 && st.game_mode === 1)));
            }, null, { timeout: 45000 });
            const room = platform.store.getRoomInternal(publicRoomId);
            assert.ok(room?.server_host && Number.isInteger(room.server_port), 'Ready public room target is unavailable.');
            const info = await queryGameInfo({ host: room.server_host, port: room.server_port, timeoutMs: 5000 });
            assert.ok(info.clientsOn >= 1, `Live server reports ${info.clientsOn} connected clients.`);
            await pageA.waitForFunction(() => {
                const hud = document.querySelector('#save-hud');
                const link = document.querySelector('#lobby-return-link');
                const status = window.openttdRoomSession?.getStatus?.();
                const badge = document.querySelector('#room-conn-badge');
                return Boolean(hud?.dataset.roomMode === 'true' && link && !link.hidden && badge?.textContent === 'Terhubung' && status?.hasJoinTicket === false);
            }, null, { timeout: 20000 });
            assert.equal(await pageA.locator('#room-conn-badge').getAttribute('data-state'), 'connected');
            await screenshot(pageA, '06_client_joined_live.png');
            return { launchUrl, networkConnected: true, clientsOn: info.clientsOn, joinTicketSpent: true };
        });

        await runCase(4, async () => {
            assert.ok(publicRoomId, 'Public room was not created.');
            await platform.orchestrator.sleepRoom(publicRoomId);
            await pageA.waitForFunction(() => window.openttdRoomSession?.getStatus?.().active === true);
            const sleepingRoom = platform.store.getRoomInternal(publicRoomId);
            assert.equal(sleepingRoom?.status, 'sleeping');
            const snapshot = platform.store.getLatestVerifiedSnapshot(publicRoomId);
            assert.ok(snapshot, 'Room sleep did not persist a verified snapshot.');
            assert.equal(snapshot.verified, 1);
            await waitForRoomDisconnectBanner(pageA, 30000);
            await pageA.waitForFunction(() => {
                const badge = document.querySelector('#room-conn-badge');
                return Boolean(badge?.dataset.state === 'disconnected' && badge.textContent === 'Terputus');
            });
            await screenshot(pageA, '07_disconnect_banner.png');

            await platform.orchestrator.wakeRoom(publicRoomId);
            const wakeDeadline = Date.now() + 180000;
            while (Date.now() < wakeDeadline) {
                const room = platform.store.getRoomInternal(publicRoomId);
                if (room?.status === 'ready') break;
                await new Promise((resolve) => setTimeout(resolve, 500));
            }
            const awakeRoom = platform.store.getRoomInternal(publicRoomId);
            assert.equal(awakeRoom?.status, 'ready', `Room did not return to ready after wake (status ${awakeRoom?.status}).`);
            const awakeInfo = await queryGameInfo({ host: awakeRoom.server_host, port: awakeRoom.server_port, timeoutMs: 5000 });
            assert.equal(awakeInfo.serverRevision, report.revision);
            await pageA.locator('#btn-room-rejoin').click();
            await pageA.waitForFunction(() => {
                const st = window.openttdNewGRF?.getNetworkStatus?.();
                return Boolean(st && (st.connected === true || (st.networking === true && Number(st.own_client_id) > 0 && st.game_mode === 1)));
            }, null, { timeout: 45000 });
            const joinedRoom = platform.store.getRoomInternal(publicRoomId);
            const joinedInfo = await queryGameInfo({ host: joinedRoom.server_host, port: joinedRoom.server_port, timeoutMs: 5000 });
            assert.ok(joinedInfo.clientsOn >= 1, `Rejoined live server reports ${joinedInfo.clientsOn} connected clients.`);
            await pageA.waitForFunction(() => document.querySelector('#room-disconnect-banner')?.hidden === true);
            await pageA.waitForFunction(() => document.querySelector('#room-conn-badge')?.dataset.state === 'connected');
            return { snapshotId: snapshot.snapshot_id, snapshotVerified: snapshot.verified, wokeToReady: true, clientsOn: joinedInfo.clientsOn, freshTicketRejoin: true };
        });

        await runCase(5, async () => {
            await ticketResponseDrain;
            assert.ok(ticketSecrets.size >= 4, `Expected at least 4 real query/join ticket values, captured ${ticketSecrets.size}.`);
            const storageSecrets = await readSessionSecrets([contextA, contextB]);
            const secrets = [...new Set([...storageSecrets, ...inviteSecrets, ...ticketSecrets])].filter((secret) => typeof secret === 'string' && secret.length >= 8);
            const serializedLogs = JSON.stringify(capturedLogs);
            assert.equal(/ticket=/i.test(serializedLogs), false, 'Structured logs contain a ticket= substring.');
            for (const secret of secrets) assert.equal(serializedLogs.includes(secret), false, 'Structured logs contain a session, ticket, or invite secret.');
            return { capturedLogEntries: capturedLogs.length, auditedSecretCount: secrets.length, ticketValuesCaptured: ticketSecrets.size, ticketSubstringPresent: false };
        });
    } catch (error) {
        report.setupError = error?.stack || String(error);
        if (report.cases.length === 0) {
            report.cases.push({
                id: 'setup', name: 'Harness setup', ok: false, durationMs: 0,
                details: { error: report.setupError }, browserErrors: [],
            });
        }
    } finally {
        currentCaseSignals = null;
        for (const context of [contextB, contextA]) {
            if (context) await context.close().catch(() => {});
        }
        if (browser) await browser.close().catch(() => {});
        if (platform) await platform.close().catch((error) => {
            report.cleanupError = error?.stack || String(error);
        });
        if (dataRoot) await fs.promises.rm(dataRoot, { recursive: true, force: true }).catch((error) => {
            report.cleanupError = error?.stack || String(error);
        });
        report.finishedAt = new Date().toISOString();
        report.summary.passed = report.cases.filter((item) => item.ok).length;
        report.summary.failed = report.cases.length - report.summary.passed;
        report.ok = report.summary.failed === 0 && report.cases.length === CASE_DEFINITIONS.length && !report.setupError && !report.cleanupError;
        try {
            await fs.promises.mkdir(path.dirname(path.resolve(args.outJson)), { recursive: true });
            await fs.promises.writeFile(path.resolve(args.outJson), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
        } catch (error) {
            process.stderr.write(`[e2e] Could not write result JSON: ${error?.message || error}\n`);
            report.ok = false;
        }
    }

    process.stdout.write(`[e2e] ${report.ok ? 'PASS' : 'FAIL'} ${report.summary.passed}/${report.summary.total} cases; results: ${path.resolve(args.outJson)}\n`);
    return report.ok ? 0 : 1;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
    main().then((code) => { process.exitCode = code; }).catch((error) => {
        process.stderr.write(`${error?.stack || String(error)}\n`);
        process.exitCode = 1;
    });
}
