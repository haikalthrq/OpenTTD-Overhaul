/* OpenTTD Overhaul Web Shell Controller (Phase C1, C3 & F2b)
 * Manages the compact top-right save/offline HUD and the native modal
 * <dialog id="saves-dialog"> for storage persistence, lock visibility,
 * savegame inspection, export (.sav + .meta.json), safe new-slot import,
 * Service Worker registration, honest offline readiness verification, safe
 * cache clearing (never deleting IndexedDB saves), and local world bookmarks.
 */
(function() {
    'use strict';

    var MAX_IMPORT_BYTES = 128 * 1024 * 1024;
    var MAX_META_BYTES = 1024 * 1024;

    var STATE_LABELS = {
        loading: 'Loading\u2026',
        ready: 'Ready',
        saving: 'Saving\u2026',
        saved: 'Synced locally',
        error: 'Save failed',
        locked: 'Read-only',
        load_failed: 'Load failed',
    };

    var LOCK_REASON_TEXT = {
        other_tab: {
            label: 'Read-only (other tab)',
            detail: 'Another browser tab holds the save writer lock. This tab is in read-only mode so saves cannot overwrite each other.',
        },
        locks_unavailable: {
            label: 'Read-only (lock unavailable)',
            detail: 'This browser could not provide the exclusive save lock (Web Locks). Saving is disabled to protect existing saves.',
        },
        bfcache: {
            label: 'Read-only (reload needed)',
            detail: 'This page was restored from the back/forward cache after releasing its save lock. Reload to save again.',
        },
        released: {
            label: 'Read-only (lock released)',
            detail: 'This page released its save lock. Reload to save again.',
        },
    };
    var UNKNOWN_LOCK_TEXT = {
        label: 'Read-only',
        detail: 'This tab does not hold the save writer lock, so saving is disabled.',
    };

    function getLockText(reason) {
        return Object.prototype.hasOwnProperty.call(LOCK_REASON_TEXT, reason) ? LOCK_REASON_TEXT[reason] : UNKNOWN_LOCK_TEXT;
    }

    var STATE_ANNOUNCE = {
        saved: 'Changes synced to local browser storage.',
        error: 'Failed to persist savegame to browser storage.',
        load_failed: 'Failed to load browser storage. Saving is disabled to protect existing saves.',
    };

    var lastStatus = {
        state: 'loading',
        phase: 'load',
        lastSavedAt: null,
        error: null,
        persisted: null,
        usageBytes: null,
        quotaBytes: null,
        tabLocked: false,
        loadFailed: false,
        lockOwnerReleased: false,
        lockReason: null,
        buildId: 'dev',
    };
    var lastAnnouncedState = null;
    var lastAnnouncedRelease = false;
    var swRegistration = null;
    var swRegisterStarted = false;
    var buildManifestPromise = null;
    var activeRoomCtx = null;
    var activeRoomManifest = null;
    var roomDisconnectTimer = null;
    var roomEverConnected = false;
    var roomRejoinRunning = false;
    var currentBookmarkView = { in_game: false, world_key: '', stations: [] };
    var companyReserveEnabled = false;
    var lastOfflineStatus = {
        swActive: false,
        engineReady: false,
        basesetReady: false,
        missingCoreAssets: [],
        buildId: null,
        basesetPath: null,
        engineCacheName: null,
        basesetCacheName: null,
    };

    function getEl(id) {
        if (typeof document === 'undefined' || !document || typeof document.getElementById !== 'function') {
            return null;
        }
        return document.getElementById(id);
    }

    function getBuildManifest() {
        if (!buildManifestPromise) {
            buildManifestPromise = typeof fetch === 'function'
                ? fetch('./build-manifest.json', { credentials: 'same-origin' }).then(function(res) {
                    if (!res || res.status !== 200 || typeof res.json !== 'function') throw new Error('Build manifest is unavailable.');
                    return res.json();
                })
                : Promise.reject(new Error('Build manifest is unavailable.'));
            buildManifestPromise = buildManifestPromise.catch(function(err) {
                buildManifestPromise = null;
                throw err;
            });
        }
        return buildManifestPromise;
    }

    function setSoundButton(button, state, title) {
        if (!button) return;
        button.textContent = state === 'loading' ? 'Sound: Loading…'
            : state === 'on' ? 'Sound: On'
                : state === 'unavailable' ? 'Sound: Unavailable' : 'Sound: Off';
        button.setAttribute('aria-pressed', state === 'on' ? 'true' : 'false');
        if (title) button.title = title;
        else button.title = 'Toggle OpenSFX sound effects';
    }

    function saveAudioPreference(enabled) {
        try {
            if (typeof localStorage !== 'undefined') localStorage.setItem('openttd.audio.enabled', enabled ? '1' : '0');
        } catch (_err) {
            /* Audio control still works for this session when storage is unavailable. */
        }
    }

    function reflectAudioPreference() {
        var button = getEl('btn-sound');
        var api = typeof window !== 'undefined' && window ? window.openttdAudio : null;
        var pref = null;
        try { pref = localStorage.getItem('openttd.audio.enabled'); } catch (_err) {}
        if (!button) return;
        if (pref !== '1') {
            setSoundButton(button, 'off');
            if (!api || typeof api.getStatus !== 'function' || typeof api.setMuted !== 'function') return;
            var startedAt = Date.now();
            var attempts = 0;
            var muteWhenReady = function() {
                var enabled = false;
                try { enabled = localStorage.getItem('openttd.audio.enabled') === '1'; } catch (_err) {}
                if (enabled || button.getAttribute('aria-pressed') === 'true' || button.getAttribute('aria-busy') === 'true') return;
                var current = null;
                try { current = api.getStatus(); } catch (_err) {}
                var scanComplete = false;
                try {
                    var networkStatus = window.openttdNewGRF && typeof window.openttdNewGRF.getNetworkStatus === 'function'
                        ? window.openttdNewGRF.getNetworkStatus() : null;
                    scanComplete = Boolean(networkStatus && networkStatus.scan_completed === true);
                } catch (_err) {}
                if (current && current.driver === 'sdl') {
                    if (current.paused !== true) Promise.resolve(api.setMuted(true)).catch(function() {});
                    return;
                }
                if (scanComplete || Date.now() - startedAt >= 10000 || attempts >= 100) return;
                attempts += 1;
                setTimeout(muteWhenReady, 100);
            };
            muteWhenReady();
            return;
        }
        if (!api || typeof api.enableOpenSFX !== 'function') return;
        var current = typeof api.getStatus === 'function' ? api.getStatus() : null;
        if (current && current.sound_set === 'OpenSFX') {
            setSoundButton(button, 'on');
            return;
        }
        setSoundButton(button, 'loading');
        getBuildManifest().then(function(manifest) {
            return api.enableOpenSFX({ manifest: manifest });
        }).then(function(result) {
            if (result && result.ok) setSoundButton(button, 'on');
            else setSoundButton(button, 'unavailable', result && result.message ? result.message : 'OpenSFX is unavailable.');
        }).catch(function(err) {
            setSoundButton(button, 'unavailable', err && err.message ? err.message : 'OpenSFX is unavailable.');
        });
    }

    function hasOpenDialog() {
        if (typeof document !== 'undefined' && document && typeof document.querySelectorAll === 'function') {
            var dialogs = document.querySelectorAll('dialog[open]');
            for (var i = 0; i < dialogs.length; i++) if (dialogs[i].open) return true;
        }
        return Boolean((getEl('saves-dialog') && getEl('saves-dialog').open) ||
            (getEl('bookmarks-dialog') && getEl('bookmarks-dialog').open) ||
            (getEl('newgrf-join-dialog') && getEl('newgrf-join-dialog').open));
    }

    function setCanvasCursorClass(canvas, enabled) {
        if (!canvas) return;
        if (canvas.classList && typeof canvas.classList.toggle === 'function') {
            canvas.classList.toggle('ottd-cursor-active', enabled);
            return;
        }
        var classes = String(canvas.className || '').split(/\s+/).filter(Boolean);
        var found = classes.indexOf('ottd-cursor-active');
        if (enabled && found === -1) classes.push('ottd-cursor-active');
        if (!enabled && found !== -1) classes.splice(found, 1);
        canvas.className = classes.join(' ');
    }

    function syncCanvasCursorState(restoreFocus) {
        var canvas = getEl('canvas');
        if (!canvas) return;
        var visible = !canvas.style || canvas.style.display !== 'none';
        var active = visible && !hasOpenDialog();
        setCanvasCursorClass(canvas, active);
        if (active && restoreFocus && typeof canvas.focus === 'function') canvas.focus();
    }

    function isEditableActiveElement() {
        var active = typeof document !== 'undefined' && document ? document.activeElement : null;
        if (!active) return false;
        var tag = String(active.tagName || '').toUpperCase();
        return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable === true;
    }

    function shouldGuardBrowserInput() {
        return !hasOpenDialog() && !isEditableActiveElement();
    }

    function bindAudioAndFullscreenControls() {
        var soundButton = getEl('btn-sound');
        if (soundButton && typeof soundButton.addEventListener === 'function') {
            soundButton.addEventListener('click', function() {
                var pressed = soundButton.getAttribute('aria-pressed') === 'true';
                var api = typeof window !== 'undefined' && window ? window.openttdAudio : null;
                if (pressed) {
                    saveAudioPreference(false);
                    if (api && typeof api.setMuted === 'function') Promise.resolve(api.setMuted(true)).catch(function() {});
                    setSoundButton(soundButton, 'off');
                    return;
                }
                if (soundButton.getAttribute('aria-busy') === 'true') return;
                if (!api || typeof api.enableOpenSFX !== 'function') {
                    saveAudioPreference(false);
                    setSoundButton(soundButton, 'unavailable', 'OpenSFX audio controls are unavailable.');
                    return;
                }
                soundButton.setAttribute('aria-busy', 'true');
                setSoundButton(soundButton, 'loading');
                getBuildManifest().then(function(manifest) {
                    return api.enableOpenSFX({ manifest: manifest });
                }).then(function(result) {
                    if (result && result.ok) {
                        saveAudioPreference(true);
                        setSoundButton(soundButton, 'on');
                    } else {
                        saveAudioPreference(false);
                        setSoundButton(soundButton, 'unavailable', result && result.message ? result.message : 'OpenSFX is unavailable.');
                    }
                }).catch(function(err) {
                    saveAudioPreference(false);
                    setSoundButton(soundButton, 'unavailable', err && err.message ? err.message : 'OpenSFX is unavailable.');
                }).finally(function() {
                    soundButton.removeAttribute('aria-busy');
                });
            });
        }

        var fullscreenButton = getEl('btn-fullscreen');
        if (fullscreenButton && typeof fullscreenButton.addEventListener === 'function') {
            if (typeof document.fullscreenEnabled === 'boolean' && !document.fullscreenEnabled) {
                fullscreenButton.hidden = true;
                fullscreenButton.disabled = true;
            } else {
                var syncFullscreenButton = function() {
                    var active = Boolean(document.fullscreenElement);
                    fullscreenButton.textContent = active ? 'Exit full' : 'Fullscreen';
                    fullscreenButton.setAttribute('aria-pressed', active ? 'true' : 'false');
                };
                fullscreenButton.addEventListener('click', function() {
                    var work = document.fullscreenElement
                        ? (typeof document.exitFullscreen === 'function' ? document.exitFullscreen() : null)
                        : (document.documentElement && typeof document.documentElement.requestFullscreen === 'function'
                            ? document.documentElement.requestFullscreen() : null);
                    Promise.resolve(work).catch(function() {});
                });
                if (typeof document.addEventListener === 'function') document.addEventListener('fullscreenchange', syncFullscreenButton);
                syncFullscreenButton();
            }
        }
    }

    function bindBrowserInputGuards() {
        if (typeof window !== 'undefined' && window && typeof window.addEventListener === 'function') {
            window.addEventListener('keydown', function(ev) {
                if (!ev || !shouldGuardBrowserInput()) return;
                var key = String(ev.key || '');
                var lowerKey = key.toLowerCase();
                var command = Boolean(ev.ctrlKey || ev.metaKey);
                if ((command && (lowerKey === 's' || lowerKey === 'f')) || /^F(?:[1-9]|10)$/.test(key)) {
                    if (typeof ev.preventDefault === 'function') ev.preventDefault();
                }
            }, true);
        }
        var canvas = getEl('canvas');
        if (!canvas || typeof canvas.addEventListener !== 'function') return;
        canvas.addEventListener('mousedown', function(ev) {
            if (ev && ev.button === 1 && shouldGuardBrowserInput() && typeof ev.preventDefault === 'function') ev.preventDefault();
        });
        canvas.addEventListener('wheel', function(ev) {
            if (ev && ev.ctrlKey && shouldGuardBrowserInput() && typeof ev.preventDefault === 'function') ev.preventDefault();
        }, { passive: false });
    }

    function parseRoomLaunchHash(hashStr) {
        if (typeof hashStr !== 'string') return null;
        var match = /^#room=([a-zA-Z0-9_-]{4,64})$/.exec(hashStr);
        return match ? match[1] : null;
    }

    function safeRoomApiBase(raw) {
        if (raw === undefined || raw === null || raw === '') return '';
        if (typeof raw !== 'string' || raw.charAt(0) !== '/' || raw.slice(0, 2) === '//') return null;
        if (/[\u0000-\u001f\u007f\s?#\\]/.test(raw) || raw.indexOf('://') !== -1) return null;
        var decoded;
        try { decoded = decodeURIComponent(raw); } catch (_err) { return null; }
        if (decoded.slice(0, 2) === '//' || /[\u0000-\u001f\u007f?#\\]/.test(decoded)) return null;
        var segments = decoded.split('/');
        if (segments.some(function(segment) { return segment === '..' || segment === '.'; })) return null;
        return raw.replace(/\/+$/, '');
    }

    function readLobbyHandoff(roomId) {
        var handoff = null;
        var savedSession = null;
        try {
            if (typeof window === 'undefined' || !window || !window.sessionStorage) {
                return { roomId: roomId, roomName: '', apiBase: '', inviteToken: null, authToken: null, playerName: '', rolePreference: '' };
            }
            var handoffRaw = window.sessionStorage.getItem('openttd.lobby.handoff');
            var sessionRaw = window.sessionStorage.getItem('openttd.lobby.session');
            if (handoffRaw) handoff = JSON.parse(handoffRaw);
            if (sessionRaw) savedSession = JSON.parse(sessionRaw);
        } catch (_err) {
            handoff = null;
            savedSession = null;
        }
        var matchesRoom = Boolean(handoff && handoff.roomId === roomId);
        var apiBase = matchesRoom ? safeRoomApiBase(handoff.apiBase) : '';
        if (apiBase === null) apiBase = '';
        return {
            roomId: roomId,
            roomName: matchesRoom && typeof handoff.roomName === 'string' ? handoff.roomName : '',
            apiBase: apiBase,
            inviteToken: matchesRoom && typeof handoff.inviteToken === 'string' && handoff.inviteToken ? handoff.inviteToken : null,
            authToken: savedSession && typeof savedSession.token === 'string' && savedSession.token ? savedSession.token : null,
            playerName: matchesRoom && typeof handoff.playerName === 'string' ? handoff.playerName : '',
            rolePreference: matchesRoom && (handoff.rolePreference === 'spectator' || handoff.rolePreference === 'player') ? handoff.rolePreference : '',
        };
    }

    function roomApiHeaders(ctx) {
        var headers = { 'Content-Type': 'application/json' };
        if (ctx && typeof ctx.authToken === 'string' && ctx.authToken) headers.Authorization = 'Bearer ' + ctx.authToken;
        if (ctx && typeof ctx.inviteToken === 'string' && ctx.inviteToken) headers['X-Room-Invite'] = ctx.inviteToken;
        return headers;
    }

    function roomFetcher(ctx) {
        if (ctx && typeof ctx.fetcher === 'function') return ctx.fetcher;
        return typeof fetch === 'function' ? fetch : null;
    }

    async function readRoomResponseJson(response) {
        try { return await response.json(); } catch (_err) { return null; }
    }

    async function fetchLatestRoomManifest(ctx) {
        var fetcher = roomFetcher(ctx);
        if (!fetcher) throw new Error('Browser networking service is unavailable.');
        var safeBase = safeRoomApiBase(ctx.apiBase);
        if (safeBase === null) throw new Error('Invalid room service address. Return to the server list to open a valid invite.');
        var url = safeBase + '/api/rooms/' + encodeURIComponent(ctx.roomId) + '/manifest';
        var response = await fetcher(url, {
            credentials: 'same-origin',
            cache: 'no-store',
            headers: roomApiHeaders(ctx),
        });
        if (!response || !response.ok) {
            var errorData = response ? await readRoomResponseJson(response) : null;
            throw new Error(response && response.status === 503
                ? 'Server is starting or waking up. Please try again shortly.'
                : (errorData && typeof errorData.error === 'string' ? errorData.error : 'Failed to load server manifest. Check the invite link or return to the server list.'));
        }
        return response.json();
    }

    function setRoomHudState(state) {
        var hud = getEl('save-hud');
        var badge = getEl('room-conn-badge');
        if (!hud) return;
        var savesButton = getEl('saves-open-btn');
        var lobbyLink = getEl('lobby-return-link');
        if (state === null) {
            if (hud.removeAttribute) hud.removeAttribute('data-room-mode');
            else if (hud.dataset) delete hud.dataset.roomMode;
            if (badge) badge.hidden = true;
            if (savesButton) savesButton.textContent = 'Saves';
            return;
        }
        if (state !== 'connecting' && state !== 'connected' && state !== 'disconnected') return;
        if (hud.dataset) hud.dataset.roomMode = 'true';
        if (badge) {
            badge.hidden = false;
            if (badge.dataset) badge.dataset.state = state;
            badge.textContent = state === 'connected' ? 'Online' : state === 'disconnected' ? 'Disconnected' : 'Connecting…';
        }
        if (savesButton) savesButton.textContent = 'Saves';
        if (lobbyLink) {
            lobbyLink.hidden = false;
            lobbyLink.textContent = 'Servers';
        }
    }

    async function requestFreshRoomSession(ctx, manifest) {
        var fetcher = roomFetcher(ctx);
        if (!fetcher) throw new Error('Browser networking service is unavailable.');
        var safeBase = safeRoomApiBase(ctx.apiBase);
        if (safeBase === null) throw new Error('Invalid room service address. Return to the server list to open a valid invite.');
        if (!ctx.authToken) {
            var authResponse = await fetcher(safeBase + '/api/auth/session', {
                method: 'POST',
                credentials: 'same-origin',
                cache: 'no-store',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ display_name: ctx.playerName || 'WebPlayer' }),
            });
            var authData = authResponse && authResponse.ok ? await readRoomResponseJson(authResponse) : null;
            if (!authResponse || !authResponse.ok || !authData || typeof authData.token !== 'string' || !authData.token) {
                throw new Error(authData && typeof authData.error === 'string' ? authData.error : 'Failed to create player session.');
            }
            ctx.authToken = authData.token;
            try {
                if (typeof window !== 'undefined' && window && window.sessionStorage) {
                    window.sessionStorage.setItem('openttd.lobby.session', JSON.stringify({ token: authData.token, user: authData.user }));
                }
            } catch (_storageErr) {}
        }
        var sessionPayload = {
            expected_build_id: manifest.build_id,
            expected_world_generation: manifest.world_generation,
        };
        if (ctx.rolePreference === 'spectator' || ctx.rolePreference === 'player') {
            sessionPayload.role_preference = ctx.rolePreference;
        }
        var response = await fetcher(safeBase + '/api/rooms/' + encodeURIComponent(ctx.roomId) + '/sessions', {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: roomApiHeaders(ctx),
            body: JSON.stringify(sessionPayload),
        });
        var data = response && response.ok ? await readRoomResponseJson(response) : null;
        if (response && response.status === 503) throw new Error('Server is starting or waking up. Please try again shortly.');
        if (!response || !response.ok || !data) {
            var errorData = data || (response ? await readRoomResponseJson(response) : null);
            throw new Error(errorData && typeof errorData.error === 'string' ? errorData.error : 'Failed to request a server session ticket.');
        }
        if (!window.openttdRoomSession || typeof window.openttdRoomSession.setSession !== 'function') {
            throw new Error('Room connection router is unavailable.');
        }
        var connectionString = '127.0.0.1:3979';
        window.openttdRoomSession.setSession({
            roomId: ctx.roomId,
            gatewayBaseUrl: data.gateway_ws_url,
            queryTicket: data.query_ticket,
            joinTicket: data.join_ticket,
            logicalServer: '127.0.0.1:3979',
        });
        return { connectionString: connectionString, clientName: ctx.playerName || '', role: data.role };
    }

    function showRoomDisconnectBanner(message) {
        var banner = getEl('room-disconnect-banner');
        var text = getEl('room-disconnect-text');
        if (text && typeof message === 'string') text.textContent = message;
        if (banner) banner.hidden = false;
        if (message) announce(message);
    }

    function hideRoomDisconnectBanner() {
        var banner = getEl('room-disconnect-banner');
        if (banner) banner.hidden = true;
    }

    function isNetworkStatusConnected(status) {
        if (!status || typeof status !== 'object') return false;
        if (typeof status.connected === 'boolean') return status.connected;
        return status.networking === true && Number(status.own_client_id) > 0 && status.game_mode === 1;
    }

    function stopRoomDisconnectMonitor() {
        if (roomDisconnectTimer !== null) {
            clearInterval(roomDisconnectTimer);
            roomDisconnectTimer = null;
        }
        roomEverConnected = false;
    }

    function hasActiveRoomSession() {
        var roomSession = typeof window !== 'undefined' && window ? window.openttdRoomSession : null;
        if (!activeRoomCtx || !activeRoomManifest || !roomSession || typeof roomSession.getStatus !== 'function') return false;
        try { return roomSession.getStatus().active === true; } catch (_err) { return false; }
    }

    function startRoomDisconnectMonitor() {
        stopRoomDisconnectMonitor();
        if (!hasActiveRoomSession()) return;
        function checkRoomConnection() {
            if (!hasActiveRoomSession()) {
                stopRoomDisconnectMonitor();
                return;
            }
            if (!window.openttdNewGRF || typeof window.openttdNewGRF.getNetworkStatus !== 'function') return;
            var status;
            try { status = window.openttdNewGRF.getNetworkStatus(); } catch (_err) { return; }
            var isConnected = isNetworkStatusConnected(status);
            if (isConnected) {
                roomEverConnected = true;
                setRoomHudState('connected');
                hideRoomDisconnectBanner();
            } else if (roomEverConnected) {
                stopRoomDisconnectMonitor();
                setRoomHudState('disconnected');
                showRoomDisconnectBanner('The server ended or paused this session. Click Reconnect to rejoin the server, or return to the server list.');
            }
        }
        checkRoomConnection();
        if (roomDisconnectTimer === null && typeof setInterval === 'function') roomDisconnectTimer = setInterval(checkRoomConnection, 300);
    }

    function buildRoomJoinOptions(ctx, extraOptions) {
        var callbacks = {
            fetchLatestManifest: function() { return fetchLatestRoomManifest(ctx); },
            requestJoinSession: function(joinRequest) { return requestFreshRoomSession(ctx, joinRequest.manifest); },
        };
        return Object.assign({}, extraOptions || {}, callbacks);
    }

    async function waitForNewGrfBridge(timeoutMs) {
        timeoutMs = typeof timeoutMs === 'number' ? timeoutMs : 60000;
        var startedAt = Date.now();
        while (true) {
            var bridge = typeof window !== 'undefined' && window ? window.openttdNewGRF : null;
            if (bridge && typeof bridge.prepareRoomJoin === 'function') {
                if (typeof bridge.waitForInitialSync === 'function') await bridge.waitForInitialSync();
                return bridge;
            }
            if (Date.now() - startedAt >= timeoutMs) throw new Error('OpenTTD runtime did not become ready in time.');
            await new Promise(function(resolve) { setTimeout(resolve, 50); });
        }
    }

    async function startLobbyRoomJoin(roomId, overrideHandoff, options) {
        options = options || {};
        if (typeof roomId !== 'string' || !/^[a-zA-Z0-9_-]{4,64}$/.test(roomId)) {
            showRoomDisconnectBanner('Invalid server link. Return to the server list to open a valid invite.');
            return null;
        }
        var ctx = readLobbyHandoff(roomId);
        if (overrideHandoff && typeof overrideHandoff === 'object') ctx = Object.assign(ctx, overrideHandoff, { roomId: roomId });
        var validatedBase = safeRoomApiBase(ctx.apiBase);
        if (validatedBase === null) {
            showRoomDisconnectBanner('Invalid room service address. Return to the server list to open a valid invite.');
            return null;
        }
        ctx.apiBase = validatedBase;
        if (typeof options.fetchImpl === 'function') ctx.fetcher = options.fetchImpl;
        else if (typeof options.fetch === 'function') ctx.fetcher = options.fetch;
        stopRoomDisconnectMonitor();
        setRoomHudState('connecting');
        activeRoomCtx = ctx;
        activeRoomManifest = null;
        try {
            await waitForNewGrfBridge(options.bridgeWaitTimeoutMs);
            var manifest = await fetchLatestRoomManifest(ctx);
            activeRoomManifest = manifest;
            var result = await openNewGrfJoinDialog(manifest, buildRoomJoinOptions(ctx, options.joinOptions));
            if (result && (result.outcome === 'completed' || result.action === 'completed') && result.result && result.result.connected) {
                if (result.result.plan && result.result.plan.manifest) activeRoomManifest = result.result.plan.manifest;
                hideRoomDisconnectBanner();
                startRoomDisconnectMonitor();
            }
            return result;
        } catch (err) {
            var detail = err && err.message ? ' (' + err.message + ')' : '';
            showRoomDisconnectBanner('Failed to load server details' + detail + '. Check the invite link or return to the server list.');
            return null;
        }
    }

    async function rejoinCurrentRoom(options) {
        options = options || {};
        if (roomRejoinRunning || !hasActiveRoomSession()) return null;
        roomRejoinRunning = true;
        setRoomHudState('connecting');
        var button = getEl('btn-room-rejoin');
        var originalText = button ? button.textContent : '';
        if (button) { button.disabled = true; button.textContent = 'Connecting…'; }
        try {
            if (typeof options.fetchImpl === 'function') activeRoomCtx.fetcher = options.fetchImpl;
            else if (typeof options.fetch === 'function') activeRoomCtx.fetcher = options.fetch;
            var latestManifest = await fetchLatestRoomManifest(activeRoomCtx);
            var generationChanged = activeRoomManifest && (
                latestManifest.world_generation !== activeRoomManifest.world_generation ||
                latestManifest.build_id !== activeRoomManifest.build_id
            );
            activeRoomManifest = latestManifest;
            if (generationChanged) {
                var changedResult = await openNewGrfJoinDialog(latestManifest, buildRoomJoinOptions(activeRoomCtx, options.joinOptions));
                if (changedResult && (changedResult.outcome === 'completed' || changedResult.action === 'completed') && changedResult.result && changedResult.result.connected) {
                    hideRoomDisconnectBanner();
                    startRoomDisconnectMonitor();
                }
                return changedResult;
            }
            var params = await requestFreshRoomSession(activeRoomCtx, latestManifest);
            if (!window.openttdNewGRF || typeof window.openttdNewGRF.connectGame !== 'function') throw new Error('Room connection service is unavailable.');
            var connected = await window.openttdNewGRF.connectGame(params.connectionString, { clientName: params.clientName, role: params.role });
            if (!connected) throw new Error('OpenTTD could not start the reconnect attempt.');
            hideRoomDisconnectBanner();
            startRoomDisconnectMonitor();
            return { outcome: 'completed', result: { connected: true } };
        } catch (err) {
            var message = 'Reconnect failed: ' + (err && err.message ? err.message : 'Unable to rejoin the server.');
            var text = getEl('room-disconnect-text');
            setRoomHudState('disconnected');
            if (text) text.textContent = message;
            showRoomDisconnectBanner(message);
            return null;
        } finally {
            roomRejoinRunning = false;
            if (button) { button.disabled = false; button.textContent = originalText || 'Reconnect'; }
        }
    }

    function formatBytes(bytes) {
        if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
            return 'Unavailable';
        }
        if (bytes >= 1073741824) {
            return (bytes / 1073741824).toFixed(2) + ' GiB';
        }
        if (bytes >= 1048576) {
            return (bytes / 1048576).toFixed(1) + ' MiB';
        }
        if (bytes >= 1024) {
            return (bytes / 1024).toFixed(1) + ' KiB';
        }
        return Math.round(bytes) + ' B';
    }

    function formatTimestamp(value) {
        if (!value) return 'Never';
        var d = value instanceof Date ? value : new Date(value);
        if (Number.isNaN(d.getTime())) return 'Unknown';
        try {
            return d.toLocaleString();
        } catch (_err) {
            return d.toISOString();
        }
    }

    function announce(msg) {
        if (!msg) return;
        var text = String(msg);
        if (typeof document !== 'undefined' && document && typeof document.ariaNotify === 'function') {
            try {
                document.ariaNotify(text);
                return;
            } catch (_ariaErr) {
                /* Fall back to live region when ariaNotify throws or is restricted. */
            }
        }
        var bookmarksDialog = getEl('bookmarks-dialog');
        var dialog = getEl('saves-dialog');
        var sr = bookmarksDialog && bookmarksDialog.open ? getEl('bookmarks-sr-status') :
            ((dialog && dialog.open) ? (getEl('dialog-sr-status') || getEl('sr-status')) : getEl('sr-status'));
        if (sr) {
            sr.textContent = text;
        }
    }

    function clearChildren(node) {
        if (!node) return;
        while (node.firstChild) {
            node.removeChild(node.firstChild);
        }
    }

    function makeEl(tag, className, text) {
        var el = document.createElement(tag);
        if (className) el.className = className;
        if (text !== undefined && text !== null) el.textContent = String(text);
        return el;
    }

    function getStorageApi() {
        if (typeof window !== 'undefined' && window && window.openttdStorage) {
            return window.openttdStorage;
        }
        return null;
    }

    function getBuildId() {
        var api = getStorageApi();
        if (api && typeof api.getStatus === 'function') {
            var st = api.getStatus();
            if (st && typeof st.buildId === 'string' && st.buildId) return st.buildId;
        }
        if (typeof window !== 'undefined' && window && typeof window.OPENTTD_BUILD_ID === 'string' && window.OPENTTD_BUILD_ID.trim()) {
            return window.OPENTTD_BUILD_ID.trim();
        }
        return 'dev';
    }

    function mergeStatus(next) {
        if (!next || typeof next !== 'object') return lastStatus;
        lastStatus = {
            state: typeof next.state === 'string' ? next.state : lastStatus.state,
            phase: typeof next.phase === 'string' ? next.phase : lastStatus.phase,
            lastSavedAt: next.lastSavedAt !== undefined ? next.lastSavedAt : lastStatus.lastSavedAt,
            error: next.error !== undefined ? next.error : lastStatus.error,
            persisted: next.persisted !== undefined ? next.persisted : lastStatus.persisted,
            usageBytes: next.usageBytes !== undefined ? next.usageBytes : lastStatus.usageBytes,
            quotaBytes: next.quotaBytes !== undefined ? next.quotaBytes : lastStatus.quotaBytes,
            tabLocked: Boolean(next.tabLocked),
            loadFailed: Boolean(next.loadFailed),
            lockOwnerReleased: Boolean(next.lockOwnerReleased),
            lockReason: typeof next.lockReason === 'string' ? next.lockReason : null,
            buildId: typeof next.buildId === 'string' && next.buildId ? next.buildId : getBuildId(),
        };
        return lastStatus;
    }

    function renderStatus(status) {
        var state = Object.prototype.hasOwnProperty.call(STATE_LABELS, status.state)
            ? status.state
            : 'loading';
        var label = state === 'locked' ? getLockText(status.lockReason).label : STATE_LABELS[state];

        var hud = getEl('save-hud');
        if (hud && hud.dataset) {
            hud.dataset.state = state;
        }
        var dot = getEl('save-hud-dot');
        if (dot && dot.dataset) {
            dot.dataset.state = state;
        }
        var hudLabel = getEl('save-hud-label');
        if (hudLabel) {
            hudLabel.textContent = label;
        }

        var stateText = getEl('storage-state-text');
        if (stateText) {
            stateText.textContent = label;
        }
        var lastSavedEl = getEl('storage-last-saved');
        if (lastSavedEl) {
            lastSavedEl.textContent = formatTimestamp(status.lastSavedAt);
        }
        var buildEl = getEl('storage-build-id');
        if (buildEl) {
            buildEl.textContent = status.buildId || getBuildId();
        }
        var usageEl = getEl('storage-usage-text');
        if (usageEl) {
            if (typeof status.usageBytes === 'number' && typeof status.quotaBytes === 'number') {
                usageEl.textContent = formatBytes(status.usageBytes) + ' used of ' + formatBytes(status.quotaBytes);
            } else if (typeof status.usageBytes === 'number') {
                usageEl.textContent = formatBytes(status.usageBytes) + ' used (quota unavailable)';
            } else {
                usageEl.textContent = 'Unavailable';
            }
        }

        var persistedEl = getEl('storage-persisted-text');
        var persistBtn = getEl('btn-request-persist');
        if (persistedEl) {
            if (status.persisted === true) {
                persistedEl.textContent = 'Enabled (best-effort durable)';
            } else if (status.persisted === false) {
                persistedEl.textContent = 'Browser may remove saved games';
            } else {
                persistedEl.textContent = 'Unsupported or unavailable';
            }
        }
        if (persistBtn) {
            persistBtn.disabled = status.persisted === true;
            persistBtn.textContent = status.persisted === true
                ? 'Persistent Storage Enabled'
                : 'Enable persistent storage';
        }

        var lockBanner = getEl('tab-lock-banner');
        var lockText = getEl('tab-lock-text');
        if (lockBanner) {
            lockBanner.hidden = !status.tabLocked;
        }
        if (lockText && status.tabLocked) {
            if (status.lockOwnerReleased) {
                lockText.textContent = 'The other tab that held the save lock has closed. Reload this tab to safely claim save ownership.';
            } else {
                lockText.textContent = getLockText(status.lockReason).detail;
            }
        }

        var loadFailedBanner = getEl('load-failed-banner');
        if (loadFailedBanner) {
            loadFailedBanner.hidden = !status.loadFailed;
        }

        var importBtn = getEl('btn-import-save');
        var savInput = getEl('import-sav-input');
        var metaInput = getEl('import-meta-input');
        var writeBlocked = state === 'loading' || state === 'locked' || state === 'load_failed' || status.tabLocked || status.loadFailed;
        if (importBtn) importBtn.disabled = writeBlocked;
        if (savInput) savInput.disabled = writeBlocked;
        if (metaInput) metaInput.disabled = writeBlocked;

        var importBlockedNote = getEl('import-blocked-note');
        if (importBlockedNote) {
            if (status.loadFailed || state === 'load_failed') {
                importBlockedNote.textContent = 'Importing is disabled because initial browser storage failed to load.';
                importBlockedNote.hidden = false;
            } else if (status.tabLocked || state === 'locked') {
                importBlockedNote.textContent = 'Importing is disabled in read-only mode because this tab does not hold the save writer lock.';
                importBlockedNote.hidden = false;
            } else if (state === 'loading') {
                importBlockedNote.textContent = 'Importing is disabled while initial browser storage finishes loading.';
                importBlockedNote.hidden = false;
            } else {
                importBlockedNote.textContent = '';
                importBlockedNote.hidden = true;
            }
        }
    }

    function handleStatus(next) {
        var prevState = lastAnnouncedState;
        var prevReleased = lastAnnouncedRelease;
        var status = mergeStatus(next);
        renderStatus(status);

        if (status.state !== prevState) {
            lastAnnouncedState = status.state;
            renderOfflineStatus();
            if (status.state === 'locked') {
                announce(getLockText(status.lockReason).detail);
            } else if (Object.prototype.hasOwnProperty.call(STATE_ANNOUNCE, status.state)) {
                announce(STATE_ANNOUNCE[status.state]);
            }
        }
        if (status.tabLocked && status.lockOwnerReleased && !prevReleased) {
            lastAnnouncedRelease = true;
            announce('Previous save lock owner closed. Reload this tab to claim save ownership.');
        } else if (!status.lockOwnerReleased) {
            lastAnnouncedRelease = false;
        }
    }

    function triggerDownload(filename, data, mimeType) {
        if (typeof Blob !== 'function' || typeof URL === 'undefined' || !URL || typeof URL.createObjectURL !== 'function') {
            throw new Error('File downloads are not supported in this environment.');
        }
        var blob = new Blob([data], { type: mimeType });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.style.display = 'none';
        if (document.body && typeof document.body.appendChild === 'function') {
            document.body.appendChild(a);
        }
        if (typeof a.click === 'function') {
            a.click();
        }
        if (document.body && typeof document.body.removeChild === 'function' && a.parentNode === document.body) {
            document.body.removeChild(a);
        }
        setTimeout(function() {
            if (typeof URL.revokeObjectURL === 'function') {
                URL.revokeObjectURL(url);
            }
        }, 1000);
    }

    function setFeedback(id, text, kind) {
        var el = getEl(id);
        if (!el) return;
        el.textContent = text || '';
        el.hidden = !text;
        if (el.dataset) {
            el.dataset.kind = kind || '';
        }
    }

    function renderWarnings(warnings) {
        var list = getEl('import-warnings');
        if (!list) return;
        clearChildren(list);
        if (!Array.isArray(warnings) || warnings.length === 0) {
            list.hidden = true;
            return;
        }
        for (var i = 0; i < warnings.length; i++) {
            list.appendChild(makeEl('li', 'warning-item', warnings[i]));
        }
        list.hidden = false;
    }

    function exportSaveAction(savePath, mode) {
        var api = getStorageApi();
        if (!api || typeof api.exportSave !== 'function') {
            setFeedback('saves-list-feedback', 'Storage API is not ready yet.', 'error');
            return Promise.resolve();
        }
        setFeedback('saves-list-feedback', '', '');
        return api.exportSave(savePath).then(function(result) {
            if (mode === 'meta') {
                var metaName = result.filename + '.meta.json';
                var json = JSON.stringify(result.metadata, null, 2);
                triggerDownload(metaName, json, 'application/json');
                setFeedback('saves-list-feedback', 'Exported metadata ' + metaName + '.', 'ok');
                announce('Exported metadata ' + metaName);
            } else {
                triggerDownload(result.filename, result.bytes, 'application/octet-stream');
                setFeedback('saves-list-feedback', 'Exported savegame ' + result.filename + '.', 'ok');
                announce('Exported savegame ' + result.filename);
            }
        }).catch(function(err) {
            var msg = 'Export failed: ' + (err && err.message ? err.message : String(err));
            setFeedback('saves-list-feedback', msg, 'error');
            announce(msg);
        });
    }

    function renderSavesList() {
        var listEl = getEl('saves-list');
        var countEl = getEl('saves-count');
        var scrollHintEl = getEl('saves-scroll-hint');
        if (!listEl) return;
        clearChildren(listEl);

        var api = getStorageApi();
        if (!api || typeof api.listSaves !== 'function') {
            if (countEl) countEl.textContent = 'Storage initializing\u2026';
            if (scrollHintEl) {
                scrollHintEl.textContent = '';
                scrollHintEl.hidden = true;
            }
            listEl.appendChild(makeEl('li', 'saves-empty', 'Browser storage is still initializing.'));
            return;
        }

        var saves = api.listSaves();
        if (countEl) {
            countEl.textContent = saves.length === 1 ? '1 save found' : saves.length + ' saves found';
        }
        if (scrollHintEl) {
            if (saves.length > 4) {
                scrollHintEl.textContent = 'Scroll list to see all ' + saves.length + ' saves';
                scrollHintEl.hidden = false;
            } else {
                scrollHintEl.textContent = '';
                scrollHintEl.hidden = true;
            }
        }
        if (saves.length === 0) {
            listEl.appendChild(makeEl('li', 'saves-empty', 'No local savegames found yet.'));
            return;
        }

        for (var i = 0; i < saves.length; i++) {
            (function(entry) {
                var li = makeEl('li', 'save-row');
                var main = makeEl('div', 'save-row-main');
                var titleRow = makeEl('div', 'save-row-title');
                titleRow.appendChild(makeEl('span', 'save-name', entry.name));
                titleRow.appendChild(makeEl('span', 'badge badge-folder', entry.folder));
                var codecBadge = makeEl('span', 'badge badge-codec', entry.codec || 'unknown');
                if (codecBadge.dataset) {
                    codecBadge.dataset.codec = entry.codec || 'unknown';
                }
                titleRow.appendChild(codecBadge);
                main.appendChild(titleRow);

                var metaRow = makeEl(
                    'div',
                    'save-row-meta',
                    formatBytes(entry.sizeBytes) + ' \u00b7 ' + formatTimestamp(entry.mtime)
                );
                main.appendChild(metaRow);

                var actions = makeEl('div', 'save-row-actions');
                var exportSavBtn = makeEl('button', 'btn-secondary btn-small', 'Export .sav');
                exportSavBtn.type = 'button';
                exportSavBtn.addEventListener('click', function() {
                    exportSaveAction(entry.path, 'sav');
                });
                var exportMetaBtn = makeEl('button', 'btn-secondary btn-small', 'Export .meta.json');
                exportMetaBtn.type = 'button';
                exportMetaBtn.addEventListener('click', function() {
                    exportSaveAction(entry.path, 'meta');
                });
                actions.appendChild(exportSavBtn);
                actions.appendChild(exportMetaBtn);

                li.appendChild(main);
                li.appendChild(actions);
                listEl.appendChild(li);
            })(saves[i]);
        }
    }

    function readFileBytes(file) {
        if (file && typeof file.arrayBuffer === 'function') {
            return file.arrayBuffer().then(function(buf) {
                return new Uint8Array(buf);
            });
        }
        if (typeof Response === 'function') {
            return new Response(file).arrayBuffer().then(function(buf) {
                return new Uint8Array(buf);
            });
        }
        return Promise.reject(new Error('FileReader/arrayBuffer API unavailable.'));
    }

    function readFileText(file) {
        if (!file) return Promise.resolve(undefined);
        if (typeof file.text === 'function') {
            return file.text();
        }
        if (typeof Response === 'function') {
            return new Response(file).text();
        }
        return Promise.resolve(undefined);
    }

    function handleImportClick() {
        var api = getStorageApi();
        var savInput = getEl('import-sav-input');
        var metaInput = getEl('import-meta-input');
        var importBtn = getEl('btn-import-save');
        renderWarnings([]);

        if (!api || typeof api.importSave !== 'function') {
            setFeedback('import-status', 'Storage API is not ready yet.', 'error');
            return Promise.resolve();
        }
        var savFile = savInput && savInput.files && savInput.files[0];
        if (!savFile) {
            setFeedback('import-status', 'Choose a .sav file to import first.', 'error');
            announce('Choose a .sav file to import first.');
            return Promise.resolve();
        }
        if (typeof savFile.size === 'number') {
            if (savFile.size < 1) {
                setFeedback('import-status', 'Save file is empty.', 'error');
                announce('Save file is empty.');
                return Promise.resolve();
            }
            if (savFile.size > MAX_IMPORT_BYTES) {
                setFeedback('import-status', 'Save file exceeds the 128 MiB browser import limit.', 'error');
                announce('Save file exceeds the 128 MiB browser import limit.');
                return Promise.resolve();
            }
        }
        var metaFile = metaInput && metaInput.files && metaInput.files[0] ? metaInput.files[0] : null;
        if (metaFile && typeof metaFile.size === 'number' && metaFile.size > MAX_META_BYTES) {
            setFeedback('import-status', 'Optional metadata file exceeds the 1 MiB limit.', 'error');
            announce('Optional metadata file exceeds the 1 MiB limit.');
            return Promise.resolve();
        }
        if (importBtn) importBtn.disabled = true;
        setFeedback('import-status', 'Validating and importing\u2026', 'pending');

        return Promise.all([readFileBytes(savFile), readFileText(metaFile)]).then(function(parts) {
            return api.importSave(savFile.name, parts[0], parts[1]);
        }).then(function(res) {
            if (res && res.ok) {
                var msg = 'Imported as ' + res.filename + ' (' + res.codec + ', ' + formatBytes(res.sizeBytes) + ').';
                setFeedback('import-status', msg, 'ok');
                renderWarnings(res.warnings || []);
                if (savInput) savInput.value = '';
                if (metaInput) metaInput.value = '';
                renderSavesList();
                announce(msg);
            } else {
                var errMsg = (res && res.error) ? res.error : 'Import failed.';
                setFeedback('import-status', errMsg, 'error');
                announce('Import failed: ' + errMsg);
            }
        }).catch(function(err) {
            var errMsg = 'Import failed: ' + (err && err.message ? err.message : String(err));
            setFeedback('import-status', errMsg, 'error');
            announce(errMsg);
        }).then(function() {
            var status = api.getStatus ? api.getStatus() : lastStatus;
            var writeBlocked = status.state === 'loading' || status.state === 'locked' || status.state === 'load_failed' || status.tabLocked || status.loadFailed;
            if (importBtn) {
                importBtn.disabled = Boolean(writeBlocked);
            }
        });
    }

    function handleRequestPersist() {
        var api = getStorageApi();
        var btn = getEl('btn-request-persist');
        if (!api || typeof api.requestPersistence !== 'function') {
            setFeedback('persist-feedback', 'Storage API is not ready yet.', 'error');
            return Promise.resolve();
        }
        if (btn) btn.disabled = true;
        return api.requestPersistence().then(function(status) {
            handleStatus(status);
            if (status.persisted === true) {
                setFeedback('persist-feedback', 'Persistent storage granted by your browser.', 'ok');
                announce('Persistent storage enabled.');
            } else if (status.persisted === false) {
                setFeedback('persist-feedback', 'Your browser declined persistent storage; export important saves regularly.', 'warn');
                announce('Persistent storage was not granted.');
            } else {
                setFeedback('persist-feedback', 'Persistent storage API is not supported in this browser.', 'warn');
                announce('Persistent storage is not supported in this browser.');
            }
        }).catch(function(err) {
            var msg = 'Could not request persistent storage: ' + (err && err.message ? err.message : String(err));
            setFeedback('persist-feedback', msg, 'error');
            if (btn) btn.disabled = lastStatus.persisted === true;
        });
    }

    function isServiceWorkerSupported() {
        var hasApi = typeof navigator !== 'undefined' &&
            navigator &&
            navigator.serviceWorker &&
            typeof navigator.serviceWorker.register === 'function';
        if (!hasApi) return false;
        if (typeof location !== 'undefined' && location && typeof location.protocol === 'string') {
            return location.protocol === 'https:' || location.protocol === 'http:';
        }
        return false;
    }

    function isOnline() {
        if (typeof navigator !== 'undefined' && navigator && navigator.onLine === false) {
            return false;
        }
        return true;
    }

    function computeOfflineReady(swStatus) {
        var hasPersistentBaseset = false;
        var hasLocalBaseset = false;
        var api = getStorageApi();
        if (api && typeof api.hasPersistentBaseset === 'function') {
            try {
                hasPersistentBaseset = Boolean(api.hasPersistentBaseset());
            } catch (_err) {
                hasPersistentBaseset = false;
            }
        }
        if (api && typeof api.hasLocalBaseset === 'function') {
            try {
                hasLocalBaseset = Boolean(api.hasLocalBaseset());
            } catch (_err) {
                hasLocalBaseset = false;
            }
        }
        var swActive = Boolean(swStatus && swStatus.swActive === true);
        var engineReady = Boolean(swStatus && swStatus.engineReady === true);
        var basesetCached = Boolean(swStatus && swStatus.basesetReady === true);
        var basesetReady = basesetCached || hasPersistentBaseset;
        var offlineReady = swActive && engineReady && basesetReady;
        return {
            swActive: swActive,
            engineReady: engineReady,
            basesetCached: basesetCached,
            hasPersistentBaseset: hasPersistentBaseset,
            hasLocalBaseset: hasLocalBaseset,
            basesetReady: basesetReady,
            offlineReady: offlineReady,
        };
    }

    function renderOfflineStatus(swStatus) {
        if (swStatus && typeof swStatus === 'object') {
            lastOfflineStatus = {
                swActive: Boolean(swStatus.swActive === true),
                engineReady: Boolean(swStatus.engineReady === true),
                basesetReady: Boolean(swStatus.basesetReady === true),
                missingCoreAssets: Array.isArray(swStatus.missingCoreAssets) ? swStatus.missingCoreAssets.slice() : [],
                buildId: typeof swStatus.buildId === 'string' ? swStatus.buildId : null,
                basesetPath: typeof swStatus.basesetPath === 'string' ? swStatus.basesetPath : null,
                engineCacheName: typeof swStatus.engineCacheName === 'string' ? swStatus.engineCacheName : null,
                basesetCacheName: typeof swStatus.basesetCacheName === 'string' ? swStatus.basesetCacheName : null,
            };
        }

        var supported = isServiceWorkerSupported();
        var online = isOnline();
        var readiness = computeOfflineReady(lastOfflineStatus);
        var missingCount = lastOfflineStatus.missingCoreAssets.length;

        var networkEl = getEl('offline-network-text');
        if (networkEl) {
            networkEl.textContent = online ? 'Online' : 'Offline';
        }

        var swEl = getEl('offline-sw-text');
        if (swEl) {
            if (readiness.swActive) {
                swEl.textContent = 'Active';
            } else if (!supported) {
                swEl.textContent = 'Not supported';
            } else {
                swEl.textContent = 'Registering / Inactive';
            }
        }

        var engineEl = getEl('offline-engine-text');
        if (engineEl) {
            if (readiness.engineReady) {
                engineEl.textContent = 'Cached (complete)';
            } else if (readiness.swActive && missingCount > 0) {
                engineEl.textContent = 'Incomplete (' + missingCount + ' missing)';
            } else {
                engineEl.textContent = 'Not cached';
            }
        }

        var basesetEl = getEl('offline-baseset-text');
        if (basesetEl) {
            if (readiness.basesetCached && readiness.hasPersistentBaseset) {
                basesetEl.textContent = 'Cached & persisted locally';
            } else if (readiness.basesetCached) {
                basesetEl.textContent = 'Cached (OpenGFX)';
            } else if (readiness.hasPersistentBaseset) {
                basesetEl.textContent = 'Present persistently in IDBFS';
            } else if (readiness.hasLocalBaseset) {
                basesetEl.textContent = 'Session only (not persisted offline)';
            } else {
                basesetEl.textContent = 'Missing';
            }
        }

        var statusTextEl = getEl('offline-status-text');
        if (statusTextEl) {
            if (readiness.offlineReady) {
                statusTextEl.textContent = 'Offline Ready \u2014 verified engine & OpenGFX assets are available offline.';
            } else if (!supported) {
                statusTextEl.textContent = 'Offline caching is unavailable in this browser or protocol (requires HTTPS or localhost HTTP).';
            } else if (!readiness.swActive) {
                statusTextEl.textContent = 'Not ready offline yet \u2014 Service Worker is not active yet.';
            } else if (!readiness.engineReady) {
                statusTextEl.textContent = missingCount > 0
                    ? 'Not ready offline yet \u2014 ' + missingCount + ' core engine asset(s) missing from cache.'
                    : 'Not ready offline yet \u2014 core engine bundle is not fully cached.';
            } else {
                statusTextEl.textContent = 'Not ready offline yet \u2014 base graphics (OpenGFX) are not cached or persisted in IDBFS.';
            }
        }

        var badge = getEl('offline-hud-badge');
        if (badge) {
            if (!online && readiness.offlineReady) {
                badge.hidden = false;
                badge.textContent = 'Playing Offline';
                if (badge.dataset) badge.dataset.state = 'offline-ready';
            } else if (!online) {
                badge.hidden = false;
                badge.textContent = 'Playing Offline';
                if (badge.dataset) badge.dataset.state = 'offline';
            } else if (readiness.offlineReady) {
                badge.hidden = false;
                badge.textContent = 'Offline Ready';
                if (badge.dataset) badge.dataset.state = 'ready';
            } else {
                badge.hidden = true;
                badge.textContent = '';
                if (badge.dataset) badge.dataset.state = 'not-ready';
            }
        }

        var warmBtn = getEl('btn-warm-offline');
        var clearBtn = getEl('btn-clear-cache');
        if (warmBtn && !supported) warmBtn.disabled = true;
        if (clearBtn && !supported) clearBtn.disabled = true;
    }

    function getActiveServiceWorker() {
        if (!isServiceWorkerSupported()) return null;
        if (navigator.serviceWorker.controller) return navigator.serviceWorker.controller;
        if (swRegistration && swRegistration.active) return swRegistration.active;
        return null;
    }

    function sendSwMessage(type, timeoutMs) {
        var worker = getActiveServiceWorker();
        if (!worker || typeof worker.postMessage !== 'function') {
            return Promise.resolve(null);
        }
        if (typeof MessageChannel !== 'function') {
            return Promise.resolve(null);
        }
        return new Promise(function(resolve) {
            var settled = false;
            var channel = new MessageChannel();
            var timer = setTimeout(function() {
                if (settled) return;
                settled = true;
                resolve(null);
            }, timeoutMs || 10000);
            channel.port1.onmessage = function(ev) {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(ev ? ev.data : null);
            };
            try {
                worker.postMessage({ type: type }, [channel.port2]);
            } catch (_err) {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    resolve(null);
                }
            }
        });
    }

    function refreshOfflineStatus() {
        if (!isServiceWorkerSupported()) {
            renderOfflineStatus({ swActive: false, engineReady: false, basesetReady: false, missingCoreAssets: [] });
            return Promise.resolve(lastOfflineStatus);
        }
        var worker = getActiveServiceWorker();
        if (!worker) {
            renderOfflineStatus({ swActive: false, engineReady: false, basesetReady: false, missingCoreAssets: [] });
            return Promise.resolve(lastOfflineStatus);
        }
        return sendSwMessage('GET_OFFLINE_STATUS', 10000).then(function(res) {
            if (res && typeof res === 'object' && res.ok) {
                renderOfflineStatus(res);
            } else {
                renderOfflineStatus({ swActive: false, engineReady: false, basesetReady: false, missingCoreAssets: [] });
            }
            return lastOfflineStatus;
        });
    }

    function registerServiceWorker() {
        if (swRegisterStarted || !isServiceWorkerSupported()) return;
        swRegisterStarted = true;
        if (typeof navigator.serviceWorker.addEventListener === 'function') {
            navigator.serviceWorker.addEventListener('controllerchange', function() {
                refreshOfflineStatus();
            });
        }
        try {
            Promise.resolve(navigator.serviceWorker.register('./sw.js', { scope: './' })).then(function(reg) {
                swRegistration = reg || null;
                if (reg && reg.active) {
                    refreshOfflineStatus();
                } else {
                    renderOfflineStatus({ swActive: Boolean(navigator.serviceWorker.controller), engineReady: false, basesetReady: false, missingCoreAssets: [] });
                }
            }).catch(function() {
                renderOfflineStatus({ swActive: false, engineReady: false, basesetReady: false, missingCoreAssets: [] });
            });
        } catch (_err) {
            renderOfflineStatus({ swActive: false, engineReady: false, basesetReady: false, missingCoreAssets: [] });
        }
    }

    function handleWarmCache() {
        var btn = getEl('btn-warm-offline');
        if (!isServiceWorkerSupported() || !getActiveServiceWorker()) {
            setFeedback('offline-feedback', 'Service Worker is not active yet. Reload once online and try again.', 'error');
            return Promise.resolve(null);
        }
        if (btn) btn.disabled = true;
        setFeedback('offline-feedback', 'Caching engine & OpenGFX assets\u2026', 'pending');
        return sendSwMessage('WARM_CACHE', 60000).then(function(res) {
            if (res && typeof res === 'object') {
                renderOfflineStatus(res);
                var readiness = computeOfflineReady(res);
                if (res.ok && readiness.offlineReady) {
                    setFeedback('offline-feedback', 'Offline cache verified. Ready for offline solo play.', 'ok');
                    announce('Offline cache ready.');
                } else if (res.ok) {
                    setFeedback('offline-feedback', 'Core assets updated, but offline requirements are still incomplete.', 'warn');
                    announce('Offline cache updated, but some offline assets are still missing.');
                } else {
                    var msg = 'Offline cache update failed: ' + (res.error || 'incomplete response');
                    setFeedback('offline-feedback', msg, 'error');
                    announce(msg);
                }
            } else {
                setFeedback('offline-feedback', 'No response from Service Worker while preparing offline cache.', 'error');
            }
            return res;
        }).then(function(res) {
            if (btn) btn.disabled = !isServiceWorkerSupported();
            return res;
        });
    }

    function handleClearCache() {
        var btn = getEl('btn-clear-cache');
        if (!isServiceWorkerSupported() || !getActiveServiceWorker()) {
            setFeedback('offline-feedback', 'Service Worker is not active yet; no managed caches to clear.', 'warn');
            return Promise.resolve(null);
        }
        if (btn) btn.disabled = true;
        setFeedback('offline-feedback', 'Clearing cached engine & OpenGFX files\u2026', 'pending');
        return sendSwMessage('CLEAR_CACHE', 15000).then(function(res) {
            if (res && res.ok) {
                var count = Array.isArray(res.deletedCaches) ? res.deletedCaches.length : 0;
                renderOfflineStatus({
                    swActive: true,
                    engineReady: false,
                    basesetReady: false,
                    missingCoreAssets: [],
                });
                var msg = 'Cleared ' + count + ' cache(s). Your local .sav savegames were not deleted.';
                setFeedback('offline-feedback', msg, 'ok');
                announce(msg);
                return refreshOfflineStatus().then(function() {
                    return res;
                });
            }
            var errMsg = 'Failed to clear cache: ' + ((res && res.error) ? res.error : 'no response');
            setFeedback('offline-feedback', errMsg, 'error');
            announce(errMsg);
            return res;
        }).then(function(res) {
            if (btn) btn.disabled = !isServiceWorkerSupported();
            return res;
        });
    }

    function refresh() {
        var api = getStorageApi();
        if (api && typeof api.getStatus === 'function') {
            mergeStatus(api.getStatus());
        }
        renderStatus(lastStatus);
        renderSavesList();
        renderOfflineStatus();
        refreshOfflineStatus();
    }

    function installLightDismissFallback(dialog) {
        if (!dialog || typeof dialog.addEventListener !== 'function') return;
        var hasClosedBy = typeof HTMLDialogElement !== 'undefined' &&
            HTMLDialogElement.prototype &&
            ('closedBy' in HTMLDialogElement.prototype);
        if (hasClosedBy) return;

        var pointerDownOutside = false;
        function isOutside(ev) {
            if (typeof dialog.getBoundingClientRect !== 'function') return false;
            var rect = dialog.getBoundingClientRect();
            return ev.clientX < rect.left ||
                ev.clientX > rect.right ||
                ev.clientY < rect.top ||
                ev.clientY > rect.bottom;
        }
        dialog.addEventListener('pointerdown', function(ev) {
            if (ev.target !== dialog) {
                pointerDownOutside = false;
                return;
            }
            pointerDownOutside = isOutside(ev);
        });
        dialog.addEventListener('pointercancel', function() {
            pointerDownOutside = false;
        });
        dialog.addEventListener('pointerup', function(ev) {
            if (!pointerDownOutside) return;
            pointerDownOutside = false;
            if (ev.target !== dialog) return;
            if (isOutside(ev) && dialog.open && typeof dialog.close === 'function') {
                dialog.close();
            }
        });
    }

    function getBookmarksApi() {
        return typeof window !== 'undefined' && window ? window.openttdBookmarks : null;
    }

    function getCompanyReserveApi() {
        return typeof window !== 'undefined' && window ? window.openttdCompanyReserve : null;
    }

    function setBookmarksFeedback(message, kind) {
        setFeedback('bookmarks-feedback', message, kind);
        if (message) announce(message);
    }

    function formatCompanyReserveAmount(value) {
        return typeof value === 'number' && Number.isFinite(value) ? String(Math.trunc(value)) : '0';
    }

    function formatMoney(value) {
        return '£' + Number(value).toLocaleString('en-GB');
    }

    function refreshCompanyReserve() {
        var api = getCompanyReserveApi();
        var status = null;
        try {
            if (api && typeof api.getStatus === 'function') status = api.getStatus();
        } catch (_err) {
            status = null;
        }
        var hasCompany = Boolean(status && status.in_game === true && status.has_company === true);
        companyReserveEnabled = hasCompany;
        var input = getEl('company-reserve-input');
        var setButton = getEl('company-reserve-set-btn');
        var clearButton = getEl('company-reserve-clear-btn');
        if (input) {
            input.disabled = !hasCompany;
            if (hasCompany) input.value = formatCompanyReserveAmount(status.cash_reserve);
        }
        if (setButton) setButton.disabled = !hasCompany;
        if (clearButton) clearButton.disabled = !hasCompany;
        var summary = getEl('company-reserve-summary');
        if (!summary) return;
        summary.textContent = hasCompany
            ? 'Cash: ' + formatMoney(status.money) + ' · Reserve: ' + formatMoney(status.cash_reserve) + ' · Spendable: ' + formatMoney(status.spendable)
            : 'Join or start a company to configure a protected cash reserve.';
    }

    function requestCompanyReserve(amount) {
        if (!companyReserveEnabled) {
            setBookmarksFeedback('Join or start a company to configure a protected cash reserve.', 'warn');
            return false;
        }
        if (typeof amount !== 'number' || !Number.isFinite(amount) || !Number.isInteger(amount) || amount < 0 || amount > 1000000000) {
            setBookmarksFeedback('Invalid reserve amount. Expected an integer between 0 and 1000000000.', 'error');
            return false;
        }
        var api = getCompanyReserveApi();
        if (!api || typeof api.setReserve !== 'function' || !api.setReserve(amount)) {
            setBookmarksFeedback('The company cash reserve could not be updated.', 'error');
            return false;
        }
        refreshCompanyReserve();
        setBookmarksFeedback('Requested company cash reserve update to ' + amount + '.', 'ok');
        return true;
    }

    function handleCompanyReserveSubmit(event) {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        var input = getEl('company-reserve-input');
        var text = input ? String(input.value).trim() : '';
        if (text === '') {
            setBookmarksFeedback('Invalid reserve amount. Expected an integer between 0 and 1000000000.', 'error');
            return;
        }
        requestCompanyReserve(Number(text));
    }

    function handleCompanyReserveClear() {
        requestCompanyReserve(0);
    }

    function validBookmarkPosition(item) {
        return item && Number.isSafeInteger(item.tile) && item.tile >= 0 &&
            Number.isSafeInteger(item.x) && item.x >= 0 && Number.isSafeInteger(item.y) && item.y >= 0;
    }

    function closeBookmarksDialog() {
        var dialog = getEl('bookmarks-dialog');
        if (dialog && dialog.open && typeof dialog.close === 'function') dialog.close();
    }

    function goToBookmark(tile) {
        var api = getBookmarksApi();
        if (api && typeof api.scrollToTile === 'function' && api.scrollToTile(tile)) {
            closeBookmarksDialog();
            return;
        }
        setBookmarksFeedback('The map location could not be opened.', 'error');
    }

    function renderSavedBookmarks() {
        var list = getEl('bookmarks-list');
        if (!list) return;
        clearChildren(list);
        var api = getBookmarksApi();
        var entries = [];
        try {
            if (api && typeof api.listBookmarks === 'function' && currentBookmarkView.in_game) {
                entries = api.listBookmarks(currentBookmarkView.world_key) || [];
            }
        } catch (_err) {
            entries = [];
        }
        if (!Array.isArray(entries) || entries.length === 0) {
            list.appendChild(makeEl('li', '', 'No bookmarks saved for this world.'));
            return;
        }
        entries.forEach(function(entry) {
            if (!validBookmarkPosition(entry) || typeof entry.id !== 'string') return;
            var row = makeEl('li');
            row.appendChild(makeEl('span', 'bookmark-row-label', entry.label || ('Tile (' + entry.x + ', ' + entry.y + ')')));
            row.appendChild(makeEl('span', 'bookmark-row-coordinates', '(' + entry.x + ', ' + entry.y + ')'));
            var goButton = makeEl('button', 'ottd-btn', 'Go to');
            goButton.type = 'button';
            goButton.addEventListener('click', function() { goToBookmark(entry.tile); });
            row.appendChild(goButton);
            var deleteButton = makeEl('button', 'ottd-btn', 'Delete');
            deleteButton.type = 'button';
            deleteButton.addEventListener('click', function() {
                var currentApi = getBookmarksApi();
                if (currentApi && typeof currentApi.removeBookmark === 'function') {
                    currentApi.removeBookmark(currentBookmarkView.world_key, entry.id);
                }
                renderSavedBookmarks();
                setBookmarksFeedback('Bookmark deleted.', 'ok');
            });
            row.appendChild(deleteButton);
            list.appendChild(row);
        });
    }

    function renderWorldStations() {
        var list = getEl('bookmarks-stations-list');
        if (!list) return;
        clearChildren(list);
        var stations = currentBookmarkView.in_game && Array.isArray(currentBookmarkView.stations)
            ? currentBookmarkView.stations : [];
        var validStations = stations.filter(validBookmarkPosition);
        if (validStations.length === 0) {
            list.appendChild(makeEl('li', '', currentBookmarkView.in_game ? 'No stations in this world.' : 'Stations appear here when a game is running.'));
            return;
        }
        validStations.forEach(function(station) {
            var row = makeEl('li');
            var label = typeof station.name === 'string' && station.name ? station.name : ('Station ' + station.id);
            row.appendChild(makeEl('span', 'bookmark-row-label', label));
            row.appendChild(makeEl('span', 'bookmark-row-coordinates', '(' + station.x + ', ' + station.y + ')'));
            var goButton = makeEl('button', 'ottd-btn', 'Go to');
            goButton.type = 'button';
            goButton.addEventListener('click', function() { goToBookmark(station.tile); });
            row.appendChild(goButton);
            var pinButton = makeEl('button', 'ottd-btn', 'Pin');
            pinButton.type = 'button';
            pinButton.addEventListener('click', function() {
                var api = getBookmarksApi();
                if (!api || typeof api.addBookmark !== 'function') return;
                api.addBookmark(currentBookmarkView.world_key, {
                    label: label,
                    tile: station.tile,
                    x: station.x,
                    y: station.y,
                });
                renderSavedBookmarks();
                setBookmarksFeedback('Station bookmarked.', 'ok');
            });
            row.appendChild(pinButton);
            list.appendChild(row);
        });
    }

    function refreshBookmarksDialog() {
        var api = getBookmarksApi();
        var view = null;
        try {
            if (api && typeof api.getWorldView === 'function') view = api.getWorldView();
        } catch (_err) {
            view = null;
        }
        currentBookmarkView = view && typeof view === 'object' ? view : { in_game: false, world_key: '', stations: [] };
        if (!Array.isArray(currentBookmarkView.stations)) currentBookmarkView.stations = [];
        currentBookmarkView.in_game = currentBookmarkView.in_game === true && typeof currentBookmarkView.world_key === 'string' && Boolean(currentBookmarkView.world_key);
        var input = getEl('bookmark-label-input');
        var addButton = getEl('bookmark-add-btn');
        var inGame = currentBookmarkView.in_game;
        if (input) input.disabled = !inGame;
        if (addButton) addButton.disabled = !inGame;
        var meta = getEl('bookmarks-world-meta');
        if (meta) {
            if (inGame) {
                var mapSize = /-(\d+)x(\d+)$/.exec(currentBookmarkView.world_key);
                meta.textContent = 'Viewport (' + currentBookmarkView.center_x + ', ' + currentBookmarkView.center_y + ') · Map ' +
                    (mapSize ? mapSize[1] + '×' + mapSize[2] : 'size unavailable');
                meta.title = 'World key: ' + currentBookmarkView.world_key;
            } else {
                meta.textContent = 'Start or load a game to bookmark map locations.';
                meta.title = '';
            }
        }
        setBookmarksFeedback(inGame ? '' : 'Start or load a game to bookmark map locations.', inGame ? '' : 'warn');
        renderSavedBookmarks();
        renderWorldStations();
        refreshCompanyReserve();
    }

    function openBookmarksDialog() {
        var dialog = getEl('bookmarks-dialog');
        if (!dialog) return;
        refreshBookmarksDialog();
        if (!dialog.open && typeof dialog.showModal === 'function') {
            dialog.showModal();
            syncCanvasCursorState(false);
        }
    }

    function handleBookmarkSubmit(event) {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        if (!currentBookmarkView.in_game) {
            setBookmarksFeedback('Start or load a game to bookmark map locations.', 'warn');
            return;
        }
        var api = getBookmarksApi();
        if (!api || typeof api.addBookmark !== 'function') {
            setBookmarksFeedback('Bookmarks are unavailable in this browser session.', 'error');
            return;
        }
        var input = getEl('bookmark-label-input');
        api.addBookmark(currentBookmarkView.world_key, {
            label: input ? input.value : '',
            tile: currentBookmarkView.center_tile,
            x: currentBookmarkView.center_x,
            y: currentBookmarkView.center_y,
        });
        if (input) input.value = '';
        renderSavedBookmarks();
        setBookmarksFeedback('Bookmark saved.', 'ok');
    }

    function openDialog() {
        var dialog = getEl('saves-dialog');
        if (!dialog) return;
        refresh();
        if (!dialog.open && typeof dialog.showModal === 'function') {
            dialog.showModal();
            syncCanvasCursorState(false);
        }
    }

    function closeDialog() {
        var dialog = getEl('saves-dialog');
        if (dialog && dialog.open && typeof dialog.close === 'function') {
            dialog.close();
        }
    }

    function installModuleHooks() {
        if (typeof Module === 'undefined' || !Module) return;

        var prevStatusHook = typeof Module.onSyncFsStatus === 'function' ? Module.onSyncFsStatus : null;
        var prevRuntimeHook = typeof Module.onRuntimeInitialized === 'function' ? Module.onRuntimeInitialized : null;
        Module.onSyncFsStatus = function(status) {
            if (prevStatusHook) {
                try {
                    prevStatusHook(status);
                } catch (_err) {
                    /* Keep shell status rendering active. */
                }
            }
            handleStatus(status);
        };

        var prevErrorHook = typeof Module.onSyncFsError === 'function' ? Module.onSyncFsError : null;
        Module.onSyncFsError = function(err, phase) {
            if (phase === 'lock') {
                var el = getEl('syncfs-error');
                if (el && (!el.dataset || el.dataset.phase !== 'load')) {
                    if (el.dataset) el.dataset.phase = 'lock';
                    var api = getStorageApi();
                    var current = api && typeof api.getStatus === 'function' ? api.getStatus() : lastStatus;
                    el.textContent = 'Read-only tab: ' + getLockText(current && current.lockReason).detail;
                    el.style.display = 'inline-block';
                }
                return;
            }
            if (prevErrorHook) {
                prevErrorHook(err, phase);
            }
        };
        Module.onRuntimeInitialized = function() {
            if (prevRuntimeHook) prevRuntimeHook.apply(this, arguments);
            reflectAudioPreference();
            syncCanvasCursorState(false);
        };
    }

    var joinState = { phase: 'idle', plan: null, progress: null, result: null };
    var needsRescanOnRetry = false;
    var joinOptions = {}, joinManifest = null, joinResolve = null, joinAbort = null, joinPrepareAbort = null, joinRun = 0, joinSessionId = 0;
    function joinText(id, value) { var el = getEl(id); if (el) el.textContent = value; }
    function joinShow(id, show) { var el = getEl(id); if (el) el.hidden = !show; }
    function joinAnnounce(value) { joinText('newgrf-sr-status', value); }
    var manualImportRunning = false;
    function manualStorageBlocked() {
        return !!(lastStatus.tabLocked || lastStatus.loadFailed || (typeof window !== 'undefined' && (window.openttd_fs_tab_locked || window.openttd_fs_load_failed)));
    }
    function updateManualControls() {
        var blocked = manualStorageBlocked();
        getEl('newgrf-manual-file-input').disabled = blocked;
        getEl('newgrf-manual-submit-btn').disabled = blocked || manualImportRunning;
        if (manualImportRunning) { getEl('newgrf-retry-btn').disabled = true; getEl('newgrf-confirm-btn').disabled = true; }
    }
    function setManualOpen(open) {
        joinShow('newgrf-manual-import-section', open);
        getEl('newgrf-manual-import-btn').setAttribute('aria-expanded', String(open));
        refreshJoinScrollCue();
    }
    function manualFeedback(message, kind) {
        var feedback = getEl('newgrf-manual-import-feedback');
        feedback.textContent = message; feedback.hidden = !message;
        if (kind) feedback.dataset.kind = kind; else delete feedback.dataset.kind;
        refreshJoinScrollCue();
    }
    async function handleManualNewGrfImport(ev) {
        var importToken = joinRun;
        if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
        var input = getEl('newgrf-manual-file-input');
        if (manualImportRunning || joinState.phase === 'preparing') return { ok: false };
        if (!window.openttdNewGRF || typeof window.openttdNewGRF.importLocalNewGRF !== 'function') {
            manualFeedback('Local NewGRF import service is unavailable.', 'error'); joinAnnounce('Local NewGRF import service is unavailable.'); return { ok: false };
        }
        if (manualStorageBlocked()) {
            var blocked = 'Import is unavailable because browser storage is locked or failed to load.';
            updateManualControls(); manualFeedback(blocked, 'error'); joinAnnounce(blocked); return { ok: false };
        }
        var files = Array.from(input.files || []), validation = '';
        if (!files.length) validation = 'Select at least one .grf or .tar file first.';
        for (var i = 0; i < files.length && !validation; i++) {
            var file = files[i];
            if (!/\.(grf|tar)$/i.test(file.name)) validation = 'File "' + file.name + '" must use a .grf or .tar extension.';
            else if (file.size < 8) validation = 'File "' + file.name + '" is too small (minimum 8 bytes).';
            else if (file.size > MAX_IMPORT_BYTES) validation = 'File "' + file.name + '" exceeds the 128 MiB limit.';
        }
        if (validation) { input.setAttribute('aria-invalid', 'true'); manualFeedback(validation, 'error'); input.focus(); joinAnnounce(validation); return { ok: false }; }
        var retryDisabled = getEl('newgrf-retry-btn').disabled, confirmDisabled = getEl('newgrf-confirm-btn').disabled;
        input.removeAttribute('aria-invalid'); manualImportRunning = true; updateManualControls();
        manualFeedback('Importing ' + files.length + ' file(s) into browser storage…');
        var imported = [], errors = [], warnings = [], persistedNeedsRescan = 0, token = importToken, manifest = joinManifest;
        try {
            for (var j = 0; j < files.length; j++) {
                if (importToken !== joinRun) break;
                var current = files[j];
                try {
                    var bytes = await readFileBytes(current);
                    if (importToken !== joinRun) break;
                    var result = await window.openttdNewGRF.importLocalNewGRF(current.name, bytes, { manifest: manifest });
                    if (importToken !== joinRun) break;
                    if (result && result.ok) { imported.push(result); if (result.warning) warnings.push(current.name + ': ' + result.warning); }
                    else if (result && result.persisted && result.code === 'rescan_failed') { persistedNeedsRescan++; needsRescanOnRetry = true; input.value = ''; }
                    else errors.push({ filename: current.name, error: result && result.error || 'Import failed.' });
                } catch (err) { if (importToken !== joinRun) break; errors.push({ filename: current.name, error: String(err.message || err) }); }
            }
        } finally {
            if (importToken === joinRun) {
                manualImportRunning = false; updateManualControls();
                getEl('newgrf-retry-btn').disabled = retryDisabled; getEl('newgrf-confirm-btn').disabled = confirmDisabled;
                refreshJoinScrollCue();
            }
        }
        if (token !== joinRun) return { ok: false, imported: imported, errors: errors };
        var refreshed = false;
        if (imported.length && (joinState.phase === 'consent' || joinState.phase === 'failed')) {
            input.value = ''; joinState.phase = 'preparing';
            refreshed = await prepareJoin(token);
            if (importToken !== joinRun) return { ok: false, imported: imported, errors: errors };
        }
        var message = imported.length ? imported.length + ' file(s) imported.' : (persistedNeedsRescan ? '' : 'No files were imported.');
        if (errors.length) message += (message ? ' ' : '') + 'Failed: ' + errors.map(function(item) { return item.filename + ': ' + item.error; }).join('; ');
        if (persistedNeedsRescan) message += (message ? ' ' : '') + 'File saved to browser storage, but rescan failed. Click Retry/Check Again or re-import the same file to rescan.';
        if (warnings.length) message += (message ? ' ' : '') + warnings.join('; ');
        var kind = persistedNeedsRescan || warnings.length ? 'warn' : errors.length ? 'error' : 'success';
        manualFeedback(message, kind); joinAnnounce(message);
        if (refreshed && joinState.plan && joinState.plan.canProceed) {
            joinShow('newgrf-failure-section', false);
            var remaining = joinState.plan.totalDownloadCount || 0;
            var summary = 'Successfully imported ' + imported.length + ' local NewGRF file(s). ' + (remaining > 0 ? 'Click Download & Join to download the remaining ' + remaining + ' package(s).' : 'All packages are ready.');
            if (errors.length) summary += ' Failed: ' + errors.map(function(item) { return item.filename + ': ' + item.error; }).join('; ');
            if (persistedNeedsRescan || warnings.length) summary += ' ' + message;
            joinText('newgrf-import-success-text', summary); joinShow('newgrf-import-success-banner', true);
            var confirm = getEl('newgrf-confirm-btn'); if (!confirm.disabled) confirm.focus();
        } else { joinShow('newgrf-failure-section', true); setManualOpen(true); }
        refreshJoinScrollCue();
        return { ok: imported.length > 0 && errors.length === 0 && !persistedNeedsRescan, imported: imported, errors: errors };
    }
    function joinCancelWork() {
        if (joinAbort) { joinAbort.abort(); joinAbort = null; }
        if (joinPrepareAbort) { joinPrepareAbort.abort(); joinPrepareAbort = null; }
        try { if (window.openttdNewGRF && typeof window.openttdNewGRF.cancelContentDownload === 'function') { var pending = window.openttdNewGRF.cancelContentDownload(); if (pending && typeof pending.catch === 'function') pending.catch(function() {}); } } catch (_err) {}
    }
    function updateJoinScrollCue() {
        var dialog = getEl('newgrf-join-dialog'), cue = getEl('newgrf-scroll-cue');
        var body = dialog && dialog.querySelector && dialog.querySelector('.dialog-body');
        if (cue && body && typeof body.scrollHeight === 'number' && typeof body.clientHeight === 'number' && typeof body.scrollTop === 'number') {
            cue.hidden = !(body.scrollHeight - body.scrollTop - body.clientHeight > 4);
        }
    }
    function refreshJoinScrollCue() {
        updateJoinScrollCue();
        if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(updateJoinScrollCue);
    }
    function joinScrollTop() { var dialog = getEl('newgrf-join-dialog'); var body = dialog && dialog.querySelector && dialog.querySelector('.dialog-body'); if (body) body.scrollTop = 0; }
    function joinFinish(action, result) {
        var resolve = joinResolve; joinResolve = null; joinRun++;
        if (action === 'cancelled') joinCancelWork();
        joinState.phase = 'idle'; manualImportRunning = false; needsRescanOnRetry = false; getEl('newgrf-manual-file-input').value = ''; updateManualControls();
        var dialog = getEl('newgrf-join-dialog');
        if (dialog && dialog.open) dialog.close();
        if (resolve) resolve({ action: action, result: result });
    }
    function joinFailure(result) {
        joinState.phase = 'failed'; joinState.result = result;
        joinShow('newgrf-failure-section', true); joinShow('newgrf-progress-section', false); joinScrollTop();
        joinText('newgrf-consent-note', result.stage === 'flush_failed' ? 'Failed to sync to browser storage. Check quota or storage permissions and try again.' : 'Some or all packages failed to prepare. Review the errors above, then click Retry or Import Local.');
        var failureMessages = { flush_failed: 'Failed to sync NewGRF packages to browser storage.', verification_failed: 'One or more NewGRFs failed GRFID/MD5 verification after rescan.', download_failed: (result.failedPackages || []).length + ' NewGRF package(s) failed to download.', lookup_failed: 'Failed to check NewGRF packages from the content service.' };
        joinText('newgrf-failure-summary', failureMessages[result.stage] || 'NewGRF synchronization failed.');
        joinText('newgrf-retry-btn', 'Retry');
        var downloaded = result.downloadedPackages || [];
        joinShow('newgrf-preserved-note', result.stage !== 'flush_failed' && downloaded.length > 0);
        joinText('newgrf-preserved-note', downloaded.length + ' downloaded package(s) remain saved locally.');
        var list = getEl('newgrf-failed-list'); clearChildren(list);
        (result.failedPackages || []).forEach(function(item) {
            list.appendChild(makeEl('li', '', (item.name || 'GRF ' + item.grfid) + ' (' + item.grfid + ', ' + item.engine_md5 + '): ' + item.reason));
        });
        getEl('newgrf-retry-btn').disabled = result.canRetry === false;
        getEl('newgrf-confirm-btn').disabled = true;
        getEl('newgrf-cancel-btn').disabled = false;
        getEl('newgrf-cancel-btn').textContent = 'Cancel';
        joinAnnounce('NewGRF synchronization failed.');
        refreshJoinScrollCue();
    }
    function renderJoinPlan(plan) {
        joinState.plan = plan; joinState.phase = 'consent'; joinState.progress = null;
        if (plan.canProceed) setManualOpen(false);
        var manifest = plan.manifest || joinManifest || {}, items = plan.items || [];
        var summary = plan.classification && plan.classification.summary || {};
        var quota = plan.quota || {}, build = plan.buildCheck || {};
        var gen = manifest.world_generation == null ? '?' : manifest.world_generation, rev = manifest.preset_revision == null ? '?' : manifest.preset_revision;
        joinText('newgrf-room-meta', 'Server ' + (manifest.room_id || '') + ' · World Generation #' + gen + ' · Preset Revision ' + rev);
        joinShow('newgrf-build-mismatch-banner', plan.blockReason === 'build_mismatch');
        var expected = build.expectedBuildId || '?', actual = build.actualBuildId || '?';
        joinText('newgrf-build-mismatch-text', 'Build version mismatch: server requires ' + expected + ', active build is ' + actual + '.');
        var link = getEl('newgrf-build-redirect-link');
        var redirect = build.redirectUrl;
        var safeRedirect = typeof redirect === 'string' && /^(https?:\/\/|\/(?!\/))/.test(redirect);
        link.hidden = !safeRedirect; if (safeRedirect) link.href = redirect;
        joinShow('newgrf-tab-lock-banner', plan.blockReason === 'tab_locked');
        joinText('newgrf-tab-lock-text', 'Another browser tab holds the storage writer lock. Reload this tab to download NewGRFs.');
        joinShow('newgrf-quota-banner', quota.status === 'insufficient' || quota.status === 'unavailable');
        getEl('newgrf-quota-banner').className = 'newgrf-banner notice-box' + (quota.status === 'insufficient' ? ' notice-danger' : '');
        if (quota.status === 'insufficient') getEl('newgrf-quota-banner').setAttribute('role', 'alert'); else getEl('newgrf-quota-banner').removeAttribute('role');
        joinText('newgrf-quota-text', quota.status === 'insufficient' ? 'Insufficient browser storage: short by ' + formatBytes(quota.shortfallBytes) + '.' : 'Browser storage quota information is unavailable; download can still proceed.');
        joinText('newgrf-summary-packages', (plan.totalDownloadCount || 0) + ' to download · ' + (summary.installed || 0) + ' installed · ' + (summary.manual_only || 0) + ' manual');
        joinText('newgrf-summary-size', plan.totalDownloadBytes ? formatBytes(plan.totalDownloadBytes) : 'No download required');
        joinText('newgrf-summary-storage', quota.status === 'unavailable' || quota.availableBytes == null ? 'Unavailable' : formatBytes(quota.availableBytes) + ' available of ' + formatBytes(quota.quotaBytes) + ' (needs ' + formatBytes(quota.requiredBytes) + ' including save headroom)');
        function sourceLabel(source) { return source === 'private' ? 'private' : source === 'local' ? 'local' : source === 'bananas' ? 'bananas' : source === 'redistributable' ? 'redistributable' : source; }
        var sources = []; items.forEach(function(item) { [sourceLabel(item.source), item.license_ref].forEach(function(v) { if (v && sources.indexOf(v) < 0) sources.push(v); }); });
        joinText('newgrf-summary-sources', sources.join(' · ') || 'None');
        joinText('newgrf-packages-count', '(' + items.length + ')');
        joinShow('newgrf-scroll-hint', items.length > 3); joinText('newgrf-scroll-hint', 'Scroll list to view all ' + items.length + ' packages');
        var list = getEl('newgrf-package-list'); clearChildren(list);
        if (!items.length) list.appendChild(makeEl('li', '', 'No NewGRFs required for this server. Ready to join directly.'));
        var labels = { installed: 'Installed', missing: 'Missing', different_version: 'Different Version', manual_only: 'Manual Import', invalid_local: 'Invalid Local File' };
        items.forEach(function(item) {
            var row = makeEl('li'); row.appendChild(makeEl('strong', '', item.name || 'GRF ' + item.grfid));
            var badge = makeEl('span', 'newgrf-badge', labels[item.status] || item.status); badge.dataset.status = item.status; row.appendChild(document.createTextNode(' ')); row.appendChild(badge);
            row.appendChild(makeEl('div', 'save-row-meta', 'GRFID ' + item.grfid + ' · MD5 ' + String(item.engine_md5 || '').slice(0, 8) + ' · ' + formatBytes(item.resolvedBytes == null ? (item.download_bytes || 0) : item.resolvedBytes) + ' · ' + (sourceLabel(item.source) || '') + ' · ' + (item.license_ref || '')));
            if (item.status === 'different_version') row.appendChild(makeEl('div', 'save-row-meta', 'Older version is preserved for other saves.'));
            if (item.status === 'manual_only') row.appendChild(makeEl('div', 'save-row-meta', 'Private/local package — not uploaded automatically; import .grf/.tar locally.'));
            list.appendChild(row);
        });
        var deps = plan.dependencies || [], depList = getEl('newgrf-deps-list'); clearChildren(depList);
        deps.forEach(function(dep) { depList.appendChild(makeEl('li', '', (dep.name || dep.filename || dep.id || dep.grfid || 'Dependency') + (dep.filesize != null ? ' · ' + formatBytes(dep.filesize) : ''))); });
        joinShow('newgrf-deps-section', deps.length > 0);
        joinShow('newgrf-generation-banner', false); joinShow('newgrf-failure-section', false); joinShow('newgrf-progress-section', false);
        if (plan.blockReason === 'manual_required' || plan.blockReason === 'lookup_failed') {
            joinShow('newgrf-failure-section', true);
            joinText('newgrf-failure-summary', plan.blockReason === 'manual_required' ? 'One or more required NewGRFs cannot be downloaded automatically and must be imported locally or fixed.' : 'Failed to check NewGRF packages from the content service.');
            getEl('newgrf-retry-btn').disabled = plan.canRetry === false; joinText('newgrf-retry-btn', 'Check Again');
            clearChildren(getEl('newgrf-failed-list')); joinShow('newgrf-preserved-note', false);
        }
        var notes = { build_mismatch: 'Browser build version does not match this server. Open the matching build to join.', tab_locked: 'Another browser tab holds the storage writer lock. Reload this tab to download NewGRFs.', quota_insufficient: 'Browser storage is insufficient. Clear cache or free space, then try again.', manual_required: 'Some NewGRFs cannot be downloaded automatically. Import local .grf/.tar files before joining.' };
        joinText('newgrf-consent-note', notes[plan.blockReason] || (quota.status === 'insufficient' ? notes.quota_insufficient : plan.totalDownloadCount ? 'By clicking Download & Join, the listed NewGRF packages will be downloaded into local browser storage before joining the server.' : 'All required NewGRF packages are ready. Click Join game to connect immediately.'));
        var confirm = getEl('newgrf-confirm-btn'); confirm.disabled = !plan.canProceed; confirm.textContent = plan.canProceed && !plan.totalDownloadCount ? 'Join game' : 'Download & Join';
        getEl('newgrf-cancel-btn').disabled = false; getEl('newgrf-cancel-btn').textContent = 'Cancel';
        refreshJoinScrollCue();
    }
    async function prepareJoin(token) {
        joinPrepareAbort = new AbortController();
        var prepareController = joinPrepareAbort;
        joinText('newgrf-consent-note', 'Checking NewGRF package list and browser storage availability…');
        try {
            if (!window.openttdNewGRF || typeof window.openttdNewGRF.prepareRoomJoin !== 'function') throw new Error('NewGRF service is unavailable.');
            var plan = await window.openttdNewGRF.prepareRoomJoin(joinManifest, Object.assign({}, joinOptions, { signal: prepareController.signal }));
            if (token !== joinRun) return false;
            renderJoinPlan(plan); return true;
        } catch (err) { if (token === joinRun) joinFailure({ stage: 'lookup_failed', error: String(err.message || err), failedPackages: [] }); return false; } finally { if (joinPrepareAbort === prepareController) joinPrepareAbort = null; }
    }
    function openNewGrfJoinDialog(manifest, options) {
        if (joinResolve) return Promise.reject(new Error('NewGRF join dialog is already open.'));
        var dialog = getEl('newgrf-join-dialog');
        if (!dialog || typeof dialog.showModal !== 'function') return Promise.reject(new Error('NewGRF dialog is unavailable.'));
        joinManifest = manifest; joinOptions = options || {}; joinState = { phase: 'preparing', plan: null, progress: null, result: null };
        manualImportRunning = false; needsRescanOnRetry = false; getEl('newgrf-manual-file-input').value = '';
        joinShow('newgrf-import-success-banner', false); joinText('newgrf-import-success-text', '');
        setManualOpen(false); manualFeedback('', ''); getEl('newgrf-manual-file-input').removeAttribute('aria-invalid'); joinShow('newgrf-manual-hint', false); updateManualControls();
        var token = ++joinRun; dialog._openttdJoinSessionId = ++joinSessionId; dialog.showModal(); syncCanvasCursorState(false); joinAnnounce('NewGRF join dialog opened.');
        ['newgrf-build-mismatch-banner', 'newgrf-tab-lock-banner', 'newgrf-quota-banner', 'newgrf-generation-banner', 'newgrf-failure-section'].forEach(function(id) { joinShow(id, false); });
        joinShow('newgrf-progress-section', true); joinText('newgrf-progress-label', 'Checking NewGRF packages…'); getEl('newgrf-progress-bar').removeAttribute('value');
        getEl('newgrf-confirm-btn').disabled = true; getEl('newgrf-cancel-btn').disabled = false;
        var promise = new Promise(function(resolve) { joinResolve = resolve; });
        refreshJoinScrollCue(); prepareJoin(token); return promise;
    }
    async function confirmNewGrfJoin() {
        if (manualImportRunning || joinState.phase !== 'consent' || !joinState.plan || !joinState.plan.canProceed) return;
        joinShow('newgrf-import-success-banner', false); joinText('newgrf-import-success-text', '');
        var token = joinRun, plan = joinState.plan, lastStage = '';
        joinState.phase = 'executing'; joinAbort = new AbortController();
        joinText('newgrf-consent-note', 'Downloading and synchronizing packages. Click Cancel Download to abort.');
        joinShow('newgrf-progress-section', true); joinShow('newgrf-failure-section', false);
        getEl('newgrf-confirm-btn').disabled = true; getEl('newgrf-cancel-btn').textContent = 'Cancel Download';
        joinAnnounce('Download started.'); refreshJoinScrollCue();
        try {
            var options = Object.assign({}, joinOptions, { signal: joinAbort.signal, onProgress: function(progress) {
                if (token !== joinRun) return;
                joinState.progress = progress;
                var bar = getEl('newgrf-progress-bar');
                if (typeof progress.percent === 'number' && Number.isFinite(progress.percent)) bar.value = Math.max(0, Math.min(100, progress.percent)); else bar.removeAttribute('value');
                joinText('newgrf-progress-label', progress.message || progress.stage || 'Checking NewGRF packages…');
                joinText('newgrf-progress-detail', (progress.currentPackage || '') + ' · ' + formatBytes(progress.bytesDownloaded || 0) + ' / ' + formatBytes(progress.totalBytes || 0) + ' · ' + (progress.filesCompleted || 0) + ' / ' + (progress.totalFiles || 0));
                getEl('newgrf-cancel-btn').disabled = false;
                if (progress.stage !== lastStage && /flush|rescan|verif/i.test(progress.stage || '')) joinAnnounce(progress.message || 'Synchronization stage started.');
                lastStage = progress.stage; refreshJoinScrollCue();
            } });
            var result = await window.openttdNewGRF.executeRoomJoin(plan, options);
            if (token !== joinRun) return;
            joinAbort = null; joinState.result = result;
            if (result.ok) { getEl('newgrf-progress-bar').value = 100; joinAnnounce('NewGRF synchronization complete.'); joinFinish('completed', result); }
            else if (result.cancelled) { joinAnnounce('NewGRF synchronization cancelled.'); joinFinish('cancelled', result); }
            else if (result.stage === 'world_generation_changed') {
                joinState.phase = 'changed'; joinShow('newgrf-generation-banner', true); joinText('newgrf-generation-text', 'World generation changed: #' + result.previousGeneration + ' → #' + result.currentGeneration + '.');
                joinShow('newgrf-progress-section', false); joinScrollTop(); joinText('newgrf-consent-note', 'Server preset changed during download. Review the updated preset before continuing.');
                getEl('newgrf-cancel-btn').disabled = false; getEl('newgrf-cancel-btn').textContent = 'Cancel'; joinAnnounce('World generation changed. Review the updated preset.'); refreshJoinScrollCue();
            } else joinFailure(result);
        } catch (err) { if (token === joinRun) { joinAbort = null; joinFailure({ stage: 'failed', error: String(err.message || err), failedPackages: [] }); } }
    }
    function cancelNewGrfJoin() {
        if (!joinResolve) return;
        if (joinState.phase === 'executing' || joinState.phase === 'cancelling') {
            if (joinState.phase === 'cancelling') return;
            joinState.phase = 'cancelling'; joinCancelWork();
            joinText('newgrf-consent-note', 'Cancelling download and cleaning up temporary files…');
            getEl('newgrf-cancel-btn').disabled = true; getEl('newgrf-cancel-btn').textContent = 'Cancelling…'; return;
        }
        joinFinish('cancelled', joinState.result);
    }
    function bindJoinEvents() {
        var dialog = getEl('newgrf-join-dialog'); if (!dialog) return;
        var body = dialog.querySelector && dialog.querySelector('.dialog-body');
        if (body) body.addEventListener('scroll', updateJoinScrollCue);
        window.addEventListener('resize', refreshJoinScrollCue);
        dialog.addEventListener('close', function() { if (dialog.open || dialog._openttdJoinSessionId !== joinSessionId) return; dialog.returnValue = ''; syncCanvasCursorState(true); if (joinResolve) joinFinish('cancelled', joinState.result); });
        dialog.addEventListener('cancel', function(ev) { ev.preventDefault(); cancelNewGrfJoin(); });
        ['keydown', 'keyup', 'keypress', 'mousedown', 'mouseup', 'wheel'].forEach(function(name) { dialog.addEventListener(name, function(ev) { if (dialog.open) ev.stopPropagation(); }); });
        getEl('newgrf-close-btn').addEventListener('click', cancelNewGrfJoin);
        getEl('newgrf-cancel-btn').addEventListener('click', cancelNewGrfJoin);
        getEl('newgrf-confirm-btn').addEventListener('click', confirmNewGrfJoin);
        getEl('newgrf-review-updated-btn').addEventListener('click', function() { if (joinState.result && joinState.result.latestPlan) { joinManifest = joinState.result.latestPlan.manifest || joinState.result.latestManifest || joinManifest; renderJoinPlan(joinState.result.latestPlan); } });
        getEl('newgrf-retry-btn').addEventListener('click', async function() { if (manualImportRunning || (joinState.phase !== 'failed' && joinState.phase !== 'consent')) return; joinState.phase = 'preparing'; getEl('newgrf-retry-btn').disabled = true; var token = joinRun; if (needsRescanOnRetry && window.openttdNewGRF && typeof window.openttdNewGRF.rescanNewGRFs === 'function') { try { await window.openttdNewGRF.rescanNewGRFs(); if (token === joinRun) needsRescanOnRetry = false; } catch (_err) {} } if (token === joinRun) await prepareJoin(token); });
        getEl('newgrf-manual-import-btn').addEventListener('click', function() { var section = getEl('newgrf-manual-import-section'); var opening = section ? section.hidden : true; var failed = joinState.result && joinState.result.failedPackages || []; if (opening) window.dispatchEvent(new CustomEvent('openttd:request-manual-newgrf-import', { detail: { manifest: joinManifest, failedPackages: failed } })); setManualOpen(opening); if (opening) { joinShow('newgrf-manual-hint', true); joinText('newgrf-manual-hint', 'Import .grf or .tar files locally, then try again.'); updateManualControls(); getEl('newgrf-manual-file-input').focus(); } refreshJoinScrollCue(); });
        getEl('newgrf-manual-import-form').addEventListener('submit', handleManualNewGrfImport);
        getEl('newgrf-manual-file-input').addEventListener('change', function() { this.removeAttribute('aria-invalid'); });
    }

    function bindEvents() {
        bindJoinEvents();
        bindAudioAndFullscreenControls();
        bindBrowserInputGuards();
        syncCanvasCursorState(false);
        if (typeof MutationObserver === 'function' && document.body) {
            var dialogObserver = new MutationObserver(function() { syncCanvasCursorState(false); });
            dialogObserver.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'] });
        }
        var openBtn = getEl('saves-open-btn');
        if (openBtn && typeof openBtn.addEventListener === 'function') {
            openBtn.addEventListener('click', openDialog);
        }
        var closeBtn = getEl('saves-close-btn');
        if (closeBtn && typeof closeBtn.addEventListener === 'function') {
            closeBtn.addEventListener('click', closeDialog);
        }
        var dialog = getEl('saves-dialog');
        if (dialog) {
            if (typeof dialog.addEventListener === 'function') {
                var body = dialog.querySelector && dialog.querySelector('.dialog-body');
        if (body) body.addEventListener('scroll', updateJoinScrollCue);
        window.addEventListener('resize', refreshJoinScrollCue);
        dialog.addEventListener('close', function() {
                    dialog.returnValue = '';
                    syncCanvasCursorState(true);
                });
                /* Isolate modal dialog input from Emscripten SDL2 global window bubble listeners
                 * without calling preventDefault(), preserving native <dialog> Esc and keyboard UX. */
                ['keydown', 'keyup', 'keypress', 'mousedown', 'mouseup', 'wheel'].forEach(function(evtName) {
                    dialog.addEventListener(evtName, function(ev) {
                        if (dialog.open && ev && typeof ev.stopPropagation === 'function') {
                            ev.stopPropagation();
                        }
                    });
                });
            }
            installLightDismissFallback(dialog);
        }
        var bookmarksOpenBtn = getEl('btn-bookmarks');
        if (bookmarksOpenBtn && typeof bookmarksOpenBtn.addEventListener === 'function') {
            bookmarksOpenBtn.addEventListener('click', openBookmarksDialog);
        }
        var bookmarksCloseBtn = getEl('bookmarks-close-btn');
        if (bookmarksCloseBtn && typeof bookmarksCloseBtn.addEventListener === 'function') {
            bookmarksCloseBtn.addEventListener('click', closeBookmarksDialog);
        }
        var bookmarksFooterCloseBtn = getEl('bookmarks-footer-close-btn');
        if (bookmarksFooterCloseBtn && typeof bookmarksFooterCloseBtn.addEventListener === 'function') {
            bookmarksFooterCloseBtn.addEventListener('click', closeBookmarksDialog);
        }
        var bookmarkForm = getEl('bookmark-add-form');
        if (bookmarkForm && typeof bookmarkForm.addEventListener === 'function') {
            bookmarkForm.addEventListener('submit', handleBookmarkSubmit);
        }
        var companyReserveForm = getEl('company-reserve-form');
        if (companyReserveForm && typeof companyReserveForm.addEventListener === 'function') {
            companyReserveForm.addEventListener('submit', handleCompanyReserveSubmit);
        }
        var companyReserveClearBtn = getEl('company-reserve-clear-btn');
        if (companyReserveClearBtn && typeof companyReserveClearBtn.addEventListener === 'function') {
            companyReserveClearBtn.addEventListener('click', handleCompanyReserveClear);
        }
        var bookmarksDialog = getEl('bookmarks-dialog');
        if (bookmarksDialog) {
            if (typeof bookmarksDialog.addEventListener === 'function') {
                bookmarksDialog.addEventListener('close', function() {
                    bookmarksDialog.returnValue = '';
                    syncCanvasCursorState(true);
                });
                ['keydown', 'keyup', 'keypress', 'mousedown', 'mouseup', 'wheel'].forEach(function(evtName) {
                    bookmarksDialog.addEventListener(evtName, function(ev) {
                        if (bookmarksDialog.open && ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
                    });
                });
            }
            installLightDismissFallback(bookmarksDialog);
        }
        var hud = getEl('save-hud');
        if (hud && typeof hud.addEventListener === 'function') {
            ['keydown', 'keyup', 'keypress', 'mousedown', 'mouseup', 'wheel'].forEach(function(evtName) {
                hud.addEventListener(evtName, function(ev) {
                    if (ev && typeof ev.stopPropagation === 'function') {
                        ev.stopPropagation();
                    }
                });
            });
        }
        var roomBanner = getEl('room-disconnect-banner');
        if (roomBanner && typeof roomBanner.addEventListener === 'function') {
            ['keydown', 'keyup', 'keypress', 'mousedown', 'mouseup', 'wheel'].forEach(function(evtName) {
                roomBanner.addEventListener(evtName, function(ev) {
                    if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
                });
            });
        }
        var roomRejoinBtn = getEl('btn-room-rejoin');
        if (roomRejoinBtn && typeof roomRejoinBtn.addEventListener === 'function') {
            roomRejoinBtn.addEventListener('click', function() { rejoinCurrentRoom(); });
        }
        var roomDismissBtn = getEl('btn-room-dismiss-banner');
        if (roomDismissBtn && typeof roomDismissBtn.addEventListener === 'function') {
            roomDismissBtn.addEventListener('click', hideRoomDisconnectBanner);
        }
        var refreshBtn = getEl('btn-refresh-saves');
        if (refreshBtn && typeof refreshBtn.addEventListener === 'function') {
            refreshBtn.addEventListener('click', function() {
                setFeedback('saves-list-feedback', '', '');
                refresh();
            });
        }
        var persistBtn = getEl('btn-request-persist');
        if (persistBtn && typeof persistBtn.addEventListener === 'function') {
            persistBtn.addEventListener('click', handleRequestPersist);
        }
        var importBtn = getEl('btn-import-save');
        if (importBtn && typeof importBtn.addEventListener === 'function') {
            importBtn.addEventListener('click', handleImportClick);
        }
        var reloadBtn = getEl('btn-reload-lock');
        if (reloadBtn && typeof reloadBtn.addEventListener === 'function') {
            reloadBtn.addEventListener('click', function() {
                if (typeof location !== 'undefined' && location && typeof location.reload === 'function') {
                    location.reload();
                }
            });
        }
        var warmBtn = getEl('btn-warm-offline');
        if (warmBtn && typeof warmBtn.addEventListener === 'function') {
            warmBtn.addEventListener('click', handleWarmCache);
        }
        var clearCacheBtn = getEl('btn-clear-cache');
        if (clearCacheBtn && typeof clearCacheBtn.addEventListener === 'function') {
            clearCacheBtn.addEventListener('click', handleClearCache);
        }
        if (typeof window !== 'undefined' && window && typeof window.addEventListener === 'function') {
            window.addEventListener('online', function() {
                renderOfflineStatus();
            });
            window.addEventListener('offline', function() {
                renderOfflineStatus();
            });
        }
        var canvas = getEl('canvas');
        if (canvas && typeof canvas.addEventListener === 'function') {
            canvas.addEventListener('click', function() {
                var dlg = getEl('saves-dialog');
                if (dlg && dlg.open) return;
                var bookmarksDlg = getEl('bookmarks-dialog');
                if (bookmarksDlg && bookmarksDlg.open) return;
                var joinDlg = getEl('newgrf-join-dialog');
                if (joinDlg && joinDlg.open) return;
                if (canvas.style && canvas.style.display === 'none') return;
                if (typeof canvas.focus === 'function') {
                    canvas.focus();
                }
            });
        }
    }

    /* Same rules as tools/stage-web-bundle.mjs: a source archive naming the exact commit. */
    function parseSourceArchiveUrl(rawUrl, commit) {
        if (typeof rawUrl !== 'string' || typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) return null;
        var url = new URL(rawUrl);
        if (url.protocol !== 'https:' || url.username || url.password || rawUrl.indexOf('#') !== -1) return null;
        if (!/\.(tar\.gz|tgz|tar\.xz|zip)$/i.test(url.pathname)) return null;
        if (/\/(tree|blob|heads|latest|refs)\//.test(url.pathname)) return null;
        if (!new RegExp('(^|[^0-9A-Fa-f])' + commit + '($|[^0-9A-Fa-f])').test(url.pathname)) return null;
        return url;
    }

    /* Point the footer at the exact source archive of the deployed build. */
    function bindCorrespondingSource() {
        var link = getEl('source-code-link');
        if (!link || typeof fetch !== 'function') return Promise.resolve();
        return getBuildManifest().then(function(manifest) {
            var source = manifest && manifest.corresponding_source;
            var url = source ? parseSourceArchiveUrl(source.url, source.commit) : null;
            if (!url) return;
            var commit = source.commit.slice(0, 12);
            link.href = url.href;
            if (source.dirty_working_tree === true) {
                link.title = 'Development build: base commit ' + commit + ' is not the exact source of this build';
                link.textContent = 'Base Commit Source (Dev Dirty Build, ' + commit + ')';
            } else {
                link.title = 'Source archive for this build (commit ' + commit + ')';
                link.textContent = 'Source Code (GPLv2, ' + commit + ')';
            }
        }).catch(function() {
            /* Unstaged or offline without a manifest: keep the repository link. */
        });
    }

    function init() {
        bindCorrespondingSource();
        installModuleHooks();
        bindEvents();
        registerServiceWorker();
        refresh();
        var currentLocation = typeof location !== 'undefined' && location ? location : null;
        var launchRoomId = currentLocation ? parseRoomLaunchHash(currentLocation.hash) : null;
        var lobbyLink = getEl('lobby-return-link');
        if (lobbyLink && currentLocation && (String(currentLocation.pathname || '').indexOf('/builds/') === 0 || launchRoomId)) {
            lobbyLink.hidden = false;
            lobbyLink.textContent = 'Servers';
        }
        if (launchRoomId) startLobbyRoomJoin(launchRoomId);
    }

    if (typeof window !== 'undefined' && window) {
        window.openttdWebShell = {
            openNewGrfJoinDialog: openNewGrfJoinDialog,
            parseRoomLaunchHash: parseRoomLaunchHash,
            startLobbyRoomJoin: startLobbyRoomJoin,
            rejoinCurrentRoom: rejoinCurrentRoom,
            handleManualNewGrfImport: handleManualNewGrfImport,
            confirmNewGrfJoin: confirmNewGrfJoin,
            cancelNewGrfJoin: cancelNewGrfJoin,
            closeNewGrfJoinDialog: cancelNewGrfJoin,
            getNewGrfJoinState: function() { var dialog = getEl('newgrf-join-dialog'); return { open: !!(dialog && dialog.open), phase: joinState.phase, plan: joinState.plan, progress: joinState.progress, result: joinState.result }; },
            init: init,
            refresh: refresh,
            openDialog: openDialog,
            closeDialog: closeDialog,
            handleStatus: handleStatus,
            handleImportClick: handleImportClick,
            handleRequestPersist: handleRequestPersist,
            refreshOfflineStatus: refreshOfflineStatus,
            computeOfflineReady: computeOfflineReady,
            handleWarmCache: handleWarmCache,
            handleClearCache: handleClearCache,
            announce: announce,
            formatBytes: formatBytes,
        };
    }

    init();
})();
