import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  buildClientLaunchUrl,
  buildInviteShareUrl,
  createIdempotencyKey,
  formatBytesEn,
  getLandscapeLabel,
  getRoleLabel,
  getStatusPresentation,
  parseInviteHash,
  shouldShowMobileMapWarning,
} from '../web-lobby/lobby.js';

const html = await readFile(new URL('../web-lobby/index.html', import.meta.url), 'utf8');
const css = await readFile(new URL('../web-lobby/lobby.css', import.meta.url), 'utf8');
const js = await readFile(new URL('../web-lobby/lobby.js', import.meta.url), 'utf8');

test('parseInviteHash accepts a valid invite fragment', () => {
  assert.deepEqual(parseInviteHash('#invite=room_1234.token_123456'), { roomId: 'room_1234', inviteToken: 'token_123456' });
});

test('parseInviteHash rejects malformed, traversing, or empty invite values', () => {
  for (const value of ['', 'invite=room_1234.token_123456', '#invite=abc.token_123456', '#invite=room_1234.', '#invite=room_1234.token', '#invite=..%2Fsecret.token_123456', '#invite=room_1234.%ZZ']) {
    assert.equal(parseInviteHash(value), null, value);
  }
});

test('invite share URL keeps the invite in the hash fragment', () => {
  const url = buildInviteShareUrl('https://lobby.example/', 'room_1234', 'token_123456');
  assert.equal(url, 'https://lobby.example/lobby#invite=room_1234.token_123456');
  assert.equal(new URL(url).search, '');
  assert.match(new URL(url).hash, /^#invite=/);
});

test('client launch URL contains no invite, auth, or ticket secrets', () => {
  const url = buildClientLaunchUrl('build one', 'room_1234');
  assert.equal(url, '/builds/build%20one/openttd.html#room=room_1234');
  assert.equal(url.includes('token_123456'), false);
  assert.equal(url.includes('auth-secret'), false);
  assert.equal(url.includes('query_ticket'), false);
  assert.equal(url.includes('join_ticket'), false);
  assert.equal(url.includes('?'), false);
});

test('status presentation uses original English server-list terms', () => {
  assert.deepEqual(getStatusPresentation('ready'), { label: 'Online', tone: 'ready' });
  assert.deepEqual(getStatusPresentation('starting'), { label: 'Starting…', tone: 'starting' });
  assert.deepEqual(getStatusPresentation('sleeping'), { label: 'Sleeping', tone: 'sleeping' });
  assert.deepEqual(getStatusPresentation('error'), { label: 'Offline', tone: 'error' });
  assert.equal(getStatusPresentation('creating').label, 'Creating…');
  assert.equal(getStatusPresentation('saving').label, 'Saving…');
  assert.equal(getStatusPresentation('stopped').label, 'Stopped');
});

test('role labels use OpenTTD multiplayer terminology', () => {
  assert.equal(getRoleLabel('room_owner'), 'Server owner');
  assert.equal(getRoleLabel('owner'), 'Server owner');
  assert.equal(getRoleLabel('server_admin'), 'Server admin');
  assert.equal(getRoleLabel('player'), 'Player');
  assert.equal(getRoleLabel('spectator'), 'Spectator');
  assert.equal(getRoleLabel(null), 'Guest');
});

test('landscape labels use OpenTTD climate names', () => {
  assert.equal(getLandscapeLabel('temperate'), 'Temperate');
  assert.equal(getLandscapeLabel('arctic'), 'Sub-Arctic');
  assert.equal(getLandscapeLabel('tropic'), 'Sub-Tropical');
  assert.equal(getLandscapeLabel('toyland'), 'Toyland');
});

test('formatBytesEn uses English decimal punctuation and binary units', () => {
  assert.equal(formatBytesEn(0), '0 B');
  assert.equal(formatBytesEn(110834), '108.2 KiB');
  assert.equal(formatBytesEn(24117716), '23.0 MiB');
});

test('createIdempotencyKey returns unique cryptographic-shaped keys', () => {
  const first = createIdempotencyKey();
  const second = createIdempotencyKey();
  assert.match(first, /^idem_[a-f0-9]{32}$/);
  assert.notEqual(first, second);
});

test('mobile map warning appears only for 1024 maps on mobile viewports', () => {
  assert.equal(shouldShowMobileMapWarning('1024', true), true);
  assert.equal(shouldShowMobileMapWarning('256', true), false);
  assert.equal(shouldShowMobileMapWarning('512', true), false);
  assert.equal(shouldShowMobileMapWarning('1024', false), false);
  assert.match(js, /mapSizeSelect\.addEventListener\('change', updateMobileMapWarning\)/);
  assert.match(js, /updateMobileMapWarning\(\);\s*if \(!createDialog\.open\) createDialog\.showModal\(\)/);
});

test('HTML includes the accessible OpenTTD server list and native modal', () => {
  assert.match(html, /<html\s+lang="en"/i);
  assert.match(html, /<meta\s+name="color-scheme"\s+content="dark"/i);
  assert.match(html, /<title>Multiplayer — OpenTTD Overhaul \(JGRPP 0\.74\.0\)<\/title>/);
  assert.match(html, /<table\s+id="servers-table"[^>]*role="grid"/);
  assert.match(html, /id="btn-dismiss-invite"/);
  assert.match(html, /class="game-info-panel inset-panel"(?![^>]*aria-live)/);
  assert.match(html, /GAME INFO/);
  assert.match(html, /<dialog\s+id="create-room-dialog"[^>]*closedby="any"[^>]*aria-labelledby="create-room-title"/i);
  assert.match(html, /<h1 id="create-room-title">Start server<\/h1>/);
  assert.match(html, />Start server</);
  assert.match(html, />Play solo offline</);
  assert.match(html, />Join game</);
  assert.doesNotMatch(html, /role="dialog"/i);
  assert.doesNotMatch(html, /aria-modal=/i);
  assert.match(html, /independent community fork[\s\S]*?GPLv2/i);
  assert.match(html, /id="lobby-announcer"[^>]*aria-live="polite"/);
  assert.match(html, /id="room-name-input"[^>]*autofocus/);
});

test('CSS follows classic bevel, modal containment, and post-interaction validation guidance', () => {
  assert.match(css, /color-scheme:\s*dark/i);
  assert.match(css, /#1d2b30/i);
  assert.match(css, /#36546c/i);
  assert.match(css, /#7c9ab2/i);
  assert.match(css, /#223242/i);
  assert.match(css, /#3c5e80/i);
  assert.match(css, /#2c4258/i);
  assert.match(css, /border-radius:\s*0/);
  assert.match(css, /dialog:modal\s*\{[^}]*overscroll-behavior:\s*contain/i);
  assert.match(css, /dialog::backdrop\s*\{[^}]*overflow:\s*hidden[^}]*overscroll-behavior:\s*contain/i);
  assert.match(css, /:user-invalid/);
  assert.match(css, /\.server-list-table th\[aria-sort="ascending"\] button::after/);
  assert.match(css, /button:focus-visible[\s\S]*outline:\s*2px solid #fcf880/);
  assert.doesNotMatch(js, /formatBytesId/);
  assert.match(css, /#create-room-dialog\[open\]\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column[^}]*max-height:\s*min\(740px,\s*calc\(100dvh\s*-\s*28px\)\)/i);
  assert.match(css, /\.dialog-body\s*\{[^}]*overflow-y:\s*auto/i);
  assert.match(css, /\.dialog-footer\s*\{[^}]*flex:\s*0\s+0\s+auto[^}]*border-top:\s*1px solid var\(--border\)/i);
  assert.doesNotMatch(css, /(^|[\s}])dialog\s*\{[^}]*display:\s*(?:flex|block|grid)/i);
});

test('Lobby source never writes untrusted markup through innerHTML', () => {
  assert.doesNotMatch(js, /innerHTML/i);
});

test('embedded lobby posts close and join handoffs while standalone keeps navigation', () => {
  assert.match(js, /get\('embed'\) === '1'/);
  assert.match(js, /postMessage\(\{ type: 'openttd:close-lobby' \}, location\.origin\)/);
  assert.match(js, /postMessage\(\{ type: 'openttd:join-room', url \}, location\.origin\)/);
  assert.match(js, /else location\.assign\(url\)/);
  assert.match(js, /No multiplayer servers found\. Click Start server below to host a game, or Back to title screen\./);
  assert.match(js, /querySelector\('\[data-open-create\]'\)\?\.classList\.remove\('ottd-btn-green'\)/);
  assert.match(css, /\.embed-mode \.ottd-window\s*\{[^}]*width:\s*100%[^}]*height:\s*100%/);
  assert.match(css, /\.embed-mode \.ottd-titlebar, \.embed-mode \.lobby-footer\s*\{\s*display:\s*none/);
});
