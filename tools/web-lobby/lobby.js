const SESSION_STORAGE_KEY = 'openttd.lobby.session';
const INVITE_STORAGE_KEY = 'openttd.lobby.invite';
const HANDOFF_STORAGE_KEY = 'openttd.lobby.handoff';
const isMobileViewport = () => Boolean((typeof window !== 'undefined' && ((window.matchMedia?.('(pointer: coarse)')?.matches) || (window.innerWidth > 0 && window.innerWidth <= 720))));
export function shouldShowMobileMapWarning(mapSize, mobileViewport) {
  return Boolean(mobileViewport) && Number(mapSize) >= 1024;
}
const isEmbedded = typeof window !== 'undefined' && typeof location !== 'undefined' && new URLSearchParams(location.search).get('embed') === '1' && window.parent && window.parent !== window;
if (isEmbedded && typeof document !== 'undefined') {
  document.documentElement.classList.add('embed-mode');
  document.addEventListener('DOMContentLoaded', () => document.body.classList.add('embed-mode'), { once: true });
}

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
  return `${String(origin).replace(/\/$/, '')}/lobby#invite=${encodeURIComponent(roomId)}.${encodeURIComponent(inviteToken)}`;
}

export function buildClientLaunchUrl(buildId, roomId) {
  return `/builds/${encodeURIComponent(buildId)}/openttd.html#room=${encodeURIComponent(roomId)}`;
}

export function formatBytesEn(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  if (value < 1024) return `${Math.round(value)} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let size = value;
  let unitIndex = -1;
  do {
    size /= 1024;
    unitIndex += 1;
  } while (size >= 1024 && unitIndex < units.length - 1);
  return `${size.toFixed(1)} ${units[unitIndex]}`;
}

export function getStatusPresentation(status) {
  const presentations = {
    creating: { label: 'Creating…', tone: 'starting' },
    starting: { label: 'Starting…', tone: 'starting' },
    ready: { label: 'Online', tone: 'ready' },
    saving: { label: 'Saving…', tone: 'starting' },
    sleeping: { label: 'Sleeping', tone: 'sleeping' },
    error: { label: 'Offline', tone: 'error' },
    stopped: { label: 'Stopped', tone: 'error' },
  };
  return presentations[status] || { label: 'Unknown', tone: 'error' };
}

export function getRoleLabel(role) {
  const labels = { room_owner: 'Server owner', owner: 'Server owner', server_admin: 'Server admin', player: 'Player', spectator: 'Spectator' };
  return labels[role] || 'Guest';
}

export function getLandscapeLabel(landscape) {
  const labels = { temperate: 'Temperate', arctic: 'Sub-Arctic', tropic: 'Sub-Tropical', toyland: 'Toyland' };
  return labels[landscape] || (landscape ? String(landscape) : 'Unknown');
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
  throw new Error('A cryptographic random source is unavailable.');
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
  const authDialog = byId('lobby-auth-dialog');
  const authForm = byId('lobby-auth-form');
  const createDialog = byId('create-room-dialog');
  const createForm = byId('create-room-form');
  const submitCreateButton = byId('btn-submit-create-room');
  const formError = byId('create-room-error');
  const roomsBody = byId('rooms-tbody');
  const roomsEmpty = byId('rooms-empty');
  const roomsCount = byId('rooms-count');
  const manualInviteBar = byId('manual-invite-bar');
  const manualInviteToggle = byId('btn-toggle-manual-invite');
  const createdInviteCallout = byId('created-invite-callout');
  const presetSelect = byId('room-preset-select');
  const mapSizeSelect = byId('room-map-size-select');
  const mobileMapWarning = byId('mobile-map-warning');
  const presetPreview = byId('preset-preview-box');
  if (isEmbedded) {
    document.body.classList.add('embed-mode');
    const emptyMessage = roomsEmpty.querySelector('p');
    if (emptyMessage) emptyMessage.textContent = 'No multiplayer servers found. Click Start server below to host a game, or Back to title screen.';
    roomsEmpty.querySelector('[data-open-create]')?.classList.remove('ottd-btn-green');
    const soloButton = byId('btn-solo-offline');
    soloButton.textContent = 'Back to title screen';
    soloButton.addEventListener('click', (event) => {
      event.preventDefault();
      window.parent.postMessage({ type: 'openttd:close-lobby' }, location.origin);
    });
  }
  let submittingCreate = false;

  let currentUser = null;
  let sessionToken = null;
  let authConfig = { require_account: false, turnstile_enabled: false, turnstile_site_key: null };
  let authMode = 'login';
  let turnstileToken = null;
  let turnstileWidgetId = null;
  let turnstileScriptPromise = null;
  let config = { default_build_id: 'phase-e-clean', build_launch_path: '/builds/phase-e-clean/openttd.html', ws_path_prefix: '' };
  let presets = [];
  let allRooms = [];
  let selectedRoomId = null;
  let invitedRoom = null;
  let activeInvite = null;
  let createdInvite = null;
  let pendingIdempotencyKey = null;
  let sortKey = 'name';
  let sortDir = 'asc';
  let filterQuery = '';
  let activeScope = 'all';
  let pollTimer = null;
  let roomsLoading = false;
  let roomsRefreshQueued = false;
  let queuedSelectRoomId = null;
  let invitePointerStartedOutside = false;
  let dirtyControls = new WeakSet();

  const updateMobileMapWarning = () => { mobileMapWarning.hidden = !shouldShowMobileMapWarning(mapSizeSelect.value, isMobileViewport()); };
  mapSizeSelect.addEventListener('change', updateMobileMapWarning);
  updateMobileMapWarning();

  const announce = (message) => { announcer.textContent = message || ''; };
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
    const response = await fetch(path, { ...options, credentials: 'same-origin', headers });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = typeof data.error === 'string' ? data.error : (data.error?.message || data.message || `Request failed (${response.status}).`);
      const error = new Error(message);
      error.status = response.status;
      error.details = data.error?.details || data.details;
      if (response.status === 401 && authConfig.require_account === true && !/^\/api\/auth\/(?:login|register)(?:\?|$)/.test(path)) {
        clearSession();
        openAuthGate();
        const authError = byId('lobby-auth-error');
        authError.textContent = 'Your session expired. Please sign in again.';
        authError.hidden = false;
      }
      throw error;
    }
    return data;
  }

  function updateSessionUi() {
    const playerBarLabel = byId('player-bar-label');
    if (currentUser) {
      sessionChip.textContent = `Signed in: ${currentUser.display_name}`;
      sessionChip.hidden = false;
      sessionChip.classList.add('is-active');
      playerNameInput.value = currentUser.display_name;
      sessionForm.hidden = true;
      editNameButton.hidden = Boolean(authConfig.require_account);
      if (authConfig.require_account) playerBarLabel.textContent = 'Account:';
      byId('btn-sign-out').hidden = false;
      byId('btn-open-auth-gate').hidden = true;
      sessionSaveButton.textContent = 'Save';
    } else {
      sessionChip.hidden = true;
      sessionChip.classList.remove('is-active');
      sessionForm.hidden = Boolean(authConfig.require_account);
      playerBarLabel.textContent = authConfig.require_account ? 'Account:' : 'Player name:';
      editNameButton.hidden = true;
      byId('btn-sign-out').hidden = true;
      byId('btn-open-auth-gate').hidden = Boolean(authConfig.require_account);
      sessionSaveButton.textContent = 'Save';
    }
  }
  function saveSession(user, token) {
    currentUser = user;
    sessionToken = authConfig.require_account ? null : token;
    if (user && user.account_type === 'registered' || authConfig.require_account) {
      const existing = safeJsonParse(localStorage.getItem('openttd.auth.profile'));
      if (!(existing && existing.user_id === user.user_id && existing.username === user.username && existing.display_name === user.display_name && existing.account_type === (user.account_type || 'registered'))) {
        localStorage.setItem('openttd.auth.profile', JSON.stringify({ user_id: user.user_id, username: user.username, display_name: user.display_name, account_type: user.account_type || 'registered', cached_at: Date.now() }));
      }
    } else sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ user, token }));
    updateSessionUi();
  }
  function clearSession() {
    currentUser = null;
    sessionToken = null;
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
    localStorage.removeItem('openttd.auth.profile');
    updateSessionUi();
  }
  async function restoreSession() {
    const saved = safeJsonParse(sessionStorage.getItem(SESSION_STORAGE_KEY));
    sessionToken = saved && typeof saved.token === 'string' ? saved.token : null;
    try {
      const result = await api('/api/auth/me');
      saveSession(result.user, sessionToken);
      if (authDialog.open) authDialog.close();
      return true;
    } catch (error) {
      if (error.status === 401) {
        clearSession();
        if (authConfig.require_account) openAuthGate();
      } else {
        updateSessionUi();
        showFeedback(`Could not check session: ${error.message}`, 'error');
      }
      return false;
    }
  }
  async function createSession(displayName) {
    const name = displayName.trim();
    if (name.length < 2 || name.length > 32) {
      playerNameInput.focus();
      playerNameInput.setAttribute('aria-invalid', 'true');
      showFeedback('Enter a player name between 2 and 32 characters.', 'error');
      return false;
    }
    try {
      const result = await api('/api/auth/session', { method: 'POST', auth: false, body: JSON.stringify({ display_name: name }) });
      saveSession(result.user, result.token);
      showFeedback(`Player session ready for ${result.user.display_name}.`, 'success');
      return true;
    } catch (error) {
      showFeedback(`Could not create player session: ${error.message}`, 'error');
      return false;
    }
  }
  async function ensureSession() {
    if (currentUser) return true;
    if (authConfig.require_account) { openAuthGate(); return false; }
    return createSession(playerNameInput.value);
  }

  function renderTurnstile() {
    const wrap = byId('lobby-turnstile-wrap');
    if (!authConfig.turnstile_enabled) { wrap.hidden = true; return; }
    wrap.hidden = false;
    if (!authConfig.turnstile_site_key) return;
    const render = () => {
      if (!window.turnstile || !authDialog.open) return;
      if (turnstileWidgetId !== null) window.turnstile.remove(turnstileWidgetId);
      turnstileToken = null;
      turnstileWidgetId = window.turnstile.render('#lobby-turnstile-widget', {
        sitekey: authConfig.turnstile_site_key,
        action: authMode === 'register' ? 'register' : 'login',
        theme: 'dark',
        callback: (token) => { turnstileToken = token; },
        'expired-callback': () => { turnstileToken = null; },
        'error-callback': () => { turnstileToken = null; },
      });
    };
    if (window.turnstile) { render(); return; }
    if (!turnstileScriptPromise) turnstileScriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true;
      script.onload = resolve;
      script.onerror = () => {
        turnstileScriptPromise = null;
        byId('lobby-auth-error').textContent = 'Could not load Cloudflare security verification. Check your connection and try again.';
        byId('lobby-auth-error').hidden = false;
        reject(new Error('Turnstile script failed to load.'));
      };
      document.head.append(script);
    });
    turnstileScriptPromise.then(render).catch(() => {});
  }
  function setAuthMode(mode) {
    authMode = mode;
    const registering = mode === 'register';
    byId('btn-lobby-tab-login').classList.toggle('is-selected', !registering);
    byId('btn-lobby-tab-register').classList.toggle('is-selected', registering);
    byId('btn-lobby-tab-login').setAttribute('aria-selected', String(!registering));
    byId('btn-lobby-tab-register').setAttribute('aria-selected', String(registering));
    byId('lobby-auth-title').textContent = registering ? 'Create Account' : 'Account Sign In';
    byId('btn-lobby-auth-submit').textContent = registering ? 'Register' : 'Sign In';
    byId('lobby-auth-confirm-group').hidden = !registering;
    byId('lobby-auth-password-confirm').required = registering;
    byId('lobby-auth-password').autocomplete = registering ? 'new-password' : 'current-password';
    byId('lobby-auth-username-hint').hidden = !registering;
    byId('lobby-auth-error').hidden = true;
    renderTurnstile();
  }
  function openAuthGate() {
    if (!authDialog.open) authDialog.showModal();
    setAuthMode('login');
  }
  authDialog.addEventListener('cancel', (event) => { if (authConfig.require_account && !currentUser) event.preventDefault(); });
  authDialog.addEventListener('close', () => {
    if (authConfig.require_account && !currentUser) authDialog.showModal();
  });
  byId('btn-open-auth-gate').addEventListener('click', openAuthGate);
  byId('btn-lobby-tab-login').addEventListener('click', () => setAuthMode('login'));
  byId('btn-lobby-tab-register').addEventListener('click', () => setAuthMode('register'));
  byId('btn-lobby-toggle-password').addEventListener('click', (event) => {
    const input = byId('lobby-auth-password');
    input.type = input.type === 'password' ? 'text' : 'password';
    event.currentTarget.textContent = input.type === 'password' ? 'Show' : 'Hide';
    event.currentTarget.setAttribute('aria-pressed', String(input.type === 'text'));
  });
  authForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const errorNode = byId('lobby-auth-error');
    const username = byId('lobby-auth-username').value.trim();
    const password = byId('lobby-auth-password').value;
    const passwordConfirm = byId('lobby-auth-password-confirm').value;
    errorNode.hidden = true;
    if (authMode === 'register' && password !== passwordConfirm) { errorNode.textContent = 'Passwords do not match.'; errorNode.hidden = false; return; }
    const body = authMode === 'register'
      ? { username, password, password_confirm: passwordConfirm, display_name: username }
      : { username, password };
    if (authConfig.turnstile_enabled) body.turnstile_token = turnstileToken;
    try {
      const result = await api(`/api/auth/${authMode === 'register' ? 'register' : 'login'}`, { method: 'POST', auth: false, body: JSON.stringify(body) });
      saveSession(result.user, result.token);
      authDialog.close();
      if (isEmbedded) window.parent.postMessage({ type: 'openttd:auth-changed', signedIn: true, user: currentUser }, location.origin);
      await loadConfigAndPresets();
      await loadRooms();
      const pending = safeJsonParse(sessionStorage.getItem(INVITE_STORAGE_KEY));
      if (pending) await loadInvite(pending);
    } catch (error) {
      errorNode.textContent = error.message;
      errorNode.hidden = false;
    } finally {
      turnstileToken = null;
      if (turnstileWidgetId !== null && window.turnstile) window.turnstile.reset(turnstileWidgetId);
    }
  });
  byId('btn-sign-out').addEventListener('click', async () => {
    try { await api('/api/auth/logout', { method: 'POST', auth: false, headers: authHeaders(), credentials: 'same-origin' }); }
    catch (error) {
      if (error.status !== 401) { showFeedback(`Could not sign out: ${error.message}`, 'error'); return; }
    }
    clearSession();
    if (isEmbedded) window.parent.postMessage({ type: 'openttd:auth-changed', signedIn: false }, location.origin);
    if (authConfig.require_account) openAuthGate();
    await loadRooms();
  });
  window.addEventListener('storage', async (event) => {
    if (event.key !== 'openttd.auth.profile') return;
    if (!event.newValue) {
      currentUser = null;
      sessionToken = null;
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
      updateSessionUi();
      if (authConfig.require_account) openAuthGate();
      return;
    }
    const nextUser = safeJsonParse(event.newValue);
    if (currentUser && nextUser && nextUser.user_id === currentUser.user_id) return;
    const restored = await restoreSession();
    if (restored && currentUser) {
      if (authDialog.open) authDialog.close();
      await loadRooms();
    }
  });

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
      byId(errorId).hidden = !visible;
    }
  }
  function validateControl(control, interacted = true) {
    const invalid = interacted && !control.validity.valid;
    setErrorState(control, invalid);
    return !invalid;
  }
  const validatedControls = [...createForm.querySelectorAll('input:not([type="radio"]), select')];
  function resetControlValidation() {
    dirtyControls = new WeakSet();
    for (const control of validatedControls) setErrorState(control, false);
  }
  for (const control of validatedControls) {
    control.addEventListener('blur', () => { if (dirtyControls.has(control)) validateControl(control); });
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
    queueMicrotask(() => { resetControlValidation(); formError.hidden = true; pendingIdempotencyKey = null; });
  });

  function syncCreateSubmitState() {
    const selectedPreset = presets.find((preset) => preset.id === presetSelect.value);
    submitCreateButton.disabled = submittingCreate || selectedPreset?.available === false;
  }
  function renderPresetPreview(preset) {
    syncCreateSubmitState();
    presetPreview.replaceChildren();
    if (!preset) {
      presetPreview.append(element('p', '', 'Select a preset to view downloads and license references.'));
      return;
    }
    if (preset.available === false) presetPreview.append(element('p', 'preset-unavailable', 'Unavailable on this server. This preset is shown for reference only.'));
    const newgrfs = Array.isArray(preset.newgrfs) ? preset.newgrfs : [];
    const summary = element('p');
    summary.append(element('strong', '', `${newgrfs.length} NewGRF`), document.createTextNode(` · ${formatBytesEn(preset.total_download_bytes)} total download`));
    presetPreview.append(summary);
    const list = element('ul');
    if (!newgrfs.length) list.append(element('li', '', 'No additional NewGRF packages.'));
    else {
      for (const item of newgrfs) {
        if (typeof item === 'string') { list.append(element('li', '', item)); continue; }
        if (!item || typeof item !== 'object') continue;
        const license = item.license_ref || item.license || item.license_id;
        const label = item.name && license ? `${item.name} — ${license}` : (item.name || license || 'NewGRF license reference unavailable');
        list.append(element('li', '', label));
      }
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
        const option = new Option(`${width}x${height}`, String(width));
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
        if (!value) continue;
        const label = ['temperate', 'arctic', 'tropic', 'toyland'].includes(value)
          ? getLandscapeLabel(value)
          : (typeof landscape === 'string' ? landscape : landscape.label || landscape.name || value);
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
      byId('btn-solo-offline').href = config.build_launch_path || `/builds/${encodeURIComponent(config.default_build_id)}/openttd.html`;
      byId('third-party-notices-link').href = `/builds/${encodeURIComponent(config.default_build_id)}/THIRD_PARTY_NOTICES.txt`;
    }
    if (presetResult.status === 'fulfilled') {
      presets = presetResult.value.presets || [];
      normalizePresetLimits(presetResult.value);
      presetSelect.replaceChildren();
      if (!presets.length) presetSelect.append(new Option('No presets available', ''));
      for (const preset of presets) {
        const suffix = preset.available === false ? ' (Unavailable on server)' : '';
        presetSelect.append(new Option(`${preset.name}${suffix}`, preset.id));
      }
      renderPresetPreview(presets.find((preset) => preset.id === presetSelect.value));
      syncCreateSubmitState();
    } else {
      presetSelect.replaceChildren(new Option('Could not load presets', ''));
      renderPresetPreview(null);
      syncCreateSubmitState();
      showFeedback(`Could not load presets: ${presetResult.reason.message}`, 'error');
    }
  }
  presetSelect.addEventListener('change', () => {
    renderPresetPreview(presets.find((preset) => preset.id === presetSelect.value));
    pendingIdempotencyKey = null;
  });

  function roomMapLabel(room) { return `${room.map_width}x${room.map_height}`; }
  function ownsRoom(room) {
    return Boolean(currentUser && (room.owner_id === currentUser.user_id || ['room_owner', 'owner', 'server_admin'].includes(room.viewer_role)));
  }
  function roomById(roomId) {
    if (invitedRoom?.room_id === roomId) return invitedRoom;
    if (createdInvite?.room?.room_id === roomId && !allRooms.some((room) => room.room_id === roomId)) return createdInvite.room;
    return allRooms.find((room) => room.room_id === roomId) || null;
  }
  function visibleRooms() {
    let rooms = [...allRooms];
    if (invitedRoom && !rooms.some((room) => room.room_id === invitedRoom.room_id)) rooms.unshift(invitedRoom);
    if (activeScope === 'public') rooms = rooms.filter((room) => room.visibility === 'public');
    if (activeScope === 'mine') rooms = rooms.filter(ownsRoom);
    const query = filterQuery.trim().toLocaleLowerCase();
    if (query) rooms = rooms.filter((room) => {
      const preset = presets.find((item) => item.id === room.preset_id);
      return `${room.name} ${preset?.name || room.preset_id}`.toLocaleLowerCase().includes(query);
    });
    const direction = sortDir === 'asc' ? 1 : -1;
    rooms.sort((left, right) => {
      const leftIsInvite = invitedRoom?.room_id === left.room_id;
      const rightIsInvite = invitedRoom?.room_id === right.room_id;
      if (leftIsInvite !== rightIsInvite) return leftIsInvite ? -1 : 1;
      let comparison = 0;
      if (sortKey === 'name') comparison = String(left.name).localeCompare(String(right.name));
      else if (sortKey === 'clients') comparison = Number(left.clients_on || 0) - Number(right.clients_on || 0);
      else if (sortKey === 'map') comparison = Number(left.map_width) * Number(left.map_height) - Number(right.map_width) * Number(right.map_height);
      else if (sortKey === 'landscape') comparison = getLandscapeLabel(left.landscape).localeCompare(getLandscapeLabel(right.landscape));
      else if (sortKey === 'status') comparison = getStatusPresentation(left.status).label.localeCompare(getStatusPresentation(right.status).label);
      return comparison * direction;
    });
    return rooms;
  }
  function setSortHeaderState() {
    for (const button of document.querySelectorAll('[data-sort]')) {
      const th = button.closest('th');
      th.setAttribute('aria-sort', button.dataset.sort === sortKey ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none');
    }
  }
  function makeStatusBadge(status) {
    const view = getStatusPresentation(status);
    const badge = element('span', 'status-badge', view.label);
    badge.dataset.tone = view.tone;
    return badge;
  }
  function renderRows() {
    const focusedRoomId = document.activeElement?.closest?.('#rooms-tbody tr[data-room-id]')?.dataset?.roomId || null;
    const rooms = visibleRooms();
    if (selectedRoomId && !rooms.some((room) => room.room_id === selectedRoomId)) selectedRoomId = rooms[0]?.room_id || null;
    const rows = rooms.map((room) => {
      const row = element('tr', 'server-row');
      row.tabIndex = 0;
      row.dataset.roomId = room.room_id;
      row.setAttribute('aria-selected', String(room.room_id === selectedRoomId));
      const name = element('td', 'server-name', room.name);
      if (invitedRoom?.room_id === room.room_id) name.append(element('span', 'invite-mark', ' (Invite)'));
      const clients = element('td', 'numeric-cell', `${Number(room.clients_on || 0)} / ${room.max_players}`);
      const map = element('td', 'numeric-cell', roomMapLabel(room));
      const landscape = element('td', '', getLandscapeLabel(room.landscape));
      const status = element('td', 'status-cell');
      status.append(makeStatusBadge(room.status));
      row.append(name, clients, map, landscape, status);
      return row;
    });
    roomsBody.replaceChildren(...rows);
    if (focusedRoomId) {
      const focusTarget = roomsBody.querySelector(`[data-room-id="${CSS.escape(focusedRoomId)}"]`)
        || roomsBody.querySelector(`[data-room-id="${CSS.escape(selectedRoomId || '')}"]`);
      focusTarget?.focus({ preventScroll: true });
    }
    roomsCount.textContent = `${rooms.length} ${rooms.length === 1 ? 'server' : 'servers'}`;
    roomsEmpty.hidden = rooms.length !== 0;
    setSortHeaderState();
    renderDetail();
  }
  function selectedRoom() { return selectedRoomId ? roomById(selectedRoomId) : null; }
  function selectedInviteToken(room) {
    if (!room) return null;
    if (activeInvite?.roomId === room.room_id) return activeInvite.inviteToken;
    if (createdInvite?.roomId === room.room_id) return createdInvite.inviteToken;
    return null;
  }
  function inviteHeadersForRoom(room) {
    const token = selectedInviteToken(room);
    return token ? { 'X-Room-Invite': token } : {};
  }
  function renderDetail() {
    const room = selectedRoom();
    const empty = byId('detail-empty');
    const content = byId('detail-content');
    const badge = byId('detail-status-badge');
    const joinButton = byId('btn-join-selected');
    const refreshButton = byId('btn-refresh-selected');
    const adminPanel = byId('detail-admin-panel');
    const downloadButton = byId('btn-download-room-save');
    if (!room) {
      empty.hidden = false;
      content.hidden = true;
      badge.hidden = true;
      joinButton.disabled = true;
      joinButton.textContent = 'Join game';
      refreshButton.disabled = true;
      adminPanel.hidden = true;
      downloadButton.disabled = true;
      byId('btn-dismiss-invite').hidden = true;
      return;
    }
    empty.hidden = true;
    content.hidden = false;
    badge.hidden = false;
    const presentation = getStatusPresentation(room.status);
    badge.textContent = presentation.label;
    badge.dataset.tone = presentation.tone;
    byId('detail-room-name').textContent = room.name;
    const isInvite = invitedRoom?.room_id === room.room_id;
    byId('detail-invite-badge').hidden = !isInvite;
    byId('btn-dismiss-invite').hidden = !isInvite;
    byId('detail-visibility').textContent = room.visibility === 'private' ? 'Invite-only' : 'Public';
    byId('detail-clients').textContent = `${Number(room.clients_on || 0)} / ${room.max_players}`;
    byId('detail-map').textContent = roomMapLabel(room);
    byId('detail-landscape').textContent = getLandscapeLabel(room.landscape);
    byId('detail-year').textContent = String(room.starting_year);
    byId('detail-preset').textContent = presets.find((preset) => preset.id === room.preset_id)?.name || room.preset_id;
    byId('detail-role').textContent = getRoleLabel(room.viewer_role);
    byId('detail-version').textContent = room.build_id || config.default_build_id || 'Unknown';
    const detailError = byId('detail-error');
    detailError.textContent = room.last_error || '';
    detailError.hidden = !room.last_error;
    joinButton.textContent = room.status === 'sleeping' ? 'Wake server' : 'Join game';
    joinButton.disabled = !['ready', 'sleeping'].includes(room.status);
    refreshButton.disabled = false;
    downloadButton.disabled = !currentUser || room.status === 'stopped';
    const canManage = ownsRoom(room);
    adminPanel.hidden = !canManage;
    byId('btn-sleep-selected').hidden = room.status === 'sleeping';
    byId('btn-rotate-selected').hidden = !(canManage && room.visibility === 'private');
    byId('btn-revoke-selected').hidden = !(canManage && room.visibility === 'private' && room.has_active_invite);
    for (const row of roomsBody.querySelectorAll('[data-room-id]')) row.setAttribute('aria-selected', String(row.dataset.roomId === room.room_id));
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    const hasWork = [...allRooms, ...(invitedRoom ? [invitedRoom] : [])].some((room) => ['creating', 'starting', 'saving'].includes(room.status));
    if (hasWork) pollTimer = setTimeout(() => { void loadRooms(); }, 1500);
  }
  async function loadRooms({ selectRoomId = null } = {}) {
    if (roomsLoading) {
      roomsRefreshQueued = true;
      if (selectRoomId) queuedSelectRoomId = selectRoomId;
      return;
    }
    roomsLoading = true;
    try {
      const result = await api('/api/rooms', { auth: false, headers: authHeaders() });
      allRooms = Array.isArray(result.rooms) ? result.rooms : [];
      if (invitedRoom && activeInvite?.roomId === invitedRoom.room_id) {
        const invite = activeInvite;
        try {
          const inviteResult = await api(`/api/rooms/${encodeURIComponent(invite.roomId)}`, {
            auth: false,
            headers: { ...authHeaders(), 'X-Room-Invite': invite.inviteToken },
          });
          if (activeInvite === invite) invitedRoom = inviteResult.room;
        } catch (error) {
          if (activeInvite === invite && [403, 404, 410].includes(error.status)) {
            clearInvite();
            showFeedback('This invite link is invalid or has been revoked.', 'error');
          }
          /* Keep the last invite view available during a transient refresh failure. */
        }
      }
      if (selectRoomId) selectedRoomId = selectRoomId;
      const visible = visibleRooms();
      if (!selectedRoomId && visible.length) selectedRoomId = visible[0].room_id;
      if (selectedRoomId && !roomById(selectedRoomId) && visible.length) selectedRoomId = visible[0].room_id;
      renderRows();
      if (feedback.dataset.tone !== 'error') clearFeedback();
    } catch (error) {
      showFeedback(`Could not load the server list: ${error.message}`, 'error');
      roomsBody.replaceChildren();
      roomsCount.textContent = '0 servers';
      roomsEmpty.hidden = false;
    } finally {
      roomsLoading = false;
      if (roomsRefreshQueued) {
        const nextSelect = queuedSelectRoomId;
        roomsRefreshQueued = false;
        queuedSelectRoomId = null;
        void loadRooms({ selectRoomId: nextSelect });
        return;
      }
      schedulePoll();
    }
  }

  for (const filterButton of document.querySelectorAll('[data-filter]')) {
    filterButton.addEventListener('click', () => {
      activeScope = filterButton.dataset.filter;
      for (const button of document.querySelectorAll('[data-filter]')) {
        const selected = button === filterButton;
        button.classList.toggle('is-selected', selected);
        button.setAttribute('aria-pressed', String(selected));
      }
      renderRows();
      schedulePoll();
    });
  }
  byId('server-filter-input').addEventListener('input', (event) => {
    filterQuery = event.currentTarget.value;
    renderRows();
    schedulePoll();
  });
  for (const sortButton of document.querySelectorAll('[data-sort]')) {
    sortButton.addEventListener('click', () => {
      if (sortKey === sortButton.dataset.sort) sortDir = sortDir === 'asc' ? 'desc' : 'asc';
      else { sortKey = sortButton.dataset.sort; sortDir = 'asc'; }
      renderRows();
    });
  }
  roomsBody.addEventListener('click', (event) => {
    const row = event.target.closest('tr[data-room-id]');
    if (!row) return;
    selectedRoomId = row.dataset.roomId;
    renderRows();
    roomsBody.querySelector(`[data-room-id="${CSS.escape(selectedRoomId)}"]`)?.focus({ preventScroll: true });
  });
  roomsBody.addEventListener('dblclick', (event) => {
    const row = event.target.closest('tr[data-room-id]');
    const room = row ? roomById(row.dataset.roomId) : null;
    if (room?.status === 'ready') void performRoomAction('join', room.room_id);
  });
  roomsBody.addEventListener('keydown', (event) => {
    const row = event.target.closest('tr[data-room-id]');
    if (!row) return;
    const rows = [...roomsBody.querySelectorAll('tr[data-room-id]')];
    const index = rows.indexOf(row);
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      selectedRoomId = row.dataset.roomId;
      renderRows();
      roomsBody.querySelector(`[data-room-id="${CSS.escape(selectedRoomId)}"]`)?.focus();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = rows[Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))];
      next?.focus();
      if (next) { selectedRoomId = next.dataset.roomId; renderRows(); roomsBody.querySelector(`[data-room-id="${CSS.escape(selectedRoomId)}"]`)?.focus(); }
    }
  });

  function storeInvite(invite) {
    activeInvite = invite;
    sessionStorage.setItem(INVITE_STORAGE_KEY, JSON.stringify(invite));
  }
  function clearInvite({ announceText = '' } = {}) {
    activeInvite = null;
    invitedRoom = null;
    sessionStorage.removeItem(INVITE_STORAGE_KEY);
    if (selectedRoomId && !allRooms.some((room) => room.room_id === selectedRoomId) && createdInvite?.roomId !== selectedRoomId) selectedRoomId = null;
    renderRows();
    schedulePoll();
    if (announceText) announce(announceText);
  }
  function stripInviteHash() { history.replaceState(null, '', location.pathname + location.search); }
  async function loadInvite(invite) {
    storeInvite(invite);
    const targetInvite = invite;
    invitedRoom = null;
    try {
      const result = await api(`/api/rooms/${encodeURIComponent(invite.roomId)}`, { auth: false, headers: { ...authHeaders(), 'X-Room-Invite': invite.inviteToken } });
      if (activeInvite !== targetInvite) return;
      invitedRoom = result.room;
      selectedRoomId = invitedRoom.room_id;
      renderRows();
      schedulePoll();
      announce(`Invite link for ${invitedRoom.name} opened.`);
    } catch (error) {
      if (activeInvite !== targetInvite) return;
      if ([403, 404, 410].includes(error.status)) {
        clearInvite();
        showFeedback('This invite link is invalid or has been revoked.', 'error');
        return;
      }
      showFeedback(`Could not open invite link: ${error.message}`, 'error');
      invitedRoom = null;
    }
  }
  function readManualInvite(value) {
    let candidate = value.trim();
    try {
      if (candidate.includes('#')) candidate = new URL(candidate, location.origin).hash;
    } catch { /* Validation below handles malformed input. */ }
    if (!candidate.startsWith('#invite=')) candidate = `#invite=${candidate}`;
    const invite = parseInviteHash(candidate);
    if (invite) stripInviteHash();
    return invite;
  }
  function setManualInviteOpen(open) {
    manualInviteBar.hidden = !open;
    manualInviteToggle.setAttribute('aria-expanded', String(open));
    if (open) byId('manual-invite-input').focus();
    else {
      byId('manual-invite-input').value = '';
      byId('manual-invite-input').setAttribute('aria-invalid', 'false');
      byId('manual-invite-error').hidden = true;
    }
  }
  function displayCreatedInvite(room, inviteToken) {
    createdInvite = { roomId: room.room_id, inviteToken, room };
    byId('created-invite-url').value = buildInviteShareUrl(location.origin, room.room_id, inviteToken);
    const hostname = location.hostname;
    const normalizedHost = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const isLoopback = normalizedHost === 'localhost' || normalizedHost === '127.0.0.1' || normalizedHost === '::1';
    byId('created-invite-heading').textContent = isLoopback ? 'Local invite link ready for testing' : 'Private invite link ready to share';
    byId('created-invite-note').textContent = isLoopback
      ? `This link uses ${hostname} and is available on this device.`
      : 'Share this link with the players you want to invite.';
    byId('btn-join-created-invite').dataset.roomId = room.room_id;
    createdInviteCallout.hidden = false;
    selectedRoomId = room.room_id;
    renderRows();
    showFeedback('Private server created. Share the invite link with invited players.', 'success');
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
    const url = buildClientLaunchUrl(room.build_id, room.room_id);
    if (isEmbedded) {
      try { window.parent.postMessage({ type: 'openttd:join-room', url }, location.origin); }
      catch { window.top.location.assign(url); }
    } else location.assign(url);
  }
  async function performRoomAction(action, roomId) {
    const room = roomById(roomId);
    if (action === 'join') {
      if (!room) {
        try {
          const token = activeInvite?.roomId === roomId ? activeInvite.inviteToken : null;
          const result = await api(`/api/rooms/${encodeURIComponent(roomId)}`, { auth: false, headers: token ? { 'X-Room-Invite': token } : {} });
          await launchRoom(result.room, token);
        } catch (error) { showFeedback(`Could not open server: ${error.message}`, 'error'); }
        return;
      }
      await launchRoom(room, selectedInviteToken(room));
      return;
    }
    if (action === 'wake') {
      if (!await ensureSession()) return;
      try {
        const token = selectedInviteToken(room);
        const headers = token ? { 'X-Room-Invite': token } : {};
        await api(`/api/rooms/${encodeURIComponent(roomId)}/wake`, { method: 'POST', headers });
        showFeedback('Server is waking. The list will update as it starts.', 'success');
        await loadRooms();
        if (activeInvite?.roomId === roomId) await loadInvite(activeInvite);
      } catch (error) { showFeedback(`Could not wake server: ${error.message}`, 'error'); }
      return;
    }
    if (!await ensureSession()) return;
    try {
      if (action === 'sleep') {
        await api(`/api/rooms/${encodeURIComponent(roomId)}/sleep`, { method: 'POST' });
        showFeedback('Server is suspending.', 'success');
      } else if (action === 'rotate') {
        const result = await api(`/api/rooms/${encodeURIComponent(roomId)}/invite/rotate`, { method: 'POST' });
        displayCreatedInvite(result.room, result.invite_token);
      } else if (action === 'revoke') {
        await api(`/api/rooms/${encodeURIComponent(roomId)}/invite/revoke`, { method: 'POST' });
        if (activeInvite?.roomId === roomId) clearInvite();
        if (createdInvite?.roomId === roomId) { createdInvite = null; createdInviteCallout.hidden = true; }
        showFeedback('Invite access has been revoked.', 'success');
      }
      await loadRooms();
    } catch (error) { showFeedback(`Server action failed: ${error.message}`, 'error'); }
  }
  document.addEventListener('click', async (event) => {
    if (event.target.closest('[data-open-create]')) { byId('btn-open-create-room').click(); return; }
    const actionButton = event.target.closest('[data-action]');
    if (actionButton?.dataset.roomId) await performRoomAction(actionButton.dataset.action, actionButton.dataset.roomId);
  });
  byId('btn-join-selected').addEventListener('click', () => {
    const room = selectedRoom();
    if (room) void performRoomAction(room.status === 'sleeping' ? 'wake' : 'join', room.room_id);
  });
  byId('btn-refresh-selected').addEventListener('click', async () => {
    const room = selectedRoom();
    if (!room) return;
    try {
      const token = selectedInviteToken(room);
      const result = await api(`/api/rooms/${encodeURIComponent(room.room_id)}`, { auth: false, headers: token ? { ...authHeaders(), 'X-Room-Invite': token } : authHeaders() });
      const index = allRooms.findIndex((item) => item.room_id === room.room_id);
      if (index >= 0) allRooms[index] = result.room;
      if (invitedRoom?.room_id === room.room_id) invitedRoom = result.room;
      renderRows();
    } catch (error) { showFeedback(`Could not refresh server: ${error.message}`, 'error'); }
  });
  byId('btn-download-room-save').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const room = selectedRoom();
    if (!room || !currentUser || room.status === 'stopped') return;
    button.disabled = true;
    button.textContent = 'Downloading…';
    try {
      const token = selectedInviteToken(room);
      const response = await fetch(`/api/rooms/${encodeURIComponent(room.room_id)}/save`, {
        method: 'GET', credentials: 'same-origin', cache: 'no-store',
        headers: { ...authHeaders(), ...inviteHeadersForRoom(room) },
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        const code = data.error?.code || data.code;
        const message = response.status === 404 && code === 'SNAPSHOT_NOT_FOUND'
          ? 'No verified save is available for this server yet.'
          : (data.error?.message || data.message || `Could not download server save (${response.status}).`);
        byId('detail-error').textContent = message;
        byId('detail-error').hidden = false;
        showFeedback(message, 'error');
        return;
      }
      const blob = await response.blob();
      const disposition = response.headers.get('Content-Disposition') || '';
      const filenameMatch = /filename\*?=(?:UTF-8''|"?)([^";]+)/i.exec(disposition);
      const safeRoomName = String(room.name || 'server').replace(/[^a-z0-9_-]+/gi, '_').replace(/^_+|_+$/g, '') || 'server';
      const filename = filenameMatch ? decodeURIComponent(filenameMatch[1].replace(/"$/g, '')) : `${safeRoomName}.sav`;
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showFeedback('Downloaded server save (.sav).', 'success');
    } catch (error) {
      showFeedback(`Could not download server save: ${error.message}`, 'error');
    } finally {
      button.textContent = 'Download save (.sav)';
      renderDetail();
    }
  });
  byId('btn-sleep-selected').addEventListener('click', () => { if (selectedRoom()) void performRoomAction('sleep', selectedRoom().room_id); });
  byId('btn-rotate-selected').addEventListener('click', () => { if (selectedRoom()) void performRoomAction('rotate', selectedRoom().room_id); });
  byId('btn-revoke-selected').addEventListener('click', () => { if (selectedRoom()) void performRoomAction('revoke', selectedRoom().room_id); });
  byId('btn-dismiss-invite').addEventListener('click', () => clearInvite({ announceText: 'Invite link dismissed.' }));

  async function openCreateRoomDialog() {
    if (!await ensureSession()) return;
    const selectedPreset = presets.find((preset) => preset.id === presetSelect.value);
    if (!presetSelect.value || selectedPreset?.available === false) {
      const firstAvailable = presets.find((preset) => preset.available !== false);
      if (firstAvailable) presetSelect.value = firstAvailable.id;
      renderPresetPreview(firstAvailable);
    }
    syncCreateSubmitState();
    pendingIdempotencyKey = null;
    formError.hidden = true;
    resetControlValidation();
    updateMobileMapWarning();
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
      formError.textContent = 'Check the marked fields before starting the game.';
      formError.hidden = false;
      announce(formError.textContent);
      return;
    }
    const selectedPreset = presets.find((preset) => preset.id === presetSelect.value);
    if (selectedPreset?.available === false) {
      formError.textContent = 'This preset is unavailable on the server and cannot be used to start a game.';
      formError.hidden = false;
      announce(formError.textContent);
      return;
    }
    if (!pendingIdempotencyKey) pendingIdempotencyKey = createIdempotencyKey();
    submittingCreate = true;
    syncCreateSubmitState();
    submitCreateButton.textContent = 'Starting…';
    const mapSizeSelect = byId('room-map-size-select');
    const mapOption = mapSizeSelect.selectedOptions[0];
    const width = Number(mapSizeSelect.value);
    const body = {
      name: byId('room-name-input').value.trim(),
      visibility: createForm.elements.visibility.value,
      preset_id: presetSelect.value,
      map_width: width,
      map_height: Number(mapOption?.dataset.height || width),
      landscape: byId('room-landscape-select').value,
      starting_year: Number(byId('room-year-input').value),
      max_players: Number(byId('room-max-players-input').value),
    };
    try {
      const result = await api('/api/rooms', { method: 'POST', headers: { 'Idempotency-Key': pendingIdempotencyKey }, body: JSON.stringify(body) });
      pendingIdempotencyKey = null;
      selectedRoomId = result.room.room_id;
      createDialog.close('created');
      if (result.invite_token) displayCreatedInvite(result.room, result.invite_token);
      else showFeedback(`Server “${result.room.name}” created.`, 'success');
      await loadRooms({ selectRoomId: result.room.room_id });
    } catch (error) {
      formError.textContent = `Could not start server: ${error.message}`;
      formError.hidden = false;
      announce(formError.textContent);
    } finally {
      submittingCreate = false;
      syncCreateSubmitState();
      submitCreateButton.textContent = 'Start game';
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
    if (await createSession(playerNameInput.value)) await loadRooms();
  });
  playerNameInput.addEventListener('input', () => {
    playerNameInput.setAttribute('aria-invalid', playerNameInput.value.trim().length >= 2 ? 'false' : 'true');
  });

  byId('btn-refresh-rooms').addEventListener('click', () => { void loadRooms(); });
  byId('btn-hide-created-invite').addEventListener('click', () => { createdInviteCallout.hidden = true; });
  byId('btn-join-created-invite').addEventListener('click', () => {
    if (createdInvite) void performRoomAction('join', createdInvite.roomId);
  });
  byId('btn-copy-invite').addEventListener('click', async () => {
    const input = byId('created-invite-url');
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(input.value);
      else { input.focus(); input.select(); if (!document.execCommand('copy')) throw new Error('Automatic copy is unavailable.'); }
      showFeedback('Invite link copied.', 'success');
    } catch (error) {
      input.focus(); input.select();
      showFeedback(`Select and copy the invite link manually. ${error.message}`, 'error');
    }
  });
  manualInviteToggle.addEventListener('click', () => setManualInviteOpen(manualInviteBar.hidden));
  byId('btn-close-manual-invite').addEventListener('click', () => setManualInviteOpen(false));
  byId('manual-invite-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = byId('manual-invite-input');
    const invite = readManualInvite(input.value);
    const errorNode = byId('manual-invite-error');
    if (!invite) {
      input.setAttribute('aria-invalid', 'true');
      errorNode.textContent = 'Invite link is invalid. Check the link and try again.';
      errorNode.hidden = false;
      announce(errorNode.textContent);
      return;
    }
    input.setAttribute('aria-invalid', 'false');
    errorNode.hidden = true;
    input.value = '';
    setManualInviteOpen(false);
    await loadInvite(invite);
  });
  byId('manual-invite-input').addEventListener('input', (event) => {
    if (event.currentTarget.value.includes('#invite=')) setManualInviteOpen(true);
  });
  document.addEventListener('paste', (event) => {
    if (event.target?.closest?.('input, textarea, select, [contenteditable="true"]') || event.target === byId('manual-invite-input')) return;
    const text = event.clipboardData?.getData('text') || '';
    if (!text.includes('#invite=')) return;
    event.preventDefault();
    setManualInviteOpen(true);
    byId('manual-invite-input').value = text;
  });
  window.addEventListener('hashchange', () => {
    const invite = parseInviteHash(window.location.hash);
    if (!invite) return;
    stripInviteHash();
    void loadInvite(invite);
  });

  async function start() {
    const inviteFromHash = parseInviteHash(location.hash);
    if (inviteFromHash) {
      storeInvite(inviteFromHash);
      stripInviteHash();
    }
    try {
      const configResult = await api('/api/config', { auth: false });
      config = configResult;
      authConfig = config.auth || { require_account: false, turnstile_enabled: false, turnstile_site_key: null };
      byId('btn-solo-offline').href = config.build_launch_path || `/builds/${encodeURIComponent(config.default_build_id)}/openttd.html`;
      byId('third-party-notices-link').href = `/builds/${encodeURIComponent(config.default_build_id)}/THIRD_PARTY_NOTICES.txt`;
    } catch (error) { showFeedback(`Could not load configuration: ${error.message}`, 'error'); }
    sessionForm.hidden = Boolean(authConfig.require_account);
    playerNameInput.hidden = Boolean(authConfig.require_account);
    editNameButton.hidden = Boolean(authConfig.require_account);
    sessionSaveButton.hidden = Boolean(authConfig.require_account);
    updateSessionUi();
    const authenticated = await restoreSession();
    await loadConfigAndPresets();
    const savedInvite = safeJsonParse(sessionStorage.getItem(INVITE_STORAGE_KEY));
    const invite = inviteFromHash || (savedInvite && parseInviteHash(`#invite=${encodeURIComponent(savedInvite.roomId)}.${encodeURIComponent(savedInvite.inviteToken)}`));
    if (!authConfig.require_account || authenticated) {
      await loadRooms();
      if (invite) await loadInvite(invite);
    }
  }
  void start();
}

if (typeof document !== 'undefined' && document.readyState !== undefined) {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initLobby, { once: true });
  else initLobby();
}
