/* OpenTTD Overhaul Web Shell Controller (Phase C1 & C3)
 * Manages the compact top-right save/offline HUD and the native modal
 * <dialog id="saves-dialog"> for storage persistence, lock visibility,
 * savegame inspection, export (.sav + .meta.json), safe new-slot import,
 * Service Worker registration, honest offline readiness verification, and
 * safe cache clearing (never deleting IndexedDB saves).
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
        var dialog = getEl('saves-dialog');
        var sr = (dialog && dialog.open) ? (getEl('dialog-sr-status') || getEl('sr-status')) : getEl('sr-status');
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
                persistedEl.textContent = 'Not guaranteed (may be evicted)';
            } else {
                persistedEl.textContent = 'Unsupported or unavailable';
            }
        }
        if (persistBtn) {
            persistBtn.disabled = status.persisted === true;
            persistBtn.textContent = status.persisted === true
                ? 'Persistent Storage Enabled'
                : 'Enable Persistent Storage';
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
                statusTextEl.textContent = 'Offline Ready (Siap Offline) \u2014 verified engine & OpenGFX assets are available offline.';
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

    function openDialog() {
        var dialog = getEl('saves-dialog');
        if (!dialog) return;
        refresh();
        if (!dialog.open && typeof dialog.showModal === 'function') {
            dialog.showModal();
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
    }

    function bindEvents() {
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
                dialog.addEventListener('close', function() {
                    dialog.returnValue = '';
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
        return fetch('./build-manifest.json', { credentials: 'same-origin' }).then(function(res) {
            return res && res.status === 200 ? res.json() : null;
        }).then(function(manifest) {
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
    }

    if (typeof window !== 'undefined' && window) {
        window.openttdWebShell = {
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
