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
    var cloudState = {
        available: true,
        loading: false,
        busy: false,
        syncState: 'idle',
        quota: null,
        slots: [],
        slotParentRevisions: {},
        refreshGeneration: 0,
        lastUploadedSave: null,
        pendingConfirmation: null,
        lastError: null,
    };
    var CLOUD_DEFAULT_QUOTA_TEXT = '3 slots · max 25 MiB/slot · 2 revisions';
    var CLOUD_MAX_BYTES_PER_SLOT = 25 * 1024 * 1024;
    var lastAnnouncedState = null;
    var lastAnnouncedRelease = false;
    var swRegistration = null;
    var swRegisterStarted = false;
    var buildManifestPromise = null;
    var openmsxPrefetchStarted = false;
    var activeRoomCtx = null;
    var activeRoomManifest = null;
    var roomDisconnectTimer = null;
    var roomEverConnected = false;
    var roomRejoinRunning = false;
    var currentAuthUser = null;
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

    var authConfig = { require_account: false, registration_enabled: true, turnstile_enabled: false, turnstile_site_key: '' }, authGateLocked = false, offlineSolo = false, authGateMode = 'login', turnstileToken = '', turnstileWidgetId = null, turnstileWidgetTarget = null, turnstileWidgetMode = null, activeRoomContext = null;
    var refreshLandscapePrompt = function() {};
    function saveAuthProfile(user) {
        if (!user || user.account_type !== 'registered') return;
        var existing = readAuthProfile();
        if (existing && existing.user_id === user.user_id && existing.username === user.username && existing.display_name === user.display_name && existing.account_type === user.account_type) return;
        try { window.localStorage.setItem('openttd.auth.profile', JSON.stringify({ user_id: user.user_id, username: user.username, display_name: user.display_name, account_type: user.account_type, cached_at: Date.now() })); } catch (_err) {}
    }
    function readAuthProfile() { try { var p = JSON.parse(window.localStorage.getItem('openttd.auth.profile') || 'null'); return p && p.account_type === 'registered' && p.username ? p : null; } catch (_err) { return null; } }
    function updateAuthHud(user, offline) { var b=getEl('hud-account-badge'),s=getEl('btn-hud-signout'); if(b){b.textContent=user?(offline?'Offline: ':'')+(user.display_name||user.username||'Account'):'';b.hidden=!user;} if(s)s.hidden=!user||offline; }
    function syncRegistrationUi() { var allowReg=authConfig.registration_enabled!==false;if(getEl('btn-auth-tab-register'))getEl('btn-auth-tab-register').hidden=!allowReg;if(getEl('btn-cloud-register'))getEl('btn-cloud-register').hidden=!allowReg;if(!allowReg&&authGateMode==='register')setAuthGateMode('login'); }
    function openAuthGate(message, offlineMessage) { syncRegistrationUi();authGateLocked=Boolean(authConfig.require_account);var d=getEl('auth-gate-dialog'),closeButton=getEl('btn-auth-gate-close');if(closeButton)closeButton.hidden=authGateLocked;if(d)d.setAttribute('closedby',authGateLocked?'none':'any');if(typeof document!=='undefined'&&document&&document.body&&document.body.classList)document.body.classList.toggle('auth-gate-active',true);var bar=getEl('auth-gate-offline-bar'),offlineButton=getEl('btn-auth-offline-solo'),cached=readAuthProfile();if(bar)bar.hidden=!offlineMessage;if(offlineButton)offlineButton.hidden=!(navigator.onLine===false&&cached);if(getEl('auth-gate-offline-text'))getEl('auth-gate-offline-text').textContent=offlineMessage||'';if(message)setFeedback('auth-gate-feedback',message,'error');if(d&&!d.open){if(d.showModal)d.showModal();else d.open=true;}if(authConfig.turnstile_enabled)renderAuthTurnstile(); }
    function closeAuthGate() { authGateLocked=false;if(typeof document!=='undefined'&&document&&document.body&&document.body.classList)document.body.classList.toggle('auth-gate-active',false);var d=getEl('auth-gate-dialog');if(d&&d.open&&d.close)d.close();refreshLandscapePrompt(); }
    function setAuthGateMode(mode) { if(mode==='register'&&authConfig.registration_enabled===false)mode='login';authGateMode=mode==='register'?'register':'login';var r=authGateMode==='register';if(getEl('auth-gate-title'))getEl('auth-gate-title').textContent=r?'OpenTTD Overhaul — Register':'OpenTTD Overhaul — Sign In';if(getEl('btn-auth-tab-login'))getEl('btn-auth-tab-login').setAttribute('aria-selected',r?'false':'true');if(getEl('btn-auth-tab-register'))getEl('btn-auth-tab-register').setAttribute('aria-selected',r?'true':'false');if(getEl('auth-gate-confirm-group'))getEl('auth-gate-confirm-group').hidden=!r;if(getEl('auth-gate-username-hint'))getEl('auth-gate-username-hint').hidden=!r;if(getEl('btn-auth-gate-submit'))getEl('btn-auth-gate-submit').textContent=r?'Create Account':'Sign In';if(getEl('auth-gate-password'))getEl('auth-gate-password').autocomplete=r?'new-password':'current-password';if(turnstileWidgetId!==null&&window.turnstile&&window.turnstile.remove)window.turnstile.remove(turnstileWidgetId);turnstileWidgetId=null;turnstileWidgetTarget=null;turnstileWidgetMode=null;turnstileToken='';if(authConfig.turnstile_enabled)renderAuthTurnstile(); }
    async function renderAuthTurnstile() { if(!authConfig.turnstile_enabled||!authConfig.turnstile_site_key)return;if(getEl('auth-gate-turnstile-wrap'))getEl('auth-gate-turnstile-wrap').hidden=false;if(!window.turnstile){if(!window._openttdTsPromise)window._openttdTsPromise=new Promise(function(resolve){var s=document.createElement('script');s.src='https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';s.async=true;s.defer=true;s.onload=resolve;s.onerror=function(){window._openttdTsPromise=null;setFeedback('auth-gate-feedback','Could not load Cloudflare security verification. Check your connection and retry.','error');resolve();};(document.head||document.body).appendChild(s);});await window._openttdTsPromise;}if(!window.turnstile||!window.turnstile.render)return;var target=getEl('auth-gate-turnstile-widget'),mode=authGateMode==='register'?'register':'login';if(turnstileWidgetId!==null){if(turnstileWidgetTarget===target&&turnstileWidgetMode===mode)return;if(window.turnstile.remove)window.turnstile.remove(turnstileWidgetId);turnstileWidgetId=null;}turnstileWidgetTarget=target;turnstileWidgetMode=mode;turnstileWidgetId=window.turnstile.render(target,{sitekey:authConfig.turnstile_site_key,action:mode,theme:'dark',callback:function(t){turnstileToken=t||'';},'expired-callback':function(){turnstileToken='';},'error-callback':function(){turnstileToken='';}}); }
    function getAuthState(){return {user:currentAuthUser,config:Object.assign({},authConfig),locked:authGateLocked,offlineSolo:offlineSolo};}
    async function initAuthGate(){try{if(navigator.onLine===false)throw new Error('offline');var c=await fetch('/api/config',{credentials:'same-origin',cache:'no-store'});var cd=c&&c.ok?await c.json():null;if(!cd||!cd.auth)return getAuthState();var a=cd.auth;authConfig={require_account:!!(a&&a.require_account===true),registration_enabled:a&&a.registration_enabled!==false,turnstile_enabled:!!(a&&a.turnstile_enabled),turnstile_site_key:a&&a.turnstile_site_key||''};syncRegistrationUi();var m=await fetch('/api/auth/me',{credentials:'same-origin',cache:'no-store'});if(m.status===401){currentAuthUser=null;updateAuthHud(null);if(authConfig.require_account)openAuthGate();return getAuthState();}if(!m.ok){if(!authConfig.require_account)return getAuthState();throw new Error('offline');}var md=await m.json();currentAuthUser=md&&md.user||null;if(!currentAuthUser){if(authConfig.require_account)openAuthGate();return getAuthState();}saveAuthProfile(currentAuthUser);offlineSolo=false;updateAuthHud(currentAuthUser);closeAuthGate();return getAuthState();}catch(_e){var p=readAuthProfile();if(p){currentAuthUser=p;offlineSolo=true;updateAuthHud(p,true);closeAuthGate();}else if(navigator.onLine===false)openAuthGate('You are offline. Sign in once while online to enable offline solo play.','You are offline. Sign in once while online to enable offline solo play.');return getAuthState();}}
    async function handleAuthGateSubmit(e){if(e&&e.preventDefault)e.preventDefault();var username=String(getEl('auth-gate-username').value||'').trim(),password=String(getEl('auth-gate-password').value||''),confirm=String(getEl('auth-gate-password-confirm').value||'');if(authGateMode==='register'&&password!==confirm){setFeedback('auth-gate-feedback','Passwords do not match.','error');return null;}if(authConfig.turnstile_enabled&&!turnstileToken){setFeedback('auth-gate-feedback','Please complete the Cloudflare verification challenge.','error');return null;}try{var payload=authGateMode==='register'?{username:username,password:password,password_confirm:confirm,display_name:username}:{username:username,password:password};if(authConfig.turnstile_enabled)payload.turnstile_token=turnstileToken;var r=await fetch(authGateMode==='register'?'/api/auth/register':'/api/auth/login',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}),d=await cloudReadJson(r);if(!r||!r.ok||!d||!d.user)throw new Error(cloudErrorText(d,r,'Sign in failed.'));currentAuthUser=d.user;saveAuthProfile(d.user);offlineSolo=false;updateAuthHud(d.user);closeAuthGate();getEl('auth-gate-password').value='';getEl('auth-gate-password-confirm').value='';if(getEl('saves-dialog').open)await refreshCloudSaves({silent:true});return d;}catch(err){setFeedback('auth-gate-feedback',err.message||'Sign in failed.','error');return null;}finally{turnstileToken='';if(turnstileWidgetId!==null&&window.turnstile&&window.turnstile.reset)window.turnstile.reset(turnstileWidgetId);}}
    async function handleGlobalSignOut(){var s=readLobbySession(),cookieAuth=!s||!s.token||authConfig.require_account,options={method:'POST',credentials:'same-origin'};if(!cookieAuth&&s&&s.token)options.headers={Authorization:'Bearer '+s.token};try{var response=await fetch('/api/auth/logout',options);if(!response||(!response.ok&&response.status!==401))throw new Error('logout failed');}catch(_e){setFeedback('cloud-auth-feedback','Could not sign out right now; check your connection and try again.','error');setFeedback('auth-gate-feedback','Could not sign out right now; check your connection and try again.','error');return false;}currentAuthUser=null;offlineSolo=false;try{localStorage.removeItem('openttd.auth.profile');}catch(_e2){}clearLobbySession();resetCloudState();updateAuthHud(null);setCloudPanels('signed-out');if(authConfig.require_account)openAuthGate();return true;}

    function resolveBaseUrl() { return (typeof document !== 'undefined' && document && document.baseURI) ? document.baseURI : (typeof location !== 'undefined' && location && typeof location.href === 'string' ? location.href : 'http://localhost/'); }

    function getBuildManifest() {
        if (!buildManifestPromise) {
            buildManifestPromise = typeof fetch === 'function'
                ? fetch(new URL('./build-manifest.json', resolveBaseUrl()).href, { credentials: 'same-origin' }).then(function(res) {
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

    function reflectAudioPreference(options) {
        options = options || {};
        var button = getEl('btn-sound');
        var api = typeof window !== 'undefined' && window ? window.openttdAudio : null;
        var pref = null;
        try { pref = localStorage.getItem('openttd.audio.enabled'); } catch (_err) {}
        if (!button) return;
        if (pref === '0') {
            setSoundButton(button, 'off');
            if (!api || typeof api.getStatus !== 'function' || typeof api.setMuted !== 'function') return;
            var startedAt = Date.now();
            var attempts = 0;
            var muteWhenReady = function() {
                var enabled = false;
                try { enabled = localStorage.getItem('openttd.audio.enabled') !== '0'; } catch (_err) {}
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
        button.setAttribute('aria-busy', 'true');
        getBuildManifest().then(function(manifest) {
            return api.enableOpenSFX({ manifest: manifest, priority: options.priority });
        }).then(function(result) {
            var stillEnabled = false;
            try { stillEnabled = localStorage.getItem('openttd.audio.enabled') !== '0'; } catch (_err) { stillEnabled = true; }
            if (!stillEnabled) {
                if (api && typeof api.setMuted === 'function') Promise.resolve(api.setMuted(true)).catch(function() {});
                setSoundButton(button, 'off');
            } else if (result && result.ok) setSoundButton(button, 'on');
            else setSoundButton(button, 'unavailable', result && result.message ? result.message : 'OpenSFX is unavailable.');
        }).catch(function(err) {
            if (button.getAttribute('aria-pressed') !== 'true') setSoundButton(button, 'unavailable', err && err.message ? err.message : 'OpenSFX is unavailable.');
        }).finally(function() {
            button.removeAttribute('aria-busy');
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

    var deferredOpenSfxTimer = null;
    var deferredOpenSfxToken = 0;
    function bindMobileDrawer() {
        var menu = getEl('btn-mobile-menu'), close = getEl('btn-close-mobile-menu'), drawer = getEl('mobile-menu-drawer'), backdrop = getEl('mobile-menu-backdrop');
        if (!menu || !drawer) return;
        var touch = function() { return (window.openttdMobile && typeof window.openttdMobile.isTouchDevice === 'function' && window.openttdMobile.isTouchDevice()) || (window.matchMedia && window.matchMedia('(pointer: coarse)').matches); };
        var setOpen = function(open) {
            open = Boolean(open);
            drawer.classList.toggle('is-open', open); menu.setAttribute('aria-expanded', open ? 'true' : 'false');
            if (open) { drawer.setAttribute('role', 'dialog'); drawer.setAttribute('aria-modal', 'true'); if (backdrop) backdrop.hidden = false; if (close && close.focus) close.focus({ preventScroll: true }); }
            else { drawer.removeAttribute('role'); drawer.removeAttribute('aria-modal'); if (backdrop) backdrop.hidden = true; if (menu.focus) menu.focus(); }
        };
        menu.addEventListener('click', function() { setOpen(true); });
        if (close) close.addEventListener('click', function() { setOpen(false); });
        if (backdrop) backdrop.addEventListener('click', function() { setOpen(false); });
        ['lobby-return-link', 'saves-open-btn', 'btn-bookmarks'].forEach(function(id) { var el = getEl(id); if (el) el.addEventListener('click', function() { setOpen(false); }); });
        if (typeof document.addEventListener === 'function') document.addEventListener('keydown', function(event) {
            if (!drawer.classList.contains('is-open')) return;
            if (event.key === 'Escape') { setOpen(false); return; }
            if (event.key === 'Tab' && close) {
                var focusables = [close].concat(['lobby-return-link', 'saves-open-btn', 'btn-bookmarks', 'btn-sound', 'btn-music'].map(getEl).filter(function(el) { return el && !el.hidden && !el.disabled; }));
                var first = focusables[0], last = focusables[focusables.length - 1];
                if (event.shiftKey && (document.activeElement === first || event.target === first)) { if (event.preventDefault) event.preventDefault(); last.focus(); }
                else if (!event.shiftKey && (document.activeElement === last || event.target === last)) { if (event.preventDefault) event.preventDefault(); first.focus({ preventScroll: true }); }
            }
        });
        var storage = getEl('filesystem'), message = getEl('filesystem-message'), note = getEl('mobile-drawer-storage-note'), dot = menu.querySelector ? menu.querySelector('.mobile-menu-dot') : null;
        var mirror = function() { if (!note || !message) return; var visible = storage && storage.style.display === 'inline-flex' && !storage.hidden; note.textContent = visible ? message.textContent : ''; note.hidden = !visible; if (dot) dot.classList.toggle('has-warning', visible); };
        mirror(); if (typeof MutationObserver === 'function' && storage) new MutationObserver(mirror).observe(storage, { attributes: true, childList: true, subtree: true, characterData: true });
    }

    function bindLandscapePrompt() {
        var prompt = getEl('landscape-prompt'), enter = getEl('btn-landscape-enter'), dismiss = getEl('btn-landscape-dismiss');
        if (!prompt) return;
        var touch = function() { return (window.openttdMobile && typeof window.openttdMobile.isTouchDevice === 'function' && window.openttdMobile.isTouchDevice()) || (window.matchMedia && window.matchMedia('(pointer: coarse)').matches); };
        var landscape = function() { return window.innerWidth >= window.innerHeight || (window.matchMedia && window.matchMedia('(orientation: landscape)').matches); };
        var update = function() { var supported = document.fullscreenEnabled === true || document.webkitFullscreenEnabled === true; if (enter) enter.hidden = !supported; var dismissed = false; try { dismissed = sessionStorage.getItem('openttd.landscape.dismissed') === '1'; } catch (_err) {} prompt.hidden = !(touch() && !landscape() && !dismissed); };
        refreshLandscapePrompt = update;
        if (dismiss) dismiss.addEventListener('click', function() { try { sessionStorage.setItem('openttd.landscape.dismissed', '1'); } catch (_err) {} prompt.hidden = true; });
        if (enter) enter.addEventListener('click', function() { var target = document.documentElement || document.body; var result = target && typeof target.requestFullscreen === 'function' ? target.requestFullscreen() : (target && target.webkitRequestFullscreen ? target.webkitRequestFullscreen() : null); Promise.resolve(result).then(function() { if (screen.orientation && typeof screen.orientation.lock === 'function') return Promise.resolve(screen.orientation.lock('landscape')).catch(function() {}); }).catch(function() {}); prompt.hidden = true; });
        window.addEventListener('resize', update); window.addEventListener('orientationchange', update);
        if (window.matchMedia) { var media = window.matchMedia('(orientation: landscape)'); if (media.addEventListener) media.addEventListener('change', update); else if (media.addListener) media.addListener(update); }
        update();
    }

    function bindAudioAndFullscreenControls() {
        var soundButton = getEl('btn-sound');
        if (soundButton && typeof soundButton.addEventListener === 'function') {
            soundButton.addEventListener('click', function() {
                if (soundButton.getAttribute('aria-busy') === 'true' && soundButton.textContent === 'Sound: Loading…') {
                    if (deferredOpenSfxTimer !== null) { clearTimeout(deferredOpenSfxTimer); deferredOpenSfxTimer = null; deferredOpenSfxToken += 1; }
                    saveAudioPreference(false);
                    var loadingApi = typeof window !== 'undefined' && window ? window.openttdAudio : null;
                    if (loadingApi && typeof loadingApi.setMuted === 'function') Promise.resolve(loadingApi.setMuted(true)).catch(function() {});
                    setSoundButton(soundButton, 'off');
                    return;
                }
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
            var docFsEnabled = document.fullscreenEnabled === true || document.webkitFullscreenEnabled === true;
            var targetEl = document.documentElement || document.body;
            var hasRequestFs = Boolean(targetEl && (typeof targetEl.requestFullscreen === 'function' || typeof targetEl.webkitRequestFullscreen === 'function'));
            var fsSupported = Boolean(docFsEnabled && hasRequestFs);
            if (!fsSupported) {
                fullscreenButton.hidden = true;
                fullscreenButton.disabled = true;
            } else {
                var syncFullscreenButton = function() {
                    var active = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
                    var compact = window.innerWidth <= 720 || (window.openttdMobile && typeof window.openttdMobile.isTouchDevice === 'function' && window.openttdMobile.isTouchDevice());
                    fullscreenButton.textContent = compact ? (active ? 'Exit' : 'Full') : (active ? 'Exit fullscreen' : 'Fullscreen');
                    fullscreenButton.setAttribute('aria-label', active ? 'Exit fullscreen' : 'Toggle fullscreen');
                    fullscreenButton.setAttribute('aria-pressed', active ? 'true' : 'false');
                };
                fullscreenButton.addEventListener('click', function() {
                    var active = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
                    var work = active
                        ? (typeof document.exitFullscreen === 'function' ? document.exitFullscreen() : (typeof document.webkitExitFullscreen === 'function' ? document.webkitExitFullscreen() : null))
                        : (document.documentElement && typeof document.documentElement.requestFullscreen === 'function'
                            ? document.documentElement.requestFullscreen() : (document.documentElement && typeof document.documentElement.webkitRequestFullscreen === 'function' ? document.documentElement.webkitRequestFullscreen() : null));
                    Promise.resolve(work).then(function() { if (!active && screen.orientation && typeof screen.orientation.lock === 'function') return Promise.resolve(screen.orientation.lock('landscape')).catch(function() {}); }).catch(function() {});
                });
                if (typeof document.addEventListener === 'function') document.addEventListener('fullscreenchange', syncFullscreenButton);
                if (typeof document.addEventListener === 'function') document.addEventListener('webkitfullscreenchange', syncFullscreenButton);
                syncFullscreenButton();
            }
        }
    }

    var mobileControlsBound = false;
    function bindMobileControls() {
        if (mobileControlsBound) return;
        var mobile = typeof window !== 'undefined' && window ? window.openttdMobile : null;
        if (!mobile || typeof mobile.isTouchDevice !== 'function' || !mobile.isTouchDevice()) return;
        mobileControlsBound = true;
        var canvas = getEl('canvas');
        if (typeof mobile.installCanvasTouchBridge === 'function') mobile.installCanvasTouchBridge(canvas);
        var modeButton = getEl('btn-touch-mode');
        var keyboardButton = getEl('btn-mobile-kbd');
        var input = getEl('mobile-kbd-input');
        var placeBar = getEl('mobile-place-bar');
        var confirmBtn = getEl('btn-place-confirm');
        var cancelBtn = getEl('btn-place-cancel');
        if (typeof mobile.onPlacementPreviewChange === 'function' && placeBar) {
            mobile.onPlacementPreviewChange(function(state) {
                placeBar.hidden = !(state && state.active);
            });
        }
        if (confirmBtn) confirmBtn.addEventListener('click', function() {
            if (typeof mobile.confirmPendingPlacement === 'function') mobile.confirmPendingPlacement();
        });
        if (cancelBtn) cancelBtn.addEventListener('click', function() {
            if (typeof mobile.cancelPendingPlacement === 'function') mobile.cancelPendingPlacement();
        });
        if (modeButton) {
            modeButton.hidden = false;
            modeButton.setAttribute('aria-pressed', 'false');
            modeButton.addEventListener('click', function() {
                var build = modeButton.textContent !== 'Build';
                modeButton.textContent = build ? 'Build' : 'Pan';
                modeButton.setAttribute('aria-pressed', build ? 'true' : 'false');
                if (typeof mobile.setTouchMode === 'function') mobile.setTouchMode(build ? 'build' : 'pan');
            });
        }
        if (keyboardButton) keyboardButton.hidden = false;
        if (keyboardButton && input) keyboardButton.addEventListener('click', function() { input.blur(); input.focus(); resetSentinel(); });
        if (typeof mobile.onTextFocusChange === 'function' && input) mobile.onTextFocusChange(function(active) { if (active) input.focus(); else input.blur(); });
        if (input) {
            var KBD_SENTINEL = '\u200B';
            var handledDeleteInKeydown = false;
            var handledDeleteInBeforeInput = false;
            var scheduleDeleteFlagReset = function() {
                setTimeout(function() {
                    handledDeleteInKeydown = false;
                    handledDeleteInBeforeInput = false;
                }, 0);
            };
            var resetSentinel = function() {
                input.value = KBD_SENTINEL;
                if (typeof input.setSelectionRange === 'function') {
                    try { input.setSelectionRange(1, 1); } catch (err) {}
                }
            };
            input.addEventListener('focus', resetSentinel);
            var forwardText = function(event) {
                if (event && event.isComposing) return;
                var raw = String(input.value || '');
                if (raw === '') {
                    if (!handledDeleteInKeydown && !handledDeleteInBeforeInput && typeof mobile.sendKey === 'function') mobile.sendKey(1);
                } else {
                    var cleaned = raw.split(KBD_SENTINEL).join('');
                    if (cleaned && typeof mobile.sendTextInput === 'function') mobile.sendTextInput(cleaned);
                }
                handledDeleteInKeydown = false;
                handledDeleteInBeforeInput = false;
                resetSentinel();
            };
            input.addEventListener('input', forwardText);
            input.addEventListener('compositionend', forwardText);
            input.addEventListener('beforeinput', function(event) {
                if (event.inputType === 'deleteContentBackward') {
                    if (!handledDeleteInKeydown && typeof mobile.sendKey === 'function') {
                        handledDeleteInBeforeInput = true;
                        scheduleDeleteFlagReset();
                        if (typeof event.preventDefault === 'function') event.preventDefault();
                        mobile.sendKey(1);
                        resetSentinel();
                    }
                } else if (event.inputType === 'deleteContentForward') {
                    if (!handledDeleteInKeydown && typeof mobile.sendKey === 'function') {
                        handledDeleteInBeforeInput = true;
                        scheduleDeleteFlagReset();
                        if (typeof event.preventDefault === 'function') event.preventDefault();
                        mobile.sendKey(4);
                        resetSentinel();
                    }
                }
            });
            input.addEventListener('keyup', function() {
                handledDeleteInKeydown = false;
                handledDeleteInBeforeInput = false;
            });
            input.addEventListener('keydown', function(event) {
                if (event.isComposing) return;
                if (typeof mobile.sendKey !== 'function') return;
                if (event.key === 'Backspace' || event.key === 'Delete' || event.key === 'Enter' || event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    if (event.key === 'Backspace') { handledDeleteInKeydown = true; scheduleDeleteFlagReset(); mobile.sendKey(1); resetSentinel(); }
                    else if (event.key === 'Delete') { handledDeleteInKeydown = true; scheduleDeleteFlagReset(); mobile.sendKey(4); resetSentinel(); }
                    else if (event.key === 'Enter') { mobile.sendKey(2); input.blur(); }
                    else { mobile.sendKey(3); input.blur(); }
                }
            });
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
        var savesButton = getEl('saves-open-btn');
        var lobbyLink = getEl('lobby-return-link');
        if (state === null) {
            var roomSaveSection = getEl('room-save-section'); if (roomSaveSection) roomSaveSection.hidden = true;
            activeRoomContext = null;
            if (!hud) return;
            if (hud.removeAttribute) hud.removeAttribute('data-room-mode');
            else if (hud.dataset) delete hud.dataset.roomMode;
            if (badge) badge.hidden = true;
            if (savesButton) savesButton.textContent = 'Saves';
            return;
        }
        if (!hud) return;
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
        var sessionPayload = { expected_build_id: manifest.build_id, expected_world_generation: manifest.world_generation };
        if (ctx.rolePreference === 'spectator' || ctx.rolePreference === 'player') sessionPayload.role_preference = ctx.rolePreference;
        var sessionUrl = safeBase + '/api/rooms/' + encodeURIComponent(ctx.roomId) + '/sessions';
        var sessionOptions = { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: roomApiHeaders(ctx), body: JSON.stringify(sessionPayload) };
        var response = await fetcher(sessionUrl, sessionOptions);
        if (response && response.status === 401) {
            if (authConfig.require_account) { openAuthGate('Sign in required to join a multiplayer server.'); throw new Error('Sign in required to join a multiplayer server.'); }
            if (!ctx.authToken) {
                var authResponse = await fetcher(safeBase + '/api/auth/session', { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ display_name: ctx.playerName || 'WebPlayer' }) });
                var authData = authResponse && authResponse.ok ? await readRoomResponseJson(authResponse) : null;
                if (!authResponse || !authResponse.ok || !authData || typeof authData.token !== 'string' || !authData.token) throw new Error(authData && typeof authData.error === 'string' ? authData.error : 'Failed to create player session.');
                ctx.authToken = authData.token;
                try { if (window.sessionStorage) window.sessionStorage.setItem('openttd.lobby.session', JSON.stringify({ token: authData.token, user: authData.user })); } catch (_storageErr) {}
                response = await fetcher(sessionUrl, { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: roomApiHeaders(ctx), body: JSON.stringify(sessionPayload) });
            }
        }
        var data = response && response.ok ? await readRoomResponseJson(response) : null;
        if (response && response.status === 503) throw new Error('Server is starting or waking up. Please try again shortly.');
        if (!response || !response.ok || !data) {
            var errorData = data || (response ? await readRoomResponseJson(response) : null);
            throw new Error(errorData && typeof errorData.error === 'string' ? errorData.error : 'Failed to request a server session ticket.');
        }
        if (!window.openttdRoomSession || typeof window.openttdRoomSession.setSession !== 'function') throw new Error('Room connection router is unavailable.');
        window.openttdRoomSession.setSession({ roomId: ctx.roomId, gatewayBaseUrl: data.gateway_ws_url, queryTicket: data.query_ticket, joinTicket: data.join_ticket, logicalServer: '127.0.0.1:3979' });
        return { connectionString: '127.0.0.1:3979', clientName: ctx.playerName || '', role: data.role };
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
        activeRoomContext = { roomId: ctx.roomId, roomName: ctx.roomName || '', apiBase: validatedBase, inviteToken: ctx.inviteToken || '' };
        if (getEl('room-save-section')) getEl('room-save-section').hidden = false;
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
        var savesDialog = getEl('saves-dialog');
        if (savesDialog && savesDialog.open && (status.state === 'saved' || status.state === 'error')) {
            renderSavesList();
        }
        if (status.state === 'saved') {
            var syncError = getEl('syncfs-error');
            if (syncError && syncError.dataset && syncError.dataset.phase !== 'load') {
                syncError.textContent = '';
                syncError.style.display = 'none';
                delete syncError.dataset.phase;
            }
        }
        if (status.state === 'saved' && cloudState.syncState === 'synced') {
            setCloudSyncState('dirty');
        }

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
            updateCloudLocalSaveSelect([]);
            if (countEl) countEl.textContent = 'Storage initializing\u2026';
            if (scrollHintEl) {
                scrollHintEl.textContent = '';
                scrollHintEl.hidden = true;
            }
            listEl.appendChild(makeEl('li', 'saves-empty', 'Browser storage is still initializing.'));
            return;
        }

        var saves = api.listSaves();
        updateCloudLocalSaveSelect(saves);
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
                if (entry.persisted === false) {
                    var persistenceWarning = makeEl('div', 'badge save-persistence-warning', 'In memory only — not saved to browser storage!');
                    persistenceWarning.setAttribute('role', 'status');
                    main.appendChild(metaRow);
                    main.appendChild(persistenceWarning);
                } else if (entry.persisted === true) {
                    metaRow.appendChild(makeEl('span', 'save-persistence-ok', ' · Saved locally'));
                    main.appendChild(metaRow);
                } else {
                    main.appendChild(metaRow);
                }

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

    function readLobbySession() {
        try {
            if (!window || !window.sessionStorage) return null;
            var raw = window.sessionStorage.getItem('openttd.lobby.session');
            if (!raw) return null;
            var session = JSON.parse(raw);
            return session && typeof session.token === 'string' && session.token
                ? { token: session.token, user: session.user || null }
                : null;
        } catch (_err) {
            return null;
        }
    }

    function isRegisteredCloudSession(session) {
        return Boolean(session && typeof session.token === 'string' && session.token && session.user &&
            (session.user.account_type === 'registered' || (typeof session.user.username === 'string' && session.user.username.length > 0)));
    }

    function readCloudSession() {
        var session = readLobbySession();
        if (currentAuthUser && currentAuthUser.account_type === 'registered') return { token: '', user: currentAuthUser, cookie: true };
        return isRegisteredCloudSession(session) ? session : null;
    }

    function clearRegisteredCloudSession() {
        if (readCloudSession()) clearLobbySession();
    }

    function cloudParentStorageKey(userId) { return 'openttd.cloud.parents.' + userId; }

    function readPersistedCloudParents(userId) {
        var key = cloudParentStorageKey(userId);
        try {
            var raw = window.localStorage && window.localStorage.getItem(key);
            if (raw) { var parsed = JSON.parse(raw); if (parsed && typeof parsed === 'object') return parsed; }
        } catch (_err) { /* Fall through to memory for restricted storage environments. */ }
        return cloudState.slotParentRevisions || {};
    }

    function writePersistedCloudParent(userId, slot, revisionId) {
        var parents = readPersistedCloudParents(userId);
        parents[slot] = revisionId || '';
        cloudState.slotParentRevisions = parents;
        try { if (window.localStorage) window.localStorage.setItem(cloudParentStorageKey(userId), JSON.stringify(parents)); } catch (_err) { /* Memory copy remains available. */ }
    }

    function clearPersistedCloudParent(userId, slot) { writePersistedCloudParent(userId, slot, ''); }

    function writeLobbySession(session) {
        try {
            if (!window || !window.sessionStorage || !session || typeof session.token !== 'string') return false;
            window.sessionStorage.setItem('openttd.lobby.session', JSON.stringify({ token: session.token, user: session.user || null }));
            return true;
        } catch (_err) {
            return false;
        }
    }

    function clearLobbySession() {
        try {
            if (window && window.sessionStorage) window.sessionStorage.removeItem('openttd.lobby.session');
        } catch (_err) {
            /* Session storage may be disabled by the browser. */
        }
    }

    function setCloudSyncState(state, customText) {
        var labels = {
            idle: 'Not synced',
            uploading: 'Uploading…',
            restoring: 'Restoring…',
            synced: 'Synced to cloud',
            dirty: 'Local changes not uploaded',
            conflict: 'Conflict detected',
            error: 'Cloud sync failed',
            offline: 'Offline — unavailable',
            restored: 'Restored from cloud',
        };
        cloudState.syncState = Object.prototype.hasOwnProperty.call(labels, state) ? state : 'error';
        var status = getEl('storage-cloud-state-text');
        if (status) status.textContent = customText || labels[cloudState.syncState];
    }

    function base64UrlEncodeUtf8(value) {
        var bytes = new TextEncoder().encode(String(value));
        var binary = '';
        for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
        return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    }

    function sha256HexPureJs(input) {
        var K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
        var h=[0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19], data=Array.from(input), bitLen=data.length*8;
        data.push(128); while (data.length % 64 !== 56) data.push(0);
        var hi=Math.floor(bitLen/0x100000000), lo=bitLen>>>0; [hi,lo].forEach(function(v){data.push(v>>>24,v>>>16&255,v>>>8&255,v&255);});
        function rr(x,n){return (x>>>n)|(x<<(32-n));}
        for(var off=0;off<data.length;off+=64){var w=new Array(64); for(var i=0;i<16;i++) w[i]=((data[off+i*4]<<24)|(data[off+i*4+1]<<16)|(data[off+i*4+2]<<8)|data[off+i*4+3])>>>0;
            for(i=16;i<64;i++){var a=w[i-15],b=w[i-2],s0=rr(a,7)^rr(a,18)^(a>>>3),s1=rr(b,17)^rr(b,19)^(b>>>10);w[i]=(w[i-16]+s0+w[i-7]+s1)>>>0;}
            var A=h[0],B=h[1],C=h[2],D=h[3],E=h[4],F=h[5],G=h[6],H=h[7];
            for(i=0;i<64;i++){var S1=rr(E,6)^rr(E,11)^rr(E,25),ch=(E&F)^(~E&G),t1=(H+S1+ch+K[i]+w[i])>>>0,S0=rr(A,2)^rr(A,13)^rr(A,22),maj=(A&B)^(A&C)^(B&C),t2=(S0+maj)>>>0;H=G;G=F;F=E;E=(D+t1)>>>0;D=C;C=B;B=A;A=(t1+t2)>>>0;}
            [A,B,C,D,E,F,G,H].forEach(function(v,i){h[i]=(h[i]+v)>>>0;});}
        return h.map(function(v){return v.toString(16).padStart(8,'0');}).join('');
    }

    function computeSha256Hex(uint8Array) {
        if (typeof crypto === 'undefined' || !crypto || !crypto.subtle || typeof crypto.subtle.digest !== 'function') {
            return Promise.resolve(sha256HexPureJs(uint8Array));
        }
        return crypto.subtle.digest('SHA-256', uint8Array).then(function(digest) {
            return Array.prototype.map.call(new Uint8Array(digest), function(byte) {
                return byte.toString(16).padStart(2, '0');
            }).join('');
        }).catch(function() {
            return null;
        });
    }

    function updateCloudLocalSaveSelect(saves) {
        var select = getEl('cloud-local-save-select');
        if (!select) return;
        clearChildren(select);
        var entries = Array.isArray(saves) ? saves : [];
        if (entries.length === 0) {
            var empty = makeEl('option', '', 'No local savegames');
            empty.value = '';
            empty.disabled = true;
            select.appendChild(empty);
        } else {
            for (var i = 0; i < entries.length; i++) {
                var entry = entries[i];
                var option = makeEl('option', '', entry.name || entry.path || 'Savegame');
                option.value = entry.path || entry.name || '';
                select.appendChild(option);
            }
        }
        var uploadButton = getEl('btn-cloud-upload');
        if (uploadButton) uploadButton.disabled = entries.length === 0 || cloudState.busy;
    }

    function cloudRevisionDescription(revision) {
        if (!revision) return 'No saved revision';
        return (revision.save_name || 'Unnamed save') + ' · ' + formatBytes(revision.size_bytes || 0) +
            ' · ' + formatTimestamp(revision.created_at) + ' · ' + (revision.build_id || 'dev');
    }

    function makeCloudAction(label, handler, className) {
        var button = makeEl('button', className || 'btn-secondary btn-small', label);
        button.type = 'button';
        button.addEventListener('click', handler);
        return button;
    }

    function renderCloudRevision(slotNumber, revision, label) {
        var row = makeEl('div', 'cloud-revision-row');
        var details = makeEl('span', 'cloud-revision-details');
        details.appendChild(makeEl('strong', 'cloud-rev-name', label + ': ' + (revision.save_name || 'Unnamed save')));
        details.appendChild(makeEl('span', 'cloud-rev-meta', ' · ' + formatBytes(revision.size_bytes || 0) + ' · ' + formatTimestamp(revision.created_at) + ' · ' + (revision.build_id || 'dev')));
        row.appendChild(details);
        var actions = makeEl('div', 'cloud-revision-actions');
        actions.appendChild(makeCloudAction('Restore', function() {
            handleCloudRestore(slotNumber, revision.revision_id, revision.save_name, revision.sha256, revision.metadata || {});
        }));
        actions.appendChild(makeCloudAction('Delete revision', function() {
            requestCloudConfirmation('Delete revision ' + (revision.save_name || 'Unnamed save') + ' from Cloud Slot ' + slotNumber + '?', function() { handleCloudDeleteRevision(slotNumber, revision.revision_id); });
        }));
        row.appendChild(actions);
        return row;
    }

    function requestCloudConfirmation(message, actionFn) {
        var bar=getEl('cloud-confirm-bar'), text=getEl('cloud-confirm-text'), cancel=getEl('btn-cloud-confirm-cancel'), yes=getEl('btn-cloud-confirm-yes');
        if (!bar || !yes || !cancel) return actionFn();
        cloudState.pendingConfirmation=actionFn; text.textContent=message; bar.hidden=false; cancel.focus();
    }

    function cancelCloudConfirmation() {
        cloudState.pendingConfirmation = null;
        var bar = getEl('cloud-confirm-bar');
        var text = getEl('cloud-confirm-text');
        if (bar) bar.hidden = true;
        if (text) text.textContent = '';
    }

    function renderCloudSlots() {
        var list = getEl('cloud-slots-list');
        if (!list) return;
        clearChildren(list);
        var slots = Array.isArray(cloudState.slots) ? cloudState.slots : [];
        for (var i = 0; i < slots.length; i++) {
            (function(slot) {
                var li = makeEl('li', 'cloud-slot-row');
                var heading = makeEl('div', 'cloud-slot-heading');
                var state = slot.state || 'empty';
                var titleState = state.charAt(0).toUpperCase() + state.slice(1);
                var title = makeEl('strong', '', 'Slot ' + slot.slot + ' ');
                var badge = makeEl('span', 'cloud-slot-badge', titleState);
                badge.setAttribute('data-state', state);
                title.appendChild(badge);
                heading.appendChild(title);
                if (state !== 'empty') heading.appendChild(makeCloudAction('Delete slot', function() { requestCloudConfirmation('Delete Cloud Slot ' + slot.slot + ' (' + (slot.current && slot.current.save_name || 'empty') + ') and all its revisions? This cannot be undone.', function() { handleCloudDeleteSlot(slot.slot); }); }));
                li.appendChild(heading);

                var revisions = makeEl('div', 'cloud-slot-revisions');
                if (slot.current) revisions.appendChild(renderCloudRevision(slot.slot, slot.current, 'Current'));
                else revisions.appendChild(makeEl('div', 'save-row-meta', 'No cloud save in this slot.'));
                (Array.isArray(slot.backups) ? slot.backups : []).forEach(function(revision) {
                    revisions.appendChild(renderCloudRevision(slot.slot, revision, 'Previous revision'));
                });
                (Array.isArray(slot.conflicts) ? slot.conflicts : []).forEach(function(conflict) {
                    var box = makeEl('div', 'cloud-conflict-box');
                    box.appendChild(makeEl('strong', '', 'Conflict detected'));
                    box.appendChild(makeEl('div', 'cloud-revision-details', 'Current: ' + cloudRevisionDescription(slot.current)));
                    box.appendChild(makeEl('div', 'cloud-revision-details', 'Conflict copy: ' + cloudRevisionDescription(conflict)));
                    var conflictActions = makeEl('div', 'cloud-conflict-actions');
                    conflictActions.appendChild(makeCloudAction('Keep current', function() {
                        requestCloudConfirmation('Keep current save and permanently delete conflict copy ' + conflict.save_name + ' in Cloud Slot ' + slot.slot + '?', function() { handleCloudResolveConflict(slot.slot, conflict.revision_id, 'keep_current'); });
                    }));
                    conflictActions.appendChild(makeCloudAction('Use conflict copy', function() {
                        handleCloudResolveConflict(slot.slot, conflict.revision_id, 'use_conflict');
                    }));
                    conflictActions.appendChild(makeCloudAction('Restore conflict', function() {
                        handleCloudRestore(slot.slot, conflict.revision_id, conflict.save_name, conflict.sha256, conflict.metadata || {});
                    }));
                    box.appendChild(conflictActions);
                    revisions.appendChild(box);
                });
                li.appendChild(revisions);
                list.appendChild(li);
            })(slots[i]);
        }
        list.hidden = false;
    }

    function setCloudPanels(mode, session) {
        var offline = getEl('cloud-offline-banner');
        var accountBar = getEl('cloud-account-bar');
        var authForm = getEl('cloud-auth-form');
        var uploadForm = getEl('cloud-upload-form');
        var slotsList = getEl('cloud-slots-list');
        if (offline) offline.hidden = mode !== 'offline';
        if (accountBar) accountBar.hidden = mode !== 'signed-in';
        if (authForm) authForm.hidden = mode !== 'signed-out';
        if (uploadForm) uploadForm.hidden = mode !== 'signed-in';
        if (slotsList && mode !== 'signed-in') slotsList.hidden = true;
        if (mode === 'signed-in') {
            var account = session && session.user || {};
            var label = account.display_name || account.username || 'account';
            var accountText = getEl('cloud-account-text');
            if (accountText) accountText.textContent = 'Signed in as ' + label;
        }
    }

    function cloudReadJson(response) {
        if (!response || typeof response.json !== 'function') return Promise.resolve({});
        return response.json().catch(function() { return {}; });
    }

    function cloudErrorText(data, response, fallback) {
        if (data && typeof data.error === 'string' && data.error) return data.error;
        if (data && typeof data.message === 'string' && data.message) return data.message;
        return fallback || ('Cloud save request failed' + (response && response.status ? ' (' + response.status + ')' : '.') );
    }

    function cloudQuotaSummary(quota) {
        if (!quota || typeof quota !== 'object') return CLOUD_DEFAULT_QUOTA_TEXT;
        var slots = Number.isFinite(quota.max_slots) ? quota.max_slots : 3;
        var bytes = Number.isFinite(quota.max_bytes_per_slot) ? quota.max_bytes_per_slot : CLOUD_MAX_BYTES_PER_SLOT;
        var revisions = Number.isFinite(quota.max_revisions_per_slot) ? quota.max_revisions_per_slot : 2;
        var used = Number.isFinite(quota.used_slots) ? quota.used_slots : 0;
        var usedBytes = Number.isFinite(quota.total_bytes_used) ? quota.total_bytes_used : 0;
        var maxTotalBytes = Number.isFinite(quota.max_total_bytes) ? quota.max_total_bytes : slots * bytes;
        return used + '/' + slots + ' slots · ' + formatBytes(usedBytes) + ' / ' + formatBytes(maxTotalBytes) + ' · ' + revisions + ' revisions/slot';
    }

    async function refreshCloudSaves(options) {
        options = options || {};
        var silent = options.silent === true;
        var myGen = ++cloudState.refreshGeneration;
        var localApi = getStorageApi();
        if (localApi && typeof localApi.listSaves === 'function') {
            try { updateCloudLocalSaveSelect(localApi.listSaves()); }
            catch (_listErr) { updateCloudLocalSaveSelect([]); }
        } else {
            updateCloudLocalSaveSelect([]);
        }

        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            cloudState.available = false;
            cloudState.loading = false;
            setCloudPanels('offline');
            setCloudSyncState('offline');
            if (!silent) setFeedback('cloud-saves-feedback', '', '');
            return null;
        }

        var session = readCloudSession();
        if (!session) {
            cloudState.available = true;
            cloudState.loading = false;
            cloudState.quota = null;
            cloudState.slots = [];
            cloudState.slotParentRevisions = {};
            setCloudPanels('signed-out');
            var quotaText = getEl('cloud-quota-text');
            if (quotaText) quotaText.textContent = CLOUD_DEFAULT_QUOTA_TEXT;
            setCloudSyncState('idle');
            if (!silent) setFeedback('cloud-saves-feedback', '', '');
            return null;
        }

        if (typeof fetch !== 'function') {
            cloudState.available = false;
            cloudState.lastError = 'Cloud saves are unavailable in this browser.';
            setCloudPanels('signed-in', session);
            setCloudSyncState('error');
            if (!silent) setFeedback('cloud-saves-feedback', cloudState.lastError, 'error');
            return null;
        }

        cloudState.available = true;
        cloudState.loading = true;
        setCloudPanels('signed-in', session);
        if (!silent) setFeedback('cloud-saves-feedback', 'Loading cloud saves…', 'pending');
        try {
            var response = await fetch('/api/cloud-saves', {
                method: 'GET',
                credentials: 'same-origin',
                headers: session.token ? { Authorization: 'Bearer ' + session.token } : {},
                cache: 'no-store',
            });
            if (myGen !== cloudState.refreshGeneration) return null;
            var data = await cloudReadJson(response);
            if (myGen !== cloudState.refreshGeneration) return null;
            if (response.status === 401 || (response.status === 403 && data && data.code === 'REGISTERED_ACCOUNT_REQUIRED')) {
                handleCloudAuthExpired(); return null;
            }
            if (!response || response.status !== 200) {
                throw new Error(cloudErrorText(data, response, 'Failed to load cloud saves.'));
            }
            cloudState.quota = data && data.quota || null;
            cloudState.slots = data && Array.isArray(data.slots) ? data.slots : [];
            cloudState.slotParentRevisions = readPersistedCloudParents(session.user.user_id);
            cloudState.lastError = null;
            var quotaEl = getEl('cloud-quota-text');
            if (quotaEl) quotaEl.textContent = cloudQuotaSummary(cloudState.quota);
            setCloudPanels('signed-in', session);
            renderCloudSlots();
            var hasConflicts = cloudState.slots.some(function(slot) {
                return Array.isArray(slot.conflicts) && slot.conflicts.length > 0;
            });
            if (hasConflicts) setCloudSyncState('conflict');
            else if (cloudState.syncState === 'conflict' || cloudState.syncState === 'offline') setCloudSyncState('idle');
            if (!silent) setFeedback('cloud-saves-feedback', '', '');
            return data;
        } catch (err) {
            if (myGen !== cloudState.refreshGeneration) return null;
            cloudState.lastError = err && err.message ? err.message : String(err);
            setCloudPanels('signed-in', session);
            setCloudSyncState('error');
            if (!silent) setFeedback('cloud-saves-feedback', cloudState.lastError, 'error');
            return null;
        } finally {
            if (myGen === cloudState.refreshGeneration) cloudState.loading = false;
        }
    }

    async function handleCloudAuthSubmit(mode, event) {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        if (mode !== 'register') mode = 'login';
        if (mode === 'register' && authConfig.registration_enabled === false) { setFeedback('cloud-saves-feedback', 'Account registration is disabled on this server.', 'error'); return null; }
        if (authConfig.turnstile_enabled) { if (getEl('saves-dialog') && getEl('saves-dialog').open) getEl('saves-dialog').close(); setAuthGateMode(mode); openAuthGate(); return null; }
        if (authConfig.require_account) { if (mode === 'register') setAuthGateMode('register'); openAuthGate(); return null; }
        var confirmInput=getEl('cloud-password-confirm-input'),confirmGroup=getEl('cloud-password-confirm-group');if(mode==='register'&&confirmGroup&&confirmGroup.hidden){confirmGroup.hidden=false;if(confirmInput&&confirmInput.focus)confirmInput.focus();return null;}if(confirmGroup)confirmGroup.hidden=mode!=='register';
        var usernameInput = getEl('cloud-username-input');
        var passwordInput = getEl('cloud-password-input');
        var username = usernameInput ? String(usernameInput.value || '').trim() : '';
        var password = passwordInput ? String(passwordInput.value || '') : '';
        if(mode==='register'&&confirmInput&&password!==String(confirmInput.value||'')){setFeedback('cloud-saves-feedback','Passwords do not match.','error');return null;}
        if (!username || !password) {
            setFeedback('cloud-saves-feedback', 'Enter a username and password.', 'error');
            return null;
        }
        var signInButton = getEl('btn-cloud-signin');
        var registerButton = getEl('btn-cloud-register');
        if (signInButton) signInButton.disabled = true;
        if (registerButton) registerButton.disabled = true;
        setFeedback('cloud-saves-feedback', mode === 'register' ? 'Registering account…' : 'Signing in…', 'pending');
        try {
            var response = await fetch(mode === 'register' ? '/api/auth/register' : '/api/auth/login', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(mode === 'register'
                    ? { username: username, password: password, password_confirm: String(confirmInput&&confirmInput.value||''), display_name: username }
                    : { username: username, password: password }),
            });
            var data = await cloudReadJson(response);
            if (!response || !response.ok || !data || (!data.user && (!data.token || typeof data.token !== 'string'))) {
                throw new Error(cloudErrorText(data, response, 'Sign in failed.'));
            }
            var session = { token: data.token || '', user: data.user || null };
            if(data.user){currentAuthUser=data.user;saveAuthProfile(data.user);updateAuthHud(data.user);}else if(session.token&&!writeLobbySession(session))throw new Error('Browser session storage is unavailable.');
            if (passwordInput) passwordInput.value = '';
            await refreshCloudSaves({ silent: true });
            setFeedback('cloud-saves-feedback', 'Signed in to cloud saves.', 'ok');
            announce('Signed in to cloud saves.');
            return data;
        } catch (err) {
            var message = err && err.message ? err.message : String(err);
            setCloudSyncState('error');
            setFeedback('cloud-saves-feedback', message, 'error');
            return null;
        } finally {
            if (signInButton) signInButton.disabled = false;
            if (registerButton) registerButton.disabled = false;
        }
    }

    function handleCloudAuthExpired(message) {
        cloudState.refreshGeneration++;
        clearRegisteredCloudSession();
        currentAuthUser = null;
        updateAuthHud(null);
        try { localStorage.removeItem('openttd.auth.profile'); } catch (_e) {}
        resetCloudState();
        setCloudPanels('signed-out');
        setCloudSyncState('idle');
        setFeedback('cloud-saves-feedback', message || 'Session expired. Sign in to access cloud saves.', 'error');
        if (authConfig.require_account === true) openAuthGate(message || 'Session expired. Sign in again.');
    }

    function resetCloudState() {
        cloudState.loading=false; cloudState.busy=false; cloudState.quota=null; cloudState.slots=[]; cloudState.slotParentRevisions={}; cloudState.lastError=null;
        cancelCloudConfirmation();
        var list=getEl('cloud-slots-list'); if(list) clearChildren(list);
    }

    async function handleCloudSignOut() { return handleGlobalSignOut(); }

    async function handleCloudUploadSubmit(event) {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        if (cloudState.busy) return null;
        var api = getStorageApi();
        var select = getEl('cloud-local-save-select');
        var slotSelect = getEl('cloud-slot-select');
        var savePath = select && select.value;
        var slot = slotSelect ? Number(slotSelect.value || 1) : 1;
        var session = readCloudSession();
        if (!savePath || !api || typeof api.exportSave !== 'function' || !session) return null;
        cloudState.busy = true;
        setCloudSyncState('uploading');
        setFeedback('cloud-saves-feedback', 'Uploading savegame…', 'pending');
        var progress = getEl('cloud-transfer-progress');
        if (progress) { progress.hidden = false; progress.removeAttribute('value'); }
        var uploadButton = getEl('btn-cloud-upload');
        if (uploadButton) uploadButton.disabled = true;
        try {
            var exported = await api.exportSave(savePath);
            if (!exported || !exported.bytes) throw new Error('The local savegame could not be exported.');
            var bytes = exported.bytes instanceof Uint8Array ? exported.bytes : new Uint8Array(exported.bytes);
            var quotaLimit = cloudState.quota && Number.isFinite(cloudState.quota.max_bytes_per_slot)
                ? cloudState.quota.max_bytes_per_slot : CLOUD_MAX_BYTES_PER_SLOT;
            if (bytes.byteLength > quotaLimit) {
                throw new Error('This savegame exceeds the ' + formatBytes(quotaLimit) + ' cloud slot limit.');
            }
            var metadata = exported.metadata || {};
            var filename = exported.filename || savePath;
            var metaObj = { build_id: metadata.build_id, newgrfs: Array.isArray(metadata.newgrfs) ? metadata.newgrfs.slice() : [], exported_at: metadata.exported_at || null };
            var totalNewgrfCount = metaObj.newgrfs.length;
            var encodedMeta = base64UrlEncodeUtf8(JSON.stringify(metaObj));
            while (encodedMeta.length > 4096 && metaObj.newgrfs.length) { metaObj.newgrfs.pop(); metaObj.newgrfs_truncated = true; metaObj.newgrf_count = totalNewgrfCount; encodedMeta = base64UrlEncodeUtf8(JSON.stringify(metaObj)); }
            var headers = {
                'Content-Type': 'application/octet-stream',
                'X-Save-Name': encodeURIComponent(filename),
                'X-Save-Build-Id': metadata.build_id || 'dev',
                'X-Parent-Revision': cloudState.slotParentRevisions[slot] || '',
                'X-Save-Sha256': metadata.sha256 || '',
                'X-Save-Meta': encodedMeta,
            };
            if (session && session.token) headers.Authorization = 'Bearer ' + session.token;
            var response = await fetch('/api/cloud-saves/slots/' + slot, {
                method: 'PUT', credentials: 'same-origin', headers: headers, body: bytes,
            });
            var data = await cloudReadJson(response);
            if (response && (response.status === 200 || response.status === 201)) {
                if (data && data.revision && data.revision.revision_id) writePersistedCloudParent(session.user.user_id, slot, data.revision.revision_id);
                cloudState.lastUploadedSave = { path: savePath, sha256: metadata.sha256 || '', filename: filename };
                cloudState.busy = false;
                if (progress) progress.hidden = true;
                await refreshCloudSaves({ silent: true });
                var hasConflicts = cloudState.slots.some(function(item) { return Array.isArray(item.conflicts) && item.conflicts.length > 0; });
                setCloudSyncState(hasConflicts ? 'conflict' : 'synced');
                var success = 'Uploaded ' + filename + ' to Cloud Slot ' + slot + '.';
                setFeedback('cloud-saves-feedback', success, 'ok');
                announce(success);
                return data;
            }
            if (response && response.status === 409 && data && data.code === 'CLOUD_SAVE_CONFLICT') {
                setCloudSyncState('conflict');
                cloudState.busy = false;
                if (progress) progress.hidden = true;
                await refreshCloudSaves({ silent: true });
                setCloudSyncState('conflict');
                var conflictText = 'Conflict detected in Slot ' + slot + ': both saves were preserved. Choose which revision to keep.';
                setFeedback('cloud-saves-feedback', conflictText, 'error');
                announce(conflictText);
                return data;
            }
            if (response && response.status === 401) { handleCloudAuthExpired(); return null; }
            if (response && response.status === 403 && data && data.code === 'REGISTERED_ACCOUNT_REQUIRED') { handleCloudAuthExpired(); return null; }
            throw new Error(cloudErrorText(data, response, 'Cloud upload failed.'));
        } catch (err) {
            var message = err && err.message ? err.message : String(err);
            setCloudSyncState('error');
            setFeedback('cloud-saves-feedback', message, 'error');
            return null;
        } finally {
            cloudState.busy = false;
            if (progress) progress.hidden = true;
            if (uploadButton) uploadButton.disabled = false;
            updateCloudLocalSaveSelect(api && typeof api.listSaves === 'function' ? api.listSaves() : []);
        }
    }

    async function handleCloudRestore(slot, revisionId, fallbackName, expectedSha256, meta) {
        if (cloudState.busy) return null;
        var session = readCloudSession();
        var api = getStorageApi();
        if (!session || !api || typeof api.importSave !== 'function') {
            setFeedback('cloud-saves-feedback', 'Cloud restore is unavailable until cloud sign in and local storage are ready.', 'error');
            return null;
        }
        cloudState.busy = true;
        setCloudSyncState('restoring');
        setFeedback('cloud-saves-feedback', 'Restoring cloud save…', 'pending');
        var progress = getEl('cloud-transfer-progress');
        if (progress) { progress.hidden = false; progress.removeAttribute('value'); }
        try {
            var response = await fetch('/api/cloud-saves/slots/' + slot + '/revisions/' + encodeURIComponent(revisionId) + '/download', {
                method: 'GET',
                credentials: 'same-origin',
                headers: session && session.token ? { Authorization: 'Bearer ' + session.token } : {},
                cache: 'no-store',
            });
            if (response && response.status === 401) { handleCloudAuthExpired(); return null; }
            if (response && response.status === 403) {
                var authErrorData = await cloudReadJson(response);
                if (authErrorData && authErrorData.code === 'REGISTERED_ACCOUNT_REQUIRED') { handleCloudAuthExpired(); return null; }
                throw new Error(cloudErrorText(authErrorData, response, 'Cloud save download failed.'));
            }
            if (!response || !response.ok) {
                var errorData = await cloudReadJson(response);
                throw new Error(cloudErrorText(errorData, response, 'Cloud save download failed.'));
            }
            var bytes = new Uint8Array(await response.arrayBuffer());
            var headerSha = response.headers && response.headers.get('X-Save-Sha256');
            if (!/^[a-f0-9]{64}$/i.test(String(headerSha || ''))) {
                throw new Error('Cloud save verification failed: missing SHA-256 checksum header.');
            }
            if (expectedSha256 && String(expectedSha256).toLowerCase() !== String(headerSha).toLowerCase()) {
                throw new Error('Cloud save verification failed: checksum mismatch with slot metadata.');
            }
            var expected = String(headerSha);
            var actual = await computeSha256Hex(bytes);
            if (!actual || actual.toLowerCase() !== expected.toLowerCase()) {
                throw new Error('Cloud save verification failed. The downloaded save was not imported.');
            }
            var headerName = response.headers && response.headers.get('X-Save-Name');
            var saveName = fallbackName || 'cloud-save.sav';
            if (headerName) {
                try { saveName = decodeURIComponent(headerName); }
                catch (_decodeErr) { saveName = fallbackName || 'cloud-save.sav'; }
            }
            var result = await api.importSave(saveName, bytes, Object.assign({}, meta || {}, {
                build_id: response.headers && response.headers.get('X-Save-Build-Id') || (meta && meta.build_id) || 'dev',
                sha256: expected || actual || '',
                cloud_slot: slot,
                cloud_revision_id: revisionId,
            }));
            if (result && result.ok === false) throw new Error(result.error || 'The cloud save could not be restored.');
            renderSavesList();
            var restoredName = result && result.filename || saveName;
            setFeedback('cloud-saves-feedback', 'Restored ' + restoredName + ' to local storage.', 'ok');
            var hasConflicts = cloudState.slots.some(function(item) {
                return Array.isArray(item.conflicts) && item.conflicts.length > 0;
            });
            var slotObj = cloudState.slots.find(function(item) { return Number(item.slot) === Number(slot); });
            var isCurrent = Boolean(slotObj && slotObj.current && revisionId === slotObj.current.revision_id);
            if (isCurrent) writePersistedCloudParent(session.user.user_id, slot, revisionId);
            setCloudSyncState(isCurrent ? (hasConflicts ? 'conflict' : 'synced') : 'restored', isCurrent ? null : 'Restored backup/conflict locally');
            announce('Restored ' + restoredName + ' to local storage.');
            return result;
        } catch (err) {
            var message = err && err.message ? err.message : String(err);
            setCloudSyncState('error');
            setFeedback('cloud-saves-feedback', message, 'error');
            return null;
        } finally {
            cloudState.busy = false;
            if (progress) progress.hidden = true;
            updateCloudLocalSaveSelect(api && typeof api.listSaves === 'function' ? api.listSaves() : []);
        }
    }

    async function handleCloudResolveConflict(slot, revisionId, action) {
        if (cloudState.busy) return null;
        var session = readCloudSession();
        if (!session) return null;
        cloudState.busy = true;
        setFeedback('cloud-saves-feedback', 'Resolving cloud conflict…', 'pending');
        try {
            var response = await fetch('/api/cloud-saves/slots/' + slot + '/conflicts/' + encodeURIComponent(revisionId) + '/resolve', {
                method: 'POST',
                credentials: 'same-origin',
                headers: Object.assign({ 'Content-Type': 'application/json' }, session && session.token ? { Authorization: 'Bearer ' + session.token } : {}),
                body: JSON.stringify({ action: action }),
            });
            var data = await cloudReadJson(response);
            if (response && response.status === 401) { handleCloudAuthExpired(); return null; }
            if (response && response.status === 403 && data && data.code === 'REGISTERED_ACCOUNT_REQUIRED') { handleCloudAuthExpired(); return null; }
            if (!response || !response.ok) throw new Error(cloudErrorText(data, response, 'Could not resolve the cloud conflict.'));
            cloudState.busy = false;
            await refreshCloudSaves({ silent: true });
            var resultingSlot = cloudState.slots.find(function(item) { return Number(item.slot) === Number(slot); });
            if (action === 'use_conflict') {
                if (resultingSlot && resultingSlot.current) writePersistedCloudParent(session.user.user_id, slot, resultingSlot.current.revision_id); else clearPersistedCloudParent(session.user.user_id, slot);
            }
            var hasConflicts = cloudState.slots.some(function(item) {
                return Array.isArray(item.conflicts) && item.conflicts.length > 0;
            });
            setCloudSyncState(hasConflicts ? 'conflict' : 'idle');
            var message = action === 'keep_current' ? 'Kept the current cloud save in Slot ' + slot + '.' : 'Used the conflict copy in Slot ' + slot + '.';
            setFeedback('cloud-saves-feedback', message, 'ok');
            announce(message);
            return data;
        } catch (err) {
            var message = err && err.message ? err.message : String(err);
            setCloudSyncState('error');
            setFeedback('cloud-saves-feedback', message, 'error');
            return null;
        } finally {
            cloudState.busy = false;
        }
    }

    async function handleCloudDeleteSlot(slot) {
        if (cloudState.busy) return null;
        var session = readCloudSession();
        if (!session) return null;
        cloudState.busy = true;
        try {
            var response = await fetch('/api/cloud-saves/slots/' + slot, {
                method: 'DELETE', credentials: 'same-origin', headers: session && session.token ? { Authorization: 'Bearer ' + session.token } : {},
            });
            var data = await cloudReadJson(response);
            if (response && response.status === 401) { handleCloudAuthExpired(); return null; }
            if (response && response.status === 403 && data && data.code === 'REGISTERED_ACCOUNT_REQUIRED') { handleCloudAuthExpired(); return null; }
            if (!response || !response.ok) throw new Error(cloudErrorText(data, response, 'Could not delete the cloud slot.'));
            clearPersistedCloudParent(session.user.user_id, slot);
            cloudState.busy = false;
            await refreshCloudSaves({ silent: true });
            setCloudSyncState(cloudState.slots.some(function(item) { return item.conflicts && item.conflicts.length; }) ? 'conflict' : 'idle');
            setFeedback('cloud-saves-feedback', 'Deleted Cloud Slot ' + slot + '.', 'ok');
            return data;
        } catch (err) {
            var message = err && err.message ? err.message : String(err);
            setCloudSyncState('error');
            setFeedback('cloud-saves-feedback', message, 'error');
            return null;
        } finally {
            cloudState.busy = false;
        }
    }

    async function handleCloudDeleteRevision(slot, revisionId) {
        if (cloudState.busy) return null;
        var session = readCloudSession();
        if (!session) return null;
        var priorSlot = cloudState.slots.find(function(item) { return Number(item.slot) === Number(slot); });
        var deletedWasCurrent = Boolean(priorSlot && priorSlot.current && priorSlot.current.revision_id === revisionId);
        cloudState.busy = true;
        try {
            var response = await fetch('/api/cloud-saves/slots/' + slot + '/revisions/' + encodeURIComponent(revisionId), {
                method: 'DELETE', credentials: 'same-origin', headers: session && session.token ? { Authorization: 'Bearer ' + session.token } : {},
            });
            var data = await cloudReadJson(response);
            if (response && response.status === 401) { handleCloudAuthExpired(); return null; }
            if (response && response.status === 403 && data && data.code === 'REGISTERED_ACCOUNT_REQUIRED') { handleCloudAuthExpired(); return null; }
            if (!response || !response.ok) throw new Error(cloudErrorText(data, response, 'Could not delete the cloud revision.'));
            cloudState.busy = false;
            await refreshCloudSaves({ silent: true });
            var updatedSlot = cloudState.slots.find(function(item) { return Number(item.slot) === Number(slot); });
            if (deletedWasCurrent) {
                if (updatedSlot && updatedSlot.current) writePersistedCloudParent(session.user.user_id, slot, updatedSlot.current.revision_id); else clearPersistedCloudParent(session.user.user_id, slot);
            }
            setCloudSyncState(cloudState.slots.some(function(item) { return item.conflicts && item.conflicts.length; }) ? 'conflict' : 'idle');
            setFeedback('cloud-saves-feedback', 'Deleted cloud save revision from Slot ' + slot + '.', 'ok');
            return data;
        } catch (err) {
            var message = err && err.message ? err.message : String(err);
            setCloudSyncState('error');
            setFeedback('cloud-saves-feedback', message, 'error');
            return null;
        } finally {
            cloudState.busy = false;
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
            var base = new URL(resolveBaseUrl());
            Promise.resolve(navigator.serviceWorker.register(new URL('./sw.js', base).href, { scope: new URL('./', base).pathname })).then(function(reg) {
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
        if (dialog.open) refreshCloudSaves();
    }

    function closeDialog() {
        cancelCloudConfirmation();
        var dialog = getEl('saves-dialog');
        if (dialog && dialog.open && typeof dialog.close === 'function') {
            dialog.close();
        }
    }

    var openmsxActivationStarted = false;
    var mobileGuiScaleApplied = false;
    function activateOpenMSX() {
        if (openmsxActivationStarted) return;
        var button = getEl('btn-music');
        var api = typeof window !== 'undefined' && window ? window.openttdMusic : null;
        if (!api || typeof api.enableOpenMSX !== 'function') return;
        openmsxActivationStarted = true;
        getBuildManifest().then(function(manifest) {
                return api.enableOpenMSX({ manifest: manifest });
            }).then(function(result) {
                if (result && result.ok) {
                    var currentApi = typeof window !== 'undefined' && window ? window.openttdMusic : null;
                    var on = Boolean(currentApi && typeof currentApi.getStatus === 'function' && currentApi.getStatus().enabled);
                    if (button) {
                        button.textContent = on ? 'Music: On' : 'Music: Off';
                        button.setAttribute('aria-pressed', on ? 'true' : 'false');
                    }
                    return;
                }
                openmsxActivationStarted = false;
                if (button) { button.textContent = 'Music: Off'; button.setAttribute('aria-pressed', 'false'); }
            }).catch(function(err) {
                if (button) { button.title = err && err.message || 'OpenMSX is unavailable.'; button.textContent = 'Music: Off'; button.setAttribute('aria-pressed', 'false'); }
                openmsxActivationStarted = false;
            });
        if (button) button.textContent = 'Music: Loading…';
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
            activateOpenMSX();
            var savedAudioOff = false; try { savedAudioOff = localStorage.getItem('openttd.audio.enabled') === '0'; } catch (_err) {}
            var audioApi = typeof window !== 'undefined' && window ? window.openttdAudio : null;
            if (savedAudioOff) reflectAudioPreference();
            else if (!audioApi || typeof audioApi.isOpenSfxCached !== 'function') reflectAudioPreference();
            else {
                Promise.resolve(audioApi.isOpenSfxCached()).then(function(cached) {
                    if (cached) reflectAudioPreference();
                    else {
                        var soundBtn = getEl('btn-sound');
                        setSoundButton(soundBtn, 'loading', 'Loading OpenSFX in background…');
                        if (soundBtn) soundBtn.setAttribute('aria-busy', 'true');
                        var token = ++deferredOpenSfxToken;
                        var deferredStarted = false;
                        var runDeferredOpenSfx = function() {
                            if (deferredStarted || token !== deferredOpenSfxToken) return;
                            deferredStarted = true;
                            if (deferredOpenSfxTimer !== null) { clearTimeout(deferredOpenSfxTimer); deferredOpenSfxTimer = null; }
                            var currentBtn = getEl('btn-sound');
                            if (currentBtn) currentBtn.removeAttribute('aria-busy');
                            var audioStillEnabled = true;
                            try { audioStillEnabled = localStorage.getItem('openttd.audio.enabled') !== '0'; } catch (_err) {}
                            if (audioStillEnabled) reflectAudioPreference({ priority: 'low' });
                        };
                        var musicApi = typeof window !== 'undefined' && window ? window.openttdMusic : null;
                        if (isSavedMusicEnabled() && musicApi && typeof musicApi.whenTitleAudioReady === 'function') {
                            deferredOpenSfxTimer = setTimeout(runDeferredOpenSfx, 3500);
                            Promise.resolve(musicApi.whenTitleAudioReady()).then(runDeferredOpenSfx).catch(runDeferredOpenSfx);
                        } else {
                            deferredOpenSfxTimer = setTimeout(runDeferredOpenSfx, 500);
                        }
                    }
                }).catch(function() { reflectAudioPreference(); });
            }
            if (typeof navigator !== 'undefined' && navigator && navigator.serviceWorker && navigator.serviceWorker.controller) {
                setTimeout(function() {
                    try {
                        var sw = navigator.serviceWorker && navigator.serviceWorker.controller;
                        if (sw) sw.postMessage({ type: 'WARM_CACHE', background: true });
                    } catch (_err) {}
                }, 4000);
            }
            bindMobileControls();
            var mobile = typeof window !== 'undefined' && window ? window.openttdMobile : null;
            if (mobile && typeof mobile.isTouchDevice === 'function' && mobile.isTouchDevice() && !mobileGuiScaleApplied && Math.min(window.innerWidth || 9999, window.innerHeight || 9999) <= 640 && typeof mobile.setGuiScale === 'function') {
                var scaleAttempts = 0;
                var lastAutoScale = null;
                var savedAutoScale = null;
                try {
                    var savedAutoScaleValue = parseInt(localStorage.getItem('openttd.mobile.lastAutoScale'), 10);
                    if (savedAutoScaleValue === 100 || savedAutoScaleValue === 150) savedAutoScale = savedAutoScaleValue;
                } catch (_err) {}
                var targetScale = function() { return (window.innerHeight || 0) > 480 ? -150 : -100; };
                var applyMobileScale = function() {
                    if (mobileGuiScaleApplied || scaleAttempts >= 20) return;
                    scaleAttempts += 1;
                    var initialScale = targetScale();
                    var applied = mobile.setGuiScale(initialScale);
                    if (applied > 0) {
                        var wantedPos = Math.abs(initialScale);
                        if (applied !== wantedPos && savedAutoScale === applied) applied = mobile.setGuiScale(wantedPos);
                        mobileGuiScaleApplied = true;
                        lastAutoScale = initialScale;
                        if (applied === wantedPos) {
                            try { localStorage.setItem('openttd.mobile.lastAutoScale', String(wantedPos)); } catch (_err) {}
                        }
                    }
                    else if (scaleAttempts < 20) setTimeout(applyMobileScale, 250);
                };
                setTimeout(applyMobileScale, 250);
                var adjustMobileScale = function() {
                    if (!mobileGuiScaleApplied || !mobile.isTouchDevice()) return;
                    var target = targetScale();
                    var current = typeof mobile.getGuiScale === 'function' ? mobile.getGuiScale() : lastAutoScale;
                    if (current === lastAutoScale && target !== lastAutoScale) {
                        var applied = mobile.setGuiScale(target);
                        if (applied > 0) {
                            lastAutoScale = target;
                            if (applied === Math.abs(target)) {
                                try { localStorage.setItem('openttd.mobile.lastAutoScale', String(Math.abs(target))); } catch (_err) {}
                            }
                        }
                    }
                };
                window.addEventListener('resize', adjustMobileScale);
                window.addEventListener('orientationchange', adjustMobileScale);
            }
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
        bindMobileDrawer();
        bindLandscapePrompt();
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
        var cloudRefreshBtn = getEl('btn-refresh-cloud');
        if (cloudRefreshBtn && typeof cloudRefreshBtn.addEventListener === 'function') {
            cloudRefreshBtn.addEventListener('click', function() { refreshCloudSaves(); });
        }
        var cloudAuthForm = getEl('cloud-auth-form');
        if (cloudAuthForm && typeof cloudAuthForm.addEventListener === 'function') {
            cloudAuthForm.addEventListener('submit', function(event) { handleCloudAuthSubmit('login', event); });
        }
        var cloudRegisterBtn = getEl('btn-cloud-register');
        if (cloudRegisterBtn && typeof cloudRegisterBtn.addEventListener === 'function') {
            cloudRegisterBtn.addEventListener('click', function(event) { handleCloudAuthSubmit('register', event); });
        }
        var cloudConfirmYes = getEl('btn-cloud-confirm-yes');
        var cloudConfirmCancel = getEl('btn-cloud-confirm-cancel');
        if (cloudConfirmYes) cloudConfirmYes.addEventListener('click', function() { var action=cloudState.pendingConfirmation; cloudState.pendingConfirmation=null; var bar=getEl('cloud-confirm-bar'); if(bar) bar.hidden=true; if(action) action(); });
        if (cloudConfirmCancel) cloudConfirmCancel.addEventListener('click', function() { cloudState.pendingConfirmation=null; var bar=getEl('cloud-confirm-bar'); if(bar) bar.hidden=true; });
        var cloudSignOutBtn = getEl('btn-cloud-signout');
        if (cloudSignOutBtn && typeof cloudSignOutBtn.addEventListener === 'function') {
            cloudSignOutBtn.addEventListener('click', handleCloudSignOut);
        }
        var cloudTogglePasswordBtn = getEl('btn-cloud-toggle-password');
        if (cloudTogglePasswordBtn && typeof cloudTogglePasswordBtn.addEventListener === 'function') {
            cloudTogglePasswordBtn.addEventListener('click', function() {
                var passwordInput = getEl('cloud-password-input');
                if (!passwordInput) return;
                var showPassword = passwordInput.type === 'password';
                passwordInput.type = showPassword ? 'text' : 'password';
                cloudTogglePasswordBtn.setAttribute('aria-pressed', showPassword ? 'true' : 'false');
                cloudTogglePasswordBtn.setAttribute('aria-label', showPassword ? 'Hide password' : 'Show password');
                cloudTogglePasswordBtn.textContent = showPassword ? 'Hide' : 'Show';
            });
        }
        var authDialog=getEl('auth-gate-dialog');if(authDialog){['keydown','keyup','keypress','mousedown','mouseup','wheel'].forEach(function(name){authDialog.addEventListener(name,function(e){if(authDialog.open&&e&&e.stopPropagation)e.stopPropagation();});});authDialog.addEventListener('cancel',function(e){if(authGateLocked&&e&&e.preventDefault)e.preventDefault();});authDialog.addEventListener('close',function(){if(authGateLocked){if(authDialog.showModal)authDialog.showModal();else authDialog.open=true;}});}
        var authClose=getEl('btn-auth-gate-close');if(authClose)authClose.addEventListener('click',closeAuthGate);
        var authForm=getEl('auth-gate-form');if(authForm)authForm.addEventListener('submit',handleAuthGateSubmit);
        var loginTab=getEl('btn-auth-tab-login'),registerTab=getEl('btn-auth-tab-register');if(loginTab)loginTab.addEventListener('click',function(){setAuthGateMode('login');});if(registerTab)registerTab.addEventListener('click',function(){setAuthGateMode('register');});
        var authToggle=getEl('btn-auth-gate-toggle-password');if(authToggle)authToggle.addEventListener('click',function(){var i=getEl('auth-gate-password');i.type=i.type==='password'?'text':'password';authToggle.textContent=i.type==='password'?'Show':'Hide';});
        var hudSignout=getEl('btn-hud-signout');if(hudSignout)hudSignout.addEventListener('click',handleGlobalSignOut);var roomSaveButton=getEl('btn-download-room-save');if(roomSaveButton)roomSaveButton.addEventListener('click',downloadCurrentRoomSave);
        var retryAuth=getEl('btn-auth-retry-online');if(retryAuth)retryAuth.addEventListener('click',initAuthGate);var soloAuth=getEl('btn-auth-offline-solo');if(soloAuth)soloAuth.addEventListener('click',function(){offlineSolo=true;closeAuthGate();});
        window.addEventListener('storage',function(e){if(!e||e.key!=='openttd.auth.profile')return;if(!e.newValue){currentAuthUser=null;updateAuthHud(null);if(authConfig.require_account)openAuthGate();}else{var next=null;try{next=JSON.parse(e.newValue);}catch(_err){}if(currentAuthUser&&next&&next.user_id===currentAuthUser.user_id&&!offlineSolo)return;initAuthGate();}});
        var cloudUploadForm = getEl('cloud-upload-form');
        if (cloudUploadForm && typeof cloudUploadForm.addEventListener === 'function') {
            cloudUploadForm.addEventListener('submit', handleCloudUploadSubmit);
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
                var authDlg = getEl('auth-gate-dialog');
                if (authDlg && authDlg.open) return;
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
            canvas.addEventListener('pointerdown', function() {
                var authDlg = getEl('auth-gate-dialog');
                if (authDlg && authDlg.open) return;
                var dlg = getEl('saves-dialog');
                if (dlg && dlg.open) return;
                var bookmarksDlg = getEl('bookmarks-dialog');
                if (bookmarksDlg && bookmarksDlg.open) return;
                var joinDlg = getEl('newgrf-join-dialog');
                if (joinDlg && joinDlg.open) return;
                if (canvas.style && canvas.style.display === 'none') return;
                if (typeof canvas.focus === 'function') canvas.focus();
            });
        }
    }

    /* Same rules as tools/stage-web-bundle.mjs: a source archive naming the exact commit. */
    async function downloadCurrentRoomSave() {
        var f=getEl('room-save-feedback');try{if(!activeRoomContext)throw new Error('No multiplayer room is active.');var h={};if(activeRoomContext.inviteToken)h['X-Room-Invite']=activeRoomContext.inviteToken;var s=readLobbySession();if(s&&s.token)h.Authorization='Bearer '+s.token;var r=await fetch(activeRoomContext.apiBase+'/api/rooms/'+encodeURIComponent(activeRoomContext.roomId)+'/save',{method:'GET',credentials:'same-origin',cache:'no-store',headers:h});if(!r||!r.ok)throw new Error('Could not download the multiplayer server save.');var b=await r.blob(),cd=r.headers&&r.headers.get('Content-Disposition')||'',m=/filename\*?=(?:UTF-8''|\")?([^;\"]+)/i.exec(cd),name=m?decodeURIComponent(m[1]):(activeRoomContext.roomName||activeRoomContext.roomId)+'.sav',u=URL.createObjectURL(b),a=document.createElement('a');a.href=u;a.download=name;if(document.body&&typeof document.body.appendChild==='function')document.body.appendChild(a);if(typeof a.click==='function')a.click();if(typeof a.remove==='function')a.remove();else if(a.parentNode&&typeof a.parentNode.removeChild==='function')a.parentNode.removeChild(a);setTimeout(function(){URL.revokeObjectURL(u);},1000);if(f){f.hidden=false;f.textContent='Server save downloaded.';}return true;}catch(e){if(f){f.hidden=false;f.textContent=e.message||'Server save download failed.';}return false;}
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

    function bindLobbyOverlay() {
        var dialog = getEl('lobby-overlay-dialog'), frame = getEl('lobby-overlay-frame');
        function close() { if (dialog && dialog.open && typeof dialog.close === 'function') dialog.close(); var canvas = getEl('canvas'); if (canvas && canvas.focus) canvas.focus(); }
        function open(options) { options = options || {}; if (!dialog || !frame) return false; var src = '/lobby?embed=1'; if (options.invite) src += '#invite=' + encodeURIComponent(options.invite); frame.src = src; if (dialog.showModal) dialog.showModal(); else dialog.open = true; return true; }
        window.openttdLobby = { open: open, close: close, isOpen: function() { return Boolean(dialog && dialog.open); } };
        var back = [getEl('lobby-return-link'), getEl('btn-room-back-lobby')]; back.forEach(function(link) { if (link && link.addEventListener) link.addEventListener('click', function(e) { if (e && e.preventDefault) e.preventDefault(); open(); }); });
        var closeButton = getEl('btn-close-lobby-overlay'); if (closeButton && closeButton.addEventListener) closeButton.addEventListener('click', close);
        if (typeof window.addEventListener === 'function') window.addEventListener('message', function(event) {
            if (!frame || event.origin !== location.origin || event.source !== frame.contentWindow || !event.data || typeof event.data !== 'object') return;
            if (event.data.type === 'openttd:close-lobby') close();
            if (event.data.type === 'openttd:auth-changed') { if (event.data.signedIn === false) { currentAuthUser=null; offlineSolo=false; try { localStorage.removeItem('openttd.auth.profile'); } catch (_e) {} updateAuthHud(null); openAuthGate(); } else if (event.data.signedIn === true) initAuthGate(); }
            if (event.data.type === 'openttd:join-room' && typeof event.data.url === 'string' && /^\/builds\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/openttd\.html#room=[A-Za-z0-9_-]{4,64}$/.test(event.data.url)) {
                var target = new URL(event.data.url, location.origin);
                if (target.pathname === location.pathname && target.search === location.search) { location.assign(target.href); location.reload(); }
                else location.assign(target.href);
            }
        });
        var loc = typeof location !== 'undefined' ? location : null;
        if (loc && !parseRoomLaunchHash(loc.hash)) { var invite = ''; var hm = /(?:^#|&)invite=([^&]*)/.exec(String(loc.hash || '')); try { if (hm) invite = decodeURIComponent(hm[1]); } catch (_e) {} if (!invite && loc.search && typeof URLSearchParams === 'function') invite = new URLSearchParams(loc.search).get('invite') || ''; if (invite) open({ invite: invite }); }
    }
    function bindMusicButton() {
        var button = getEl('btn-music'); if (!button) return;
        var savedMusicEnabled = function() { try { return typeof localStorage === 'undefined' || localStorage.getItem('openttd.music.enabled') !== '0'; } catch (_e) { return true; } };
        var update = function() { var api = typeof window !== 'undefined' && window ? window.openttdMusic : null; var on = api && typeof api.getStatus === 'function' ? Boolean(api.getStatus().enabled) : savedMusicEnabled(); button.textContent = on ? 'Music: On' : 'Music: Off'; button.setAttribute('aria-pressed', on ? 'true' : 'false'); };
        button.addEventListener('click', function() {
            var api = typeof window !== 'undefined' && window ? window.openttdMusic : null;
            if (api && typeof api.setEnabled === 'function') {
                var isCurrentlyOn = Boolean(api.getStatus && api.getStatus().enabled);
                api.setEnabled(!isCurrentlyOn);
            }
            if (!openmsxActivationStarted) activateOpenMSX();
            update();
        });
        update();
    }

    function isSavedMusicEnabled() {
        try { return typeof localStorage === 'undefined' || localStorage.getItem('openttd.music.enabled') !== '0'; }
        catch (_err) { return true; }
    }

    function prefetchOpenMSXEarly() {
        if (openmsxPrefetchStarted || !isSavedMusicEnabled()) return;
        var api = typeof window !== 'undefined' && window ? window.openttdMusic : null;
        if (!api || typeof api.prefetchOpenMSX !== 'function') return;
        openmsxPrefetchStarted = true;
        getBuildManifest().then(function(manifest) {
            return api.prefetchOpenMSX({ manifest: manifest });
        }).catch(function() { openmsxPrefetchStarted = false; });
    }

    function init() {
        bindCorrespondingSource();
        bindLobbyOverlay();
        bindMusicButton();
        prefetchOpenMSXEarly();
        bindMobileControls();
        installModuleHooks();
        bindEvents();
        initAuthGate();
        registerServiceWorker();
        refresh();
        var currentLocation = typeof location !== 'undefined' && location ? location : null;
        var launchRoomId = currentLocation ? parseRoomLaunchHash(currentLocation.hash) : null;
        var lobbyLink = getEl('lobby-return-link');
        if (lobbyLink && currentLocation && (String(currentLocation.pathname || '') === '/' || String(currentLocation.pathname || '').indexOf('/builds/') === 0 || launchRoomId)) {
            lobbyLink.hidden = false;
            lobbyLink.textContent = 'Servers';
        }
        if (launchRoomId) startLobbyRoomJoin(launchRoomId);
    }

    if (typeof window !== 'undefined' && window) {
        window.openttdWebShell = {
            triggerOpenMsxPrefetch: prefetchOpenMSXEarly,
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
            setRoomHudState: setRoomHudState,
            refresh: refresh,
            openDialog: openDialog,
            closeDialog: closeDialog,
            handleStatus: handleStatus,
            refreshCloudSaves: refreshCloudSaves,
            initAuthGate: initAuthGate, openAuthGate: openAuthGate, closeAuthGate: closeAuthGate,
            setAuthGateMode: setAuthGateMode, handleAuthGateSubmit: handleAuthGateSubmit,
            handleGlobalSignOut: handleGlobalSignOut, downloadCurrentRoomSave: downloadCurrentRoomSave, getAuthState: getAuthState,
            handleCloudAuthSubmit: handleCloudAuthSubmit,
            handleCloudAuthExpired: handleCloudAuthExpired,
            handleCloudSignOut: handleCloudSignOut,
            handleCloudUploadSubmit: handleCloudUploadSubmit,
            handleCloudRestore: handleCloudRestore,
            handleCloudResolveConflict: handleCloudResolveConflict,
            handleCloudDeleteSlot: handleCloudDeleteSlot,
            handleCloudDeleteRevision: handleCloudDeleteRevision,
            readLobbySession: readLobbySession,
            writeLobbySession: writeLobbySession,
            clearLobbySession: clearLobbySession,
            setCloudSyncState: setCloudSyncState,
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
