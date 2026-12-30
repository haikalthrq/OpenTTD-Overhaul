const SESSION_STORAGE_KEY = 'openttd.lobby.session';
const INVITE_STORAGE_KEY = 'openttd.lobby.invite';
const HANDOFF_STORAGE_KEY = 'openttd.lobby.handoff';

export function parseInviteHash(hashStr) {
  if (typeof hashStr !== 'string') return null;
  const match = /^#invite=([^.]*)\.([^.]*)$/.exec(hashStr.trim());
  if (!match) return null;
  let roomId;
  let inviteToken;
  try {
    roomId = decodeURIComponent(match[1]);
    inviteToken = decodeURIComponent(match[2]);
  } catch {
    return null;
  }
  if (!/^[a-zA-Z0-9_-]{4,64}$/.test(roomId) || !/^[a-zA-Z0-9_-]{8,128}$/.test(inviteToken)) return null;
  return { roomId, inviteToken };
}

export function buildInviteShareUrl(origin, roomId, inviteToken) {
  return `${String(origin).replace(/\/$/, '')}/#invite=${encodeURIComponent(roomId)}.${encodeURIComponent(inviteToken)}`;
}

export function buildClientLaunchUrl(buildId, roomId) {
  return `/builds/${encodeURIComponent(buildId)}/openttd.html#room=${encodeURIComponent(roomId)}`;
}

export function formatBytesId(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  if (value < 1024) return `${new Intl.NumberFormat('id-ID', { maximumFractionDigits: 0 }).format(Math.round(value))} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let size = value;
  let unitIndex = -1;
  do {
    size /= 1024;
    unitIndex += 1;
  } while (size >= 1024 && unitIndex < units.length - 1);
  return `${new Intl.NumberFormat('id-ID', { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(size)} ${units[unitIndex]}`;
}

export function getStatusPresentation(status) {
  const presentations = {
    creating: { label: 'Membuat…', tone: 'warning' },
    starting: { label: 'Menyiapkan…', tone: 'warning' },
    ready: { label: 'Siap', tone: 'success' },
    saving: { label: 'Menyimpan…', tone: 'warning' },
    sleeping: { label: 'Tidur', tone: 'neutral' },
    error: { label: 'Bermasalah', tone: 'danger' },
    stopped: { label: 'Dihentikan', tone: 'neutral' },
  };
  return presentations[status] || { label: 'Status tidak diketahui', tone: 'neutral' };
}

export function getRoleLabel(role) {
  const labels = { room_owner: 'Pemilik', owner: 'Pemilik', server_admin: 'Admin Server', player: 'Pemain', spectator: 'Penonton' };
  return labels[role] || 'Pengunjung';
}

export function getLandscapeLabel(landscape) {
  const labels = { temperate: 'Sedang', arctic: 'Sub-Arktik', tropic: 'Sub-Tropis', toyland: 'Dunia Mainan' };
  return labels[landscape] || landscape || 'Tidak diketahui';
}

export function createIdempotencyKey() {
  const secureCrypto = globalThis.crypto;
  if (secureCrypto && typeof secureCrypto.randomUUID === 'function') {
    return `idem_${secureCrypto.randomUUID().replaceAll('-', '')}`;
  }
  if (secureCrypto && typeof secureCrypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    secureCrypto.getRandomValues(bytes);
    return `idem_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  }
  throw new Error('Sumber acak kriptografis tidak tersedia.');
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function safeJsonParse(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function initLobby() {
  const byId = (id) => document.getElementById(id);
  const announcer = byId('lobby-announcer');
  const feedback = byId('lobby-feedback');
  const sessionForm = byId('session-form');
  const playerNameInput = byId('player-name-input');
  const sessionChip = byId('session-status-chip');
  const editNameButton = byId('btn-edit-name');
  const sessionSaveButton = byId('btn-save-session');
  const createDialog = byId('create-room-dialog');
  const createForm = byId('create-room-form');
  const submitCreateButton = byId('btn-submit-create-room');
  const formError = byId('create-room-error');
  const roomsGrid = byId('rooms-grid');
  const roomsEmpty = byId('rooms-empty');
  const roomsCount = byId('rooms-count');
  const invitePanel = byId('invite-panel');
  const inviteError = byId('invite-error');
  const createdInviteCallout = byId('created-invite-callout');
  const manualInviteDetails = byId('manual-invite-details');
  const presetSelect = byId('room-preset-select');
  const presetPreview = byId('preset-preview-box');
  let currentUser = null;
  let sessionToken = null;
  let config = { default_build_id: 'phase-d-clean', build_launch_path: '/builds/phase-d-clean/openttd.html', ws_path_prefix: '' };
  let presets = [];
  let allRooms = [];
  let activeFilter = 'all';
  let activeInvite = null;
  let createdInvite = null;
  let pendingIdempotencyKey = null;
  let invitePointerStartedOutside = false;
  let dirtyControls = new WeakSet();

  const announce = (message) => {
    if (announcer) announcer.textContent = message || '';
  };
  const showFeedback = (message, tone = 'info') => {
    feedback.textContent = message;
    feedback.dataset.tone = tone;
    feedback.hidden = !message;
    announce(message);
  };
  const clearFeedback = () => { feedback.hidden = true; feedback.textContent = ''; };
  const authHeaders = () => sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {};
  async function api(path, options = {}) {
    const headers = new Headers(options.headers || {});
    if (options.body !== undefined && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    if (options.auth !== false && sessionToken && !headers.has('Authorization')) headers.set('Authorization', `Bearer ${sessionToken}`);
    const response = await fetch(path, { ...options, headers });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = typeof data.error === 'string' ? data.error : (data.error?.message || data.message || `Permintaan gagal (${response.status}).`);
      const error = new Error(message);
      error.status = response.status;
      error.details = data.error?.details || data.details;
      throw error;
    }
    return data;
  }
  function updateSessionUi() {
    if (currentUser) {
      sessionChip.textContent = `Masuk sebagai ${currentUser.display_name}`;
      sessionChip.classList.add('is-active');
      playerNameInput.value = currentUser.display_name;
      sessionForm.hidden = true;
      editNameButton.hidden = false;
      sessionSaveButton.textContent = 'Simpan Nama';
    } else {
      sessionChip.textContent = 'Belum masuk';
      sessionChip.classList.remove('is-active');
      sessionForm.hidden = false;
      editNameButton.hidden = true;
      sessionSaveButton.textContent = 'Simpan Nama';
    }
  }
  function saveSession(user, token) {
    currentUser = user;
    sessionToken = token;
    sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ user, token }));
    updateSessionUi();
  }
  function clearSession() {
    currentUser = null;
    sessionToken = null;
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
    updateSessionUi();
  }
  async function restoreSession() {
    const saved = safeJsonParse(sessionStorage.getItem(SESSION_STORAGE_KEY));
    if (!saved || typeof saved.token !== 'string') {
      updateSessionUi();
      return;
    }
    sessionToken = saved.token;
    try {
      const result = await api('/api/auth/me');
      saveSession(result.user, saved.token);
    } catch (error) {
      clearSession();
      if (error.status !== 401) showFeedback(`Sesi tidak dapat diperiksa: ${error.message}`, 'error');
    }
  }
  async function createSession(displayName) {
    const name = displayName.trim();
    if (!name) {
      playerNameInput.focus();
      playerNameInput.setAttribute('aria-invalid', 'true');
      showFeedback('Isi nama pemain terlebih dahulu untuk masuk ke lobby.', 'error');
      return false;
    }
    try {
      const result = await api('/api/auth/session', { method: 'POST', auth: false, body: JSON.stringify({ display_name: name }) });
      saveSession(result.user, result.token);
      showFeedback(`Sesi pemain ${result.user.display_name} siap.`, 'success');
      return true;
    } catch (error) {
      showFeedback(`Gagal membuat sesi: ${error.message}`, 'error');
      return false;
    }
  }
  async function ensureSession() {
    if (currentUser && sessionToken) return true;
    return createSession(playerNameInput.value);
  }

  function setErrorState(control, visible) {
    if (!control) return;
    const errorId = control.dataset.error;
    control.classList.toggle('user-invalid-fallback', Boolean(visible));
    control.setAttribute('aria-invalid', visible ? 'true' : 'false');
    if (errorId) {
      const ids = new Set((control.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean));
      if (visible) ids.add(errorId); else ids.delete(errorId);
      if (ids.size) control.setAttribute('aria-describedby', [...ids].join(' '));
      else control.removeAttribute('aria-describedby');
    }
  }
  function validateControl(control, interacted = true) {
    const invalid = interacted && !control.validity.valid;
    setErrorState(control, invalid);
    return !invalid;
  }
  function resetControlValidation() {
    dirtyControls = new WeakSet();
    for (const control of validatedControls) setErrorState(control, false);
  }
  const validatedControls = [...createForm.querySelectorAll('input:not([type="radio"]), select')];
  for (const control of validatedControls) {
    control.addEventListener('blur', () => {
      if (dirtyControls.has(control)) validateControl(control);
    });
    control.addEventListener('input', () => {
      dirtyControls.add(control);
      validateControl(control);
      formError.hidden = true;
      pendingIdempotencyKey = null;
    });
    control.addEventListener('change', () => {
      if (dirtyControls.has(control)) validateControl(control);
      formError.hidden = true;
      pendingIdempotencyKey = null;
    });
  }
  createForm.addEventListener('reset', () => {
    queueMicrotask(() => {
      resetControlValidation();
      formError.hidden = true;
      pendingIdempotencyKey = null;
    });
  });

  function renderPresetPreview(preset) {
    presetPreview.replaceChildren();
    if (!preset) {
      presetPreview.append(element('p', '', 'Pilih preset untuk melihat unduhan dan referensi lisensi.'));
      return;
    }
    if (preset.available === false) {
      presetPreview.append(element('p', 'preset-unavailable', 'Belum tersedia di server — preset ini hanya dapat ditinjau saat ini.'));
    }
    const newgrfs = Array.isArray(preset.newgrfs) ? preset.newgrfs : [];
    const summary = element('p');
    summary.append(element('strong', '', `${newgrfs.length} NewGRF`), document.createTextNode(` · ${formatBytesId(preset.total_download_bytes)} total unduhan`));
    presetPreview.append(summary);
    const newgrfLabels = newgrfs.map((item) => {
      if (typeof item === 'string') return item;
      if (!item || typeof item !== 'object') return '';
      const licenseRef = item.license_ref || item.license || item.license_id;
      if (item.name && licenseRef) return `${item.name} — ${licenseRef}`;
      return item.name || licenseRef || '';
    }).filter(Boolean);
    const list = element('ul');
    if (!newgrfs.length) {
      list.append(element('li', '', 'Tanpa paket NewGRF tambahan — langsung bergabung tanpa unduhan.'));
    } else if (newgrfLabels.length) {
      for (const label of newgrfLabels) list.append(element('li', '', String(label)));
    } else {
      list.append(element('li', '', 'Referensi lisensi tidak dicantumkan oleh preset.'));
    }
    presetPreview.append(list);
  }
  function normalizePresetLimits(presetData) {
    const limits = presetData?.limits || {};
    if (Array.isArray(limits.map_sizes) && limits.map_sizes.length) {
      const select = byId('room-map-size-select');
      const previous = select.value;
      select.replaceChildren();
      for (const item of limits.map_sizes) {
        const width = typeof item === 'number' ? item : Number(item.width || item.size || item.value);
        const height = typeof item === 'object' && item ? Number(item.height || width) : width;
        if (!Number.isFinite(width) || !Number.isFinite(height)) continue;
        const option = element('option', '', `${width}×${height}`);
        option.value = String(width);
        option.dataset.height = String(height);
        select.append(option);
      }
      if ([...select.options].some((option) => option.value === previous)) select.value = previous;
    }
    if (Array.isArray(limits.landscapes) && limits.landscapes.length) {
      const select = byId('room-landscape-select');
      const previous = select.value;
      select.replaceChildren();
      for (const landscape of limits.landscapes) {
        const value = typeof landscape === 'string' ? landscape : landscape.id || landscape.value || landscape.name;
        const knownLandscape = ['temperate', 'arctic', 'tropic', 'toyland'].includes(value);
        const label = knownLandscape ? getLandscapeLabel(value) : (typeof landscape === 'string' ? landscape : landscape.label || landscape.name || value);
        if (!value) continue;
        select.append(new Option(label, value));
      }
      if ([...select.options].some((option) => option.value === previous)) select.value = previous;
    }
    const year = byId('room-year-input');
    if (Number.isFinite(Number(limits.min_starting_year))) year.min = String(limits.min_starting_year);
    if (Number.isFinite(Number(limits.max_starting_year))) year.max = String(limits.max_starting_year);
    const players = byId('room-max-players-input');
    if (Number.isFinite(Number(limits.max_players))) players.max = String(limits.max_players);
  }
  async function loadConfigAndPresets() {
    const [configResult, presetResult] = await Promise.allSettled([api('/api/config', { auth: false }), api('/api/presets', { auth: false })]);
    if (configResult.status === 'fulfilled') {
      config = configResult.value;
      const soloPath = config.build_launch_path || `/builds/${encodeURIComponent(config.default_build_id)}/openttd.html`;
      byId('btn-solo-offline').href = soloPath;
      byId('third-party-notices-link').href = `/builds/${encodeURIComponent(config.default_build_id)}/THIRD_PARTY_NOTICES.txt`;
    }
    if (presetResult.status === 'fulfilled') {
      presets = presetResult.value.presets || [];
      normalizePresetLimits(presetResult.value);
      presetSelect.replaceChildren();
      if (!presets.length) presetSelect.append(new Option('Tidak ada preset tersedia', ''));
      for (const preset of presets) {
        const unavailable = preset.available === false ? ' (Belum tersedia di server)' : '';
        presetSelect.append(new Option(`${preset.name}${unavailable}`, preset.id));
      }
      renderPresetPreview(presets.find((preset) => preset.id === presetSelect.value));
    } else {
      presetSelect.replaceChildren(new Option('Preset tidak dapat dimuat', ''));
      renderPresetPreview(null);
      showFeedback(`Preset tidak dapat dimuat: ${presetResult.reason.message}`, 'error');
    }
  }
  presetSelect.addEventListener('change', () => {
    renderPresetPreview(presets.find((preset) => preset.id === presetSelect.value));
    pendingIdempotencyKey = null;
  });

  const statusBadge = (status) => {
    const presentation = getStatusPresentation(status);
    const badge = element('span', 'status-badge', presentation.label);
    badge.dataset.tone = presentation.tone;
    return badge;
  };
  function addFact(list, label, value) {
    const item = element('div');
    item.append(element('dt', '', label), element('dd', '', value));
    list.append(item);
  }
  function roomMapLabel(room) { return `${room.map_width}×${room.map_height}`; }
  function ownsRoom(room) { return Boolean(currentUser && (room.owner_id === currentUser.user_id || ['room_owner', 'owner', 'server_admin'].includes(room.viewer_role))); }
  function buildRoomCard(room) {
    const card = element('article', 'room-card');
    const top = element('div', 'room-card-top');
    const titleGroup = element('div');
    titleGroup.append(element('h3', '', room.name), element('p', 'room-visibility', room.visibility === 'private' ? 'Ruang privat' : 'Ruang publik'));
    top.append(titleGroup, statusBadge(room.status));
    const facts = element('dl', 'room-facts');
    addFact(facts, 'Peta', roomMapLabel(room));
    addFact(facts, 'Pemain', `${Number(room.clients_on || 0)} / ${room.max_players}`);
    addFact(facts, 'Iklim', getLandscapeLabel(room.landscape));
    addFact(facts, 'Peran', getRoleLabel(room.viewer_role));
    const actions = element('div', 'card-actions');
    const join = element('button', 'btn btn-primary', room.status === 'sleeping' ? 'Bangunkan Ruang' : 'Gabung Ruang');
    join.type = 'button';
    join.dataset.action = room.status === 'sleeping' ? 'wake' : 'join';
    join.dataset.roomId = room.room_id;
    actions.append(join);
    card.append(top, facts, actions);
    if (ownsRoom(room)) {
      const adminBar = element('section', 'room-admin-bar');
      adminBar.setAttribute('aria-label', 'Kelola Ruang');
      adminBar.append(element('h4', 'room-admin-heading', 'Kelola Ruang'));
      const adminActions = element('div', 'room-admin-actions');
      if (room.status !== 'sleeping') {
        const sleep = element('button', 'btn btn-warning', 'Nonaktifkan Sementara');
        sleep.type = 'button'; sleep.dataset.action = 'sleep'; sleep.dataset.roomId = room.room_id; adminActions.append(sleep);
      }
      if (room.visibility === 'private') {
        const rotate = element('button', 'btn btn-secondary', 'Buat Tautan Baru');
        rotate.type = 'button'; rotate.dataset.action = 'rotate'; rotate.dataset.roomId = room.room_id; adminActions.append(rotate);
        if (room.has_active_invite) {
          const revoke = element('button', 'btn btn-danger', 'Cabut Undangan');
          revoke.type = 'button'; revoke.title = 'Pemain yang telah diundang kehilangan akses segera.'; revoke.dataset.action = 'revoke'; revoke.dataset.roomId = room.room_id; adminActions.append(revoke);
        }
      }
      adminBar.append(adminActions);
      card.append(adminBar);
    }
    return card;
  }
  function filteredRooms() {
    if (activeFilter === 'public') return allRooms.filter((room) => room.visibility === 'public');
    if (activeFilter === 'mine') return allRooms.filter(ownsRoom);
    return allRooms;
  }
  function renderRooms() {
    const rooms = filteredRooms();
    roomsGrid.replaceChildren(...rooms.map(buildRoomCard));
    roomsCount.textContent = `${rooms.length} ruang`;
    roomsEmpty.hidden = rooms.length > 0;
  }
  async function loadRooms() {
    const refreshButton = byId('btn-refresh-rooms');
    refreshButton.disabled = true;
    try {
      const result = await api('/api/rooms', { auth: false, headers: authHeaders() });
      allRooms = Array.isArray(result.rooms) ? result.rooms : [];
      renderRooms();
      if (feedback.dataset.tone !== 'error') clearFeedback();
    } catch (error) {
      showFeedback(`Daftar ruang belum dapat dimuat: ${error.message}`, 'error');
      roomsGrid.replaceChildren();
      roomsCount.textContent = '— ruang';
      roomsEmpty.hidden = false;
    } finally {
      refreshButton.disabled = false;
    }
  }
  for (const filterButton of document.querySelectorAll('[data-filter]')) {
    filterButton.addEventListener('click', () => {
      activeFilter = filterButton.dataset.filter;
      for (const button of document.querySelectorAll('[data-filter]')) {
        const selected = button === filterButton;
        button.classList.toggle('is-selected', selected);
        button.setAttribute('aria-pressed', String(selected));
      }
      renderRooms();
    });
  }

  function storeInvite(invite) {
    activeInvite = invite;
    sessionStorage.setItem(INVITE_STORAGE_KEY, JSON.stringify(invite));
  }
  function stripInviteHash() {
    history.replaceState(null, '', location.pathname + location.search);
  }
  async function loadInvite(invite) {
    storeInvite(invite);
    invitePanel.hidden = false;
    syncManualInviteVisibility();
    inviteError.hidden = true;
    byId('invite-room-name').textContent = 'Memuat ruang undangan…';
    try {
      const result = await api(`/api/rooms/${encodeURIComponent(invite.roomId)}`, { auth: false, headers: { 'X-Room-Invite': invite.inviteToken } });
      const room = result.room;
      byId('invite-room-name').textContent = room.name;
      const badge = byId('invite-status');
      const status = getStatusPresentation(room.status);
      badge.textContent = status.label;
      badge.dataset.tone = status.tone;
      const facts = byId('invite-room-facts');
      facts.replaceChildren();
      const preset = presets.find((item) => item.id === room.preset_id);
      addFact(facts, 'Preset', preset?.name || room.preset_id);
      addFact(facts, 'Peta', roomMapLabel(room));
      addFact(facts, 'Pemain', `${Number(room.clients_on || 0)} / ${room.max_players}`);
      const joinButton = byId('btn-invite-join');
      joinButton.textContent = room.status === 'sleeping' ? 'Bangunkan Ruang' : 'Gabung Ruang Privat';
      joinButton.dataset.action = room.status === 'sleeping' ? 'wake' : 'join';
      joinButton.dataset.roomId = room.room_id;
      announce(`Undangan ruang ${room.name} berhasil dimuat.`);
    } catch (error) {
      byId('invite-room-name').textContent = 'Undangan tidak dapat dibuka';
      inviteError.textContent = error.message;
      inviteError.hidden = false;
      announce(`Undangan gagal dimuat: ${error.message}`);
    }
  }
  function clearInvite() {
    activeInvite = null;
    sessionStorage.removeItem(INVITE_STORAGE_KEY);
    invitePanel.hidden = true;
    syncManualInviteVisibility();
    if (parseInviteHash(location.hash)) stripInviteHash();
  }
  function displayCreatedInvite(room, inviteToken) {
    createdInvite = { roomId: room.room_id, inviteToken, room };
    byId('created-invite-url').value = buildInviteShareUrl(location.origin, room.room_id, inviteToken);
    byId('btn-join-created-room').dataset.roomId = room.room_id;
    createdInviteCallout.hidden = false;
    const hostname = location.hostname;
    const normalizedHost = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const isLoopback = normalizedHost === 'localhost' || normalizedHost === '127.0.0.1' || normalizedHost === '::1';
    byId('created-invite-heading').textContent = isLoopback ? 'Tautan undangan lokal siap diuji' : 'Undangan ruang siap dibagikan';
    const helper = byId('created-invite-helper');
    helper.hidden = !isLoopback;
    helper.textContent = isLoopback ? `Alamat lokal (${hostname}) hanya dapat dibuka di perangkat ini; gunakan domain publik saat produksi.` : '';
    syncManualInviteVisibility();
    showFeedback('Ruang privat berhasil dibuat. Bagikan tautan ini kepada pemain yang diundang.', 'success');
  }
  function syncManualInviteVisibility() {
    manualInviteDetails.hidden = !invitePanel.hidden || !createdInviteCallout.hidden;
  }
  function readManualInvite(value) {
    let hash = value.trim();
    try {
      if (hash.includes('#')) hash = new URL(hash, location.origin).hash;
    } catch { /* The parser below reports malformed text. */ }
    const invite = parseInviteHash(hash);
    if (!invite) return null;
    history.replaceState(null, '', location.pathname + location.search);
    return invite;
  }

  async function launchRoom(room, inviteToken = null) {
    if (!await ensureSession()) return;
    const handoff = {
      roomId: room.room_id,
      roomName: room.name,
      buildId: room.build_id,
      apiBase: '',
      inviteToken: inviteToken || null,
      authToken: sessionToken || null,
      playerName: currentUser?.display_name || '',
      createdAt: Date.now(),
    };
    sessionStorage.setItem(HANDOFF_STORAGE_KEY, JSON.stringify(handoff));
    location.assign(buildClientLaunchUrl(room.build_id, room.room_id));
  }
  async function performRoomAction(action, roomId, roomFromInvite = null) {
    if (action === 'join') {
      const room = roomFromInvite || allRooms.find((item) => item.room_id === roomId) || createdInvite?.room;
      if (!room) {
        try {
          const result = await api(`/api/rooms/${encodeURIComponent(roomId)}`, { auth: false, headers: activeInvite ? { 'X-Room-Invite': activeInvite.inviteToken } : {} });
          await launchRoom(result.room, activeInvite?.inviteToken || createdInvite?.inviteToken || null);
        } catch (error) { showFeedback(`Gagal membuka ruang: ${error.message}`, 'error'); }
        return;
      }
      await launchRoom(room, activeInvite?.roomId === roomId ? activeInvite.inviteToken : createdInvite?.roomId === roomId ? createdInvite.inviteToken : null);
      return;
    }
    if (action === 'wake') {
      if (!await ensureSession()) return;
      try {
        const headers = activeInvite?.roomId === roomId ? { 'X-Room-Invite': activeInvite.inviteToken } : {};
        await api(`/api/rooms/${encodeURIComponent(roomId)}/wake`, { method: 'POST', headers });
        showFeedback('Ruang sedang dibangunkan. Daftar akan diperbarui.', 'success');
        await loadRooms();
        if (activeInvite?.roomId === roomId) await loadInvite(activeInvite);
      } catch (error) { showFeedback(`Gagal membangunkan ruang: ${error.message}`, 'error'); }
      return;
    }
    if (!await ensureSession()) return;
    try {
      if (action === 'sleep') {
        await api(`/api/rooms/${encodeURIComponent(roomId)}/sleep`, { method: 'POST' });
        showFeedback('Ruang sedang ditidurkan.', 'success');
      } else if (action === 'rotate') {
        const result = await api(`/api/rooms/${encodeURIComponent(roomId)}/invite/rotate`, { method: 'POST' });
        displayCreatedInvite(result.room, result.invite_token);
      } else if (action === 'revoke') {
        await api(`/api/rooms/${encodeURIComponent(roomId)}/invite/revoke`, { method: 'POST' });
        showFeedback('Undangan privat telah dicabut.', 'success');
      }
      await loadRooms();
    } catch (error) { showFeedback(`Tindakan ruang gagal: ${error.message}`, 'error'); }
  }
  document.addEventListener('click', async (event) => {
    const actionButton = event.target.closest('[data-action]');
    if (actionButton) {
      await performRoomAction(actionButton.dataset.action, actionButton.dataset.roomId);
      return;
    }
    if (event.target.closest('[data-open-create]')) byId('btn-open-create-room').click();
  });
  byId('btn-invite-join').addEventListener('click', () => performRoomAction(byId('btn-invite-join').dataset.action || 'join', activeInvite?.roomId, null));

  async function openCreateRoomDialog() {
    if (!await ensureSession()) return;
    pendingIdempotencyKey = null;
    formError.hidden = true;
    resetControlValidation();
    if (!createDialog.open) createDialog.showModal();
  }
  byId('btn-open-create-room').addEventListener('click', openCreateRoomDialog);
  byId('btn-close-create-dialog').addEventListener('click', () => createDialog.close());
  byId('btn-cancel-create-room').addEventListener('click', () => createDialog.close());
  createDialog.addEventListener('close', () => {
    const returnValue = createDialog.returnValue;
    createDialog.returnValue = '';
    if (returnValue === 'created') createForm.reset();
  });
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    createDialog.addEventListener('pointerdown', (event) => {
      const rect = createDialog.getBoundingClientRect();
      invitePointerStartedOutside = event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
    });
    createDialog.addEventListener('pointerup', (event) => {
      const rect = createDialog.getBoundingClientRect();
      const endedOutside = event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
      if (invitePointerStartedOutside && endedOutside && createDialog.open) createDialog.close();
      invitePointerStartedOutside = false;
    });
  }
  createForm.addEventListener('input', () => { pendingIdempotencyKey = null; });
  createForm.addEventListener('change', () => { pendingIdempotencyKey = null; });

  createForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    formError.hidden = true;
    let valid = true;
    for (const control of validatedControls) {
      dirtyControls.add(control);
      valid = validateControl(control, true) && valid;
    }
    if (!createForm.checkValidity() || !valid) {
      const firstInvalid = validatedControls.find((control) => !control.validity.valid);
      firstInvalid?.focus();
      formError.textContent = 'Periksa kembali isian yang ditandai sebelum membuat ruang.';
      formError.hidden = false;
      announce(formError.textContent);
      return;
    }
    const selectedPreset = presets.find((preset) => preset.id === presetSelect.value);
    if (selectedPreset?.available === false) {
      formError.textContent = 'Preset ini belum tersedia di server dan belum dapat digunakan untuk membuat ruang.';
      formError.hidden = false;
      announce(formError.textContent);
      return;
    }
    if (!pendingIdempotencyKey) pendingIdempotencyKey = createIdempotencyKey();
    submitCreateButton.disabled = true;
    submitCreateButton.textContent = 'Membuat…';
    const widthSelect = byId('room-map-size-select');
    const selectedMapOption = widthSelect.selectedOptions[0];
    const width = Number(widthSelect.value);
    const height = Number(selectedMapOption?.dataset.height || width);
    const body = {
      name: byId('room-name-input').value.trim(),
      visibility: createForm.elements.visibility.value,
      preset_id: presetSelect.value,
      map_width: width,
      map_height: height,
      landscape: byId('room-landscape-select').value,
      starting_year: Number(byId('room-year-input').value),
      max_players: Number(byId('room-max-players-input').value),
    };
    try {
      const result = await api('/api/rooms', { method: 'POST', headers: { 'Idempotency-Key': pendingIdempotencyKey }, body: JSON.stringify(body) });
      pendingIdempotencyKey = null;
      createDialog.close('created');
      if (result.invite_token) displayCreatedInvite(result.room, result.invite_token);
      else showFeedback(`Ruang “${result.room.name}” berhasil dibuat.`, 'success');
      await loadRooms();
    } catch (error) {
      formError.textContent = `Ruang belum berhasil dibuat: ${error.message}`;
      formError.hidden = false;
      announce(formError.textContent);
    } finally {
      submitCreateButton.disabled = false;
      submitCreateButton.textContent = 'Buat Ruang';
    }
  });

  editNameButton.addEventListener('click', () => {
    sessionForm.hidden = false;
    editNameButton.hidden = true;
    playerNameInput.focus();
    playerNameInput.select();
  });

  sessionForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const ok = await createSession(playerNameInput.value);
    if (ok) await loadRooms();
  });
  playerNameInput.addEventListener('input', () => {
    playerNameInput.setAttribute('aria-invalid', playerNameInput.value.trim() ? 'false' : 'true');
  });
  byId('btn-refresh-rooms').addEventListener('click', loadRooms);
  byId('btn-close-invite').addEventListener('click', clearInvite);
  byId('btn-hide-created-invite').addEventListener('click', () => {
    createdInviteCallout.hidden = true;
    syncManualInviteVisibility();
  });
  byId('btn-join-created-room').addEventListener('click', () => performRoomAction('join', createdInvite?.roomId));
  byId('btn-copy-invite').addEventListener('click', async () => {
    const input = byId('created-invite-url');
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(input.value);
      else {
        input.focus(); input.select();
        if (!document.execCommand('copy')) throw new Error('Salin otomatis tidak tersedia.');
      }
      showFeedback('Tautan undangan berhasil disalin.', 'success');
    } catch (error) {
      input.focus(); input.select();
      showFeedback(`Pilih dan salin tautan secara manual. ${error.message}`, 'error');
    }
  });
  byId('manual-invite-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = byId('manual-invite-input');
    const invite = readManualInvite(input.value);
    const errorNode = byId('manual-invite-error');
    if (!invite) {
      input.setAttribute('aria-invalid', 'true');
      errorNode.textContent = 'Tautan undangan tidak valid. Periksa kembali tautan yang ditempel.';
      errorNode.hidden = false;
      announce(errorNode.textContent);
      return;
    }
    input.setAttribute('aria-invalid', 'false');
    errorNode.hidden = true;
    input.value = '';
    await loadInvite(invite);
  });

  window.addEventListener('hashchange', () => {
    const invite = parseInviteHash(window.location.hash);
    if (!invite) return;
    stripInviteHash();
    storeInvite(invite);
    loadInvite(invite);
  });

  async function start() {
    const inviteFromHash = parseInviteHash(location.hash);
    if (inviteFromHash) {
      storeInvite(inviteFromHash);
      stripInviteHash();
    }
    await Promise.all([restoreSession(), loadConfigAndPresets()]);
    const savedInvite = safeJsonParse(sessionStorage.getItem(INVITE_STORAGE_KEY));
    const invite = inviteFromHash || (savedInvite && parseInviteHash(`#invite=${encodeURIComponent(savedInvite.roomId)}.${encodeURIComponent(savedInvite.inviteToken)}`));
    await Promise.all([loadRooms(), invite ? loadInvite(invite) : Promise.resolve()]);
  }
  start();
}

if (typeof document !== 'undefined' && document.readyState !== undefined) {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initLobby, { once: true });
  else initLobby();
}
