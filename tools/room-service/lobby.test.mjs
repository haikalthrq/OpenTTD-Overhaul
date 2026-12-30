import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  buildClientLaunchUrl,
  buildInviteShareUrl,
  createIdempotencyKey,
  formatBytesId,
  getLandscapeLabel,
  getRoleLabel,
  getStatusPresentation,
  parseInviteHash,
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
  assert.equal(url, 'https://lobby.example/#invite=room_1234.token_123456');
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

test('status and role labels are localized', () => {
  assert.deepEqual(getStatusPresentation('ready'), { label: 'Siap', tone: 'success' });
  assert.equal(getStatusPresentation('creating').label, 'Membuat…');
  assert.equal(getStatusPresentation('starting').label, 'Menyiapkan…');
  assert.equal(getStatusPresentation('saving').label, 'Menyimpan…');
  assert.equal(getStatusPresentation('sleeping').label, 'Tidur');
  assert.equal(getStatusPresentation('error').label, 'Bermasalah');
  assert.equal(getStatusPresentation('stopped').label, 'Dihentikan');
  assert.equal(getRoleLabel('room_owner'), 'Pemilik');
  assert.equal(getRoleLabel('owner'), 'Pemilik');
  assert.equal(getRoleLabel('server_admin'), 'Admin Server');
  assert.equal(getRoleLabel('player'), 'Pemain');
  assert.equal(getRoleLabel('spectator'), 'Penonton');
});

test('landscape labels use natural Indonesian names', () => {
  assert.equal(getLandscapeLabel('temperate'), 'Sedang');
  assert.equal(getLandscapeLabel('arctic'), 'Sub-Arktik');
  assert.equal(getLandscapeLabel('tropic'), 'Sub-Tropis');
  assert.equal(getLandscapeLabel('toyland'), 'Dunia Mainan');
});

test('formatBytesId uses Indonesian decimal punctuation and binary units', () => {
  assert.equal(formatBytesId(0), '0 B');
  assert.equal(formatBytesId(110592), '108,0 KiB');
  assert.equal(formatBytesId(24117248), '23,0 MiB');
});

test('createIdempotencyKey returns unique cryptographic-shaped keys', () => {
  const first = createIdempotencyKey();
  const second = createIdempotencyKey();
  assert.match(first, /^idem_[a-f0-9]{32}$/);
  assert.notEqual(first, second);
});

test('HTML includes native accessible dark modal and GPLv2 fork disclosure', () => {
  assert.match(html, /<meta\s+name="color-scheme"\s+content="dark"/i);
  assert.match(html, /<dialog\s+id="create-room-dialog"[^>]*closedby="any"[^>]*aria-labelledby="create-room-title"/i);
  assert.match(html, /<dialog[^>]*>[\s\S]*?<h1\s+id="create-room-title"/i);
  assert.doesNotMatch(html, /role="dialog"/i);
  assert.doesNotMatch(html, /aria-modal=/i);
  assert.match(html, /fork komunitas independen[\s\S]*?GPLv2/i);
  assert.match(html, /id="lobby-announcer"[^>]*aria-live="polite"/);
  assert.match(html, /id="room-name-input"[^>]*autofocus/);
  assert.match(html, /Lobi JGRPP 0\.74\.0 \(Beta Desktop\)/);
  assert.match(html, /id="btn-save-session"[^>]*>Simpan Nama</);
  assert.match(html, /data-open-create>Buat Ruang</);
  assert.doesNotMatch(html, /Rancang Ruang/);
});

test('CSS follows dark modal and post-interaction validation guidance', () => {
  assert.match(css, /color-scheme:\s*dark/i);
  assert.match(css, /dialog:modal\s*\{[^}]*overscroll-behavior:\s*contain/i);
  assert.match(css, /dialog::backdrop\s*\{[^}]*overflow:\s*hidden[^}]*overscroll-behavior:\s*contain/i);
  assert.match(css, /:user-invalid/);
  assert.match(css, /#create-room-dialog\[open\]\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column[^}]*max-height:\s*min\(\d+px,\s*calc\(100dvh\s*-\s*\d+px\)\)/i);
  assert.match(css, /\.dialog-body\s*\{[^}]*overflow-y:\s*auto/i);
  assert.match(css, /\.dialog-footer\s*\{[^}]*flex-shrink:\s*0[^}]*border-top:\s*1px solid var\(--border\)/i);
  assert.doesNotMatch(css, /(^|[\s}])dialog\s*\{[^}]*display:\s*(?:flex|block|grid)/i);
});

test('Lobby source never writes untrusted markup through innerHTML', () => {
  assert.doesNotMatch(js, /innerHTML/i);
});
