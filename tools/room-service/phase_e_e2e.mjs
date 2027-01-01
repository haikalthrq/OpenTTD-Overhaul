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

function roomRowFor(page, roomName) {
    return page.locator('#rooms-tbody tr').filter({ hasText: roomName });
}

async function waitForRoomStatus(page, roomName, expectedLabel, timeoutMs = 240000) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
        try {
            const row = roomRowFor(page, roomName);
            if (await row.count()) {
                const label = (await row.locator('.status-badge').first().innerText()).trim();
                if (label === expectedLabel) return;
                if (label === 'Offline' || label === 'Error' || label === 'Stopped') {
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
        let unauthenticatedAuthMe401Pending = false;
        page.on('response', (response) => {
            if (response.status() === 401 && new URL(response.url()).pathname === '/api/auth/me') {
                unauthenticatedAuthMe401Pending = true;
            }
        });
        page.on('pageerror', (error) => {
            currentCaseSignals?.push({ type: 'pageerror', message: error?.stack || String(error) });
        });
        page.on('console', (message) => {
            const text = message.text();
            const expectedUnauthenticatedAuthCheck = text === 'Failed to load resource: the server responded with a status of 401 (Unauthorized)' && unauthenticatedAuthMe401Pending;
            if (expectedUnauthenticatedAuthCheck) unauthenticatedAuthMe401Pending = false;
            if (message.type() === 'error' && !text.includes('dbg: [net:0] Setting reuse-port mode failed: Protocol not available') && !expectedUnauthenticatedAuthCheck) {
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
            ignoreDefaultArgs: ['--hide-scrollbars'],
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
        await pageA.goto(`${baseUrl}/lobby`, { waitUntil: 'domcontentloaded' });
        await pageA.locator('#btn-solo-offline').waitFor({ state: 'visible' });

        let publicRoomId = null;
        let privateRoomId = null;
        let oldInviteToken = null;
        let rotatedInviteToken = null;

        await runCase(0, async () => {
            await pageA.waitForFunction((expectedHref) => document.querySelector('#btn-solo-offline')?.getAttribute('href') === expectedHref, `/builds/${buildId}/openttd.html`);
            assert.equal(await pageA.locator('#btn-solo-offline').getAttribute('href'), `/builds/${buildId}/openttd.html`);
            await pageA.locator('#btn-lobby-tab-register').click();
            await pageA.locator('#lobby-auth-username').fill('KondekturAlpha');
            await pageA.locator('#lobby-auth-password').fill('RailwayPass2026!');
            await pageA.locator('#lobby-auth-password-confirm').fill('RailwayPass2026!');
            await pageA.locator('#btn-lobby-auth-submit').click();
            await pageA.waitForFunction(() => document.querySelector('#session-status-chip')?.textContent.includes('KondekturAlpha'));
            const sessionChip = await pageA.locator('#session-status-chip').evaluate((element) => ({
                text: element.textContent.trim(),
                clipped: element.scrollWidth > element.clientWidth,
            }));
            assert.match(sessionChip.text, /KondekturAlpha/);
            assert.equal(sessionChip.clipped, false, 'Signed-in name is clipped in the session chip.');
            await pageA.locator('#btn-sign-out').waitFor({ state: 'visible' });
            await screenshot(pageA, '01_lobby_home.png');
            return { soloHref: await pageA.locator('#btn-solo-offline').getAttribute('href') };
        });

        await runCase(1, async () => {
            assert.equal(await pageA.locator('#btn-open-create-room').innerText(), 'Start server');
            await pageA.locator('#btn-open-create-room').click();
            await pageA.waitForFunction(() => document.querySelector('#create-room-dialog')?.open === true);
            const createCloseBox = await pageA.locator('#btn-close-create-dialog').boundingBox();
            assert.ok(createCloseBox, 'Create room close button has no viewport bounding box.');
            assert.ok(createCloseBox.width <= 24 && createCloseBox.height <= 24 && Math.abs(createCloseBox.width - createCloseBox.height) <= 1, 'Create room close button must be square and no larger than 24px.');
            await pageA.locator('#room-preset-select').selectOption('p1-ogfx-rv');
            assert.equal(await pageA.locator('#btn-submit-create-room').isDisabled(), true, 'Unavailable preset must disable server creation.');
            assert.equal(await pageA.locator('#room-name-input').getAttribute('aria-invalid'), 'false');
            const submitBox = await pageA.locator('#btn-submit-create-room').boundingBox();
            assert.ok(submitBox, 'Create room submit button has no viewport bounding box.');
            assert.ok(submitBox.y + submitBox.height <= 800, 'Create room submit button extends below the 800px viewport.');
            const preview = await pageA.locator('#preset-preview-box').innerText();
            assert.match(preview, /OpenGFX\+ Road Vehicles/);
            assert.match(preview, /GPL-2\.0-only/);
            assert.match(preview, /108\.2 KiB/);
            await screenshot(pageA, '02_create_room_modal.png');
            const cookies = await contextA.cookies(baseUrl);
            const unavailablePresetResponse = await fetch(`${baseUrl}/api/rooms`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Idempotency-Key': 'phase-e-p1-unavailable-probe',
                    Origin: baseUrl,
                    Cookie: cookies.map(({ name, value }) => `${name}=${value}`).join('; '),
                },
                body: JSON.stringify({ name: 'Unavailable P1 Probe', preset_id: 'p1-ogfx-rv' }),
            });
            const unavailablePresetStatus = unavailablePresetResponse.status;
            assert.equal(unavailablePresetStatus, 422, 'Unavailable p1-ogfx-rv preset was not rejected with HTTP 422.');
            await pageA.locator('#room-preset-select').selectOption('p0-vanilla');
            assert.equal(await pageA.locator('#btn-submit-create-room').isEnabled(), true, 'Available preset must enable server creation.');
            await pageA.locator('#btn-submit-create-room').click();
            await pageA.waitForFunction(() => document.querySelector('#create-room-dialog')?.open && document.querySelector('#room-name-input')?.getAttribute('aria-invalid') === 'true');
            await pageA.locator('#room-name-input').fill('Central Express Public');
            await pageA.locator('#room-visibility-public').check();
            await pageA.locator('#room-map-size-select').selectOption('256');
            await pageA.locator('#room-landscape-select').selectOption('temperate');
            await pageA.locator('#room-max-players-input').fill('8');
            assert.equal(await pageA.locator('#btn-submit-create-room').innerText(), 'Start game');
            await pageA.locator('#btn-submit-create-room').click();
            await pageA.waitForFunction(() => !document.querySelector('#create-room-dialog')?.open);
            await waitForRoomStatus(pageA, 'Central Express Public', 'Online');
            const clientsSort = pageA.locator('button[data-sort="clients"]');
            assert.equal(await clientsSort.evaluate((button) => button.closest('th').getAttribute('aria-sort')), 'none');
            await clientsSort.click();
            assert.equal(await clientsSort.evaluate((button) => button.closest('th').getAttribute('aria-sort')), 'ascending');
            await clientsSort.click();
            assert.equal(await clientsSort.evaluate((button) => button.closest('th').getAttribute('aria-sort')), 'descending');
            await pageA.locator('[data-filter="mine"]').click();
            assert.equal(await pageA.locator('[data-filter="mine"]').getAttribute('aria-pressed'), 'true');
            await pageA.locator('[data-filter="all"]').click();
            assert.equal(await pageA.locator('[data-filter="all"]').getAttribute('aria-pressed'), 'true');
            const row = roomRowFor(pageA, 'Central Express Public');
            await row.click();
            publicRoomId = await row.getAttribute('data-room-id');
            assert.match(publicRoomId, /^rm_[0-9a-f]+$/i);
            assert.equal(await pageA.locator('#detail-room-name').innerText(), 'Central Express Public');
            assert.equal(await pageA.locator('#detail-role').innerText(), 'Server owner');
            assert.equal(await pageA.locator('#detail-landscape').innerText(), 'Temperate');
            return { roomId: publicRoomId, status: 'Online', preview };
        });

        await runCase(2, async () => {
            assert.equal(await pageA.locator('#btn-open-create-room').innerText(), 'Start server');
            await pageA.locator('#btn-open-create-room').click();
            await pageA.waitForFunction(() => document.querySelector('#create-room-dialog')?.open === true);
            await pageA.locator('#room-name-input').fill('Night Freight Private');
            await pageA.locator('#room-visibility-private').check();
            await pageA.locator('#room-preset-select').selectOption('p0-vanilla');
            await pageA.locator('#room-map-size-select').selectOption('256');
            await pageA.locator('#room-landscape-select').selectOption('temperate');
            await pageA.locator('#btn-submit-create-room').click();
            await pageA.waitForFunction(() => !document.querySelector('#create-room-dialog')?.open);
            await pageA.waitForFunction(() => {
                const callout = document.querySelector('#created-invite-callout');
                const inviteUrl = document.querySelector('#created-invite-url')?.value || '';
                return Boolean(callout && !callout.hidden && /#invite=rm_[0-9a-f]+\.inv_[0-9a-f]+/i.test(inviteUrl));
            });
            const oldInviteUrl = await pageA.locator('#created-invite-url').inputValue();
            const oldInvite = roomIdFromInviteUrl(oldInviteUrl);
            privateRoomId = oldInvite.roomId;
            oldInviteToken = oldInvite.inviteToken;
            inviteSecrets.add(oldInviteToken);
            await waitForRoomStatus(pageA, 'Night Freight Private', 'Online');
            const privateRow = roomRowFor(pageA, 'Night Freight Private');
            await privateRow.click();
            assert.equal(await pageA.locator('#detail-room-name').innerText(), 'Night Freight Private');
            assert.equal(await pageA.locator('#detail-role').innerText(), 'Server owner');
            assert.equal(await pageA.locator('#detail-visibility').innerText(), 'Invite-only');
            assert.equal(await pageA.locator('#detail-landscape').innerText(), 'Temperate');
            assert.equal(await pageA.locator('#detail-admin-panel').isVisible(), true);
            assert.match(await pageA.locator('#detail-admin-panel').innerText(), /Server management/);
            assert.equal(await pageA.locator('#btn-sleep-selected').isVisible(), true);
            assert.equal(await pageA.locator('#btn-rotate-selected').isVisible(), true);
            assert.equal(await pageA.locator('#btn-revoke-selected').isVisible(), true);
            await screenshot(pageA, '03_lobby_rooms_active.png');

            contextB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
            pageB = await contextB.newPage();
            pageB.setDefaultTimeout(20000);
            observePage(pageB);
            await pageB.goto(`${baseUrl}/lobby`, { waitUntil: 'domcontentloaded' });
            await pageB.locator('#btn-lobby-tab-register').click();
            await pageB.locator('#lobby-auth-username').fill('EngineerBeta');
            await pageB.locator('#lobby-auth-password').fill('RailwayPass2026!');
            await pageB.locator('#lobby-auth-password-confirm').fill('RailwayPass2026!');
            await pageB.locator('#btn-lobby-auth-submit').click();
            await pageB.waitForFunction(() => document.querySelector('#session-status-chip')?.textContent.includes('EngineerBeta'));
            await roomRowFor(pageB, 'Central Express Public').waitFor({ state: 'visible' });
            assert.equal(await roomRowFor(pageB, 'Night Freight Private').count(), 0);

            await pageB.goto(oldInviteUrl, { waitUntil: 'domcontentloaded' });
            await pageB.waitForFunction(() => {
                const name = document.querySelector('#detail-room-name');
                const content = document.querySelector('#detail-content');
                return Boolean(!location.href.includes('#invite=') && content && !content.hidden && name?.textContent.trim() === 'Night Freight Private');
            });
            assert.equal(new URL(pageB.url()).hash.includes('invite='), false);
            assert.equal(await pageB.locator('#detail-room-name').innerText(), 'Night Freight Private');
            assert.equal(await pageB.locator('#detail-invite-badge').isVisible(), true);
            assert.equal(await pageB.locator('#detail-preset').innerText(), 'JGRPP Standard (No NewGRF)');
            assert.equal(await pageB.locator('#btn-join-selected').isEnabled(), true);
            await screenshot(pageB, '04_private_invite_view.png');
            await pageB.locator('#btn-dismiss-invite').click();
            await pageB.waitForFunction(() => ![...document.querySelectorAll('#rooms-tbody tr')].some((row) => row.textContent.includes('Night Freight Private')));
            assert.equal(await pageB.evaluate(() => sessionStorage.getItem('openttd.lobby.invite')), null);

            await roomRowFor(pageA, 'Night Freight Private').click();
            await pageA.locator('#btn-rotate-selected').click();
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
            await pageB.goto(rotatedInviteUrl, { waitUntil: 'domcontentloaded' });
            await pageB.waitForFunction(() => {
                const name = document.querySelector('#detail-room-name');
                const content = document.querySelector('#detail-content');
                return Boolean(content && !content.hidden && name?.textContent.trim() === 'Night Freight Private');
            });
            assert.equal(await pageB.locator('#detail-invite-badge').isVisible(), true);
            return { publicRoomId, privateRoomId, secondAccountPrivateRoomVisible: false, oldInviteStatus, rotatedInviteChanged: true };
        });

        await runCase(3, async () => {
            assert.ok(publicRoomId, 'Public room was not created.');
            await roomRowFor(pageA, 'Central Express Public').click();
            assert.equal(await pageA.locator('#btn-join-selected').innerText(), 'Join game');
            const expectedPath = `/builds/${buildId}/openttd.html`;
            await Promise.all([
                pageA.waitForURL((url) => url.pathname === expectedPath && url.hash === `#room=${publicRoomId}`, { timeout: 30000 }),
                pageA.locator('#btn-join-selected').click(),
            ]);
            const launchUrl = pageA.url();
            assert.equal(new URL(launchUrl).pathname, expectedPath);
            assert.equal(new URL(launchUrl).hash, `#room=${publicRoomId}`);
            assert.doesNotMatch(launchUrl, /invite|token|ticket/i);
            await pageA.waitForFunction(() => {
                const dialog = document.querySelector('#newgrf-join-dialog');
                const confirm = document.querySelector('#newgrf-confirm-btn');
                return Boolean(dialog?.open && confirm && !confirm.disabled && confirm.textContent.trim() === 'Join game');
            }, null, { timeout: 90000 });
            const newgrfCloseBox = await pageA.locator('#newgrf-close-btn').boundingBox();
            assert.ok(newgrfCloseBox, 'NewGRF close button has no viewport bounding box.');
            assert.ok(newgrfCloseBox.width <= 24 && newgrfCloseBox.height <= 24 && Math.abs(newgrfCloseBox.width - newgrfCloseBox.height) <= 1, 'NewGRF close button must be square and no larger than 24px.');
            await pageA.locator('#newgrf-cancel-btn').focus();
            assert.equal(await pageA.locator('#newgrf-cancel-btn').evaluate((button) => button === document.activeElement), true, 'NewGRF cancel button did not receive focus.');
            await screenshot(pageA, '05_client_join_modal.png');
            await pageA.locator('#newgrf-confirm-btn').click();
            await pageA.waitForFunction(() => !document.querySelector('#newgrf-join-dialog')?.open, null, { timeout: 90000 });
            await pageA.waitForFunction(() => {
                const st = window.openttdNewGRF?.getNetworkStatus?.();
                return Boolean(st && st.networking === true && Number(st.own_client_id) > 0 && st.game_mode === 1);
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
                const saves = document.querySelector('#saves-open-btn');
                return Boolean(hud?.dataset.roomMode === 'true' && link && !link.hidden && badge?.textContent === 'Online' && saves?.textContent === 'Saves' && status?.hasJoinTicket === false);
            }, null, { timeout: 20000 });
            assert.equal(await pageA.locator('#room-conn-badge').getAttribute('data-state'), 'connected');
            assert.equal(await pageA.locator('#lobby-return-link').isVisible(), true);
            assert.equal(await pageA.locator('#lobby-return-link').innerText(), 'Servers');
            await screenshot(pageA, '06_client_joined_live.png');
            await pageA.locator('#saves-open-btn').click();
            await pageA.waitForFunction(() => document.querySelector('#saves-dialog')?.open === true);
            const savesCloseBox = await pageA.locator('#saves-close-btn').boundingBox();
            assert.ok(savesCloseBox, 'Saves close button has no viewport bounding box.');
            assert.ok(savesCloseBox.width <= 24 && savesCloseBox.height <= 24 && Math.abs(savesCloseBox.width - savesCloseBox.height) <= 1, 'Saves close button must be square and no larger than 24px.');
            const savesScrollbarWidth = await pageA.locator('#saves-dialog .dialog-body').evaluate((body) => body.offsetWidth - body.clientWidth);
            assert.ok(savesScrollbarWidth >= 12, `Saves dialog classic scrollbar is not visible (${savesScrollbarWidth}px).`);
            await screenshot(pageA, '08_saves_dialog.png');
            await pageA.locator('#saves-close-btn').click();
            await pageA.waitForFunction(() => document.querySelector('#saves-dialog')?.open === false);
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
                return Boolean(badge?.dataset.state === 'disconnected' && badge.textContent === 'Disconnected');
            });
            const disconnectDismissBox = await pageA.locator('#btn-room-dismiss-banner').boundingBox();
            assert.ok(disconnectDismissBox, 'Disconnect banner dismiss button has no viewport bounding box.');
            assert.ok(disconnectDismissBox.width <= 24 && disconnectDismissBox.height <= 24 && Math.abs(disconnectDismissBox.width - disconnectDismissBox.height) <= 1, 'Disconnect banner dismiss button must be square and no larger than 24px.');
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
            assert.equal(await pageA.locator('#btn-room-rejoin').innerText(), 'Reconnect');
            await pageA.locator('#btn-room-rejoin').waitFor({ state: 'visible' });
            await pageA.locator('#btn-room-rejoin').click();
            await pageA.waitForFunction(() => {
                const st = window.openttdNewGRF?.getNetworkStatus?.();
                return Boolean(st && st.networking === true && Number(st.own_client_id) > 0 && st.game_mode === 1);
            }, null, { timeout: 45000 });
            const joinedRoom = platform.store.getRoomInternal(publicRoomId);
            const joinedInfo = await queryGameInfo({ host: joinedRoom.server_host, port: joinedRoom.server_port, timeoutMs: 5000 });
            assert.ok(joinedInfo.clientsOn >= 1, `Rejoined live server reports ${joinedInfo.clientsOn} connected clients.`);
            await pageA.waitForFunction(() => document.querySelector('#room-disconnect-banner')?.hidden === true);
            await pageA.waitForFunction(() => {
                const badge = document.querySelector('#room-conn-badge');
                return Boolean(badge?.dataset.state === 'connected' && badge.textContent === 'Online');
            });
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
