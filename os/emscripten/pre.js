Module.arguments.push('-vsdl');

function resolveAssetBaseUrl() {
    return (typeof document !== 'undefined' && document && document.baseURI) ? document.baseURI : (typeof location !== 'undefined' && location ? location.href : 'http://localhost/');
}
if (typeof Module !== 'undefined' && Module) {
    var priorLocateFile = Module.locateFile;
    Module.locateFile = function(path, prefix) { return typeof priorLocateFile === 'function' ? priorLocateFile(path, resolveAssetBaseUrl()) : new URL(path, resolveAssetBaseUrl() || prefix).href; };
}

var openttdGatewayConfig = (function() {
    var DEFAULT_SERVER = '127.0.0.1:3979';
    var JOIN_REGEX = /^[0-9A-Za-z.:#_@\[\]-]{1,128}$/;
    var DEBUG_GLOBAL_REGEX = /^[0-9]$/;
    var DEBUG_TOKEN_REGEX = /^([a-z]+)=([0-9])$/;
    var ALLOWED_DEBUG_CATEGORIES = {
        driver: true,
        grf: true,
        map: true,
        misc: true,
        net: true,
        sprite: true,
        oldloader: true,
        yapf: true,
        fontcache: true,
        script: true,
        sl: true,
        gamelog: true,
        desync: true,
        yapfdesync: true,
        console: true,
        linkgraph: true,
        sound: true,
        command: true,
    };
    var IPV4_OCTETS_REGEX = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
    var HOST_PORT_REGEX = /^([0-9A-Za-z.-]+):([0-9]{1,5})$/;
    var IPV6_PORT_REGEX = /^\[([0-9A-Fa-f:]+)\]:([0-9]{1,5})$/;
    var IPV4_LIKE_LABEL_REGEX = /^(?:0[xX][0-9A-Fa-f]*|\d+)$/;
    var CONTROL_OR_SPACE_REGEX = /[\u0000-\u001f\u007f\s]/;

    var baseConfig =
        typeof window !== 'undefined' && window && window.OPENTTD_CONFIG && typeof window.OPENTTD_CONFIG === 'object'
            ? window.OPENTTD_CONFIG
            : null;
    var pageProtocol = typeof location !== 'undefined' && location ? location.protocol : '';
    var searchParams = null;
    if (typeof location !== 'undefined' && location && typeof location.search === 'string' && typeof URLSearchParams === 'function') {
        searchParams = new URLSearchParams(location.search);
    }

    function warn(msg) {
        if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
            console.warn('[openttd-config] ' + msg);
        }
    }

    function getRawParam(key) {
        if (searchParams && searchParams.has(key)) {
            return searchParams.get(key);
        }
        if (baseConfig && Object.prototype.hasOwnProperty.call(baseConfig, key)) {
            return baseConfig[key];
        }
        return undefined;
    }

    function parseStrictIpv4Octets(host) {
        var match = IPV4_OCTETS_REGEX.exec(host);
        if (!match) return null;
        var octets = [];
        for (var i = 1; i <= 4; i++) {
            var part = match[i];
            var octet = Number(part);
            if (!Number.isInteger(octet) || octet < 0 || octet > 255 || String(octet) !== part) {
                return null;
            }
            octets.push(octet);
        }
        return octets;
    }

    function isLoopbackHostname(hostname) {
        if (typeof hostname !== 'string') return false;
        var h = hostname.toLowerCase();
        if (h === 'localhost' || h === '::1' || h === '[::1]') return true;
        var octets = parseStrictIpv4Octets(h);
        return octets !== null && octets[0] === 127;
    }

    function validateDebug(raw) {
        if (typeof raw !== 'string' || raw.length === 0 || raw.length > 64) return null;
        if (DEBUG_GLOBAL_REGEX.test(raw)) return raw;
        var parts = raw.split(',');
        for (var i = 0; i < parts.length; i++) {
            var match = DEBUG_TOKEN_REGEX.exec(parts[i]);
            if (!match) return null;
            if (!Object.prototype.hasOwnProperty.call(ALLOWED_DEBUG_CATEGORIES, match[1])) {
                return null;
            }
        }
        return raw;
    }

    function validateGateway(raw) {
        if (raw === undefined || raw === null || raw === '') return null;
        if (typeof raw !== 'string' || CONTROL_OR_SPACE_REGEX.test(raw)) {
            warn('Rejected invalid gateway parameter');
            return null;
        }
        if (raw.indexOf('#') !== -1) {
            warn('Rejected gateway URL containing fragment');
            return null;
        }
        var parsed;
        try {
            parsed = new URL(raw);
        } catch (_err) {
            warn('Rejected malformed gateway URL');
            return null;
        }
        if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
            warn('Rejected gateway URL with unsupported protocol: ' + parsed.protocol);
            return null;
        }
        if (parsed.username || parsed.password) {
            warn('Rejected gateway URL containing credentials');
            return null;
        }
        if (parsed.hash) {
            warn('Rejected gateway URL containing fragment');
            return null;
        }
        if (pageProtocol === 'https:' && parsed.protocol === 'ws:' && !isLoopbackHostname(parsed.hostname)) {
            warn('Rejected non-loopback ws:// gateway on https:// page');
            return null;
        }
        return parsed.toString();
    }

    function normalizeHost(raw) {
        if (typeof raw !== 'string') return null;
        var h = raw.trim().toLowerCase();
        if (!h) return null;
        if (h.charAt(0) === '[' && h.charAt(h.length - 1) === ']') {
            h = h.slice(1, -1);
        }
        if (h.indexOf(':') !== -1) {
            try {
                var u = new URL('http://[' + h + ']/');
                var norm = u.hostname.toLowerCase();
                if (norm.charAt(0) === '[' && norm.charAt(norm.length - 1) === ']') {
                    norm = norm.slice(1, -1);
                }
                return { host: norm, isIpv6: true };
            } catch (_err) {
                return null;
            }
        }
        return { host: h, isIpv6: false };
    }

    function parsePortStrict(portStr) {
        var port = Number(portStr);
        if (!Number.isInteger(port) || port < 1 || port > 65535 || String(port) !== portStr) {
            return null;
        }
        return port;
    }

    function parseServer(raw) {
        if (typeof raw !== 'string' || CONTROL_OR_SPACE_REGEX.test(raw)) return null;
        var match = IPV6_PORT_REGEX.exec(raw);
        if (match) {
            var port6 = parsePortStrict(match[2]);
            var norm6 = normalizeHost('[' + match[1] + ']');
            if (port6 === null || !norm6 || !norm6.isIpv6) return null;
            return {
                display: '[' + norm6.host + ']:' + port6,
                host: norm6.host,
                port: port6,
                isIpv6: true,
            };
        }
        match = HOST_PORT_REGEX.exec(raw);
        if (!match) return null;
        var host = match[1];
        var port = parsePortStrict(match[2]);
        if (port === null) return null;
        if (host.charAt(0) === '-' || host.charAt(host.length - 1) === '-' || host.charAt(0) === '.' || host.charAt(host.length - 1) === '.' || host.indexOf('..') !== -1) {
            return null;
        }
        var labels = host.split('.');
        var allIpv4Like = true;
        for (var i = 0; i < labels.length; i++) {
            if (!IPV4_LIKE_LABEL_REGEX.test(labels[i])) {
                allIpv4Like = false;
                break;
            }
        }
        if (allIpv4Like) {
            if (!parseStrictIpv4Octets(host)) return null;
        }
        return {
            display: host + ':' + port,
            host: host.toLowerCase(),
            port: port,
            isIpv6: false,
        };
    }

    function matchesConfiguredServer(host, port, logicalServer) {
        if (!logicalServer) return false;
        var portNum = Number(port);
        if (!Number.isInteger(portNum) || portNum !== logicalServer.port || String(portNum) !== String(port)) {
            return false;
        }
        var incoming = normalizeHost(host);
        if (!incoming) return false;
        if (incoming.host === logicalServer.host) return true;
        var isV4Loopback = function(h) {
            return h === 'localhost' || h === '127.0.0.1';
        };
        if (isV4Loopback(incoming.host) && isV4Loopback(logicalServer.host)) return true;
        if (
            (incoming.host === 'localhost' && logicalServer.host === '::1') ||
            (incoming.host === '::1' && logicalServer.host === 'localhost')
        ) {
            return true;
        }
        return false;
    }

    var gateway = validateGateway(getRawParam('gateway'));
    var logicalServer = null;
    if (gateway) {
        var rawServer = getRawParam('server');
        if (rawServer === undefined || rawServer === null || rawServer === '') {
            logicalServer = parseServer(DEFAULT_SERVER);
        } else {
            logicalServer = parseServer(rawServer);
            if (!logicalServer) {
                warn('Rejected invalid server parameter');
            }
        }
    }

    var joinTarget = null;
    var rawJoin = getRawParam('join');
    if (
        rawJoin !== undefined &&
        rawJoin !== null &&
        rawJoin !== '' &&
        rawJoin !== false &&
        rawJoin !== 'false' &&
        rawJoin !== '0' &&
        rawJoin !== 0
    ) {
        if (rawJoin === true || rawJoin === 'true' || rawJoin === '1' || rawJoin === 1) {
            if (gateway && logicalServer) {
                joinTarget = logicalServer.display;
            } else {
                warn('Ignored join flag without a valid gateway and server');
            }
        } else if (typeof rawJoin === 'string' && rawJoin.charAt(0) !== '-' && JOIN_REGEX.test(rawJoin)) {
            joinTarget = rawJoin;
        } else {
            warn('Rejected invalid join parameter');
        }
    }

    var debugTarget = null;
    var rawDebug = getRawParam('debug');
    if (rawDebug !== undefined && rawDebug !== null && rawDebug !== '') {
        debugTarget = validateDebug(rawDebug);
        if (!debugTarget) {
            warn('Rejected invalid debug parameter');
        }
    }

    if (joinTarget) {
        Module.arguments.push('-n', joinTarget);
    }
    if (debugTarget) {
        Module.arguments.push('-d', debugTarget);
    }

    return {
        gateway: gateway,
        logicalServer: logicalServer,
        matchesConfiguredServer: matchesConfiguredServer,
        parseServer: parseServer,
        validateGateway: validateGateway,
    };
})();

var openttdRoomSession = (function() {
    var activeSession = null;

    function resolveGatewayWsBaseUrl(rawUrl) {
        if (typeof rawUrl !== 'string' || !rawUrl || /[\u0000-\u001f\u007f\s]/.test(rawUrl)) {
            throw new TypeError('gatewayBaseUrl must be a valid WebSocket URL or same-origin path');
        }
        if (rawUrl.charAt(0) === '/') {
            if (rawUrl.slice(0, 2) === '//' || rawUrl.indexOf('\\') !== -1 || rawUrl.indexOf('?') !== -1 || rawUrl.indexOf('#') !== -1 || rawUrl.indexOf('..') !== -1) {
                throw new TypeError('gatewayBaseUrl path is invalid');
            }
            var decodedPath;
            try { decodedPath = decodeURIComponent(rawUrl); } catch (_decodeErr) { throw new TypeError('gatewayBaseUrl path is invalid'); }
            if (decodedPath.slice(0, 2) === '//' || /[\u0000-\u001f\u007f?#\\]/.test(decodedPath) || decodedPath.indexOf('..') !== -1) {
                throw new TypeError('gatewayBaseUrl path is invalid');
            }
            if (typeof location === 'undefined' || !location || !location.host) {
                throw new TypeError('gatewayBaseUrl path requires a page host');
            }
            var scheme = location.protocol === 'https:' ? 'wss://' : 'ws://';
            try {
                return new URL(scheme + location.host + rawUrl).toString();
            } catch (_err) {
                throw new TypeError('gatewayBaseUrl path is invalid');
            }
        }
        var validated = openttdGatewayConfig.validateGateway(rawUrl);
        if (!validated) throw new TypeError('gatewayBaseUrl must be a valid WebSocket URL');
        var parsed;
        try {
            parsed = new URL(validated);
        } catch (_err) {
            throw new TypeError('gatewayBaseUrl must be a valid WebSocket URL');
        }
        if (parsed.search !== '' || parsed.hash !== '') throw new TypeError('gatewayBaseUrl must not contain a query or fragment');
        return parsed.toString();
    }

    function setSession(opts) {
        opts = opts || {};
        if (typeof opts.roomId !== 'string' || !/^[a-zA-Z0-9_-]{4,64}$/.test(opts.roomId)) {
            throw new TypeError('roomId is invalid');
        }
        var gatewayBaseUrl = resolveGatewayWsBaseUrl(opts.gatewayBaseUrl);
        var logicalServer = openttdGatewayConfig.parseServer(opts.logicalServer || '127.0.0.1:3979');
        if (!logicalServer) throw new TypeError('logicalServer is invalid');
        var queryTicket = opts.queryTicket;
        var joinTicket = opts.joinTicket;
        if (queryTicket !== undefined && (typeof queryTicket !== 'string' || queryTicket.length === 0)) {
            throw new TypeError('queryTicket must be a non-empty string');
        }
        if (joinTicket !== undefined && (typeof joinTicket !== 'string' || joinTicket.length === 0)) {
            throw new TypeError('joinTicket must be a non-empty string');
        }
        if (!queryTicket && !joinTicket) throw new TypeError('at least one room ticket is required');
        activeSession = {
            roomId: opts.roomId,
            gatewayBaseUrl: gatewayBaseUrl,
            logicalServer: logicalServer,
            queryTicket: queryTicket || null,
            joinTicket: joinTicket || null,
            pendingJoin: false,
        };
        return getStatus();
    }

    function clearSession() {
        activeSession = null;
    }

    function markPendingJoin() {
        if (activeSession) activeSession.pendingJoin = true;
    }

    function consumeSocketUrl(host, port, proto) {
        if (!activeSession || proto !== 'tcp') return undefined;
        if (!openttdGatewayConfig.matchesConfiguredServer(host, port, activeSession.logicalServer)) return undefined;
        if (activeSession.pendingJoin) {
            activeSession.pendingJoin = false;
            if (activeSession.joinTicket) {
                var jt = activeSession.joinTicket;
                activeSession.joinTicket = null;
                return activeSession.gatewayBaseUrl + '?purpose=join&ticket=' + encodeURIComponent(jt);
            }
            return null;
        }
        if (activeSession.queryTicket) {
            var qt = activeSession.queryTicket;
            activeSession.queryTicket = null;
            return activeSession.gatewayBaseUrl + '?purpose=query&ticket=' + encodeURIComponent(qt);
        }
        return null;
    }

    function getStatus() {
        return {
            active: Boolean(activeSession),
            roomId: activeSession ? activeSession.roomId : null,
            logicalServer: activeSession ? activeSession.logicalServer.display : null,
            hasQueryTicket: Boolean(activeSession && activeSession.queryTicket),
            hasJoinTicket: Boolean(activeSession && activeSession.joinTicket),
            pendingJoin: Boolean(activeSession && activeSession.pendingJoin),
        };
    }

    var api = {
        setSession: setSession,
        clearSession: clearSession,
        markPendingJoin: markPendingJoin,
        consumeSocketUrl: consumeSocketUrl,
        getStatus: getStatus,
    };
    if (typeof window !== 'undefined' && window) window.openttdRoomSession = api;
    return api;
})();

Module['websocket'] = { url: function(host, port, proto) {
    /* openttd.org hosts a WebSocket proxy for the content service. */
    if (host == "content.openttd.org" && port == 3978 && proto == "tcp") {
        return "wss://bananas-server.openttd.org/";
    }

    var ticketedUrl = openttdRoomSession.consumeSocketUrl(host, port, proto);
    if (ticketedUrl !== undefined) return ticketedUrl;

    if (openttdGatewayConfig.gateway) {
        if (typeof console !== 'undefined' && console && typeof console.log === 'function') {
            console.log('[openttd-ws]', host, port, proto);
        }
        if (
            proto === 'tcp' &&
            openttdGatewayConfig.logicalServer &&
            openttdGatewayConfig.matchesConfiguredServer(host, port, openttdGatewayConfig.logicalServer)
        ) {
            return openttdGatewayConfig.gateway;
        }
    }

    /* Everything else just tries to make a default WebSocket connection.
     * If you run your own server you can setup your own WebSocket proxy in
     * front of it and let people connect to your server via the proxy. You
     * are best to add another "if" statement as above for this. */

    if (location.protocol === 'https:') {
        /* Insecure WebSockets do not work over HTTPS, so we force
         * secure ones. */
        return 'wss://';
    } else {
        /* Use the default provided by Emscripten. */
        return null;
    }
} };

Module.preRun.push(function() {
    personal_dir = '/home/web_user/.openttd';
    content_download_dir = personal_dir + '/content_download'

    /* Because of the "-c" above, all user-data is stored in /user_data. */
    FS.mkdir(personal_dir);
    function installSelfHealingIdbfs(idbfs) {
        if (!idbfs || typeof idbfs.getDB !== 'function' || idbfs.__openttdSelfHealing) return;
        idbfs.__openttdSelfHealing = true;
        var origGetDB = idbfs.getDB;
        idbfs.getDB = function(name, callback) {
            return origGetDB.call(idbfs, name, function(err, db) {
                if (!err && db && !db.__openttdCloseHooked) {
                    db.__openttdCloseHooked = true;
                    var evict = function() {
                        if (idbfs.dbs && idbfs.dbs[name] === db) delete idbfs.dbs[name];
                    };
                    try {
                        var prevClose = db.onclose;
                        db.onclose = function(ev) { evict(); if (typeof prevClose === 'function') prevClose.call(db, ev); };
                        var prevVersion = db.onversionchange;
                        db.onversionchange = function(ev) { evict(); try { db.close(); } catch (_closeErr) {} if (typeof prevVersion === 'function') prevVersion.call(db, ev); };
                    } catch (_hookErr) {}
                }
                return callback(err, db);
            });
        };
    }
    function resetIdbfsHandles() {
        if (typeof IDBFS === 'undefined' || !IDBFS || !IDBFS.dbs) return;
        Object.keys(IDBFS.dbs).forEach(function(name) {
            var db = IDBFS.dbs[name];
            try { if (db && typeof db.close === 'function') db.close(); } catch (_closeErr) {}
            try { delete IDBFS.dbs[name]; } catch (_deleteErr) {}
        });
    }
    function errorName(err) { return err && typeof err.name === 'string' ? err.name : ''; }
    function isRecoverableIdbError(err) {
        var name = errorName(err), message = safeErrorMessage(err);
        if (name === 'QuotaExceededError' || name === 'SecurityError') return false;
        return name === 'InvalidStateError' || name === 'AbortError' || name === 'UnknownError' ||
            /database connection is closing|connection is closed|transaction.*aborted|backing store|internal error/i.test(message + ' ' + String(err));
    }
    function classifyStorageError(err) {
        var name = errorName(err), message = safeErrorMessage(err);
        if (name === 'QuotaExceededError' || /quota|disk.*full|storage.*full/i.test(message)) return { kind: 'quota', message: 'Browser storage quota is full; export saves or free browser storage.' };
        if (isRecoverableIdbError(err)) return { kind: 'connection', message: 'Browser storage connection was closed unexpectedly; export your save and reload if saving keeps failing.' };
        if (name === 'SecurityError' || /permission|denied|not allowed|private/i.test(message)) return { kind: 'permission', message: 'Browser blocked local storage access (private mode or site data permissions); export your save.' };
        return { kind: 'other', message: 'Failed to persist save to browser storage: ' + message.replace(/[\r\n]+/g, ' ').slice(0, 240) + ' Export your save as a backup.' };
    }
    installSelfHealingIdbfs(IDBFS);
    FS.mount(IDBFS, {}, personal_dir);

    var LOCK_NAME = 'openttd-overhaul-save-writer';
    var BROADCAST_CHANNEL_NAME = 'openttd-overhaul-storage';
    var HYDRATION_TIMEOUT_MS = 15000;
    var LOCK_TIMEOUT_MS = 10000;
    var PINNED_OPENGFX_SHA256 = '87b287d4e9cad5f04e4f7c78ab6016a50f7a19c3b4c4bd8cc00aa273b15d60be';
    var PINNED_OPENGFX_SIZE = 5335040;
    var MAX_OBG_BYTES = 1024 * 1024;
    var MAX_TAR_HEADERS = 4096;
    var GRAPHICS_FILE_KEYS = ['base', 'logos', 'arctic', 'tropical', 'toyland', 'extra'];
    var SAVE_DIR = personal_dir + '/save';
    var AUTOSAVE_DIR = SAVE_DIR + '/autosave';
    var CONFIG_PATH = personal_dir + '/openttd.cfg';
    var MIN_IMPORT_BYTES = 8;
    var MAX_IMPORT_BYTES = 128 * 1024 * 1024;
    var MAX_CREATE_RETRIES = 16;
    var MAGIC_TO_CODEC = {
        OTTS: 'zstd',
        OTTX: 'lzma',
        OTTZ: 'zlib',
        OTTN: 'none',
        OTTD: 'lzo',
    };
    var IMPORTABLE_CODECS = {
        zstd: true,
        lzma: true,
        zlib: true,
        none: true,
    };

    window.openttd_fs_load_failed = false;
    window.openttd_fs_tab_locked = false;
    window.openttd_syncfs_shown_warning = false;

    var syncfsInitialInFlight = true;
    var syncfsWriteInFlight = false;
    var syncfsPendingCallbacks = [];
    var syncfsLoadError = null;
    var syncfsLockError = null;
    var initialSyncReadyWaiters = [];

    var lockPending = false;
    var lockHeld = false;
    var lockReleasing = false;
    var lockReleased = false;
    var lockNeedReleaseBroadcast = false;
    var lockOwnerReleased = false;
    var releaseWebLock = null;
    var lockChannel = null;
    var lockReadyWaiters = [];
    var lockReason = null;
    var lockTimeoutTimer = null;
    var initialSyncStarted = false;
    var confirmedPersistentBasesetFingerprint = null;
    var importQueue = Promise.resolve();
    var tabId = (function() {
        if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') {
            return crypto.randomUUID();
        }
        return String(Date.now()) + '-' + String(Math.random()).slice(2);
    })();

    var statusState = 'loading';
    var statusPhase = 'load';
    var statusError = null;
    var lastSavedAt = null;
    var storagePersisted = null;
    var storageUsageBytes = null;
    var storageQuotaBytes = null;
    var lastErrorKind = null;
    var lastErrorMessage = null;
    var persistedSaveFingerprints = Object.create(null);

    function captureCurrentSaveFingerprints() {
        var result = {};
        [SAVE_DIR, AUTOSAVE_DIR].forEach(function(dirPath) {
            var items = [];
            scanSaveFolder(dirPath, '', items);
            items.forEach(function(item) { result[item.path] = item.sizeBytes + ':' + item.mtime; });
        });
        return result;
    }

    function getBuildId() {
        if (typeof window !== 'undefined' && window && typeof window.OPENTTD_BUILD_ID === 'string' && window.OPENTTD_BUILD_ID.trim() !== '') {
            return window.OPENTTD_BUILD_ID.trim();
        }
        return 'dev';
    }

    function getStatusSnapshot() {
        return {
            state: statusState,
            phase: statusPhase,
            lastSavedAt: lastSavedAt,
            error: statusError,
            persisted: storagePersisted,
            usageBytes: storageUsageBytes,
            quotaBytes: storageQuotaBytes,
            tabLocked: Boolean(window.openttd_fs_tab_locked),
            loadFailed: Boolean(window.openttd_fs_load_failed),
            lockOwnerReleased: lockOwnerReleased,
            lockReason: window.openttd_fs_tab_locked ? lockReason : null,
            lastErrorKind: lastErrorKind,
            lastErrorMessage: lastErrorMessage,
        };
    }

    function emitStatus(nextState, nextPhase, nextError) {
        if (nextState !== undefined) statusState = nextState;
        if (nextPhase !== undefined) statusPhase = nextPhase;
        if (nextError !== undefined) statusError = nextError;
        if (typeof Module.onSyncFsStatus === 'function') {
            try {
                Module.onSyncFsStatus(getStatusSnapshot());
            } catch (_statusErr) {
                /* Do not let status hooks break storage operations. */
            }
        }
    }

    function refreshStorageEstimate() {
        if (typeof navigator === 'undefined' || !navigator || !navigator.storage || typeof navigator.storage.estimate !== 'function') {
            return Promise.resolve(null);
        }
        var p;
        try {
            p = Promise.resolve(navigator.storage.estimate());
        } catch (_err) {
            return Promise.resolve(null);
        }
        return p.then(function(est) {
            if (est && typeof est === 'object') {
                if (typeof est.usage === 'number' && Number.isFinite(est.usage)) {
                    storageUsageBytes = est.usage;
                }
                if (typeof est.quota === 'number' && Number.isFinite(est.quota)) {
                    storageQuotaBytes = est.quota;
                }
            }
            return est || null;
        }).catch(function() {
            return null;
        });
    }

    function refreshStorageInfo() {
        var persistedPromise;
        if (typeof navigator !== 'undefined' && navigator && navigator.storage && typeof navigator.storage.persisted === 'function') {
            try {
                persistedPromise = Promise.resolve(navigator.storage.persisted()).then(function(val) {
                    storagePersisted = Boolean(val);
                }).catch(function() {
                    /* Leave persisted unchanged on failure. */
                });
            } catch (_err) {
                persistedPromise = Promise.resolve();
            }
        } else {
            persistedPromise = Promise.resolve();
        }
        return Promise.all([persistedPromise, refreshStorageEstimate()]).then(function() {
            emitStatus();
        });
    }

    function reportSyncFsError(err, phase) {
        var classified = classifyStorageError(err);
        lastErrorKind = classified.kind;
        lastErrorMessage = classified.message;
        if (typeof console !== 'undefined' && console && typeof console.error === 'function') {
            console.error('[openttd-fs] FS.syncfs ' + phase + ' failed:', err);
        }
        if (typeof Module.onSyncFsError === 'function') {
            try {
                Module.onSyncFsError(err, phase);
            } catch (_hookErr) {
                /* Do not let error-reporting hooks break sync queue teardown. */
            }
        }
    }

    function invokeCallbacks(callbacks, err) {
        for (var i = 0; i < callbacks.length; i++) {
            var cb = callbacks[i];
            if (typeof cb === 'function') {
                try {
                    cb(err);
                } catch (_cbErr) {
                    /* Keep draining remaining callbacks. */
                }
            }
        }
    }

    function safeErrorMessage(err) {
        if (err && typeof err.message === 'string' && err.message) return err.message;
        if (typeof err === 'string') return err;
        try {
            return String(err);
        } catch (_strErr) {
            return 'Unknown error';
        }
    }

    function safePrimitiveLabel(val) {
        if (typeof val === 'string') return val;
        if (typeof val === 'number' || typeof val === 'boolean') return String(val);
        return '[non-primitive]';
    }

    function isEnoentError(err) {
        return Boolean(err && (err.code === 'ENOENT' || err.errno === 44));
    }

    function isEexistError(err) {
        return Boolean(err && (err.code === 'EEXIST' || err.errno === 20));
    }

    function hasWriteOwnership() {
        return lockHeld === true &&
            !lockReleasing &&
            !lockReleased &&
            !window.openttd_fs_load_failed &&
            !window.openttd_fs_tab_locked;
    }

    function makeLoadFailedError() {
        return syncfsLoadError || new Error('Initial browser storage load failed; writes are disabled to protect existing saves.');
    }

    function makeTabLockedError() {
        return syncfsLockError || new Error('Another browser tab holds the save writer lock; saving is disabled in read-only mode.');
    }

    function resolveInitialSyncWaiters() {
        if (initialSyncReadyWaiters.length === 0) return;
        var waiters = initialSyncReadyWaiters;
        initialSyncReadyWaiters = [];
        for (var i = 0; i < waiters.length; i++) {
            waiters[i]();
        }
    }

    function waitForInitialSyncReady() {
        if (!syncfsInitialInFlight) return Promise.resolve();
        return new Promise(function(resolve) {
            initialSyncReadyWaiters.push(resolve);
        });
    }

    function resolveLockWaiters() {
        if (lockTimeoutTimer !== null && !lockPending) {
            clearTimeout(lockTimeoutTimer);
            lockTimeoutTimer = null;
        }
        if (lockReadyWaiters.length === 0) return;
        var waiters = lockReadyWaiters;
        lockReadyWaiters = [];
        for (var i = 0; i < waiters.length; i++) {
            waiters[i]();
        }
    }

    function waitForLockReady() {
        if (!lockPending) return Promise.resolve();
        return new Promise(function(resolve) {
            lockReadyWaiters.push(resolve);
        });
    }

    function waitForImportReady() {
        return Promise.all([waitForInitialSyncReady(), waitForLockReady()]);
    }

    function postLockMessage(msg) {
        if (!lockChannel) return;
        try {
            lockChannel.postMessage(msg);
        } catch (_postErr) {
            /* Ignore closed/unavailable channel errors. */
        }
    }

    function finalizeWebLockRelease() {
        if (lockNeedReleaseBroadcast && !lockReleased) {
            lockReleased = true;
            lockNeedReleaseBroadcast = false;
            postLockMessage({ type: 'lock-released', tabId: tabId });
        }
        lockReleasing = false;
        if (typeof releaseWebLock === 'function') {
            var fn = releaseWebLock;
            releaseWebLock = null;
            fn();
        }
    }

    function startWriteFlush(callbacks) {
        if (window.openttd_fs_load_failed) {
            var loadErr = makeLoadFailedError();
            emitStatus('load_failed', 'load', loadErr);
            reportSyncFsError(loadErr, 'load');
            invokeCallbacks(callbacks, loadErr);
            return;
        }
        if (!hasWriteOwnership()) {
            var lockErr = makeTabLockedError();
            emitStatus('locked', 'lock', lockErr);
            reportSyncFsError(lockErr, 'lock');
            invokeCallbacks(callbacks, lockErr);
            return;
        }

        syncfsWriteInFlight = true;
        /* IDBFS enumerates the local tree when the flush starts, so only that state is confirmed. */
        var basesetInThisFlush = getIdbfsBasesetFingerprint();
        var savesInThisFlush = captureCurrentSaveFingerprints();
        emitStatus('saving', 'save', null);
        var finished = false;
        function onWriteDone(err, attempt) {
            attempt = attempt || 0;
            if (err && isRecoverableIdbError(err) && attempt < 2) {
                resetIdbfsHandles();
                var delay = window.OPENTTD_IDBFS_RETRY_DELAY_MS === 0 ? 0 : 150 * (attempt + 1);
                setTimeout(function() { try { FS.syncfs(false, function(nextErr) { onWriteDone(nextErr, attempt + 1); }); } catch (retryErr) { onWriteDone(retryErr, attempt + 1); } }, delay);
                return;
            }
            if (finished) return;
            finished = true;
            if (err) {
                var errorInfo = classifyStorageError(err);
                lastErrorKind = errorInfo.kind;
                lastErrorMessage = errorInfo.message;
                if (!window.openttd_fs_load_failed && !window.openttd_fs_tab_locked && !lockReleasing) {
                    emitStatus('error', 'save', err);
                } else {
                    emitStatus();
                }
                reportSyncFsError(err, 'save');
            } else {
                lastErrorKind = null;
                lastErrorMessage = null;
                persistedSaveFingerprints = savesInThisFlush;
                confirmedPersistentBasesetFingerprint = basesetInThisFlush;
                lastSavedAt = new Date().toISOString();
                if (!window.openttd_fs_load_failed && !window.openttd_fs_tab_locked && !lockReleasing) {
                    emitStatus('saved', 'save', null);
                } else {
                    emitStatus();
                }
                refreshStorageEstimate().then(function() {
                    emitStatus();
                });
                if (!window.openttd_syncfs_shown_warning) {
                    /* On first successful persist, warn the user about the volatile
                     * behaviour of persistent storage. */
                    window.openttd_syncfs_shown_warning = true;
                    if (typeof Module.onWarningFs === 'function') {
                        try {
                            Module.onWarningFs();
                        } catch (_warnErr) {
                            /* Ignore UI warning hook errors. */
                        }
                    }
                }
            }

            /* Invoke callbacks synchronously BEFORE starting any queued follow-up flush
             * so failed import rollbacks unlink before the next FS.syncfs(false) runs. */
            invokeCallbacks(callbacks, err);

            if (lockReleasing) {
                var drained = syncfsPendingCallbacks;
                syncfsPendingCallbacks = [];
                syncfsWriteInFlight = false;
                if (drained.length > 0) {
                    var releaseErr = window.openttd_fs_load_failed ? makeLoadFailedError() : makeTabLockedError();
                    invokeCallbacks(drained, releaseErr);
                }
                finalizeWebLockRelease();
                return;
            }

            if (syncfsPendingCallbacks.length > 0) {
                var nextBatch = syncfsPendingCallbacks;
                syncfsPendingCallbacks = [];
                if (hasWriteOwnership()) {
                    startWriteFlush(nextBatch);
                } else {
                    syncfsWriteInFlight = false;
                    var blockErr = window.openttd_fs_load_failed ? makeLoadFailedError() : makeTabLockedError();
                    emitStatus(window.openttd_fs_load_failed ? 'load_failed' : 'locked', window.openttd_fs_load_failed ? 'load' : 'lock', blockErr);
                    reportSyncFsError(blockErr, window.openttd_fs_load_failed ? 'load' : 'lock');
                    invokeCallbacks(nextBatch, blockErr);
                }
            } else {
                syncfsWriteInFlight = false;
            }
        }

        try { FS.syncfs(false, function(err) { onWriteDone(err, 0); }); } catch (syncErr) { onWriteDone(syncErr, 0); }
    }

    function maybeFlushAfterReady() {
        if (syncfsInitialInFlight || lockPending) return;
        if (syncfsPendingCallbacks.length > 0) {
            var queued = syncfsPendingCallbacks;
            syncfsPendingCallbacks = [];
            if (window.openttd_fs_load_failed) {
                invokeCallbacks(queued, makeLoadFailedError());
            } else if (!hasWriteOwnership()) {
                var lockErr = makeTabLockedError();
                reportSyncFsError(lockErr, 'lock');
                invokeCallbacks(queued, lockErr);
            } else {
                startWriteFlush(queued);
            }
        }
    }

    function markTabLocked(reason, code) {
        lockPending = false;
        lockHeld = false;
        lockReason = code || 'other_tab';
        window.openttd_fs_tab_locked = true;
        syncfsLockError = new Error(reason || 'Another browser tab holds the save writer lock; saving is disabled in read-only mode.');
        if (!window.openttd_fs_load_failed) {
            emitStatus('locked', 'lock', syncfsLockError);
        } else {
            emitStatus();
        }
        resolveLockWaiters();
        maybeFlushAfterReady();
    }

    function markLockAcquired() {
        if (lockReleasing || lockReleased || window.openttd_fs_load_failed || window.openttd_fs_tab_locked) {
            lockPending = false;
            lockHeld = false;
            resolveLockWaiters();
            return false;
        }
        lockPending = false;
        lockHeld = true;
        lockReason = null;
        lockReleased = false;
        lockReleasing = false;
        lockNeedReleaseBroadcast = false;
        window.openttd_fs_tab_locked = false;
        syncfsLockError = null;
        if (!syncfsInitialInFlight && !window.openttd_fs_load_failed) {
            emitStatus('ready', 'load', null);
        }
        resolveLockWaiters();
        maybeFlushAfterReady();
        return true;
    }

    function releaseLockOnLoadFailure() {
        var hadOwnership = lockHeld || typeof releaseWebLock === 'function';
        lockPending = false;
        lockHeld = false;
        lockReleasing = false;
        if (hadOwnership && !lockReleased) {
            lockReleased = true;
            lockNeedReleaseBroadcast = false;
            postLockMessage({ type: 'lock-released', tabId: tabId });
        }
        if (typeof releaseWebLock === 'function') {
            var fn = releaseWebLock;
            releaseWebLock = null;
            fn();
        }
        resolveLockWaiters();
    }

    function releaseLock(reason, code) {
        var hadOwnership = lockHeld || typeof releaseWebLock === 'function';
        var wasPending = lockPending;
        lockPending = false;
        lockHeld = false;
        lockReleasing = true;
        lockReason = code || 'released';
        window.openttd_fs_tab_locked = true;
        if (!syncfsLockError) {
            syncfsLockError = new Error(reason || 'Save writer lock was released; saving is disabled in read-only mode.');
        }
        if (hadOwnership && !lockReleased) {
            lockNeedReleaseBroadcast = true;
        } else if (wasPending && !hadOwnership) {
            lockReleased = true;
        }
        if (!window.openttd_fs_load_failed) {
            emitStatus('locked', 'lock', syncfsLockError);
        } else {
            emitStatus();
        }
        resolveLockWaiters();
        if (syncfsPendingCallbacks.length > 0) {
            var pending = syncfsPendingCallbacks;
            syncfsPendingCallbacks = [];
            var pendingErr = window.openttd_fs_load_failed ? makeLoadFailedError() : makeTabLockedError();
            invokeCallbacks(pending, pendingErr);
        }
        if (!syncfsWriteInFlight) {
            finalizeWebLockRelease();
        }
    }

    function initBroadcastChannel() {
        if (typeof BroadcastChannel !== 'function') return false;
        try {
            lockChannel = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
        } catch (_err) {
            lockChannel = null;
            return false;
        }
        lockChannel.onmessage = function(ev) {
            var msg = ev && ev.data;
            if (!msg || typeof msg !== 'object' || msg.tabId === tabId) return;
            if (msg.type === 'lock-released') {
                if (window.openttd_fs_tab_locked && lockReason === 'other_tab') {
                    lockOwnerReleased = true;
                    emitStatus();
                }
            }
        };
        return true;
    }

    function getLockTimeoutMs() {
        var override = window.OPENTTD_LOCK_TIMEOUT_MS;
        return (typeof override === 'number' && Number.isFinite(override) && override > 0) ? override : LOCK_TIMEOUT_MS;
    }

    function initWriterLock() {
        initBroadcastChannel();

        if (typeof window !== 'undefined' && window && typeof window.addEventListener === 'function') {
            window.addEventListener('pagehide', function() {
                releaseLock('Page was hidden and released its save writer lock; reload to claim save lock.', 'released');
            });
            window.addEventListener('pageshow', function(ev) {
                if (ev && ev.persisted && !hasWriteOwnership()) {
                    markTabLocked('Tab was restored from cache after releasing its save lock; reload to claim save lock.', 'bfcache');
                }
            });
        }

        if (typeof navigator !== 'undefined' && navigator && navigator.locks && typeof navigator.locks.request === 'function') {
            lockPending = true;
            var callbackInvoked = false;
            try {
                var lockPromise = navigator.locks.request(LOCK_NAME, { ifAvailable: true }, function(lock) {
                    callbackInvoked = true;
                    if (!lock) {
                        if (!lockReleased && !lockReleasing && !window.openttd_fs_load_failed) {
                            markTabLocked();
                        } else {
                            lockPending = false;
                            resolveLockWaiters();
                            maybeFlushAfterReady();
                        }
                        return undefined;
                    }
                    /* A grant arriving after the initial population started without ownership must
                     * never make that (possibly stale) snapshot writable. */
                    if (initialSyncStarted || !lockPending || lockReleasing || lockReleased || window.openttd_fs_load_failed || window.openttd_fs_tab_locked) {
                        lockPending = false;
                        resolveLockWaiters();
                        return undefined;
                    }
                    return new Promise(function(resolve) {
                        releaseWebLock = resolve;
                        if (!markLockAcquired()) {
                            releaseWebLock = null;
                            resolve();
                        }
                    });
                });
                if (lockPromise && typeof lockPromise.catch === 'function') {
                    lockPromise.catch(function(err) {
                        if (!callbackInvoked && lockPending) {
                            if (typeof console !== 'undefined' && console && typeof console.error === 'function') {
                                console.error('[openttd-fs] Web Locks API rejected; failing closed into read-only mode:', err);
                            }
                            markTabLocked('Exclusive save writer lock (Web Locks API) failed; saving is disabled in read-only mode to protect existing saves.', 'locks_unavailable');
                        }
                    });
                }
            } catch (err) {
                if (!callbackInvoked && lockPending) {
                    if (typeof console !== 'undefined' && console && typeof console.error === 'function') {
                        console.error('[openttd-fs] Web Locks API threw; failing closed into read-only mode:', err);
                    }
                    markTabLocked('Exclusive save writer lock (Web Locks API) is unavailable; saving is disabled in read-only mode to protect existing saves.', 'locks_unavailable');
                }
            }
            if (lockPending) {
                /* Never let a hung lock probe stall startup: proceed read-only. */
                lockTimeoutTimer = setTimeout(function() {
                    lockTimeoutTimer = null;
                    if (lockPending) {
                        markTabLocked('Exclusive save writer lock did not respond; saving is disabled in read-only mode to protect existing saves.', 'locks_unavailable');
                    }
                }, getLockTimeoutMs());
            }
            return;
        }

        if (typeof console !== 'undefined' && console && typeof console.error === 'function') {
            console.error('[openttd-fs] Web Locks API unavailable; failing closed into read-only mode.');
        }
        markTabLocked('Exclusive save writer lock (Web Locks API) is unavailable in this browser context; saving is disabled in read-only mode to protect existing saves.', 'locks_unavailable');
    }

    var BASESET_MEMFS_DIR = '/baseset';
    var BASESET_MEMFS_PATH = BASESET_MEMFS_DIR + '/opengfx-7.1.tar';
    var BASESET_IDBFS_DIRS = [
        personal_dir + '/baseset',
        content_download_dir + '/baseset',
    ];
    var BASESET_DEFAULT_URL = './baseset/opengfx-7.1.tar';
    var BUILD_MANIFEST_URL = './build-manifest.json';

    function reportBootProgress(stage, loadedBytes, totalBytes) {
        try {
            if (typeof window !== 'undefined' && window && window.openttdBootProgress &&
                typeof window.openttdBootProgress.update === 'function') {
                window.openttdBootProgress.update({ stage: stage, loadedBytes: loadedBytes, totalBytes: totalBytes });
            }
        } catch (_progressErr) {
            /* Progress reporting must never interrupt boot. */
        }
    }

    function readFileRange(filePath, position, length) {
        if (length <= 0) return new Uint8Array(0);
        if (typeof FS.open === 'function' && typeof FS.read === 'function' && typeof FS.close === 'function') {
            var fd = null;
            try {
                fd = FS.open(filePath, 'r');
                var buf = new Uint8Array(length);
                var bytesRead = FS.read(fd, buf, 0, length, position || 0);
                return bytesRead > 0 ? buf.subarray(0, bytesRead) : new Uint8Array(0);
            } catch (_openErr) {
                return null;
            } finally {
                if (fd !== null && fd !== undefined) {
                    try {
                        FS.close(fd);
                    } catch (_closeErr) {
                        /* Ignore close errors after read. */
                    }
                }
            }
        }
        try {
            var all = FS.readFile(filePath);
            var arr = toUint8Array(all);
            if (!arr) return null;
            var start = position || 0;
            if (start >= arr.byteLength) return new Uint8Array(0);
            return arr.subarray(start, Math.min(start + length, arr.byteLength));
        } catch (_readErr) {
            return null;
        }
    }

    function parseOctalField(bytes, start, length) {
        var str = '';
        for (var i = start; i < start + length; i++) {
            var b = bytes[i];
            if (b === 0) break;
            if (b === 32) {
                if (str.length > 0) break;
                continue;
            }
            if (b < 48 || b > 55) return null;
            str += String.fromCharCode(b);
        }
        if (!str) return 0;
        var val = parseInt(str, 8);
        if (!Number.isFinite(val) || val < 0) return null;
        return val;
    }

    function readAsciiZ(bytes, start, length) {
        var end = start + length;
        var out = '';
        for (var i = start; i < end; i++) {
            var b = bytes[i];
            if (b === 0) break;
            out += String.fromCharCode(b);
        }
        return out;
    }

    function isAllZeroBlock(bytes) {
        for (var i = 0; i < bytes.byteLength; i++) {
            if (bytes[i] !== 0) return false;
        }
        return true;
    }

    /* Nothing may hide after the end-of-archive block. */
    function isZeroToEnd(filePath, offset, fileSize) {
        var chunkSize = 64 * 1024;
        while (fileSize === null || offset < fileSize) {
            var chunk = readFileRange(filePath, offset, chunkSize);
            if (!chunk) return false;
            if (chunk.byteLength === 0) break;
            if (!isAllZeroBlock(chunk)) return false;
            offset += chunk.byteLength;
        }
        return true;
    }

    /* Native tar lookup lowercases names (SimplifyFileName, ASCII only). */
    function lowerAscii(value) {
        return value.replace(/[A-Z]+/g, function(run) { return run.toLowerCase(); });
    }

    /* Mirrors BaseSet::FillSetDetails (src/base_media_func.h): returns the six .grf names a
     * complete graphics descriptor references, or null when the descriptor is incomplete. */
    function parseObgGrfNames(bytes) {
        if (!bytes || bytes.byteLength === 0) return null;
        for (var i = 0; i < bytes.byteLength; i++) {
            if (bytes[i] === 0) return null;
        }
        var text;
        if (typeof TextDecoder === 'function') {
            try {
                text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
            } catch (_decErr) {
                return null;
            }
        } else {
            text = '';
            for (var j = 0; j < bytes.byteLength; j++) text += String.fromCharCode(bytes[j]);
        }

        var groups = Object.create(null);
        var group = null;
        var lines = text.split(/\r?\n/);
        for (var l = 0; l < lines.length; l++) {
            var line = lines[l].trim();
            if (!line || line.charAt(0) === ';' || line.charAt(0) === '#') continue;
            if (line.charAt(0) === '[') {
                var groupName = line.slice(1, line.indexOf(']'));
                group = groups[groupName] || (groups[groupName] = Object.create(null));
                continue;
            }
            var eq = line.indexOf('=');
            if (group === null || eq <= 0) continue;
            group[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
        }

        var metadata = groups.metadata;
        var files = groups.files;
        var md5s = groups.md5s;
        if (!metadata || !files || !md5s) return null;
        if (!metadata.name || !metadata.description) return null;
        if (!metadata.shortname || metadata.shortname.length !== 4) return null;
        if (!/^\d+(\.\d+)*$/.test(metadata.version || '')) return null;

        var grfNames = [];
        var identities = [];
        for (var k = 0; k < GRAPHICS_FILE_KEYS.length; k++) {
            var fileName = files[GRAPHICS_FILE_KEYS[k]];
            if (!fileName || !/\.grf$/i.test(fileName) || /[\\/]/.test(fileName)) return null;
            if (!/^[0-9a-fA-F]{32}$/.test(md5s[fileName] || '')) return null;
            var identity = lowerAscii(fileName);
            if (identities.indexOf(identity) !== -1) return null;
            identities.push(identity);
            grfNames.push(fileName);
        }
        return grfNames;
    }

    /* The .obg plus its six .grf paths when the descriptor is complete, otherwise null. */
    function completeObgFileSet(dirPath, obgName, obgSize) {
        if (typeof obgSize === 'number' && obgSize > MAX_OBG_BYTES) return null;
        var length = typeof obgSize === 'number' ? obgSize : MAX_OBG_BYTES;
        var grfNames = parseObgGrfNames(readFileRange(dirPath + '/' + obgName, 0, length));
        if (!grfNames) return null;
        var paths = grfNames.map(function(grfName) {
            return dirPath + '/' + grfName;
        });
        if (!paths.every(isRegularNonEmptyFile)) return null;
        return [dirPath + '/' + obgName].concat(paths);
    }

    function hasValidTarChecksum(header) {
        var expected = parseOctalField(header, 148, 8);
        var sum = 0;
        for (var i = 0; i < 512; i++) {
            sum += (i >= 148 && i < 156) ? 32 : header[i];
        }
        return expected === sum;
    }

    function isValidBasesetTarFile(filePath, knownSize) {
        var fileSize = (typeof knownSize === 'number' && Number.isFinite(knownSize)) ? knownSize : null;
        if (fileSize !== null && fileSize < 512) return false;
        var offset = 0;
        var entrySizes = Object.create(null);
        var descriptors = [];
        for (var h = 0; ; h++) {
            if (fileSize !== null && offset + 512 > fileSize) break;
            var header = readFileRange(filePath, offset, 512);
            if (!header) return false;
            if (header.byteLength < 512 || isAllZeroBlock(header)) break;
            if (h >= MAX_TAR_HEADERS) return false;
            var magic = readAsciiZ(header, 257, 6);
            if (magic !== 'ustar' && magic !== 'ustar ') return false;
            if (!hasValidTarChecksum(header)) return false;
            var size = parseOctalField(header, 124, 12);
            if (size === null) return false;
            if (fileSize !== null && offset + 512 + size > fileSize) return false;
            var name = readAsciiZ(header, 0, 100);
            var prefix = magic === 'ustar' ? readAsciiZ(header, 345, 155) : '';
            var fullName = lowerAscii((prefix ? (prefix + '/' + name) : name).replace(/^(\.\/)+/, ''));
            var typeFlag = header[156];
            if (typeFlag === 0 || typeFlag === 48) {
                if (fullName in entrySizes) return false;
                entrySizes[fullName] = size;
                if (/\.obg$/i.test(fullName) && size > 0 && size <= MAX_OBG_BYTES) {
                    descriptors.push({ name: fullName, offset: offset + 512, size: size });
                }
            }
            offset += 512 + Math.ceil(size / 512) * 512;
        }
        if (!isZeroToEnd(filePath, offset, fileSize)) return false;
        return descriptors.some(function(obg) {
            var dir = obg.name.slice(0, obg.name.lastIndexOf('/') + 1);
            var grfNames = parseObgGrfNames(readFileRange(filePath, obg.offset, obg.size));
            return Boolean(grfNames) && grfNames.every(function(grfName) {
                return entrySizes[dir + lowerAscii(grfName)] > 0;
            });
        });
    }

    function isRegularNonEmptyFile(targetPath) {
        if (typeof FS.stat !== 'function' && typeof FS.lstat !== 'function') {
            return false;
        }
        var st;
        try {
            st = statNoFollow(targetPath);
        } catch (_err) {
            return false;
        }
        if (isLinkStat(st) || !isFileStat(st)) return false;
        if (typeof st.size === 'number' && st.size <= 0) return false;
        return true;
    }

    /* Adds every file belonging to a valid baseset below dirPath to found (path -> true). */
    function collectBasesetFiles(dirPath, depth, found) {
        if (depth > 4 || typeof FS.readdir !== 'function') return;
        var entries;
        try {
            entries = FS.readdir(dirPath);
        } catch (_err) {
            return;
        }
        if (!Array.isArray(entries)) return;
        for (var i = 0; i < entries.length; i++) {
            var name = entries[i];
            if (name === '.' || name === '..') continue;
            var fullPath = dirPath + '/' + name;
            var st;
            try {
                st = statNoFollow(fullPath);
            } catch (_statErr) {
                continue;
            }
            if (isLinkStat(st)) continue;
            if (isFileStat(st)) {
                if (typeof st.size === 'number' && st.size <= 0) continue;
                if (/\.obg$/i.test(name)) {
                    (completeObgFileSet(dirPath, name, st.size) || []).forEach(function(member) {
                        found[member] = true;
                    });
                }
                if (/\.tar$/i.test(name) && isValidBasesetTarFile(fullPath, st.size)) {
                    found[fullPath] = true;
                }
            } else if (isDirStat(st)) {
                collectBasesetFiles(fullPath, depth + 1, found);
            }
        }
    }

    function listIdbfsBasesetFiles() {
        var found = Object.create(null);
        for (var i = 0; i < BASESET_IDBFS_DIRS.length; i++) {
            var dirCheck = assertNoSymlinkDirs(BASESET_IDBFS_DIRS[i]);
            if (!dirCheck.ok || dirCheck.missing) continue;
            collectBasesetFiles(BASESET_IDBFS_DIRS[i], 0, found);
        }
        return Object.keys(found).sort();
    }

    /* Two independent 32-bit rolling hashes over every byte. The FNV-1a step is bijective,
     * so any single-byte change alters the result. */
    function fullFileHash(filePath, size) {
        var bytes = readFileRange(filePath, 0, size);
        if (!bytes || bytes.byteLength !== size) return null;
        var h1 = 0x811c9dc5;
        var h2 = 0x9e3779b9;
        for (var i = 0; i < bytes.byteLength; i++) {
            h1 = Math.imul(h1 ^ bytes[i], 0x01000193);
            h2 = Math.imul((h2 << 5 | h2 >>> 27) ^ bytes[i], 0x85ebca6b);
        }
        return (h1 >>> 0).toString(16) + '-' + (h2 >>> 0).toString(16);
    }

    /* Identity of the validated IDBFS baseset inventory, or null when there is none. */
    function getIdbfsBasesetFingerprint() {
        var paths = listIdbfsBasesetFiles();
        if (paths.length === 0) return null;
        var inventory = [];
        for (var i = 0; i < paths.length; i++) {
            var st;
            try {
                st = statNoFollow(paths[i]);
            } catch (_err) {
                return null;
            }
            var contentHash = fullFileHash(paths[i], st.size);
            if (contentHash === null) return null;
            inventory.push({
                path: paths[i],
                size: st.size,
                mtimeMs: st.mtime instanceof Date ? st.mtime.getTime() : Number(st.mtime) || 0,
                contentHash: contentHash,
            });
        }
        return JSON.stringify(inventory);
    }

    function hasMemfsBaseset() {
        return isRegularNonEmptyFile(BASESET_MEMFS_PATH);
    }

    function hasIdbfsBaseset() {
        return listIdbfsBasesetFiles().length > 0;
    }

    function validateBasesetPath(rawPath) {
        if (typeof rawPath !== 'string' || rawPath.length === 0) return null;
        if (/[\u0000-\u001f\u007f\s\\?#]/.test(rawPath)) return null;
        if (rawPath.charAt(0) === '/' || rawPath.charAt(rawPath.length - 1) === '/') return null;
        if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(rawPath)) return null;
        var parts = rawPath.split('/');
        if (parts.length < 2 || parts[0] !== 'baseset') return null;
        for (var i = 0; i < parts.length; i++) {
            var seg = parts[i];
            if (!seg || seg === '.' || seg === '..') return null;
            if (/%2e|%2f|%5c/i.test(seg)) return null;
        }
        var normalized = parts.join('/');
        if (typeof location !== 'undefined' && location && typeof location.href === 'string' && typeof URL === 'function') {
            try {
                var baseUrl = new URL(location.href);
                var resolved = new URL('./' + normalized, baseUrl);
                if (resolved.origin !== baseUrl.origin) return null;
                if (resolved.pathname.indexOf('/baseset/') === -1) return null;
            } catch (_urlErr) {
                return null;
            }
        }
        return './' + normalized;
    }

    function isHtmlResponse(res) {
        if (!res || !res.headers || typeof res.headers.get !== 'function') return false;
        var ct = res.headers.get('content-type');
        return typeof ct === 'string' && /text\/html/i.test(ct);
    }

    /* Accept only a direct, same-URL 200 response. */
    function isTrustedHydrationResponse(res, requestUrl) {
        if (!res || res.status !== 200 || res.redirected || res.type === 'opaque' || isHtmlResponse(res)) {
            return false;
        }
        try {
            return res.url === new URL(requestUrl, resolveAssetBaseUrl()).href;
        } catch (_err) {
            return false;
        }
    }

    function warnBaseset(msg, err) {
        if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
            if (err !== undefined) {
                console.warn('[openttd-baseset] ' + msg, err);
            } else {
                console.warn('[openttd-baseset] ' + msg);
            }
        }
    }

    function errorBaseset(msg, err) {
        if (typeof console !== 'undefined' && console && typeof console.error === 'function') {
            if (err !== undefined) {
                console.error('[openttd-baseset] ' + msg, err);
            } else {
                console.error('[openttd-baseset] ' + msg);
            }
        }
    }

    var basesetDepRemoved = false;
    function finishBasesetHydration() {
        if (basesetDepRemoved) return;
        basesetDepRemoved = true;
        reportBootProgress('starting', 1, 1);
        if (typeof Module.removeRunDependency === 'function') {
            Module.removeRunDependency('baseset-hydrate');
        }
    }

    function getHydrationTimeoutMs() {
        if (typeof window !== 'undefined' && window &&
            typeof window.OPENTTD_HYDRATION_TIMEOUT_MS === 'number' &&
            Number.isFinite(window.OPENTTD_HYDRATION_TIMEOUT_MS) &&
            window.OPENTTD_HYDRATION_TIMEOUT_MS > 0) {
            return window.OPENTTD_HYDRATION_TIMEOUT_MS;
        }
        return HYDRATION_TIMEOUT_MS;
    }

    function hydrateBasesetAfterInitialSync() {
        if (typeof fetch !== 'function') {
            finishBasesetHydration();
            return;
        }
        var manifestLoaded = false;
        var manifestBaseset = null;
        var buildIdUpdated = false;
        var streamedBaseset = false;
        var timedOut = false;
        var timeoutMs = getHydrationTimeoutMs();
        var controller = typeof AbortController === 'function' ? new AbortController() : null;
        var fetchOpts = { redirect: 'error', credentials: 'same-origin' };
        if (controller) fetchOpts.signal = controller.signal;
        var timeoutTimer = null;

        var timeoutPromise = new Promise(function(_resolve, reject) {
            timeoutTimer = setTimeout(function() {
                timedOut = true;
                if (controller) {
                    try {
                        controller.abort();
                    } catch (_abortErr) {
                        /* Ignore abort errors. */
                    }
                }
                reject(new Error('Baseset hydration timed out after ' + timeoutMs + ' ms.'));
            }, timeoutMs);
        });

        var hydrationWork = Promise.resolve().then(function() {
            return fetch(BUILD_MANIFEST_URL, fetchOpts).then(function(res) {
                if (!isTrustedHydrationResponse(res, BUILD_MANIFEST_URL) || typeof res.json !== 'function') {
                    return null;
                }
                return res.json();
            }).catch(function() {
                return null;
            });
        }).then(function(manifest) {
            if (timedOut) return null;
            if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
                manifestLoaded = true;
            }
            // Only a schema 1 manifest is understood; adopt nothing from any other shape.
            if (manifestLoaded && manifest.schema === 1) {
                if (typeof manifest.build_id === 'string' && manifest.build_id.trim() !== '') {
                    var hasPresetBuildId =
                        typeof window !== 'undefined' &&
                        window &&
                        typeof window.OPENTTD_BUILD_ID === 'string' &&
                        window.OPENTTD_BUILD_ID.trim() !== '';
                    if (!hasPresetBuildId && typeof window !== 'undefined' && window) {
                        window.OPENTTD_BUILD_ID = manifest.build_id.trim();
                        buildIdUpdated = true;
                    }
                }
                if (manifest.baseset && typeof manifest.baseset === 'object' && !Array.isArray(manifest.baseset)) {
                    manifestBaseset = manifest.baseset;
                }
            }
            var expectedEngineBytes = 0;
            if (manifest && Array.isArray(manifest.core_assets)) {
                for (var caIdx = 0; caIdx < manifest.core_assets.length; caIdx++) {
                    var caEntry = manifest.core_assets[caIdx];
                    if (caEntry && caEntry.path === 'openttd.data' && Number(caEntry.size_bytes) > 0) {
                        expectedEngineBytes = Number(caEntry.size_bytes);
                        break;
                    }
                }
            }
            if (!(expectedEngineBytes > 0) && manifest && manifest.assets && manifest.assets['openttd.data']) {
                expectedEngineBytes = Number(manifest.assets['openttd.data'].bytes || manifest.assets['openttd.data'].size_bytes || 0);
            }
            if (expectedEngineBytes > 0 && typeof window !== 'undefined' && window) {
                window.openttdBootExpectedBytes = expectedEngineBytes;
            }

            if (hasMemfsBaseset()) {
                return null;
            }

            var targetUrl = null;
            var expectedSha256 = null;
            var expectedSize = null;

            if (manifestBaseset) {
                targetUrl = validateBasesetPath(manifestBaseset.path);
                if (!targetUrl) {
                    errorBaseset('Rejected invalid baseset path in build-manifest.json.');
                    return null;
                }
                expectedSha256 = typeof manifestBaseset.sha256 === 'string' ? manifestBaseset.sha256.trim().toLowerCase() : '';
                expectedSize = manifestBaseset.size_bytes;
                if (!/^[0-9a-f]{64}$/.test(expectedSha256) || !Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
                    errorBaseset('Baseset entry in build-manifest.json lacks a valid size_bytes and 64-hex sha256; refusing to hydrate.');
                    return null;
                }
            } else if (!manifestLoaded && !hasIdbfsBaseset()) {
                targetUrl = BASESET_DEFAULT_URL;
                expectedSha256 = PINNED_OPENGFX_SHA256;
                expectedSize = PINNED_OPENGFX_SIZE;
            } else {
                return null;
            }

            return fetch(targetUrl, fetchOpts).then(function(res) {
                if (timedOut) return null;
                var canStream = res && res.body && typeof res.body.getReader === 'function';
                if (!isTrustedHydrationResponse(res, targetUrl) || (!canStream && typeof res.arrayBuffer !== 'function')) {
                    return null;
                }
                if (canStream) {
                    streamedBaseset = true;
                    var reader = res.body.getReader();
                    var chunks = [];
                    var loaded = 0;
                    function readNextChunk() {
                        return reader.read().then(function(part) {
                            if (part.done) {
                                var combined = new Uint8Array(loaded);
                                var offset = 0;
                                chunks.forEach(function(chunk) { combined.set(chunk, offset); offset += chunk.byteLength; });
                                return combined.buffer;
                            }
                            var chunk = toUint8Array(part.value);
                            if (chunk && chunk.byteLength) {
                                chunks.push(chunk);
                                loaded += chunk.byteLength;
                                var graphicsTotal = Math.max(1, expectedSize || PINNED_OPENGFX_SIZE);
                                reportBootProgress('graphics', Math.min(loaded, graphicsTotal), graphicsTotal);
                            }
                            return readNextChunk();
                        });
                    }
                    return readNextChunk();
                }
                return res.arrayBuffer();
            }).then(function(buf) {
                if (timedOut || !buf) return null;
                var bytes = new Uint8Array(buf);
                var graphicsTotal = Math.max(1, expectedSize || bytes.byteLength || PINNED_OPENGFX_SIZE);
                reportBootProgress('graphics', Math.min(bytes.byteLength, graphicsTotal), graphicsTotal);
                if (bytes.byteLength === 0) return null;
                if (bytes.byteLength !== expectedSize) {
                    errorBaseset('Baseset size mismatch (expected ' + expectedSize + ', got ' + bytes.byteLength + '); refusing to write.');
                    return null;
                }

                return computeSha256Hex(bytes).then(function(actualSha256) {
                    if (timedOut) return null;
                    if (!actualSha256) {
                        errorBaseset('Baseset SHA-256 verification unavailable (Web Crypto missing or digest failed); refusing to write unverified archive.');
                        return null;
                    }
                    if (actualSha256.toLowerCase() !== expectedSha256) {
                        errorBaseset('Baseset SHA-256 mismatch (expected ' + expectedSha256 + ', got ' + actualSha256 + '); refusing to write.');
                        return null;
                    }
                    try {
                        ensureDir(BASESET_MEMFS_DIR);
                        FS.writeFile(BASESET_MEMFS_PATH, bytes);
                    } catch (writeErr) {
                        warnBaseset('Failed to write hydrated baseset to MEMFS:', writeErr);
                    }
                    return null;
                });
            }).catch(function(fetchErr) {
                if (!timedOut) {
                    warnBaseset('Baseset hydration fetch unavailable:', fetchErr);
                }
                return null;
            });
        }).catch(function(err) {
            if (!timedOut) {
                warnBaseset('Baseset hydration skipped due to error:', err);
            }
            return null;
        });

        function cleanupHydration() {
            if (timeoutTimer !== null) {
                clearTimeout(timeoutTimer);
                timeoutTimer = null;
            }
            if (buildIdUpdated) {
                emitStatus();
            }
            finishBasesetHydration();
        }

        Promise.race([hydrationWork, timeoutPromise]).catch(function(err) {
            warnBaseset('Baseset hydration aborted:', err);
        }).then(cleanupHydration, cleanupHydration);
    }

    emitStatus('loading', 'load', null);
    Module.addRunDependency('syncfs');
    if (typeof Module.addRunDependency === 'function') {
        Module.addRunDependency('baseset-hydrate');
    }
    refreshStorageInfo();
    var initialDone = false;
    function onInitialSyncDone(err) {
        if (initialDone) return;
        initialDone = true;
        syncfsInitialInFlight = false;
        confirmedPersistentBasesetFingerprint = err ? null : getIdbfsBasesetFingerprint();
        if (!err) { persistedSaveFingerprints = captureCurrentSaveFingerprints(); lastErrorKind = null; lastErrorMessage = null; }
        if (err) {
            window.openttd_fs_load_failed = true;
            syncfsLoadError = err;
            releaseLockOnLoadFailure();
            emitStatus('load_failed', 'load', err);
            reportSyncFsError(err, 'load');
        } else if (window.openttd_fs_tab_locked) {
            emitStatus('locked', 'lock', makeTabLockedError());
        } else if (!lockPending && hasWriteOwnership()) {
            emitStatus('ready', 'load', null);
        }
        resolveInitialSyncWaiters();
        Module.removeRunDependency('syncfs');
        maybeFlushAfterReady();
        hydrateBasesetAfterInitialSync();
    }
    function startInitialSync() {
        if (initialSyncStarted) return;
        initialSyncStarted = true;
        function attempt(attemptNo) {
            try {
                FS.syncfs(true, function(err) {
                    if (err && isRecoverableIdbError(err) && attemptNo < 2) {
                        resetIdbfsHandles();
                        var delay = window.OPENTTD_IDBFS_RETRY_DELAY_MS === 0 ? 0 : 150 * (attemptNo + 1);
                        setTimeout(function() { attempt(attemptNo + 1); }, delay);
                    } else onInitialSyncDone(err);
                });
            } catch (initErr) {
                if (isRecoverableIdbError(initErr) && attemptNo < 2) {
                    resetIdbfsHandles();
                    var delay = window.OPENTTD_IDBFS_RETRY_DELAY_MS === 0 ? 0 : 150 * (attemptNo + 1);
                    setTimeout(function() { attempt(attemptNo + 1); }, delay);
                } else onInitialSyncDone(initErr);
            }
        }
        attempt(0);
    }

    window.openttd_syncfs = function(callback) {
        if (window.openttd_fs_load_failed) {
            var loadErr = makeLoadFailedError();
            if (typeof console !== 'undefined' && console && typeof console.error === 'function') {
                console.error('[openttd-fs] Skipping FS.syncfs write because initial IDBFS load failed.');
            }
            emitStatus('load_failed', 'load', loadErr);
            reportSyncFsError(loadErr, 'load');
            if (typeof callback === 'function') {
                callback(loadErr);
            }
            return;
        }
        if (window.openttd_fs_tab_locked || lockReleasing || lockReleased) {
            var lockErr = makeTabLockedError();
            if (typeof console !== 'undefined' && console && typeof console.error === 'function') {
                console.error('[openttd-fs] Skipping FS.syncfs write because this tab does not hold the save writer lock.');
            }
            emitStatus('locked', 'lock', lockErr);
            reportSyncFsError(lockErr, 'lock');
            if (typeof callback === 'function') {
                callback(lockErr);
            }
            return;
        }
        if (syncfsInitialInFlight || lockPending || syncfsWriteInFlight) {
            syncfsPendingCallbacks.push(callback);
            return;
        }
        if (!hasWriteOwnership()) {
            var ownerErr = makeTabLockedError();
            if (typeof console !== 'undefined' && console && typeof console.error === 'function') {
                console.error('[openttd-fs] Skipping FS.syncfs write without confirmed writer lock ownership.');
            }
            emitStatus('locked', 'lock', ownerErr);
            reportSyncFsError(ownerErr, 'lock');
            if (typeof callback === 'function') {
                callback(ownerErr);
            }
            return;
        }
        /* Copy the virtual FS to the persistent storage. */
        startWriteFlush([callback]);
    };

    function detectMagicAndCodec(bytes) {
        if (!bytes || bytes.length < 4) {
            return { magic: '', codec: 'unknown' };
        }
        var magic =
            String.fromCharCode(bytes[0]) +
            String.fromCharCode(bytes[1]) +
            String.fromCharCode(bytes[2]) +
            String.fromCharCode(bytes[3]);
        var codec = Object.prototype.hasOwnProperty.call(MAGIC_TO_CODEC, magic)
            ? MAGIC_TO_CODEC[magic]
            : 'unknown';
        return { magic: magic, codec: codec };
    }

    function readFirstFourBytes(filePath) {
        return readFileRange(filePath, 0, 4);
    }

    function isUint8ArrayLike(val) {
        return Boolean(val) && Object.prototype.toString.call(val) === '[object Uint8Array]';
    }

    function toUint8Array(val) {
        if (isUint8ArrayLike(val)) return val;
        if (val instanceof ArrayBuffer) return new Uint8Array(val);
        if (Array.isArray(val)) return new Uint8Array(val);
        return null;
    }

    function isLinkStat(st) {
        return Boolean(st && typeof FS.isLink === 'function' && FS.isLink(st.mode));
    }

    function isFileStat(st) {
        if (!st) return false;
        if (typeof FS.isFile === 'function') return FS.isFile(st.mode);
        return !isLinkStat(st);
    }

    function isDirStat(st) {
        if (!st || isLinkStat(st)) return false;
        if (typeof FS.isDir === 'function') return FS.isDir(st.mode);
        if (typeof FS.isFile === 'function') return !FS.isFile(st.mode);
        return true;
    }

    function statNoFollow(targetPath) {
        if (typeof FS.lstat === 'function') {
            return FS.lstat(targetPath);
        }
        return FS.stat(targetPath);
    }

    function assertNoSymlinkDirs(dirPath) {
        if (typeof FS.lstat !== 'function' && typeof FS.stat !== 'function') {
            return { ok: true, missing: true };
        }
        var parts = dirPath.split('/').filter(Boolean);
        var personalParts = personal_dir.split('/').filter(Boolean);
        var cur = '';
        for (var i = 0; i < parts.length; i++) {
            cur += '/' + parts[i];
            if (i + 1 < personalParts.length) continue;
            var st;
            try {
                st = statNoFollow(cur);
            } catch (statErr) {
                if (isEnoentError(statErr)) {
                    return { ok: true, missing: true };
                }
                return { ok: false, error: statErr };
            }
            if (isLinkStat(st)) {
                return { ok: false, error: new Error('Symlinked directory is not allowed: ' + cur) };
            }
            if (!isDirStat(st)) {
                return { ok: false, error: new Error('Expected directory but found non-directory: ' + cur) };
            }
        }
        return { ok: true, missing: false };
    }

    function parseNewGrfsFromConfig() {
        var text = null;
        try {
            var raw = FS.readFile(CONFIG_PATH, { encoding: 'utf8' });
            if (typeof raw === 'string') {
                text = raw;
            } else {
                var arr = toUint8Array(raw);
                if (arr && typeof TextDecoder === 'function') {
                    text = new TextDecoder('utf-8').decode(arr);
                } else if (arr) {
                    var chars = [];
                    for (var k = 0; k < arr.byteLength; k++) chars.push(String.fromCharCode(arr[k]));
                    text = chars.join('');
                }
            }
        } catch (_err) {
            return [];
        }
        if (typeof text !== 'string' || text.length === 0) return [];

        var lines = text.split(/\r?\n/);
        var entries = [];
        var inNewGrf = false;
        for (var i = 0; i < lines.length; i++) {
            var trimmed = lines[i].trim();
            if (!trimmed || trimmed.charAt(0) === '#' || trimmed.charAt(0) === ';') {
                continue;
            }
            if (trimmed.charAt(0) === '[') {
                if (inNewGrf) {
                    /* Match IniFile::GetGroup("newgrf"): only inspect the first [newgrf] section. */
                    break;
                }
                if (trimmed === '[newgrf]') {
                    inNewGrf = true;
                }
                continue;
            }
            if (inNewGrf) {
                entries.push(trimmed);
            }
        }
        return entries;
    }

    function computeSha256Hex(bytes) {
        var subtle = (typeof crypto !== 'undefined' && crypto && crypto.subtle && typeof crypto.subtle.digest === 'function')
            ? crypto.subtle
            : null;
        if (!subtle) return Promise.resolve(null);
        try {
            var digestInput = (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength)
                ? bytes
                : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
            return Promise.resolve(subtle.digest('SHA-256', digestInput)).then(function(digest) {
                var view = new Uint8Array(digest);
                var hex = '';
                for (var i = 0; i < view.length; i++) {
                    var h = view[i].toString(16);
                    hex += h.length === 1 ? '0' + h : h;
                }
                return hex;
            }).catch(function() {
                return null;
            });
        } catch (_err) {
            return Promise.resolve(null);
        }
    }

    function validateExportSavePath(savePath) {
        if (typeof savePath !== 'string' || savePath.length === 0) {
            return { ok: false, error: 'Save path must be a non-empty string.' };
        }
        if (/[\u0000-\u001f\u007f]/.test(savePath) || savePath.indexOf('\\') !== -1) {
            return { ok: false, error: 'Save path contains invalid characters.' };
        }
        if (savePath.charAt(0) !== '/') {
            return { ok: false, error: 'Save path must be absolute and inside ' + SAVE_DIR + '/' };
        }
        var rawParts = savePath.split('/');
        var parts = [];
        for (var i = 0; i < rawParts.length; i++) {
            var seg = rawParts[i];
            if (seg === '' || seg === '.') continue;
            if (seg === '..') {
                return { ok: false, error: 'Save path must not contain ".." segments.' };
            }
            parts.push(seg);
        }
        var canonical = '/' + parts.join('/');
        var savePrefix = SAVE_DIR + '/';
        if (canonical.indexOf(savePrefix) !== 0) {
            return { ok: false, error: 'Save path must be inside ' + savePrefix };
        }
        if (!/\.sav$/i.test(canonical)) {
            return { ok: false, error: 'Save path must reference a .sav file.' };
        }

        /* Verify no symlink traversal anywhere from personal_dir down to target file. */
        var prefixParts = personal_dir.split('/').filter(Boolean);
        var checkPath = '';
        var fileSize = null;
        for (var j = 0; j < parts.length; j++) {
            checkPath += '/' + parts[j];
            if (j + 1 < prefixParts.length) continue;
            var st;
            try {
                st = statNoFollow(checkPath);
            } catch (_statErr) {
                return { ok: false, error: 'Save file does not exist: ' + canonical };
            }
            if (isLinkStat(st)) {
                return { ok: false, error: 'Symlinks are not allowed in save paths.' };
            }
            if (j < parts.length - 1) {
                if (!isDirStat(st)) {
                    return { ok: false, error: 'Save path parent component is not a directory.' };
                }
            } else {
                if (!isFileStat(st)) {
                    return { ok: false, error: 'Save path is not a regular file.' };
                }
                if (typeof st.size === 'number' && Number.isFinite(st.size)) {
                    fileSize = st.size;
                }
            }
        }

        return { ok: true, path: canonical, filename: parts[parts.length - 1], sizeBytes: fileSize };
    }

    function sanitizeImportFilename(fileName) {
        if (typeof fileName !== 'string') {
            return { ok: false, error: 'Filename must be a string.' };
        }
        if (fileName.indexOf('\u0000') !== -1) {
            return { ok: false, error: 'Filename contains invalid null byte.' };
        }
        var trimmed = fileName.trim();
        var slashParts = trimmed.split(/[\\/]/);
        var base = slashParts[slashParts.length - 1];
        base = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
        if (!base || base === '.' || base === '..') {
            return { ok: false, error: 'Invalid save filename.' };
        }
        if (/\.sav$/i.test(base)) {
            base = base.slice(0, -4);
        }
        base = base.replace(/[^A-Za-z0-9._ -]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
        if (!base || base === '.' || base === '..') {
            return { ok: false, error: 'Invalid save filename after sanitization.' };
        }
        if (base.length > 120) {
            base = base.slice(0, 120).replace(/[.\s]+$/g, '');
        }
        if (!base || base === '.' || base === '..') {
            return { ok: false, error: 'Invalid save filename after sanitization.' };
        }
        return { ok: true, base: base };
    }

    function ensureDir(dirPath) {
        var parts = dirPath.split('/').filter(Boolean);
        var cur = '';
        for (var i = 0; i < parts.length; i++) {
            cur += '/' + parts[i];
            var st = null;
            var missing = false;
            try {
                st = statNoFollow(cur);
            } catch (statErr) {
                if (isEnoentError(statErr)) {
                    missing = true;
                } else {
                    throw statErr;
                }
            }
            if (!missing) {
                if (isLinkStat(st)) {
                    throw new Error('Symlinked directory is not allowed: ' + cur);
                }
                if (!isDirStat(st)) {
                    throw new Error('Path component is not a directory: ' + cur);
                }
                continue;
            }
            try {
                FS.mkdir(cur);
            } catch (mkdirErr) {
                if (!isEexistError(mkdirErr)) {
                    throw mkdirErr;
                }
                var st2 = statNoFollow(cur);
                if (isLinkStat(st2)) {
                    throw new Error('Symlinked directory is not allowed: ' + cur);
                }
                if (!isDirStat(st2)) {
                    throw new Error('Path component is not a directory: ' + cur);
                }
            }
        }
    }

    function ensureSaveDir() {
        var check = assertNoSymlinkDirs(SAVE_DIR);
        if (!check.ok) {
            throw check.error;
        }
        ensureDir(SAVE_DIR);
        var postCheck = assertNoSymlinkDirs(SAVE_DIR);
        if (!postCheck.ok) {
            throw postCheck.error;
        }
    }

    function formatBytesCompact(n) {
        if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return 'unknown';
        if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MiB';
        if (n >= 1024) return (n / 1024).toFixed(1) + ' KiB';
        return Math.round(n) + ' B';
    }

    function runSyncFsPromise(onSyncComplete) {
        return new Promise(function(resolve) {
            window.openttd_syncfs(function(err) {
                var normalizedErr = err || null;
                if (typeof onSyncComplete === 'function') {
                    try {
                        onSyncComplete(normalizedErr);
                    } catch (_syncHookErr) {
                        /* Keep draining completion promise. */
                    }
                }
                resolve(normalizedErr);
            });
        });
    }

    function validateOptionalMeta(optionalMeta, computedSha256, detectedCodec) {
        var warnings = [];
        if (optionalMeta === undefined || optionalMeta === null || optionalMeta === '') {
            return warnings;
        }
        var meta = optionalMeta;
        if (typeof optionalMeta === 'string') {
            try {
                meta = JSON.parse(optionalMeta);
            } catch (_parseErr) {
                warnings.push('Could not parse optional metadata JSON; imported save without metadata checks.');
                return warnings;
            }
        }
        if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
            warnings.push('Optional metadata is not a JSON object; skipped metadata checks.');
            return warnings;
        }
        if (meta.schema !== undefined && meta.schema !== 1) {
            warnings.push('Metadata schema version (' + safePrimitiveLabel(meta.schema) + ') differs from supported schema 1.');
        }
        var currentBuildId = getBuildId();
        if (typeof meta.build_id === 'string' && meta.build_id && meta.build_id !== currentBuildId) {
            warnings.push('Save build_id ("' + meta.build_id + '") differs from current build ("' + currentBuildId + '").');
        }
        if (typeof meta.codec === 'string' && meta.codec && meta.codec !== detectedCodec) {
            warnings.push('Metadata codec ("' + meta.codec + '") differs from detected codec ("' + detectedCodec + '").');
        }
        if (typeof meta.sha256 === 'string' && meta.sha256) {
            if (computedSha256) {
                if (meta.sha256.toLowerCase() !== computedSha256.toLowerCase()) {
                    warnings.push('SHA-256 checksum mismatch between save bytes and metadata JSON.');
                }
            } else {
                warnings.push('Could not verify metadata SHA-256 checksum (Web Crypto unavailable).');
            }
        }
        if (Array.isArray(meta.newgrfs) && meta.newgrfs.length > 0) {
            warnings.push('Metadata lists ' + meta.newgrfs.length + ' NewGRF(s); verify matching NewGRF files are installed before loading.');
        }
        return warnings;
    }

    function scanSaveFolder(dirPath, folderLabel, outList) {
        var dirCheck = assertNoSymlinkDirs(dirPath);
        if (!dirCheck.ok || dirCheck.missing) return;
        var entries;
        try {
            entries = FS.readdir(dirPath);
        } catch (_err) {
            return;
        }
        if (!Array.isArray(entries)) return;
        for (var i = 0; i < entries.length; i++) {
            var name = entries[i];
            if (name === '.' || name === '..' || !/\.sav$/i.test(name)) continue;
            var fullPath = dirPath + '/' + name;
            var st;
            try {
                st = statNoFollow(fullPath);
            } catch (_statErr) {
                continue;
            }
            if (isLinkStat(st) || !isFileStat(st)) continue;
            var header = readFirstFourBytes(fullPath);
            var magicInfo = detectMagicAndCodec(header);
            var mtimeMs = 0;
            if (st && st.mtime !== undefined && st.mtime !== null) {
                mtimeMs = st.mtime instanceof Date ? st.mtime.getTime() : Number(st.mtime) || 0;
            }
            var sizeBytes = (st && typeof st.size === 'number' && Number.isFinite(st.size)) ? st.size : 0;
            outList.push({
                name: name,
                path: fullPath,
                folder: folderLabel,
                sizeBytes: sizeBytes,
                magic: magicInfo.magic,
                codec: magicInfo.codec,
                mtime: mtimeMs,
            });
        }
    }

    function allocateNewSlot(baseName, startIndex) {
        var existingLower = {};
        try {
            var entries = FS.readdir(SAVE_DIR);
            if (Array.isArray(entries)) {
                for (var i = 0; i < entries.length; i++) {
                    existingLower[String(entries[i]).toLowerCase()] = true;
                }
            }
        } catch (err) {
            if (!isEnoentError(err)) {
                return { ok: false, error: 'Failed to read save directory: ' + safeErrorMessage(err) };
            }
        }

        function checkCandidate(name) {
            if (existingLower[name.toLowerCase()]) {
                return { available: false };
            }
            try {
                statNoFollow(SAVE_DIR + '/' + name);
                return { available: false };
            } catch (statErr) {
                if (isEnoentError(statErr)) {
                    return { available: true };
                }
                return { available: false, error: 'Failed to check save slot "' + name + '": ' + safeErrorMessage(statErr) };
            }
        }

        var n = (typeof startIndex === 'number' && startIndex >= 0) ? startIndex : 0;
        if (n === 0) {
            var initial = baseName + '.sav';
            var initialCheck = checkCandidate(initial);
            if (initialCheck.error) return { ok: false, error: initialCheck.error };
            if (initialCheck.available) return { ok: true, filename: initial, nextIndex: 1 };
            n = 1;
        }
        for (; n <= 100000; n++) {
            var candidate = baseName + '_imported_' + n + '.sav';
            var check = checkCandidate(candidate);
            if (check.error) return { ok: false, error: check.error };
            if (check.available) return { ok: true, filename: candidate, nextIndex: n + 1 };
        }
        return { ok: false, error: 'Could not allocate an unused save slot after 100000 attempts.' };
    }

    /* Emscripten FS.open POSIX flags (FS_modeStringToFlags does not accept 'wx'):
     * O_WRONLY (1) | O_CREAT (64) | O_EXCL (128) | O_NOFOLLOW (131072) = 131265. */
    var EMSCRIPTEN_OPEN_EXCL_CREATE = 1 | 64 | 128 | 131072;

    function writeFileExclusive(targetPath, bytes) {
        if (typeof FS.open === 'function' && typeof FS.write === 'function' && typeof FS.close === 'function') {
            var fd = null;
            var created = false;
            var createdIno = null;
            var offset = 0;
            var writeErr = null;
            var closeErr = null;
            try {
                fd = FS.open(targetPath, EMSCRIPTEN_OPEN_EXCL_CREATE, 438);
                created = true;
                createdIno = captureInode(fd, targetPath);
                while (offset < bytes.byteLength) {
                    var written = FS.write(fd, bytes, offset, bytes.byteLength - offset, offset);
                    if (typeof written !== 'number' || written <= 0) {
                        throw new Error('Short or stalled write while creating imported save.');
                    }
                    offset += written;
                }
            } catch (err) {
                writeErr = err;
            } finally {
                if (fd !== null && fd !== undefined) {
                    try {
                        FS.close(fd);
                    } catch (cErr) {
                        closeErr = cErr;
                    }
                }
            }
            if (writeErr || closeErr) {
                var finalErr = writeErr || closeErr;
                return {
                    ok: false,
                    created: created,
                    eexist: !created && isEexistError(finalErr),
                    error: finalErr,
                    /* A partial file is ours only while it holds exactly what was written. */
                    rollbackNote: created
                        ? safeRollbackImportedFile(targetPath, createdIno, bytes.subarray(0, offset))
                        : '',
                };
            }
            return { ok: true, created: true, eexist: false, error: null, ino: createdIno };
        }

        try {
            statNoFollow(targetPath);
            return {
                ok: false,
                created: false,
                eexist: true,
                error: new Error('Target save slot already exists: ' + targetPath),
            };
        } catch (statErr) {
            if (!isEnoentError(statErr)) {
                return { ok: false, created: false, eexist: false, error: statErr };
            }
        }
        try {
            FS.writeFile(targetPath, bytes);
            return { ok: true, created: true, eexist: false, error: null, ino: captureInode(null, targetPath) };
        } catch (fallbackErr) {
            return { ok: false, created: false, eexist: isEexistError(fallbackErr), error: fallbackErr };
        }
    }

    /* Inode of the file just created, preferably taken from the still-open descriptor. */
    function captureInode(fd, targetPath) {
        var isIno = function(value) {
            return Number.isInteger(value) && value > 0;
        };
        if (fd && fd.node && isIno(fd.node.id)) return fd.node.id;
        try {
            if (fd !== null && typeof FS.fstat === 'function') {
                var fst = FS.fstat(typeof fd === 'object' ? fd.fd : fd);
                if (fst && isIno(fst.ino)) return fst.ino;
            }
            var st = statNoFollow(targetPath);
            return (st && isIno(st.ino)) ? st.ino : null;
        } catch (_err) {
            return null;
        }
    }

    /* Unlink a failed import only while the path still holds that exact file and bytes.
     * Returns '' on success, otherwise a note for the user. */
    function safeRollbackImportedFile(targetPath, expectedIno, bytes) {
        if (expectedIno === null) {
            return ' (rollback skipped: file identity could not be verified, so ' + targetPath + ' was not deleted)';
        }
        var preserved = ' (a newer replacement file at that path was preserved)';
        try {
            var st = statNoFollow(targetPath);
            if (isLinkStat(st) || !isFileStat(st)) return preserved;
            if (st.ino !== expectedIno) return preserved;
            if (st.size !== bytes.byteLength) return preserved;
            var current = toUint8Array(FS.readFile(targetPath));
            if (!current || current.byteLength !== bytes.byteLength) return preserved;
            for (var i = 0; i < bytes.byteLength; i++) {
                if (current[i] !== bytes[i]) return preserved;
            }
            FS.unlink(targetPath);
            return '';
        } catch (err) {
            if (isEnoentError(err)) return '';
            return ' (rollback unlink failed: ' + safeErrorMessage(err) + ')';
        }
    }

    window.openttdStorage = {
        getStatus: function() {
            var snap = getStatusSnapshot();
            snap.buildId = getBuildId();
            return snap;
        },
        classifyError: classifyStorageError,
        resetIdbfsHandles: resetIdbfsHandles,

        hasPersistentBaseset: function() {
            var current = getIdbfsBasesetFingerprint();
            return current !== null && current === confirmedPersistentBasesetFingerprint;
        },

        hasLocalBaseset: function() {
            return hasMemfsBaseset() || hasIdbfsBaseset();
        },

        requestPersistence: function() {
            var persistPromise;
            if (typeof navigator !== 'undefined' && navigator && navigator.storage && typeof navigator.storage.persist === 'function') {
                try {
                    persistPromise = Promise.resolve(navigator.storage.persist()).then(function(granted) {
                        storagePersisted = Boolean(granted);
                    }).catch(function() {
                        /* Keep existing persisted state on rejection. */
                    });
                } catch (_err) {
                    persistPromise = Promise.resolve();
                }
            } else {
                persistPromise = Promise.resolve();
            }
            return persistPromise.then(function() {
                return refreshStorageEstimate();
            }).then(function() {
                emitStatus();
                return window.openttdStorage.getStatus();
            });
        },

        listSaves: function() {
            var saves = [];
            scanSaveFolder(SAVE_DIR, 'save', saves);
            scanSaveFolder(AUTOSAVE_DIR, 'autosave', saves);
            saves.sort(function(a, b) {
                if (b.mtime !== a.mtime) return b.mtime - a.mtime;
                return a.path < b.path ? -1 : (a.path > b.path ? 1 : 0);
            });
            saves.forEach(function(item) { item.persisted = persistedSaveFingerprints[item.path] === (item.sizeBytes + ':' + item.mtime); });
            return saves;
        },

        exportSave: function(savePath) {
            var check = validateExportSavePath(savePath);
            if (!check.ok) {
                return Promise.reject(new Error(check.error));
            }
            if (typeof check.sizeBytes === 'number' && check.sizeBytes > MAX_IMPORT_BYTES) {
                return Promise.reject(new Error('Save file exceeds the 128 MiB browser export limit.'));
            }
            var bytes;
            try {
                var raw = FS.readFile(check.path);
                bytes = toUint8Array(raw);
                if (!bytes) {
                    return Promise.reject(new Error('Failed to read save bytes.'));
                }
            } catch (readErr) {
                return Promise.reject(readErr);
            }
            var magicInfo = detectMagicAndCodec(bytes);
            var newgrfs = parseNewGrfsFromConfig();
            return computeSha256Hex(bytes).then(function(sha256) {
                return {
                    filename: check.filename,
                    bytes: bytes,
                    metadata: {
                        schema: 1,
                        filename: check.filename,
                        exported_at: new Date().toISOString(),
                        build_id: getBuildId(),
                        codec: magicInfo.codec,
                        magic: magicInfo.magic,
                        size_bytes: bytes.byteLength,
                        sha256: sha256,
                        newgrfs: newgrfs,
                        newgrfs_source: 'openttd.cfg',
                    },
                };
            });
        },

        importSave: function(fileName, callerBytes, optionalMeta) {
            /* Validate and snapshot synchronously: later caller mutations (including resizing
             * the backing ArrayBuffer) must not change what is validated or written. */
            var reject = function(message) {
                return Promise.resolve({ ok: false, error: message });
            };
            if (!isUint8ArrayLike(callerBytes)) {
                return reject('Save data must be a Uint8Array.');
            }
            var length = callerBytes.byteLength;
            if (length === 0) {
                return reject('Save file is empty.');
            }
            if (length < MIN_IMPORT_BYTES) {
                return reject('Save file is too small to be a valid OpenTTD savegame (minimum 8 bytes).');
            }
            if (length > MAX_IMPORT_BYTES) {
                return reject('Save file exceeds the 128 MiB browser import limit.');
            }
            var bytes;
            try {
                bytes = new Uint8Array(length);
                bytes.set(callerBytes);
            } catch (copyErr) {
                return reject('Failed to copy save data: ' + safeErrorMessage(copyErr));
            }
            var task = importQueue.then(function() {
                return waitForImportReady().then(function() {
                    if (window.openttd_fs_load_failed) {
                        return { ok: false, error: 'Cannot import save: initial browser storage load failed (saving is disabled).' };
                    }
                    if (syncfsInitialInFlight) {
                        return { ok: false, error: 'Cannot import save: initial browser storage population is still in progress.' };
                    }
                    if (!hasWriteOwnership()) {
                        return { ok: false, error: 'Cannot import save: this tab does not hold the exclusive save writer lock (read-only mode).' };
                    }
                    var magicInfo = detectMagicAndCodec(bytes);
                    if (magicInfo.codec === 'lzo') {
                        return { ok: false, error: 'LZO-compressed saves (OTTD) are not supported in browser WASM. Re-save with zstd, lzma, zlib, or uncompressed format.' };
                    }
                    if (!Object.prototype.hasOwnProperty.call(IMPORTABLE_CODECS, magicInfo.codec)) {
                        return { ok: false, error: 'Invalid OpenTTD savegame magic header (expected OTTS, OTTX, OTTZ, or OTTN).' };
                    }
                    var nameCheck = sanitizeImportFilename(fileName);
                    if (!nameCheck.ok) {
                        return { ok: false, error: nameCheck.error };
                    }

                    return Promise.all([
                        refreshStorageEstimate(),
                        computeSha256Hex(bytes),
                    ]).then(function(results) {
                        var est = results[0];
                        var sha256 = results[1];
                        if (
                            est &&
                            typeof est.quota === 'number' && Number.isFinite(est.quota) && est.quota >= 0 &&
                            typeof est.usage === 'number' && Number.isFinite(est.usage) && est.usage >= 0
                        ) {
                            var requiredBytes = bytes.byteLength * 1.25 + 1048576;
                            var remainingBytes = Math.max(0, est.quota - est.usage);
                            if (remainingBytes < requiredBytes) {
                                return {
                                    ok: false,
                                    error: 'Insufficient browser storage quota for this save (need ~' +
                                        formatBytesCompact(requiredBytes) + ' free, ' +
                                        formatBytesCompact(remainingBytes) + ' available).',
                                };
                            }
                        }

                        if (window.openttd_fs_load_failed) {
                            return { ok: false, error: 'Cannot import save: initial browser storage load failed (saving is disabled).' };
                        }
                        if (syncfsInitialInFlight) {
                            return { ok: false, error: 'Cannot import save: initial browser storage population is still in progress.' };
                        }
                        if (!hasWriteOwnership()) {
                            return { ok: false, error: 'Cannot import save: this tab does not hold the exclusive save writer lock (read-only mode).' };
                        }

                        var warnings = validateOptionalMeta(optionalMeta, sha256, magicInfo.codec);
                        try {
                            ensureSaveDir();
                            var autosaveCheck = assertNoSymlinkDirs(AUTOSAVE_DIR);
                            if (!autosaveCheck.ok) {
                                throw autosaveCheck.error;
                            }
                        } catch (dirErr) {
                            return { ok: false, error: 'Failed to prepare save directory: ' + safeErrorMessage(dirErr) };
                        }

                        var slotName = null;
                        var targetPath = null;
                        var createdByThisImport = false;
                        var nextSlotIdx = 0;
                        var lastWriteErr = null;
                        var createdIno = null;
                        for (var attempt = 0; attempt < MAX_CREATE_RETRIES; attempt++) {
                            var slotResult = allocateNewSlot(nameCheck.base, nextSlotIdx);
                            if (!slotResult.ok) {
                                return { ok: false, error: slotResult.error };
                            }
                            slotName = slotResult.filename;
                            nextSlotIdx = slotResult.nextIndex;
                            targetPath = SAVE_DIR + '/' + slotName;
                            var writeRes = writeFileExclusive(targetPath, bytes);
                            if (writeRes.ok) {
                                createdByThisImport = true;
                                createdIno = writeRes.ino;
                                break;
                            }
                            if (writeRes.created) {
                                return {
                                    ok: false,
                                    error: 'Failed to write imported save to memory filesystem: ' + safeErrorMessage(writeRes.error) + writeRes.rollbackNote,
                                };
                            }
                            lastWriteErr = writeRes.error;
                            if (!writeRes.eexist) {
                                return {
                                    ok: false,
                                    error: 'Failed to create imported save slot: ' + safeErrorMessage(writeRes.error),
                                };
                            }
                        }
                        if (!createdByThisImport) {
                            return {
                                ok: false,
                                error: 'Failed to allocate an exclusive save slot: ' + safeErrorMessage(lastWriteErr || new Error('too many collisions')),
                            };
                        }

                        var rollbackNote = '';
                        return runSyncFsPromise(function(err) {
                            if (err && createdByThisImport) {
                                rollbackNote = safeRollbackImportedFile(targetPath, createdIno, bytes);
                            }
                        }).then(function(syncErr) {
                            if (syncErr) {
                                return {
                                    ok: false,
                                    error: 'Failed to persist imported save to browser storage: ' + safeErrorMessage(syncErr) + rollbackNote,
                                };
                            }
                            return {
                                ok: true,
                                filename: slotName,
                                path: targetPath,
                                codec: magicInfo.codec,
                                magic: magicInfo.magic,
                                sizeBytes: bytes.byteLength,
                                sha256: sha256,
                                warnings: warnings,
                            };
                        });
                    });
                });
            });
            importQueue = task.then(function() {}, function() {});
            return task;
        },
    };

    initWriterLock();
    if (lockPending) {
        waitForLockReady().then(startInitialSync);
    } else {
        startInitialSync();
    }

    window.openttd_exit = function() {
        window.openttd_syncfs(Module.onExit);
    }

    window.openttd_abort = function() {
        window.openttd_syncfs(Module.onAbort);
    }

    window.openttd_bootstrap = function(current, total) {
        Module.onBootstrap(current, total);
    }

    window.openttd_bootstrap_failed = function() {
        Module.onBootstrapFailed();
    }

    window.openttd_bootstrap_reload = function() {
        window.openttd_syncfs(function(err) {
            if (err) {
                if (typeof Module.onBootstrapFailed === 'function') {
                    Module.onBootstrapFailed('storage');
                }
                return;
            }
            Module.onBootstrapReload();
            setTimeout(function() {
                location.reload();
            }, 1000);
        });
    }

    window.openttd_server_list = function() {
        var add_server = Module.cwrap("em_openttd_add_server", null, ["string"]);

        if (openttdGatewayConfig.gateway && openttdGatewayConfig.logicalServer) {
            add_server(openttdGatewayConfig.logicalServer.display);
        }

        /* Add servers that support WebSocket here. Examples:
         *  add_server("localhost");
         *  add_server("localhost:3979");
         *  add_server("127.0.0.1:3979");
         *  add_server("[::1]:3979");
         */
    }

    var leftButtonDown = false;
    document.addEventListener("mousedown", e => {
        if (e.button == 0) {
            leftButtonDown = true;
        }
    });
    document.addEventListener("mouseup", e => {
        if (e.button == 0) {
            leftButtonDown = false;
        }
    });
    window.openttd_open_url = function(url, url_len) {
        const url_string = UTF8ToString(url, url_len);
        function openWindow() {
            document.removeEventListener("mouseup", openWindow);
            window.open(url_string, '_blank');
        }
        /* Trying to open the URL while the mouse is down results in the button getting stuck, so wait for the
         * mouse to be released before opening it. However, when OpenTTD is lagging, the mouse can get released
         * before the button click even registers, so check for that, and open the URL immediately if that's the
         * case. */
        if (leftButtonDown) {
            document.addEventListener("mouseup", openWindow);
        } else {
            openWindow();
        }
    }

    /* https://github.com/emscripten-core/emscripten/pull/12995 implements this
    * properly. Till that time, we use a polyfill. */
   SOCKFS.websocket_sock_ops.createPeer_ = SOCKFS.websocket_sock_ops.createPeer;
   SOCKFS.websocket_sock_ops.createPeer = function(sock, addr, port)
   {
       let func = Module['websocket']['url'];
       Module['websocket']['url'] = func(addr, port, (sock.type == 2) ? 'udp' : 'tcp');
       try {
           return SOCKFS.websocket_sock_ops.createPeer_(sock, addr, port);
       } finally {
           Module['websocket']['url'] = func;
       }
   }

    var newGrfBridgeNames = [
        'em_openttd_get_local_newgrfs_json',
        'em_openttd_rescan_newgrfs',
        'em_openttd_ensure_client_name',
        'em_openttd_connect_game',
        'em_openttd_get_network_status_json',
        'em_openttd_content_lookup_newgrfs',
        'em_openttd_content_download_selected',
        'em_openttd_content_cancel',
        'em_openttd_content_get_status_json',
    ];
    var newGrfBridgeCache = {};
    var newGrfSources = ['bananas', 'redistributable', 'private', 'local'];
    var runtimeReady = false;
    var resolveRuntimeReady;
    var runtimeReadyPromise = new Promise(function(resolve) { resolveRuntimeReady = resolve; });
    Module.postRun = Module.postRun || [];
    Module.postRun.push(function() { runtimeReady = true; resolveRuntimeReady(); });

    function newGrfError(field, reason) {
        throw new TypeError(field + ' ' + reason);
    }

    function normalizeNewGrfHex(value, expectedLength, field) {
        if (typeof value !== 'string' || value.length !== expectedLength || !/^[0-9a-f]+$/i.test(value)) {
            newGrfError(field, 'must be exactly ' + expectedLength + ' hexadecimal characters');
        }
        var normalized = value.toLowerCase();
        if (field === 'grfid' && (normalized === '00000000' || normalized === 'ffffffff')) newGrfError(field, 'must not be reserved');
        if (field === 'engine_md5' && /^0+$/.test(normalized)) newGrfError(field, 'must not be all zeroes');
        return normalized;
    }

    function safeNewGrfIdentifier(value, field) {
        if (typeof value !== 'string' || value.trim() === '' || value.length > 128) {
            newGrfError(field, 'must be a non-empty string of at most 128 characters');
        }
        if (/[\u0000-\u001f\u007f]/.test(value) || /[\\/]/.test(value) || value === '.' || value === '..' || value.indexOf('..') !== -1) {
            newGrfError(field, 'contains control characters or path traversal');
        }
        return value;
    }

    function freezeNewGrfValue(value) {
        if (value && typeof value === 'object' && !Object.isFrozen(value)) {
            Object.freeze(value);
            Object.keys(value).forEach(function(key) { freezeNewGrfValue(value[key]); });
        }
        return value;
    }

    function validateNewGrfManifest(manifest) {
        if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) newGrfError('manifest', 'must be an object');
        if (manifest.schema !== 1) newGrfError('schema', 'must equal 1');
        var roomId = safeNewGrfIdentifier(manifest.room_id, 'room_id');
        var buildId = safeNewGrfIdentifier(manifest.build_id, 'build_id');
        var presetRevision = safeNewGrfIdentifier(manifest.preset_revision, 'preset_revision');
        if (!Number.isSafeInteger(manifest.world_generation) || manifest.world_generation < 0) newGrfError('world_generation', 'must be a safe non-negative integer');
        if (!Array.isArray(manifest.newgrfs) || manifest.newgrfs.length > 255) newGrfError('newgrfs', 'must be an array with at most 255 entries');
        var seen = new Set();
        var newgrfs = manifest.newgrfs.map(function(raw, index) {
            var prefix = 'newgrfs[' + index + ']';
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) newGrfError(prefix, 'must be an object');
            var grfid = normalizeNewGrfHex(raw.grfid, 8, 'grfid');
            if (seen.has(grfid)) newGrfError('newgrfs', 'contains duplicate grfid ' + grfid);
            seen.add(grfid);
            var engineMd5 = normalizeNewGrfHex(raw.engine_md5, 32, 'engine_md5');
            if (!Array.isArray(raw.params) || raw.params.length > 128) newGrfError(prefix + '.params', 'must be an array of at most 128 values');
            var params = raw.params.map(function(value, paramIndex) {
                if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) newGrfError(prefix + '.params[' + paramIndex + ']', 'must be an unsigned 32-bit integer');
                return value;
            });
            if (newGrfSources.indexOf(raw.source) === -1) newGrfError(prefix + '.source', 'is not a valid NewGRF source');
            if (!Number.isSafeInteger(raw.download_bytes) || raw.download_bytes < 0) newGrfError(prefix + '.download_bytes', 'must be a safe non-negative integer');
            if (typeof raw.license_ref !== 'string' || raw.license_ref.trim() === '') newGrfError(prefix + '.license_ref', 'must be a non-empty string');
            var item = { grfid: grfid, engine_md5: engineMd5, params: params, source: raw.source, download_bytes: raw.download_bytes, license_ref: raw.license_ref };
            if (Object.prototype.hasOwnProperty.call(raw, 'name')) {
                if (typeof raw.name !== 'string') newGrfError(prefix + '.name', 'must be a string');
                item.name = raw.name;
            }
            if (raw.sha256 !== undefined) item.sha256 = normalizeNewGrfHex(raw.sha256, 64, 'sha256');
            if (Object.prototype.hasOwnProperty.call(raw, 'archive_url')) {
                if (raw.source !== 'redistributable' || raw.sha256 === undefined) newGrfError(prefix + '.archive_url', 'requires redistributable source and sha256');
                var decodedArchiveUrl;
                try {
                    decodedArchiveUrl = decodeURIComponent(raw.archive_url);
                } catch (archiveUrlError) {
                    newGrfError(prefix + '.archive_url', 'must be a safe same-origin absolute path');
                }
                if (typeof raw.archive_url !== 'string' || raw.archive_url.charAt(0) !== '/' || raw.archive_url.indexOf('//') !== -1 || raw.archive_url.indexOf('..') !== -1 || raw.archive_url.indexOf('\\') !== -1 || /%2e|%2f|%5c/i.test(raw.archive_url) || /[\u0000-\u001f\u007f]/.test(raw.archive_url) || decodedArchiveUrl === undefined || /[\u0000-\u001f\u007f]/.test(decodedArchiveUrl) || decodedArchiveUrl.indexOf('\\') !== -1 || decodedArchiveUrl.indexOf('//') !== -1 || decodedArchiveUrl.split('/').indexOf('..') !== -1) {
                    newGrfError(prefix + '.archive_url', 'must be a safe same-origin absolute path');
                }
                item.archive_url = raw.archive_url;
            }
            return item;
        });
        return freezeNewGrfValue({ schema: 1, room_id: roomId, build_id: buildId, world_generation: manifest.world_generation, preset_revision: presetRevision, newgrfs: newgrfs });
    }

    function getNewGrfBridge(name, resultType, argTypes) {
        if (typeof Module.cwrap !== 'function') throw new Error('OpenTTD NewGRF bridge is unavailable');
        if (!newGrfBridgeCache[name]) newGrfBridgeCache[name] = Module.cwrap(name, resultType, argTypes);
        if (typeof newGrfBridgeCache[name] !== 'function') throw new Error('OpenTTD NewGRF bridge is unavailable: ' + name);
        return newGrfBridgeCache[name];
    }

    function parseNewGrfBridgeJson(name, resultType, argTypes, args) {
        var value = getNewGrfBridge(name, resultType, argTypes).apply(null, args || []);
        try {
            return JSON.parse(value);
        } catch (err) {
            throw new Error('OpenTTD NewGRF bridge returned invalid JSON for ' + name + ': ' + err.message);
        }
    }

    function getLocalNewGrfs() {
        if (syncfsInitialInFlight) throw new Error('Initial browser storage sync is not complete');
        if (window.openttd_fs_load_failed) throw makeLoadFailedError();
        if (!window.openttdNewGRF.isAvailable()) throw new Error('OpenTTD NewGRF bridge is unavailable');
        return parseNewGrfBridgeJson('em_openttd_get_local_newgrfs_json', 'string', [], []);
    }

    function classifyNewGrfManifest(manifest, localGrfsOverride) {
        var canonical = validateNewGrfManifest(manifest);
        var localResult = localGrfsOverride === undefined ? getLocalNewGrfs() : null;
        if (localResult && localResult.scan_completed !== true) throw new Error('Local NewGRF scan has not completed yet');
        var localGrfs = localGrfsOverride === undefined ? localResult.grfs : localGrfsOverride;
        if (!Array.isArray(localGrfs)) newGrfError('localGrfs', 'must be an array');
        var items = canonical.newgrfs.map(function(entry) {
            var localMatches = localGrfs.filter(function(local) {
                return local && typeof local === 'object' && String(local.grfid || '').toLowerCase() === entry.grfid;
            }).map(function(local) { return Object.assign({}, local); });
            var exact = localMatches.some(function(local) { return local.invalid !== true && String(local.engine_md5 || '').toLowerCase() === entry.engine_md5; });
            var hasDifferentLocalVersion = localMatches.some(function(local) { return String(local.engine_md5 || '').toLowerCase() !== entry.engine_md5; });
            var hasInvalidExact = localMatches.some(function(local) { return local.invalid === true && String(local.engine_md5 || '').toLowerCase() === entry.engine_md5; });
            var status;
            var canAutoDownload = false;
            if (exact) {
                status = 'installed';
            } else if (hasInvalidExact) {
                status = 'invalid_local';
            } else if (entry.source === 'private' || entry.source === 'local') {
                status = 'manual_only';
            } else if (hasDifferentLocalVersion) {
                status = 'different_version';
                canAutoDownload = true;
            } else {
                status = 'missing';
                canAutoDownload = true;
            }
            return Object.assign({}, entry, { status: status, canAutoDownload: canAutoDownload, hasDifferentLocalVersion: hasDifferentLocalVersion, localMatches: localMatches });
        });
        var summary = { total: items.length, installed: 0, different_version: 0, missing: 0, manual_only: 0, invalid_local: 0, auto_download_count: 0, auto_download_bytes: 0, can_auto_join: true };
        items.forEach(function(item) {
            summary[item.status] += 1;
            if (item.canAutoDownload) {
                summary.auto_download_count += 1;
                summary.auto_download_bytes += item.download_bytes;
            }
            if (item.status === 'manual_only' || item.status === 'invalid_local') summary.can_auto_join = false;
        });
        return { ok: true, summary: summary, items: items };
    }

    function roomAbortError() {
        var err = new Error('Operation aborted');
        err.name = 'AbortError';
        return err;
    }

    function roomCheckAbort(signal) {
        if (signal && signal.aborted) throw roomAbortError();
    }

    function roomDelay(ms, signal) {
        return new Promise(function(resolve, reject) {
            if (signal && signal.aborted) return reject(roomAbortError());
            var timer = setTimeout(done, ms);
            function done() {
                if (signal) signal.removeEventListener('abort', aborted);
                resolve();
            }
            function aborted() {
                clearTimeout(timer);
                signal.removeEventListener('abort', aborted);
                reject(roomAbortError());
            }
            if (signal) signal.addEventListener('abort', aborted, { once: true });
        });
    }

    function safeRoomPath(path) {
        if (typeof path !== 'string' || path.charAt(0) !== '/' || /\/\/|\.\.|\\|[\u0000-\u001f\u007f]|%2e|%2f|%5c/i.test(path)) return false;
        try {
            var decoded = decodeURIComponent(path);
            return !/\/\/|\\|[\u0000-\u001f\u007f]/.test(decoded) && decoded.split('/').indexOf('..') === -1;
        } catch (_err) { return false; }
    }

    function roomTimeout(value, fallback) {
        return Number.isFinite(value) && value >= 0 ? value : fallback;
    }

    var CONTENT_STATE_UNSELECTED = 0;
    var CONTENT_STATE_SELECTED = 1;
    var CONTENT_STATE_AUTOSELECTED = 2;
    var CONTENT_STATE_ALREADY_HERE = 3;
    var CONTENT_STATE_DOES_NOT_EXIST = 4;
    var CONTENT_STATE_INVALID = 5;
    var MAX_REDISTRIBUTABLE_BYTES = 128 * 1024 * 1024;

    async function roomLookup(targets, options) {
        var api = window.openttdNewGRF;
        roomCheckAbort(options.signal);
        if (!api.lookupMissingNewGRFs(targets)) throw new Error('BaNaNaS lookup could not be started');
        var start = Date.now(), changed = start, previous = null, st;
        try {
            while (true) {
                roomCheckAbort(options.signal);
                st = api.getContentStatus();
                var progress = JSON.stringify([st.lookup_received, st.lookup_matched_count, st.unresolved_dependencies, st.items]);
                if (progress !== previous) { previous = progress; changed = Date.now(); }
                if (!st.lookup_active || st.disconnected || st.last_error || Date.now() - start >= roomTimeout(options.lookupTimeoutMs, 15000) ||
                    (st.connected && st.lookup_received > 0 && Date.now() - changed >= roomTimeout(options.lookupQuietMs, 2500))) return st;
                await roomDelay(50, options.signal);
            }
        } catch (err) {
            if (err.name === 'AbortError') api.cancelContentDownload();
            throw err;
        }
    }

    function roomContentMatch(item, ci) {
        return ci && String(ci.grfid || '').toLowerCase() === item.grfid && String(ci.engine_md5 || '').toLowerCase() === item.engine_md5;
    }

    async function checkRoomQuota(downloadBytes, options) {
        if (downloadBytes === undefined) downloadBytes = 0;
        if (!Number.isFinite(downloadBytes) || downloadBytes < 0) throw new TypeError('downloadBytes must be a non-negative finite number');
        var headroom = options && Number.isFinite(options.saveHeadroomBytes) && options.saveHeadroomBytes >= 0 ? options.saveHeadroomBytes : 32 * 1024 * 1024;
        var required = downloadBytes > 0 ? downloadBytes * 2 + headroom : 0;
        var result = { status: 'unavailable', usageBytes: null, quotaBytes: null, availableBytes: null, downloadBytes: downloadBytes, requiredBytes: required, saveHeadroomBytes: headroom, shortfallBytes: 0 };
        try {
            if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.estimate === 'function') {
                var estimate = await navigator.storage.estimate();
                if (estimate && Number.isFinite(estimate.usage) && Number.isFinite(estimate.quota)) {
                    result.usageBytes = estimate.usage; result.quotaBytes = estimate.quota;
                    result.availableBytes = Math.max(0, estimate.quota - estimate.usage);
                    result.shortfallBytes = Math.max(0, required - result.availableBytes);
                    result.status = result.availableBytes >= required ? 'ok' : 'insufficient';
                }
            }
        } catch (_err) { /* Storage estimates are advisory. */ }
        return result;
    }

    async function prepareRoomJoin(manifest, options) {
        options = options || {};
        var api = window.openttdNewGRF, canonical = validateNewGrfManifest(manifest);
        var active = typeof options.activeBuildId === 'string' ? options.activeBuildId : getBuildId();
        var matched = canonical.build_id === active;
        var redirect = !matched && safeRoomPath(options.buildRedirectBase) ? options.buildRedirectBase.replace(/\/+$/, '') + '/' + encodeURIComponent(canonical.build_id) + '/' : null;
        var buildCheck = { matched: matched, expectedBuildId: canonical.build_id, actualBuildId: active, redirectUrl: redirect };
        if (!matched) return { ok: false, manifest: canonical, buildCheck: buildCheck, classification: null, items: [], dependencies: [], totalDownloadCount: 0, totalDownloadBytes: 0, quota: await api.checkStorageQuota(0, options), canProceed: false, blockReason: 'build_mismatch', error: 'Room requires build ' + canonical.build_id + ' (active build is ' + active + ')' };
        roomCheckAbort(options.signal);
        await api.waitForInitialSync();
        var start = Date.now();
        while (true) {
            roomCheckAbort(options.signal);
            if (getLocalNewGrfs().scan_completed === true) break;
            if (Date.now() - start >= roomTimeout(options.scanTimeoutMs, 10000)) throw new Error('Local NewGRF scan timed out');
            await roomDelay(25, options.signal);
        }
        var classification = classifyNewGrfManifest(canonical);
        var items = classification.items.map(function(item) { return Object.assign({}, item, { resolvedBytes: item.canAutoDownload ? item.download_bytes : 0, bananasResolved: false, bananasMissing: false, bananasContentId: null, bananasFilename: null, bananasFilesize: null, bananasDependencies: [] }); });
        var targets = items.filter(function(item) { return item.canAutoDownload && item.source === 'bananas'; });
        var dependencies = [], lookupError = null;
        if (!options.skipBaNaNaSLookup && targets.length) {
            var st = await roomLookup(targets, options), content = Array.isArray(st.items) ? st.items : [], matchedContent = [];
            targets.forEach(function(item) {
                var ci = content.find(function(candidate) { return roomContentMatch(item, candidate) && candidate.state !== CONTENT_STATE_DOES_NOT_EXIST && candidate.state !== CONTENT_STATE_INVALID && (candidate.filesize > 0 || candidate.selected === true || candidate.state === CONTENT_STATE_SELECTED || candidate.state === CONTENT_STATE_AUTOSELECTED || candidate.state === CONTENT_STATE_ALREADY_HERE); });
                if (!ci) { item.bananasMissing = true; return; }
                matchedContent.push(ci); item.bananasResolved = true; item.bananasContentId = ci.id; item.bananasFilename = ci.filename;
                item.bananasFilesize = ci.filesize; item.bananasDependencies = Array.isArray(ci.dependencies) ? ci.dependencies.slice() : [];
                item.resolvedBytes = typeof ci.filesize === 'number' && ci.filesize > 0 ? ci.filesize : item.download_bytes;
            });
            var visited = new Set(), queue = [];
            matchedContent.forEach(function(ci) { if (Array.isArray(ci.dependencies)) queue.push.apply(queue, ci.dependencies); });
            while (queue.length) {
                var id = queue.shift(); if (visited.has(id)) continue; visited.add(id);
                var dep = content.find(function(ci) { return ci.id === id; });
                if (!dep) continue;
                if (Array.isArray(dep.dependencies)) queue.push.apply(queue, dep.dependencies);
                if (!targets.some(function(item) { return roomContentMatch(item, dep); }) && dep.state !== CONTENT_STATE_DOES_NOT_EXIST && dep.state !== CONTENT_STATE_INVALID && dep.state !== CONTENT_STATE_ALREADY_HERE && (dep.selected === true || dep.state === CONTENT_STATE_SELECTED || dep.state === CONTENT_STATE_AUTOSELECTED || dep.filesize > 0)) dependencies.push(dep);
            }
            if (st.last_error || (st.disconnected && matchedContent.length < targets.length) || (!st.connected && st.lookup_received === 0) || st.unresolved_dependencies > 0) lookupError = st.last_error || (st.unresolved_dependencies > 0 ? 'BaNaNaS dependency lookup did not finish (' + st.unresolved_dependencies + ' unresolved)' : st.disconnected ? 'BaNaNaS lookup disconnected' : 'BaNaNaS lookup timed out before connecting');
        }
        var downloadable = items.filter(function(item) { return item.canAutoDownload && !item.bananasMissing; });
        var count = downloadable.length + dependencies.length;
        var bytes = downloadable.reduce(function(sum, item) { return sum + item.resolvedBytes; }, 0) + dependencies.reduce(function(sum, item) { return sum + (Number.isFinite(item.filesize) && item.filesize > 0 ? item.filesize : 0); }, 0);
        var quota = await api.checkStorageQuota(bytes, options), reason = null, error = null;
        if (lookupError) { reason = 'lookup_failed'; error = lookupError; }
        else if (classification.summary.manual_only || classification.summary.invalid_local || items.some(function(item) { return item.bananasMissing; })) { reason = 'manual_required'; error = 'One or more required NewGRFs cannot be downloaded automatically and require manual import or repair.'; }
        else if (count && window.openttd_fs_tab_locked) { reason = 'tab_locked'; error = 'Another tab holds the save writer lock; reload to download NewGRFs.'; }
        else if (count && quota.status === 'insufficient') { reason = 'quota_insufficient'; error = 'Insufficient browser storage quota for required NewGRFs and save headroom.'; }
        return { ok: !reason, manifest: canonical, buildCheck: buildCheck, classification: classification, items: items, dependencies: dependencies, totalDownloadCount: count, totalDownloadBytes: bytes, quota: quota, canProceed: !reason, blockReason: reason, error: error };
    }

    function validateRoomTar(bytes) {
        var offset = 0, count = 0;
        while (offset + 512 <= bytes.byteLength) {
            var header = bytes.subarray(offset, offset + 512);
            if (isAllZeroBlock(header)) {
                for (var z = offset; z < bytes.byteLength; z++) if (bytes[z] !== 0) throw new Error('Invalid TAR trailing data');
                if (!count) throw new Error('Empty TAR archive');
                return;
            }
            if (++count > MAX_TAR_HEADERS) throw new Error('Too many TAR headers');
            var magic = readAsciiZ(header, 257, 6), size = parseOctalField(header, 124, 12);
            if ((magic !== 'ustar' && magic !== 'ustar ') || !hasValidTarChecksum(header) || size === null) throw new Error('Invalid TAR header');
            var name = readAsciiZ(header, 0, 100), prefix = readAsciiZ(header, 345, 155), full = prefix ? prefix + '/' + name : name;
            if (!full || full.charAt(0) === '/' || /[\\:\u0000-\u001f\u007f]/.test(full) || full.split('/').indexOf('..') !== -1) throw new Error('Unsafe TAR path');
            if (header[156] === 49 || header[156] === 50) throw new Error('TAR links are not allowed');
            if (header[156] !== 0 && header[156] !== 48 && header[156] !== 53) throw new Error('Unsupported TAR entry type');
            offset += 512 + Math.ceil(size / 512) * 512;
            if (offset > bytes.byteLength) throw new Error('Truncated TAR archive');
        }
        if (!count || offset !== bytes.byteLength) throw new Error('Truncated or empty TAR archive');
    }

    async function executeRoomJoin(planOrManifest, options) {
        options = options || {};
        var api = window.openttdNewGRF, signal = options.signal, downloaded = [], failed = [], bytesDone = 0;
        var plan, fetcher = options.fetchImpl || (typeof fetch === 'function' ? fetch : null);
        function emit(stage, message, extra) {
            if (typeof options.onProgress !== 'function') return;
            var effectiveBytes = extra && typeof extra.bytesDownloaded === 'number' ? extra.bytesDownloaded : bytesDone;
            var effectiveTotal = extra && typeof extra.totalBytes === 'number' ? extra.totalBytes : (plan ? plan.totalDownloadBytes : 0);
            var percent = effectiveTotal > 0 ? Math.min(100, Math.round(effectiveBytes * 100 / effectiveTotal)) : (stage === 'completed' ? 100 : null);
            var event = Object.assign({ stage: stage, message: message || '', bytesDownloaded: bytesDone, totalBytes: plan ? plan.totalDownloadBytes : 0, filesCompleted: downloaded.length, totalFiles: plan ? plan.totalDownloadCount : 0, currentPackage: null, percent: percent, cancellable: false }, extra || {});
            try { options.onProgress(event); } catch (_err) { /* UI callbacks must not interrupt installation. */ }
        }
        function failure(item, reason, retry) { failed.push({ grfid: item.grfid, engine_md5: item.engine_md5, name: item.name, source: item.source, reason: reason, canRetry: retry }); }
        function result(stage, error, extra) { return Object.assign({ ok: false, cancelled: false, stage: stage, error: error, plan: plan, downloadedPackages: downloaded, failedPackages: failed }, extra || {}); }
        function clamp(value, fallback, min, max) { return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(value))) : fallback; }
        var retries = clamp(options.maxRetries, 2, 0, 5), concurrency = clamp(options.maxConcurrency, 2, 1, 4), delay = clamp(options.retryBaseDelayMs, 250, 0, 5000);
        try {
        roomCheckAbort(signal);
        emit('preparing');
        plan = planOrManifest && (planOrManifest.classification || planOrManifest.buildCheck) ? planOrManifest : await api.prepareRoomJoin(planOrManifest, options);
        roomCheckAbort(signal);
        if (!plan.canProceed) return result(plan.blockReason || 'blocked', plan.error || 'Room join blocked');
        emit('checking_quota');
        var quota = await api.checkStorageQuota(plan.totalDownloadBytes, options);
        roomCheckAbort(signal);
        if (plan.totalDownloadCount > 0 && quota.status === 'insufficient') return result('quota_insufficient', 'Insufficient browser storage quota.');
        var redist = plan.items.filter(function(item) { return item.canAutoDownload && item.source === 'redistributable'; });
        var bananas = plan.items.filter(function(item) { return item.canAutoDownload && item.source === 'bananas' && !item.bananasMissing; });
        async function downloadOne(item) {
            if (!item.archive_url || !item.sha256 || !safeRoomPath(item.archive_url)) { failure(item, 'Missing redistributable archive_url or sha256', false); return; }
            var extMatch = item.archive_url.split(/[?#]/)[0].match(/\.(tar|grf)$/i);
            if (!extMatch) { failure(item, 'Unsupported archive extension', false); return; }
            var ext = '.' + extMatch[1].toLowerCase(), data, err;
            for (var attempt = 0; attempt <= retries; attempt++) {
                try {
                    roomCheckAbort(signal);
                    if (!fetcher) throw new Error('Fetch is unavailable');
                    var controller = new AbortController(), timedOut = false;
                    var onAbort = function() { controller.abort(); };
                    if (signal) signal.addEventListener('abort', onAbort, { once: true });
                    var timer = setTimeout(function() { timedOut = true; controller.abort(); }, roomTimeout(options.downloadTimeoutMs, 120000));
                    var response;
                    try {
                        try { response = await fetcher(item.archive_url, { credentials: 'same-origin', redirect: 'error', signal: controller.signal }); }
                        catch (fetchError) { fetchError.transient = true; throw fetchError; }
                        if (response.status !== 200) { var httpError = new Error('HTTP ' + response.status); httpError.transient = response.status === 408 || response.status === 429 || response.status >= 500 && response.status <= 599; throw httpError; }
                        if (!isTrustedHydrationResponse(response, item.archive_url)) { var responseError = new Error('Untrusted download response'); responseError.transient = false; throw responseError; }
                        var length = response.headers && response.headers.get('content-length');
                        if (length && Number(length) > MAX_REDISTRIBUTABLE_BYTES) { var limitError = new Error('Redistributable exceeds maximum size'); limitError.transient = false; throw limitError; }
                        data = new Uint8Array(await response.arrayBuffer());
                        if (data.byteLength > MAX_REDISTRIBUTABLE_BYTES) { var sizeLimitError = new Error('Redistributable exceeds maximum size'); sizeLimitError.transient = false; throw sizeLimitError; }
                        if (data.byteLength !== item.download_bytes) { var sizeError = new Error(item.download_bytes === 0 ? 'Downloaded non-empty payload for zero-byte manifest entry' : 'Downloaded size mismatch (expected ' + item.download_bytes + ' bytes, got ' + data.byteLength + ')'); sizeError.transient = false; throw sizeError; }
                    } finally { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); }
                    roomCheckAbort(signal);
                    if (await computeSha256Hex(data) !== item.sha256) { var hashError = new Error('SHA-256 mismatch'); hashError.transient = false; throw hashError; }
                    if (ext === '.tar') validateRoomTar(data); else if (data.byteLength < 8) { var grfError = new Error('GRF payload is too short'); grfError.transient = false; throw grfError; }
                    var root = content_download_dir + '/newgrf', staging = root + '/.staging';
                    var rootCheck = assertNoSymlinkDirs(root), stageCheck = assertNoSymlinkDirs(staging);
                    if (!rootCheck.ok) throw rootCheck.error; if (!stageCheck.ok) throw stageCheck.error;
                    ensureDir(root); ensureDir(staging);
                    var key = item.grfid + '-' + item.engine_md5.slice(0, 8), part = staging + '/' + key + ext + '.part', finalPath;
                    var staged = writeFileExclusive(part, data);
                    if (!staged.ok) throw staged.error;
                    try {
                        roomCheckAbort(signal);
                        finalPath = root + '/' + key + ext;
                        try {
                            var existing = statNoFollow(finalPath);
                            if (isLinkStat(existing) || !isFileStat(existing)) throw new Error('Existing NewGRF path is not a regular file');
                            FS.unlink(finalPath);
                        } catch (existingError) { if (!isEnoentError(existingError)) throw existingError; }
                        if (typeof FS.rename === 'function') FS.rename(part, finalPath);
                        else { var written = writeFileExclusive(finalPath, data); if (!written.ok) throw written.error; }
                    } finally { try { FS.unlink(part); } catch (_cleanupError) {} }
                    downloaded.push({ grfid: item.grfid, engine_md5: item.engine_md5, name: item.name, source: item.source, bytes: data.byteLength, path: finalPath });
                    bytesDone += data.byteLength; emit('downloading', '', { cancellable: true, currentPackage: item.name || item.grfid }); return;
                } catch (caught) {
                    err = caught;
                    if (signal && signal.aborted) return;
                    var transient = caught.transient === true || (caught.transient === undefined && (caught.name === 'TypeError' || caught.name === 'AbortError' || timedOut));
                    if (!transient || attempt === retries) { failure(item, caught.message || String(caught), transient); emit('downloading', '', { cancellable: true, currentPackage: item.name || item.grfid }); return; }
                    try { await roomDelay(delay * Math.pow(2, attempt), signal); } catch (_abort) { return; }
                }
            }
        }
        var index = 0;
        async function worker() { while (index < redist.length && !(signal && signal.aborted)) await downloadOne(redist[index++]); }
        await Promise.all(Array.from({ length: Math.min(concurrency, redist.length) }, worker));
        if (bananas.length && !(signal && signal.aborted)) {
            var st, contentStart, bananaError = null;
            try {
                for (var attempt = 0; attempt <= retries; attempt++) {
                    if (options.skipBaNaNaSLookup || attempt > 0 || bananas.some(function(item) { return !item.bananasResolved; })) await roomLookup(bananas, options);
                    roomCheckAbort(signal);
                    contentStart = api.startContentDownload({ useFallback: options.useFallback !== false });
                    if (!contentStart || !contentStart.started) throw new Error('BaNaNaS download could not be started' + (contentStart && contentStart.error ? ': ' + contentStart.error : ''));
                    var expectedGen = contentStart && typeof contentStart.download_generation === 'number' ? contentStart.download_generation : null;
                    var lastProgressAt = Date.now(), lastBytes = 0, lastFiles = 0, staleDisconnect = false;
                    while (true) {
                        if (signal && signal.aborted) { api.cancelContentDownload(); break; }
                        st = api.getContentStatus();
                        staleDisconnect = expectedGen !== null && typeof st.download_generation === 'number' && st.download_generation < expectedGen;
                        if ((st.bytes_downloaded || 0) > lastBytes || (st.files_completed || 0) > lastFiles) { lastProgressAt = Date.now(); lastBytes = st.bytes_downloaded || 0; lastFiles = st.files_completed || 0; }
                        var activeItem = Array.isArray(st.items) && st.items.find(function(ci) { return ci.selected === true || ci.state === CONTENT_STATE_SELECTED || ci.state === CONTENT_STATE_AUTOSELECTED; });
                        emit('downloading', '', { cancellable: true, currentPackage: activeItem && (activeItem.name || activeItem.filename || activeItem.grfid) || null, bytesDownloaded: bytesDone + (st.bytes_downloaded || 0), filesCompleted: downloaded.length + (st.files_completed || 0) });
                        if (!st.download_active && !staleDisconnect || st.disconnected && !staleDisconnect || st.last_error && !staleDisconnect) break;
                        if (Date.now() - lastProgressAt >= roomTimeout(options.downloadTimeoutMs, 120000)) { api.cancelContentDownload(); bananaError = 'BaNaNaS download stalled (timed out waiting for progress)'; break; }
                        try { await roomDelay(50, signal); } catch (_abort) { api.cancelContentDownload(); break; }
                    }
                    if (signal && signal.aborted) break;
                    if (!bananaError && st.disconnected && !staleDisconnect && !st.cancelled && st.files_completed < st.total_files && attempt < retries) { await roomDelay(delay * Math.pow(2, attempt), signal); continue; }
                    break;
                }
            } catch (err) { if (err.name === 'AbortError' && !(signal && signal.aborted)) throw err; if (!(signal && signal.aborted)) bananaError = err.message || String(err); }
            var completed = st && !bananaError && !st.last_error && !st.disconnected && !st.cancelled && st.files_completed >= st.total_files;
            bananas.forEach(function(item) {
                var ci = st && Array.isArray(st.items) && st.items.find(function(entry) { return roomContentMatch(item, entry); });
                if (completed || ci && ci.state === CONTENT_STATE_ALREADY_HERE) downloaded.push({ grfid: item.grfid, engine_md5: item.engine_md5, name: item.name, source: item.source, bytes: item.resolvedBytes, path: ci && ci.filename || item.bananasFilename });
                else if (!(signal && signal.aborted)) failure(item, bananaError || st && st.last_error || 'BaNaNaS download incomplete', true);
            });
        } else if (signal && signal.aborted) {
            try { api.cancelContentDownload(); } catch (_err) {}
        }
        if (downloaded.length) {
            emit('flushing');
            try { await api.flushStorage(); } catch (err) { if (signal && signal.aborted || err.name === 'AbortError') throw err; return result('flush_failed', err.message || String(err), { cancelled: Boolean(signal && signal.aborted) }); }
        }
        if (signal && signal.aborted || failed.length) {
            if (downloaded.length) { try { await api.rescanNewGRFs({ timeoutMs: options.rescanTimeoutMs }); } catch (_err) { if (_err.name === 'AbortError') throw _err; } }
            if (signal && signal.aborted) { emit('cancelled'); return result('cancelled', 'Download cancelled by user.', { cancelled: true }); }
            emit('failed'); return result('download_failed', failed.length + ' NewGRF package(s) failed to download.', { canRetry: true, canManualImport: true });
        }
        if (downloaded.length) { emit('rescanning'); await api.rescanNewGRFs({ timeoutMs: options.rescanTimeoutMs }); }
        emit('verifying');
        var verification = classifyNewGrfManifest(plan.manifest);
        verification.items.forEach(function(item) { if (item.status !== 'installed') failure(item, 'Exact GRFID+MD5 not present after rescan (' + item.status + ')', true); });
        if (failed.length) { emit('failed'); return result('verification_failed', 'One or more NewGRFs failed post-download GRFID/MD5 verification.', { verification: verification, canRetry: true, canManualImport: true }); }
        roomCheckAbort(signal);
        if ((options.connectionString || typeof options.requestJoinSession === 'function') && typeof options.fetchLatestManifest !== 'function' && typeof options.manifestUrl !== 'string' && options.skipGenerationCheck !== true) { emit('failed'); return result('generation_check_required', 'Cannot verify latest room world_generation before joining; provide fetchLatestManifest or manifestUrl.', { verification: verification }); }
        if (typeof options.fetchLatestManifest === 'function' || typeof options.manifestUrl === 'string') {
            var latestRaw;
            if (typeof options.fetchLatestManifest === 'function') latestRaw = await options.fetchLatestManifest(plan.manifest.room_id);
            else {
                if (!safeRoomPath(options.manifestUrl) || !fetcher) throw new Error('Invalid manifest URL');
                var response = await fetcher(options.manifestUrl, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: signal });
                if (!isTrustedHydrationResponse(response, options.manifestUrl)) throw new Error('Untrusted manifest response');
                latestRaw = await response.json();
            }
            var latest = validateNewGrfManifest(latestRaw);
            if (latest.world_generation !== plan.manifest.world_generation || latest.preset_revision !== plan.manifest.preset_revision || latest.build_id !== plan.manifest.build_id) {
                var latestPlan = await api.prepareRoomJoin(latest, options);
                emit('failed'); return result('world_generation_changed', 'Room preset changed during download (world generation ' + plan.manifest.world_generation + ' -> ' + latest.world_generation + ').', { previousGeneration: plan.manifest.world_generation, currentGeneration: latest.world_generation, latestManifest: latest, latestPlan: latestPlan, verification: verification });
            }
        }
        roomCheckAbort(signal);
        emit('connecting');
        var params = { connectionString: options.connectionString || '', clientName: options.clientName || '', serverPassword: options.serverPassword || '' };
        if (typeof options.requestJoinSession === 'function') Object.assign(params, await options.requestJoinSession({ manifest: plan.manifest, plan: plan }));
        roomCheckAbort(signal);
        if (params.connectionString && !await api.connectGame(params.connectionString, { clientName: params.clientName, serverPassword: params.serverPassword, role: params.role })) { emit('failed'); return result('connect_failed', 'OpenTTD could not start the multiplayer connection.', { verification: verification }); }
        roomCheckAbort(signal);
        emit('completed');
        return { ok: true, cancelled: false, stage: 'completed', connected: Boolean(params.connectionString), downloadedPackages: downloaded, failedPackages: [], verification: verification, plan: plan };
        } catch (err) {
            if ((signal && signal.aborted) || err.name === 'AbortError') { emit('cancelled'); return result('cancelled', 'Download cancelled by user.', { cancelled: true }); }
            throw err;
        }
    }

    var newGrfImportQueue = Promise.resolve();
    var NEWGRF_LOCAL_DIR = personal_dir + '/newgrf';
    var NEWGRF_LOCAL_STAGING = NEWGRF_LOCAL_DIR + '/.staging';

    async function importLocalNewGRF(filename, bytes, options) {
        options = options || {};
        if (window.openttd_fs_load_failed) return { ok: false, code: 'load_failed', error: 'Initial browser storage failed to load; import is disabled to protect existing saves.' };
        if (window.openttd_fs_tab_locked) return { ok: false, code: 'tab_locked', error: 'Another browser tab holds the storage writer lock; reload this tab to import NewGRFs.' };
        if (syncfsInitialInFlight || !runtimeReady || !window.openttdNewGRF.isAvailable()) return { ok: false, code: 'not_ready', error: 'OpenTTD runtime or browser storage is not ready yet.' };
        if (typeof filename !== 'string' || !(filename = filename.trim()) || filename.length > 128 || /[\/\\\u0000-\u001f\u007f]/.test(filename) || filename.indexOf('..') !== -1 || !/^.+\.(grf|tar)$/i.test(filename)) {
            return { ok: false, code: 'invalid_name', error: 'Filename must be a valid .grf or .tar without path characters.' };
        }
        var data;
        try {
            if (bytes instanceof ArrayBuffer && bytes.byteLength >= 8 && bytes.byteLength <= MAX_IMPORT_BYTES) data = new Uint8Array(bytes.slice(0));
            else if (ArrayBuffer.isView(bytes) && bytes.byteLength >= 8 && bytes.byteLength <= MAX_IMPORT_BYTES) data = new Uint8Array(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        } catch (_err) {}
        if (!data || data.byteLength < 8 || data.byteLength > MAX_IMPORT_BYTES) return { ok: false, code: 'invalid_payload', error: 'NewGRF file must be between 8 bytes and 128 MiB.' };
        var ext = filename.slice(-4), stem = filename.slice(0, -4);
        if (ext.toLowerCase() === '.tar') {
            try { validateRoomTar(data); } catch (err) { return { ok: false, code: 'invalid_tar', error: 'Invalid or unsafe TAR archive: ' + safeErrorMessage(err) }; }
        }
        var quota = await checkRoomQuota(data.byteLength, options);
        if (quota.status === 'insufficient') return { ok: false, code: 'quota_insufficient', quota: quota, error: 'Insufficient browser storage (including save headroom) to import this file.' };
        var sha256;
        try { sha256 = await computeSha256Hex(data); }
        catch (err) { return { ok: false, code: 'hash_failed', error: safeErrorMessage(err) }; }
        var before = null;
        if (options.manifest !== undefined) {
            try { before = classifyNewGrfManifest(options.manifest); } catch (_err) {}
        }
        var part = NEWGRF_LOCAL_STAGING + '/' + stem + '-' + Date.now() + ext + '.part';
        var partPending = false, partCreatedIno, finalPath, finalName, createdIno, reused = false, rollbackNote = '';
        try {
            var dirCheck = assertNoSymlinkDirs(NEWGRF_LOCAL_DIR);
            if (!dirCheck.ok) throw dirCheck.error;
            ensureDir(NEWGRF_LOCAL_DIR);
            var entries = FS.readdir(NEWGRF_LOCAL_DIR);
            for (var i = 0; i < entries.length; i++) {
                var name = entries[i];
                if (name.slice(0, stem.length) !== stem || name.slice(-ext.length) !== ext) continue;
                var suffix = name.slice(stem.length, name.length - ext.length);
                if (suffix !== '' && !/^-\d+$/.test(suffix)) continue;
                var candidate = NEWGRF_LOCAL_DIR + '/' + name;
                var st = statNoFollow(candidate);
                if (!isLinkStat(st) && isFileStat(st) && st.size === data.byteLength && await computeSha256Hex(readFileRange(candidate, 0, data.byteLength)) === sha256) {
                    reused = true; finalName = name; finalPath = candidate; break;
                }
            }
            if (!reused) {
                dirCheck = assertNoSymlinkDirs(NEWGRF_LOCAL_STAGING);
                if (!dirCheck.ok) throw dirCheck.error;
                ensureDir(NEWGRF_LOCAL_STAGING);
                var stageResult = writeFileExclusive(part, data);
                if (!stageResult.ok) { rollbackNote = stageResult.rollbackNote || ''; throw stageResult.error; }
                partPending = true; partCreatedIno = stageResult.ino;
                var created = false;
                for (var attempt = 0; attempt < MAX_CREATE_RETRIES; attempt++) {
                    finalName = stem + (attempt ? '-' + attempt : '') + ext;
                    finalPath = NEWGRF_LOCAL_DIR + '/' + finalName;
                    try { statNoFollow(finalPath); continue; }
                    catch (statErr) { if (!isEnoentError(statErr)) throw statErr; }
                    if (typeof FS.rename === 'function') {
                        try {
                            FS.rename(part, finalPath);
                            partPending = false;
                            createdIno = statNoFollow(finalPath).ino;
                            created = true; break;
                        } catch (renameErr) { if (!isEexistError(renameErr)) throw renameErr; }
                    }
                    var written = writeFileExclusive(finalPath, data);
                    if (written.ok) { createdIno = written.ino; created = true; break; }
                    rollbackNote = written.rollbackNote || '';
                    if (!written.eexist) throw written.error;
                }
                if (!created) throw new Error('No available NewGRF filename');
            }
        } catch (err) {
            return { ok: false, code: 'storage_failed', error: 'Failed to write NewGRF to browser storage: ' + safeErrorMessage(err) + rollbackNote };
        } finally {
            if (partPending) safeRollbackImportedFile(part, partCreatedIno, data);
        }
        if (!reused) {
            try { await window.openttdNewGRF.flushStorage(); }
            catch (err) {
                var flushRollbackNote = safeRollbackImportedFile(finalPath, createdIno, data);
                return { ok: false, code: 'flush_failed', error: 'Failed to persist NewGRF to browser storage: ' + safeErrorMessage(err) + flushRollbackNote };
            }
        }
        var localNewGRFs;
        try { localNewGRFs = await window.openttdNewGRF.rescanNewGRFs({ timeoutMs: options.rescanTimeoutMs }); }
        catch (err) { return { ok: false, persisted: true, reused: reused, code: 'rescan_failed', filename: finalName, path: finalPath, sizeBytes: data.byteLength, sha256: sha256, error: 'File saved to browser storage, but NewGRF rescan failed: ' + safeErrorMessage(err) }; }
        var classification = null, matchedCount = 0, newlyMatchedCount = 0, matchedManifest = false;
        if (options.manifest !== undefined) {
            try {
                classification = classifyNewGrfManifest(options.manifest);
                matchedCount = classification.summary.installed;
                newlyMatchedCount = classification.items.filter(function(item, index) { return item.status === 'installed' && before && before.items[index].status !== 'installed'; }).length;
                var canonicalManifest = validateNewGrfManifest(options.manifest);
                var importedName = finalName.toLowerCase();
                var matchesImportedFile = reused && Array.isArray(localNewGRFs.grfs) && localNewGRFs.grfs.some(function(local) {
                    if (!local || local.invalid === true) return false;
                    var fromFile = [local.filename, local.full_filename].some(function(name) {
                        if (typeof name !== 'string') return false;
                        var path = name.replace(/\\/g, '/').toLowerCase();
                        return path.split('/').pop() === importedName || (importedName.slice(-4) === '.tar' && ('/' + path).indexOf('/' + importedName + '/') !== -1);
                    });
                    return fromFile && canonicalManifest.newgrfs.some(function(entry) {
                        return String(local.grfid || '').toLowerCase() === entry.grfid && String(local.engine_md5 || '').toLowerCase() === entry.engine_md5;
                    });
                });
                matchedManifest = newlyMatchedCount > 0 || matchesImportedFile;
            } catch (_err) {}
        }
        var result = { ok: true, reused: reused, filename: finalName, path: finalPath, sizeBytes: data.byteLength, sha256: sha256, localNewGRFs: localNewGRFs, classification: classification, matchedCount: matchedCount, matchedManifest: matchedManifest };
        if (before && before.summary.installed < before.summary.total && !matchedManifest) result.warning = 'File saved locally, but it does not match any GRFID/MD5 required by this server preset.';
        return result;
    }

    window.openttdNewGRF = {
        getActiveBuildId: getBuildId,
        checkStorageQuota: checkRoomQuota,
        prepareRoomJoin: prepareRoomJoin,
        executeRoomJoin: executeRoomJoin,
        importLocalNewGRF: function(filename, bytes, options) {
            var result = newGrfImportQueue.then(function() { return importLocalNewGRF(filename, bytes, options); });
            newGrfImportQueue = result.then(function() {}, function() {});
            return result;
        },
        isAvailable: function() {
            return runtimeReady === true && typeof Module.cwrap === 'function' && newGrfBridgeNames.every(function(name) {
                return typeof Module['_' + name] === 'function';
            });
        },
        waitForInitialSync: function() {
            return Promise.all([waitForInitialSyncReady(), runtimeReadyPromise]).then(function() {
                if (window.openttd_fs_load_failed) throw makeLoadFailedError();
            });
        },
        flushStorage: function() {
            return window.openttdNewGRF.waitForInitialSync().then(function() {
                return new Promise(function(resolve, reject) {
                    if (typeof window.openttd_syncfs !== 'function') return reject(new Error('Storage sync is unavailable'));
                    window.openttd_syncfs(function(err) {
                        if (err || window.openttd_fs_load_failed) return reject(err || makeLoadFailedError());
                        resolve();
                    });
                });
            });
        },
        validateManifest: validateNewGrfManifest,
        classifyManifest: classifyNewGrfManifest,
        getLocalNewGRFs: getLocalNewGrfs,
        rescanNewGRFs: async function(options) {
            options = options || {};
            await window.openttdNewGRF.waitForInitialSync();
            if (!window.openttdNewGRF.isAvailable()) throw new Error('OpenTTD NewGRF bridge is unavailable');
            var timeoutMs = options.timeoutMs === undefined ? 15000 : options.timeoutMs;
            if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new TypeError('timeoutMs must be a non-negative number');
            var starting = getLocalNewGrfs();
            var startGeneration = Number(starting.scan_generation) || 0;
            if (!getNewGrfBridge('em_openttd_rescan_newgrfs', 'number', [])()) throw new Error('NewGRF rescan could not be started');
            var startedAt = Date.now();
            while (Date.now() - startedAt <= timeoutMs) {
                var current = getLocalNewGrfs();
                if (current.scan_generation > startGeneration && !current.scan_in_progress) return current;
                await new Promise(function(resolve) { setTimeout(resolve, 25); });
            }
            throw new Error('NewGRF rescan timed out');
        },
        ensureClientName: function(preferredName) {
            return getNewGrfBridge('em_openttd_ensure_client_name', 'number', ['string'])(preferredName || '') === 1;
        },
        connectGame: async function(connectionString, options) {
            options = options || {};
            await window.openttdNewGRF.waitForInitialSync();
            if (!connectionString || typeof connectionString !== 'string') throw new TypeError('connectionString must be a non-empty string');
            if (!window.openttdNewGRF.ensureClientName(options.clientName || '')) return false;
            if (typeof window !== 'undefined' && window.openttdRoomSession && typeof window.openttdRoomSession.markPendingJoin === 'function') {
                window.openttdRoomSession.markPendingJoin();
            }
            var MAX_COMPANIES = 15;
            var COMPANY_NEW_COMPANY = 254;
            var COMPANY_SPECTATOR = 255;
            var suffixMatch = /#(\d+)$/.exec(connectionString);
            var parseSuffixCompanyId = function(raw) {
                if (raw === COMPANY_NEW_COMPANY || raw === COMPANY_SPECTATOR) return raw;
                if (raw === 0 || raw > MAX_COMPANIES) return COMPANY_SPECTATOR;
                return raw - 1;
            };
            var formatCompanySuffix = function(companyId) {
                if (companyId === COMPANY_SPECTATOR) return '#' + COMPANY_SPECTATOR;
                if (companyId >= 0 && companyId < MAX_COMPANIES) return '#' + (companyId + 1);
                return '';
            };
            var suffixCompanyId = suffixMatch ? parseSuffixCompanyId(Number(suffixMatch[1])) : null;
            var validCompanyId = function(value) {
                return Number.isInteger(value) && ((value >= 0 && value < MAX_COMPANIES) || value === COMPANY_NEW_COMPANY || value === COMPANY_SPECTATOR);
            };
            var endpoint = connectionString.split('#')[0];
            var parsed = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(endpoint);
            var explicitCompanyId = options.role === 'spectator' || validCompanyId(options.companyId);
            var companyId = options.role === 'spectator' ? COMPANY_SPECTATOR
                : validCompanyId(options.companyId) ? options.companyId
                    : suffixCompanyId !== null ? suffixCompanyId : COMPANY_NEW_COMPANY;
            if (parsed && !options.serverPassword && typeof Module._em_openttd_connect_game_as === 'function') {
                return getNewGrfBridge('em_openttd_connect_game_as', 'number', ['string', 'number', 'number'])(parsed[1] || parsed[2], Number(parsed[3]), companyId) === 1;
            }
            var fallbackConnectionString = connectionString;
            if (explicitCompanyId && connectionString.indexOf('#') !== -1) fallbackConnectionString = endpoint;
            if (fallbackConnectionString.indexOf('#') === -1 && (companyId === COMPANY_SPECTATOR || (companyId >= 0 && companyId < MAX_COMPANIES))) {
                fallbackConnectionString += formatCompanySuffix(companyId);
            }
            return getNewGrfBridge('em_openttd_connect_game', 'number', ['string', 'string', 'string'])(fallbackConnectionString, options.clientName || '', options.serverPassword || '') === 1;
        },
        getNetworkStatus: function() {
            if (!window.openttdNewGRF.isAvailable()) throw new Error('OpenTTD NewGRF bridge is unavailable');
            return parseNewGrfBridgeJson('em_openttd_get_network_status_json', 'string', [], []);
        },
        lookupMissingNewGRFs: function(items) {
            if (!Array.isArray(items)) throw new TypeError('items must be an array');
            if (syncfsInitialInFlight || window.openttd_fs_load_failed || !runtimeReady) throw new Error('OpenTTD storage or runtime is not ready');
            var eligible = items.filter(function(item) { return item && item.source !== 'private' && item.source !== 'local' && item.canAutoDownload !== false; });
            if (eligible.length === 0) return false;
            return getNewGrfBridge('em_openttd_content_lookup_newgrfs', 'number', ['string'])(JSON.stringify(eligible)) === 1;
        },
        startContentDownload: function(options) {
            options = options || {};
            if (syncfsInitialInFlight || window.openttd_fs_load_failed || !runtimeReady) throw new Error('OpenTTD storage or runtime is not ready');
            return parseNewGrfBridgeJson('em_openttd_content_download_selected', 'string', ['number'], [options.useFallback === false ? 0 : 1]);
        },
        cancelContentDownload: function() {
            return getNewGrfBridge('em_openttd_content_cancel', 'number', [])() === 1;
        },
        getContentStatus: function() {
            return parseNewGrfBridgeJson('em_openttd_content_get_status_json', 'string', [], []);
        },
    };
});

(function() {
    'use strict';

    var OPEN_SFX_PATH = 'baseset/opensfx-1.0.3.tar';
    var PERSONAL_OPEN_SFX_PATH = '/home/web_user/.openttd/' + OPEN_SFX_PATH;
    var MEMFS_OPEN_SFX_PATH = '/' + OPEN_SFX_PATH;

    function getModule() {
        return typeof Module !== 'undefined' && Module ? Module : null;
    }

    function getFs() {
        if (typeof FS !== 'undefined' && FS) return FS;
        var moduleRef = getModule();
        if (moduleRef && moduleRef.FS) return moduleRef.FS;
        if (typeof window !== 'undefined' && window && window.FS) return window.FS;
        if (typeof globalThis !== 'undefined' && globalThis && globalThis.FS) return globalThis.FS;
        return null;
    }

    function getContext() {
        var moduleRef = getModule();
        return moduleRef && moduleRef.SDL2 && moduleRef.SDL2.audioContext ? moduleRef.SDL2.audioContext : null;
    }

    function callBridge(name, returnType, argTypes, args) {
        var moduleRef = getModule();
        if (!moduleRef) return null;
        if (typeof moduleRef.cwrap === 'function') {
            try {
                return moduleRef.cwrap(name, returnType, argTypes)(...(args || []));
            } catch (_err) {
                return null;
            }
        }
        var direct = moduleRef['_' + name];
        if (typeof direct !== 'function') return null;
        var value = direct.apply(moduleRef, args || []);
        if (returnType === 'string' && typeof value === 'number' && typeof moduleRef.UTF8ToString === 'function') {
            return moduleRef.UTF8ToString(value);
        }
        return value;
    }

    function getStatus() {
        var ctx = getContext();
        var raw = callBridge('em_openttd_get_audio_status_json', 'string', [], []);
        var status = {};
        try {
            if (typeof raw === 'string') status = JSON.parse(raw);
        } catch (_err) {
            status = {};
        }
        status.contextState = ctx ? ctx.state : 'none';
        status.audioContextAvailable = Boolean(ctx);
        return status;
    }

    function settleWithTimeout(promise, timeoutMs) {
        var limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 1500;
        return new Promise(function(resolve) {
            var done = false;
            var timer = setTimeout(function() {
                if (done) return;
                done = true;
                resolve({ timedOut: true });
            }, limit);
            Promise.resolve(promise).then(function() {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve({ timedOut: false });
            }, function() {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve({ timedOut: false, rejected: true });
            });
        });
    }

    async function resumeContext(timeoutMs) {
        var ctx = getContext();
        if (!ctx) return { ok: false, state: 'none' };
        try {
            var outcome = { timedOut: false };
            if (ctx.state === 'suspended' && typeof ctx.resume === 'function') outcome = await settleWithTimeout(ctx.resume(), timeoutMs);
            return { ok: ctx.state === 'running', state: ctx.state, timedOut: Boolean(outcome.timedOut) };
        } catch (_err) {
            return { ok: false, state: ctx.state || 'unknown' };
        }
    }

    async function suspendContext(timeoutMs) {
        var ctx = getContext();
        if (!ctx) return { ok: false, state: 'none' };
        try {
            var outcome = { timedOut: false };
            if (ctx.state === 'running' && typeof ctx.suspend === 'function') outcome = await settleWithTimeout(ctx.suspend(), timeoutMs);
            return { ok: ctx.state === 'suspended', state: ctx.state, timedOut: Boolean(outcome.timedOut) };
        } catch (_err) {
            return { ok: false, state: ctx.state || 'unknown' };
        }
    }

    function fsFileExists(FS, filePath) {
        try {
            var stat = FS.stat(filePath);
            return Boolean(stat && (typeof stat.isFile !== 'function' || stat.isFile()));
        } catch (_err) {
            return false;
        }
    }

    async function isOpenSfxCached() {
        var fsObj = getFs();
        if (fsObj) {
            var paths = [MEMFS_OPEN_SFX_PATH, PERSONAL_OPEN_SFX_PATH];
            for (var i = 0; i < paths.length; i++) {
                try {
                    var stat = fsObj.stat(paths[i]);
                    if (stat && (typeof stat.isFile !== 'function' || stat.isFile()) && Number(stat.size) > 0) return true;
                } catch (_fsErr) {}
            }
        }
        try {
            if (typeof caches !== 'undefined' && caches && typeof caches.match === 'function') {
                return Boolean(await caches.match('./' + OPEN_SFX_PATH));
            }
        } catch (_cacheErr) {}
        return false;
    }

    function ensureFsDirectory(FS, dirPath) {
        try {
            FS.stat(dirPath);
        } catch (_err) {
            if (typeof FS.mkdirTree === 'function') FS.mkdirTree(dirPath);
            else FS.mkdir(dirPath);
        }
    }

    async function enableOpenSFX(options) {
        options = options || {};
        var fsObj = getFs();
        if (!fsObj) return { ok: false, reason: 'unavailable', message: 'Audio unavailable (OpenSFX storage is unavailable).' };

        try {
            var entry = options.manifest && options.manifest.optional_assets && options.manifest.optional_assets.opensfx;
            var existingPath = fsFileExists(fsObj, PERSONAL_OPEN_SFX_PATH) ? PERSONAL_OPEN_SFX_PATH
                : fsFileExists(fsObj, MEMFS_OPEN_SFX_PATH) ? MEMFS_OPEN_SFX_PATH : null;
            if (!options.forceReload && existingPath) {
                var cachedValid = true;
                if (entry) {
                    try {
                        var storedBytes = fsObj.readFile(existingPath);
                        cachedValid = Boolean(storedBytes && storedBytes.byteLength === entry.bytes);
                        if (cachedValid && globalThis.crypto && globalThis.crypto.subtle && typeof globalThis.crypto.subtle.digest === 'function') {
                            var cachedDigest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', storedBytes));
                            var cachedSha = Array.from(cachedDigest, function(value) { return value.toString(16).padStart(2, '0'); }).join('');
                            cachedValid = cachedSha === String(entry.sha256 || '').toLowerCase();
                        }
                    } catch (_err) {
                        cachedValid = false;
                    }
                }
                if (cachedValid && callBridge('em_openttd_activate_opensfx', 'number', [], []) === 1) {
                    callBridge('em_openttd_set_audio_paused', 'number', ['number'], [0]);
                    var resumeResult = await resumeContext();
                    return { ok: true, status: getStatus(), audioResumePending: Boolean(resumeResult && !resumeResult.ok) };
                }
                if (entry) {
                    try { if (typeof fsObj.unlink === 'function') fsObj.unlink(existingPath); } catch (_err) {}
                } else {
                    throw new Error('OpenSFX could not be activated.');
                }
            }

            if (!entry) return { ok: false, reason: 'unavailable', message: 'Audio unavailable (OpenSFX not staged).' };
            if (entry.id !== 'opensfx-1.0.3' || entry.path !== OPEN_SFX_PATH ||
                !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0 || !/^[0-9a-f]{64}$/i.test(String(entry.sha256 || ''))) {
                throw new Error('OpenSFX manifest entry is invalid.');
            }

            var rawPath = String(entry.path);
            if (rawPath.charAt(0) === '/' || rawPath.slice(0, 2) === '//' || /[?#\\\s]/.test(rawPath) || rawPath.indexOf('://') !== -1) {
                throw new Error('OpenSFX path is not a safe same-origin path.');
            }
            var baseUrl = new URL(resolveAssetBaseUrl());
            var target = new URL('./' + rawPath, baseUrl);
            if (target.origin !== baseUrl.origin || target.protocol !== baseUrl.protocol) {
                throw new Error('OpenSFX path is not same-origin.');
            }
            var fetchOptions = { credentials: 'same-origin', redirect: 'error', cache: 'default' };
            if (options.priority) fetchOptions.priority = options.priority;
            var response = await fetch('./' + rawPath, fetchOptions);
            if (!response || response.status !== 200 || response.redirected === true) throw new Error('OpenSFX download failed.');
            if (response.url) {
                var responseUrl = new URL(response.url, target.href);
                if (responseUrl.origin !== target.origin || responseUrl.href !== target.href) throw new Error('OpenSFX download returned an unexpected URL.');
            }
            var bytes = new Uint8Array(await response.arrayBuffer());
            if (bytes.byteLength !== entry.bytes) throw new Error('OpenSFX size mismatch.');
            if (bytes.byteLength < 512 || String.fromCharCode(bytes[257], bytes[258], bytes[259], bytes[260], bytes[261]) !== 'ustar') {
                throw new Error('OpenSFX archive is not a USTAR tar file.');
            }
            if (!globalThis.crypto || !globalThis.crypto.subtle || typeof globalThis.crypto.subtle.digest !== 'function') {
                throw new Error('OpenSFX SHA-256 verification is unavailable.');
            }
            var digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
            var actualSha = Array.from(digest, function(value) { return value.toString(16).padStart(2, '0'); }).join('');
            if (actualSha !== String(entry.sha256).toLowerCase()) throw new Error('OpenSFX SHA-256 mismatch.');

            var readOnly = typeof window !== 'undefined' && window &&
                (window.openttd_fs_tab_locked === true || window.openttd_fs_load_failed === true);
            var destination = readOnly ? MEMFS_OPEN_SFX_PATH : PERSONAL_OPEN_SFX_PATH;
            ensureFsDirectory(fsObj, destination.slice(0, destination.lastIndexOf('/')));
            fsObj.writeFile(destination, bytes);
            if (!readOnly && window.openttdNewGRF && typeof window.openttdNewGRF.flushStorage === 'function') {
                await window.openttdNewGRF.flushStorage();
            }

            if (callBridge('em_openttd_activate_opensfx', 'number', [], []) !== 1) {
                throw new Error('OpenSFX could not be activated.');
            }
            callBridge('em_openttd_set_audio_paused', 'number', ['number'], [0]);
            var resumeResult = await resumeContext();
            return { ok: true, status: getStatus(), audioResumePending: Boolean(resumeResult && !resumeResult.ok) };
        } catch (err) {
            return { ok: false, reason: 'error', message: err && err.message ? err.message : 'OpenSFX could not be enabled.' };
        }
    }

    window.openttdAudio = {
        getContext: getContext,
        resumeContext: resumeContext,
        suspendContext: suspendContext,
        getStatus: getStatus,
        setMuted: async function(muted) {
            callBridge('em_openttd_set_audio_paused', 'number', ['number'], [muted ? 1 : 0]);
            if (muted) await suspendContext();
            else await resumeContext();
            return getStatus();
        },
        isOpenSfxCached: isOpenSfxCached,
        enableOpenSFX: enableOpenSFX,
    };

    var openmsx = { enabled: true, volume: 64, loop: false, loading: false, ended: false, currentFilename: '', currentSongName: '', trackMap: Object.create(null), missingCurrentTrack: false, musicCtx: null, musicGain: null, sourceNode: null, currentBuffer: null, pausedByVisibility: false, fetchAbort: null, prefetchAbort: null, prefetchedArchive: null, prefetchedArchivePromise: null, prefetchedTrack: null, prefetchedTrackPromise: null, titleReadyResolve: null, titleReadySettled: false, titleReadyPromise: null, autoplayPending: false, openmsxActivated: false, playGeneration: 0, consecutiveErrors: 0 };
    try { openmsx.enabled = localStorage.getItem('openttd.music.enabled') !== '0'; var savedVolume = Number(localStorage.getItem('openttd.music.volume')); if (Number.isFinite(savedVolume)) openmsx.volume = Math.max(0, Math.min(127, savedVolume)); } catch (_e) {}
    function extractUstarToFs(fsObj, bytes, targetRoot) {
        var data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), off = 0, count = 0, total = 0;
        function str(pos, len) { var end = pos; while (end < pos + len && data[end]) end++; return new TextDecoder().decode(data.subarray(pos, end)); }
        function mkdir(path) { if (!path || path === '/') return; try { fsObj.stat(path); } catch (_e) { if (fsObj.mkdirTree) fsObj.mkdirTree(path); else fsObj.mkdir(path); } }
        mkdir(targetRoot);
        while (off + 512 <= data.length) {
            var h = data.subarray(off, off + 512); if (h.every(function(b) { return b === 0; })) break;
            if (str(off + 257, 6).slice(0, 5) !== 'ustar') throw new Error('OpenMSX archive is not USTAR.');
            if (++count > 64) throw new Error('OpenMSX archive has too many entries.');
            var name = str(off, 100), prefix = str(off + 345, 155), type = String.fromCharCode(data[off + 156] || 48), sizeText = str(off + 124, 12).trim(), size = sizeText ? parseInt(sizeText, 8) : 0;
            if (prefix) name = prefix + '/' + name;
            if (name[0] === '/' || name.indexOf('\\') >= 0 || name.split('/').some(function(part) { return part === '..'; })) throw new Error('Unsafe OpenMSX archive path.');
            if (type !== '0' && type !== '\0' && type !== '5') throw new Error('Unsupported OpenMSX archive entry type.');
            if (!Number.isSafeInteger(size) || size < 0 || off + 512 + size > data.length) throw new Error('Invalid OpenMSX archive entry size.');
            total += size; if (total > 2 * 1024 * 1024) throw new Error('OpenMSX archive exceeds extraction limit.');
            var rel = name.replace(/^openmsx-0\.4\.2\//, '').replace(/\/$/, ''), dest = targetRoot + (rel ? '/' + rel : '');
            if (type === '5') mkdir(dest); else { mkdir(dest.slice(0, dest.lastIndexOf('/'))); fsObj.writeFile(dest, data.slice(off + 512, off + 512 + size)); }
            off += 512 + Math.ceil(size / 512) * 512;
        }
        return count;
    }
    function resolveTitleReady() { if (!openmsx.titleReadySettled) { openmsx.titleReadySettled = true; if (openmsx.titleReadyResolve) openmsx.titleReadyResolve(); } }
    function whenTitleAudioReady() { if (openmsx.titleReadySettled || !openmsx.enabled) return Promise.resolve(); if (!openmsx.titleReadyPromise) openmsx.titleReadyPromise = new Promise(function(resolve) { openmsx.titleReadyResolve = resolve; }); return openmsx.titleReadyPromise; }
    function ensureMusicContext() { if (openmsx.musicCtx) return openmsx.musicCtx; var AudioCtx = (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)) || (typeof globalThis !== 'undefined' && (globalThis.AudioContext || globalThis.webkitAudioContext)); if (typeof AudioCtx !== 'function') return null; try { var ctx = new AudioCtx(), gain = ctx.createGain(); gain.gain.value = openmsx.volume / 127; gain.connect(ctx.destination); openmsx.musicCtx = ctx; openmsx.musicGain = gain; return ctx; } catch (_e) { return null; } }
    function stopActiveSource() { if (!openmsx.sourceNode) return; var src = openmsx.sourceNode; src.onended = null; try { src.stop(); } catch (_e) {} try { src.disconnect(); } catch (_e) {} openmsx.sourceNode = null; }
    function abortActiveFetch() { if (openmsx.fetchAbort) { try { openmsx.fetchAbort.abort(); } catch (_e) {} openmsx.fetchAbort = null; } }
    function parseOpenMsxManifest(manifest) { var entry = manifest && manifest.optional_assets && manifest.optional_assets.openmsx; if (!entry || entry.id !== 'openmsx-0.4.2' || entry.path !== 'baseset/openmsx-0.4.2.tar' || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0 || !/^[a-f0-9]{64}$/i.test(String(entry.sha256 || '')) || !entry.tracks || typeof entry.tracks !== 'object') throw new Error('OpenMSX manifest entry is invalid.'); var tracks = Object.create(null); Object.keys(entry.tracks).forEach(function(key) { var t = entry.tracks[key]; if (!t || !/^music\/openmsx-0\.4\.2\/[A-Za-z0-9_.-]+\.mp3$/.test(t.path || '') || !Number.isSafeInteger(t.bytes) || t.bytes <= 0 || !/^[a-f0-9]{64}$/i.test(String(t.sha256 || ''))) throw new Error('OpenMSX track entry is invalid.'); tracks[key.toLowerCase().split('/').pop()] = t; }); return { entry: entry, tracks: tracks }; }
    function verifiedResponse(url, res) { if (!res || res.status !== 200 || res.redirected) throw new Error('OpenMSX download failed.'); if (res.url) { var actual = new URL(res.url, resolveAssetBaseUrl()); if (actual.origin !== url.origin || actual.href !== url.href) throw new Error('OpenMSX response URL is invalid.'); } }
    function unsafeOpenMsxPath(path) { return typeof path !== 'string' || path.charAt(0) === '/' || path.indexOf('\\') !== -1 || path.split('/').some(function(part) { return part === '..'; }) || /[?#\s]/.test(path) || path.indexOf('://') !== -1; }
    function abortError() { var err = new Error('OpenMSX operation was aborted.'); err.name = 'AbortError'; return err; }
    async function fetchVerifiedTrackBuffer(track, signal, canConsume) { var expectedSha = String(track.sha256).toLowerCase(); if (signal && signal.aborted) throw abortError(); if (openmsx.prefetchedTrack && openmsx.prefetchedTrack.path === track.path && openmsx.prefetchedTrack.sha256 === expectedSha) { if (!canConsume || canConsume()) { var cached = openmsx.prefetchedTrack.bytes; openmsx.prefetchedTrack = null; return cached; } throw abortError(); } if (openmsx.prefetchedTrackPromise && openmsx.prefetchedTrackPromise.path === track.path) { try { await openmsx.prefetchedTrackPromise.promise; } catch (_e) {} if (signal && signal.aborted) throw abortError(); if (openmsx.prefetchedTrack && openmsx.prefetchedTrack.path === track.path && openmsx.prefetchedTrack.sha256 === expectedSha) { if (!canConsume || canConsume()) { var cachedTrack = openmsx.prefetchedTrack.bytes; openmsx.prefetchedTrack = null; return cachedTrack; } throw abortError(); } } if (unsafeOpenMsxPath(track.path)) throw new Error('OpenMSX track path is unsafe.'); var base = new URL(resolveAssetBaseUrl()), target = new URL('./' + track.path, base); if (base.origin !== target.origin || base.protocol !== target.protocol) throw new Error('OpenMSX track path is not same-origin.'); var res = await fetch(target.href, { credentials: 'same-origin', redirect: 'error', signal: signal }); verifiedResponse(target, res); var buf = await res.arrayBuffer(); if (buf.byteLength !== track.bytes) throw new Error('OpenMSX track size mismatch.'); if (!globalThis.crypto || !crypto.subtle || typeof crypto.subtle.digest !== 'function') throw new Error('OpenMSX SHA-256 verification is unavailable.'); var digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buf)), sha = Array.from(digest, function(v) { return v.toString(16).padStart(2, '0'); }).join(''); if (sha !== expectedSha) throw new Error('OpenMSX track SHA-256 mismatch.'); return buf; }
    async function fetchVerifiedArchive(entry, signal) { if (unsafeOpenMsxPath(entry.path)) throw new Error('OpenMSX path is unsafe.'); var base = new URL(resolveAssetBaseUrl()), target = new URL('./' + entry.path, base); if (base.origin !== target.origin || base.protocol !== target.protocol) throw new Error('OpenMSX path is not same-origin.'); var res = await fetch(target.href, { credentials: 'same-origin', redirect: 'error', signal: signal }); verifiedResponse(target, res); var bytes = new Uint8Array(await res.arrayBuffer()); if (bytes.length !== entry.bytes || bytes.length < 512 || String.fromCharCode.apply(null, bytes.subarray(257, 262)) !== 'ustar') throw new Error('OpenMSX archive size or USTAR check failed.'); if (!globalThis.crypto || !crypto.subtle || typeof crypto.subtle.digest !== 'function') throw new Error('OpenMSX SHA-256 verification is unavailable.'); var digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), sha = Array.from(digest, function(v) { return v.toString(16).padStart(2, '0'); }).join(''); if (sha !== entry.sha256.toLowerCase()) throw new Error('OpenMSX SHA-256 mismatch.'); return bytes; }
    function prefetchOpenMSX(options) { if (!openmsx.enabled) return Promise.resolve({ ok: false, skipped: true }); var parsed; try { parsed = parseOpenMsxManifest(options && options.manifest); } catch (_e) { return Promise.resolve({ ok: false, skipped: true }); } var entry = parsed.entry, tracks = parsed.tracks, archiveSha = entry.sha256.toLowerCase(); var archivePromise = openmsx.prefetchedArchive && openmsx.prefetchedArchive.entrySha === archiveSha ? Promise.resolve(openmsx.prefetchedArchive) : openmsx.prefetchedArchivePromise && openmsx.prefetchedArchivePromise.entrySha === archiveSha ? openmsx.prefetchedArchivePromise.promise : null; var title = tracks['tttheme2.mid'], trackPromise = title && openmsx.prefetchedTrackPromise && openmsx.prefetchedTrackPromise.path === title.path ? openmsx.prefetchedTrackPromise.promise : Promise.resolve(); if (!archivePromise || (title && !openmsx.prefetchedTrack && !(openmsx.prefetchedTrackPromise && openmsx.prefetchedTrackPromise.path === title.path))) { if (openmsx.prefetchAbort) { try { openmsx.prefetchAbort.abort(); } catch (_e) {} } var controller = typeof AbortController === 'function' ? new AbortController() : null; openmsx.prefetchAbort = controller; } var signal = openmsx.prefetchAbort ? openmsx.prefetchAbort.signal : undefined; if (!archivePromise) { archivePromise = fetchVerifiedArchive(entry, signal).then(function(bytes) { if (signal && signal.aborted) throw abortError(); openmsx.prefetchedArchive = { entrySha: archiveSha, bytes: bytes, tracks: tracks }; return openmsx.prefetchedArchive; }); openmsx.prefetchedArchivePromise = { entrySha: archiveSha, promise: archivePromise }; archivePromise.finally(function() { if (openmsx.prefetchedArchivePromise && openmsx.prefetchedArchivePromise.promise === archivePromise) openmsx.prefetchedArchivePromise = null; }).catch(function() {}); } if (title) { var titleSha = String(title.sha256).toLowerCase(); if (!(openmsx.prefetchedTrack && openmsx.prefetchedTrack.path === title.path && openmsx.prefetchedTrack.sha256 === titleSha) && !(openmsx.prefetchedTrackPromise && openmsx.prefetchedTrackPromise.path === title.path)) { var tp = fetchVerifiedTrackBuffer(title, signal).then(function(bytes) { if (signal && signal.aborted) throw abortError(); openmsx.prefetchedTrack = { path: title.path, sha256: titleSha, bytes: bytes }; return bytes; }); openmsx.prefetchedTrackPromise = { path: title.path, promise: tp }; tp.finally(function() { if (openmsx.prefetchedTrackPromise && openmsx.prefetchedTrackPromise.promise === tp) openmsx.prefetchedTrackPromise = null; }).catch(function() {}); trackPromise = tp; } else if (openmsx.prefetchedTrackPromise) trackPromise = openmsx.prefetchedTrackPromise.promise; } return Promise.all([archivePromise, trackPromise]).then(function() { return { ok: true }; }, function() { return { ok: false }; }); }
    function musicPlaying() { if (!openmsx.currentFilename || openmsx.ended) return false; if (!openmsx.enabled || openmsx.autoplayPending || openmsx.missingCurrentTrack || openmsx.loading || openmsx.pausedByVisibility) return true; return Boolean(openmsx.sourceNode && openmsx.musicCtx && openmsx.musicCtx.state !== 'closed'); }
    function syncMusicVolume() { if (typeof Module !== 'undefined' && Module && typeof Module._em_openttd_set_music_volume === 'function') { try { Module._em_openttd_set_music_volume(openmsx.volume); } catch (_e) {} } }
    function musicStatus() { var raw = callBridge('em_openttd_get_music_status_json', 'string', [], []), cpp = {}; try { if (typeof raw === 'string') cpp = JSON.parse(raw); } catch (_e) {} return Object.assign({}, cpp, { enabled: openmsx.enabled, playing: musicPlaying(), autoplayPending: openmsx.autoplayPending, currentFilename: openmsx.currentFilename, currentSongName: openmsx.currentSongName, volume: openmsx.volume, openmsxActivated: openmsx.openmsxActivated, loop: openmsx.loop, loading: openmsx.loading, ended: openmsx.ended, missingCurrentTrack: openmsx.missingCurrentTrack, backend: 'webaudio', contextState: openmsx.musicCtx ? openmsx.musicCtx.state : 'uninitialized' }); }
    async function enableOpenMSX(options) {
        openmsx.consecutiveErrors = 0;
        try {
            var parsed = parseOpenMsxManifest(options && options.manifest), entry = parsed.entry, tracks = parsed.tracks;
            if (openmsx.prefetchedArchivePromise && openmsx.prefetchedArchivePromise.entrySha === entry.sha256.toLowerCase()) { try { await openmsx.prefetchedArchivePromise.promise; } catch (_e) {} }
            var bytes;
            if (openmsx.prefetchedArchive && openmsx.prefetchedArchive.entrySha === entry.sha256.toLowerCase()) { bytes = openmsx.prefetchedArchive.bytes; openmsx.prefetchedArchive = null; }
            else bytes = await fetchVerifiedArchive(entry);
            var fsObj = getFs(); if (!fsObj) throw new Error('OpenMSX storage is unavailable.'); extractUstarToFs(fsObj, bytes, '/baseset/openmsx-0.4.2'); openmsx.trackMap = tracks;
            openmsx.openmsxActivated = callBridge('em_openttd_activate_openmsx', 'number', [], []) === 1; if (!openmsx.openmsxActivated) throw new Error('OpenMSX could not be activated.');
            return { ok: true, status: musicStatus(), trackCount: Object.keys(tracks).length };
        } catch (err) { resolveTitleReady(); return { ok: false, message: err && err.message || 'OpenMSX could not be enabled.' }; }
    }
    function startDecodedBuffer(gen) { if (gen !== openmsx.playGeneration || !openmsx.enabled || !openmsx.currentBuffer || !openmsx.musicCtx || !openmsx.musicGain) return false; if (openmsx.musicCtx.state !== 'running') { openmsx.autoplayPending = true; openmsx.loading = false; return false; } stopActiveSource(); var src = openmsx.musicCtx.createBufferSource(); src.buffer = openmsx.currentBuffer; src.loop = Boolean(openmsx.loop); src.connect(openmsx.musicGain); openmsx.musicGain.gain.value = openmsx.volume / 127; src.onended = function() { if (gen !== openmsx.playGeneration) return; if (openmsx.sourceNode === src) openmsx.sourceNode = null; if (!openmsx.loop && !openmsx.pausedByVisibility && openmsx.enabled && openmsx.currentFilename) { openmsx.ended = true; openmsx.loading = false; } }; openmsx.sourceNode = src; openmsx.loading = false; openmsx.ended = false; openmsx.autoplayPending = false; openmsx.consecutiveErrors = 0; src.start(0); resolveTitleReady(); return true; }
    function decodeBuffer(ctx, arrayBuffer) { var copy = arrayBuffer.slice(0); return new Promise(function(resolve, reject) { var settled = false; function ok(value) { if (!settled) { settled = true; resolve(value); } } function fail(err) { if (!settled) { settled = true; reject(err); } } try { var result = ctx.decodeAudioData(copy, ok, fail); if (result && typeof result.then === 'function') result.then(ok, fail); } catch (err) { fail(err); } }); }
    function playSong(filename, songName, loop) { openmsx.playGeneration += 1; var gen = openmsx.playGeneration; abortActiveFetch(); stopActiveSource(); openmsx.currentBuffer = null; var base = String(filename || '').toLowerCase().split(/[\\/]/).pop(), track = openmsx.trackMap[base]; if (!filename) return false; openmsx.currentFilename = filename; openmsx.currentSongName = songName || base; openmsx.loop = Boolean(loop); openmsx.ended = false; openmsx.autoplayPending = false; openmsx.pausedByVisibility = false; openmsx.missingCurrentTrack = !track; if (!track || !openmsx.enabled) { openmsx.loading = false; resolveTitleReady(); return true; } var ctx = ensureMusicContext(); if (!ctx) { openmsx.loading = false; openmsx.missingCurrentTrack = true; resolveTitleReady(); return true; } openmsx.loading = true; var controller = typeof AbortController === 'function' ? new AbortController() : null; openmsx.fetchAbort = controller; (async function() { try { var rawBuf = await fetchVerifiedTrackBuffer(track, controller ? controller.signal : undefined, function() { return gen === openmsx.playGeneration && openmsx.enabled; }); if (gen !== openmsx.playGeneration || !openmsx.enabled) return; var decoded = await decodeBuffer(ctx, rawBuf); if (gen !== openmsx.playGeneration || !openmsx.enabled) return; openmsx.fetchAbort = null; var isHidden = openmsx.pausedByVisibility || (typeof document !== 'undefined' && document && document.hidden === true); if (isHidden) { openmsx.currentBuffer = decoded; openmsx.loading = false; openmsx.autoplayPending = true; openmsx.pausedByVisibility = true; resolveTitleReady(); return; } openmsx.currentBuffer = decoded; if (ctx.state === 'running') startDecodedBuffer(gen); else { openmsx.loading = false; openmsx.autoplayPending = true; resolveTitleReady(); try { var rp = ctx.resume(); Promise.resolve(rp).then(function() { if (gen !== openmsx.playGeneration || !openmsx.enabled || !openmsx.autoplayPending) return; if (ctx.state === 'running' && !openmsx.pausedByVisibility) startDecodedBuffer(gen); }, function() {}); } catch (_e) {} } } catch (err) { if (err && err.name === 'AbortError' || gen !== openmsx.playGeneration) return; openmsx.fetchAbort = null; openmsx.loading = false; openmsx.consecutiveErrors += 1; if (openmsx.consecutiveErrors >= 3) { openmsx.ended = false; openmsx.missingCurrentTrack = true; } else if (!openmsx.loop) openmsx.ended = true; resolveTitleReady(); } })(); return true; }
    function unlockMusicContext() { if (!openmsx.enabled) return; var ctx = ensureMusicContext(); if (!ctx || openmsx.pausedByVisibility) return; if (ctx.state === 'running') { if (openmsx.sourceNode && !openmsx.ended) openmsx.autoplayPending = false; if (openmsx.autoplayPending && openmsx.currentBuffer && !openmsx.sourceNode) startDecodedBuffer(openmsx.playGeneration); return; } try { Promise.resolve(ctx.resume()).then(function() { if (!openmsx.enabled || openmsx.pausedByVisibility || ctx.state !== 'running') return; if (openmsx.sourceNode && !openmsx.ended) openmsx.autoplayPending = false; if (openmsx.autoplayPending && openmsx.currentBuffer && !openmsx.sourceNode) startDecodedBuffer(openmsx.playGeneration); }, function() {}); } catch (_e) {} }
    function setMusicEnabled(flag) { openmsx.enabled = Boolean(flag); try { localStorage.setItem('openttd.music.enabled', openmsx.enabled ? '1' : '0'); } catch (_e) {} if (!openmsx.enabled) { openmsx.playGeneration += 1; abortActiveFetch(); if (openmsx.prefetchAbort) { try { openmsx.prefetchAbort.abort(); } catch (_e) {} openmsx.prefetchAbort = null; } openmsx.prefetchedArchive = null; openmsx.prefetchedTrack = null; openmsx.prefetchedArchivePromise = null; openmsx.prefetchedTrackPromise = null; stopActiveSource(); openmsx.currentBuffer = null; openmsx.loading = false; openmsx.autoplayPending = false; resolveTitleReady(); if (openmsx.musicCtx && openmsx.musicCtx.state !== 'closed') { try { Promise.resolve(openmsx.musicCtx.suspend()).catch(function() {}); } catch (_e) {} } } else { openmsx.consecutiveErrors = 0; unlockMusicContext(); if (openmsx.currentFilename) playSong(openmsx.currentFilename, openmsx.currentSongName, openmsx.loop); } return openmsx.enabled; }
    syncMusicVolume();
    window.openttdMusic = { enableOpenMSX: enableOpenMSX, prefetchOpenMSX: prefetchOpenMSX, whenTitleAudioReady: whenTitleAudioReady, playSong: playSong, stopSong: function() { openmsx.playGeneration += 1; abortActiveFetch(); stopActiveSource(); openmsx.currentBuffer = null; openmsx.loop = false; openmsx.loading = false; openmsx.ended = false; openmsx.currentFilename = ''; openmsx.currentSongName = ''; openmsx.missingCurrentTrack = false; openmsx.autoplayPending = false; openmsx.pausedByVisibility = false; }, isSongPlaying: musicPlaying, setVolume: function(vol) { openmsx.volume = Math.max(0, Math.min(127, Number(vol) || 0)); if (openmsx.musicGain && openmsx.musicGain.gain) openmsx.musicGain.gain.value = openmsx.volume / 127; syncMusicVolume(); try { localStorage.setItem('openttd.music.volume', String(openmsx.volume)); } catch (_e) {} return openmsx.volume; }, setEnabled: setMusicEnabled, getStatus: musicStatus };
    if (typeof window !== 'undefined' && window && window.openttdWebShell && typeof window.openttdWebShell.triggerOpenMsxPrefetch === 'function') window.openttdWebShell.triggerOpenMsxPrefetch();

    function resumeForSavedPreference() {
        try {
            if (window.localStorage.getItem('openttd.audio.enabled') === '0') return;
            var ctx = getContext();
            if (ctx && ctx.state === 'suspended') { try { var resumePromise = ctx.resume(); if (resumePromise && typeof resumePromise.catch === 'function') resumePromise.catch(function() {}); } catch (_resumeErr) {} }
        } catch (_err) {
            /* Storage may be blocked; a user gesture still resumes audio through the button. */
        }
    }
    if (typeof window.addEventListener === 'function') {
        ['pointerdown', 'touchstart', 'touchend', 'mousedown', 'click', 'keydown'].forEach(function(type) {
            window.addEventListener(type, function() {
                resumeForSavedPreference();
                if (openmsx.enabled) unlockMusicContext();
            }, { capture: true, passive: true });
        });
    }
    if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', function() { if (document.hidden === true) { if (openmsx.musicCtx && openmsx.musicCtx.state !== 'closed') { openmsx.pausedByVisibility = true; try { Promise.resolve(openmsx.musicCtx.suspend()).catch(function() {}); } catch (_e) {} } } else if (openmsx.pausedByVisibility) { openmsx.pausedByVisibility = false; if (openmsx.enabled && openmsx.currentFilename && !openmsx.ended && openmsx.musicCtx && openmsx.musicCtx.state !== 'closed') { try { Promise.resolve(openmsx.musicCtx.resume()).then(function() { if (!openmsx.enabled || openmsx.pausedByVisibility || openmsx.musicCtx.state !== 'running') return; if (openmsx.sourceNode && !openmsx.ended) openmsx.autoplayPending = false; if (openmsx.autoplayPending && openmsx.currentBuffer && !openmsx.sourceNode) startDecodedBuffer(openmsx.playGeneration); }).catch(function() { openmsx.autoplayPending = true; }); } catch (_e) { openmsx.autoplayPending = true; } } } });

    (function installMobileBridge() {
        var touchMode = (typeof window !== 'undefined' && (('ontouchstart' in window) || (navigator && navigator.maxTouchPoints > 0) || (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches))) ? 'pan' : 'build';
        var textInputActive = false, textFocusListeners = [], installedCanvases = typeof WeakMap === 'function' ? new WeakMap() : [];
        var TOUCH_MAIN_VIEWPORT = 1, TOUCH_SCROLLABLE = 2, TOUCH_HAS_PLACE_TOOL = 4, TOUCH_CONFIRMABLE_PLACE = 8;
        var pendingPlacement = null, placementPreviewListeners = [];
        function getTouchContext(canvasX, canvasY) { return Number(callBridge('em_openttd_get_touch_context', 'number', ['number', 'number'], [Math.round(canvasX), Math.round(canvasY)])) || 0; }
        function cancelPlaceTool() { return callBridge('em_openttd_cancel_place_tool', 'number', [], []); }
        function notifyPlacementPreview() { var state = { active: Boolean(pendingPlacement), x: pendingPlacement ? pendingPlacement.x : 0, y: pendingPlacement ? pendingPlacement.y : 0 }; placementPreviewListeners.slice().forEach(function(fn) { try { fn(state); } catch (_e) {} }); }
        function clearPendingPlacement() { if (pendingPlacement) { pendingPlacement = null; notifyPlacementPreview(); } }
        function confirmPendingPlacement() {
            if (!pendingPlacement || !pendingPlacement.canvas) return false;
            var p = pendingPlacement;
            var rect = typeof p.canvas.getBoundingClientRect === 'function' ? p.canvas.getBoundingClientRect() : { left: 0, top: 0 };
            var c = { x: Math.round(p.x - (rect.left || 0)), y: Math.round(p.y - (rect.top || 0)) };
            var flags = getTouchContext(c.x, c.y), requiredFlags = TOUCH_MAIN_VIEWPORT | TOUCH_HAS_PLACE_TOOL | TOUCH_CONFIRMABLE_PLACE;
            var bridgeAvailable = typeof Module !== 'undefined' && Module && (typeof Module._em_openttd_get_touch_context === 'function' || typeof Module.cwrap === 'function');
            if ((p.touchFlags !== 0 || bridgeAvailable) && (flags & requiredFlags) !== requiredFlags) { clearPendingPlacement(); return false; }
            if (p.centerTile !== null && window.openttdBookmarks && typeof window.openttdBookmarks.getWorldView === 'function' && window.openttdBookmarks.getWorldView().center_tile !== p.centerTile) { clearPendingPlacement(); return false; }
            clearPendingPlacement();
            p.canvas.dispatchEvent(makeMouse('mousemove', p.x, p.y, 0, 0));
            p.canvas.dispatchEvent(makeMouse('mousedown', p.x, p.y, 0, 1));
            p.canvas.dispatchEvent(makeMouse('mouseup', p.x, p.y, 0, 0));
            return true;
        }
        function cancelPendingPlacement() { clearPendingPlacement(); cancelPlaceTool(); return true; }
        function isTouchDevice() { return Boolean(typeof window !== 'undefined' && (('ontouchstart' in window) || (navigator && navigator.maxTouchPoints > 0) || (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches))); }
        function canvasHas(canvas) { if (installedCanvases instanceof Array) return installedCanvases.some(function(entry) { return entry.canvas === canvas; }); return installedCanvases.has(canvas); }
        function canvasSet(canvas, value) { if (installedCanvases instanceof Array) installedCanvases.push({ canvas: canvas, uninstall: value }); else installedCanvases.set(canvas, value); }
        function makeMouse(type, x, y, button, buttons) {
            var ev;
            try { ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: button, buttons: buttons }); }
            catch (_e) { ev = document.createEvent('MouseEvent'); ev.initMouseEvent(type, true, true, window, 1, 0, 0, x, y, false, false, false, false, button, null); }
            return ev;
        }
        function installCanvasTouchBridge(canvas) {
            if (!isTouchDevice() || !canvas || typeof canvas.addEventListener !== 'function' || canvasHas(canvas)) return function() {};
            var longPressTimer = null, startX = 0, startY = 0, lastX = 0, lastY = 0, panning = false, longPressed = false, buildDragging = false, buildPending = false, lastDist = 0, pinchActive = false, activeTouch = false, heldButton = null, touchMoved = false;
            var listScrolling = false, scrollAccumY = 0, touchCtxFlags = 0, lastMidX = 0, lastMidY = 0, twoFingerStartMidX = 0, twoFingerStartMidY = 0, twoFingerPanning = false;
            function getTouches(e) { return e.targetTouches || e.touches; }
            function toCanvasCoords(clientX, clientY) { var rect = typeof canvas.getBoundingClientRect === 'function' ? canvas.getBoundingClientRect() : { left: 0, top: 0 }; return { x: Math.round(clientX - (rect.left || 0)), y: Math.round(clientY - (rect.top || 0)) }; }
            function emitMouse(type, x, y, button, buttons) { canvas.dispatchEvent(makeMouse(type, x, y, button, buttons)); }
            function moveAndPress(x, y, button, buttons) { emitMouse('mousemove', x, y, 0, 0); emitMouse('mousedown', x, y, button, buttons); }
            function releaseHeld() { if (heldButton !== null) { emitMouse('mouseup', lastX, lastY, heldButton, 0); heldButton = null; } }
            function cancelPending() { if (longPressTimer !== null) { clearTimeout(longPressTimer); longPressTimer = null; } if (buildDragging && heldButton === 0) cancelPlaceTool(); releaseHeld(); panning = false; buildDragging = false; buildPending = false; longPressed = false; }
            function start(e) {
                var touches = getTouches(e);
                if (touches && touches.length >= 2) { cancelPending(); clearPendingPlacement(); pinchActive = true; twoFingerPanning = false; var a = touches[0], b = touches[1]; lastDist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); twoFingerStartMidX = lastMidX = (a.clientX + b.clientX) / 2; twoFingerStartMidY = lastMidY = (a.clientY + b.clientY) / 2; e.preventDefault(); return; }
                if (pinchActive) { e.preventDefault(); return; }
                if (!touches || touches.length !== 1) return;
                var t = touches[0]; startX = lastX = t.clientX; startY = lastY = t.clientY; panning = false; longPressed = false; buildDragging = false; buildPending = false; listScrolling = false; scrollAccumY = 0; activeTouch = true; touchMoved = false;
                var c = toCanvasCoords(t.clientX, t.clientY); touchCtxFlags = getTouchContext(c.x, c.y);
                var useBuildDrag = touchMode === 'build' && !((touchCtxFlags & TOUCH_SCROLLABLE) !== 0) && ((touchCtxFlags & TOUCH_MAIN_VIEWPORT) === 0 || (touchCtxFlags & TOUCH_HAS_PLACE_TOOL) !== 0);
                if (useBuildDrag) buildPending = true;
                else if ((touchCtxFlags & TOUCH_SCROLLABLE) === 0) { longPressTimer = setTimeout(function() { longPressTimer = null; if (!panning && !pinchActive && Math.hypot(lastX - startX, lastY - startY) < 10) { moveAndPress(startX, startY, 2, 2); emitMouse('mouseup', startX, startY, 2, 0); longPressed = true; } }, 450); }
            }
            function move(e) {
                var touches = getTouches(e);
                if (touches && touches.length === 2) { pinchActive = true; var a = touches[0], b = touches[1], d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), midX = (a.clientX + b.clientX) / 2, midY = (a.clientY + b.clientY) / 2;
                    if (lastDist && Math.abs(d - lastDist) >= 20) { if (heldButton !== null) { releaseHeld(); twoFingerPanning = false; } canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: midX, clientY: midY, deltaY: d > lastDist ? -120 : 120 })); lastDist = d; twoFingerStartMidX = lastMidX = midX; twoFingerStartMidY = lastMidY = midY; }
                    else if (lastMidX || lastMidY || twoFingerStartMidX || twoFingerStartMidY) { if (!twoFingerPanning && Math.hypot(midX - twoFingerStartMidX, midY - twoFingerStartMidY) > 6) { twoFingerPanning = true; clearPendingPlacement(); moveAndPress(twoFingerStartMidX, twoFingerStartMidY, 2, 2); heldButton = 2; emitMouse('mousemove', midX, midY, 2, 2); lastMidX = midX; lastMidY = midY; } else if (twoFingerPanning) { emitMouse('mousemove', midX, midY, 2, 2); lastMidX = midX; lastMidY = midY; } else { lastMidX = midX; lastMidY = midY; } } e.preventDefault(); return; }
                if (pinchActive) { e.preventDefault(); return; }
                if (!touches || touches.length !== 1) return;
                var t = touches[0], dx = t.clientX - startX, dy = t.clientY - startY, stepY = lastY - t.clientY; lastX = t.clientX; lastY = t.clientY;
                if (Math.hypot(dx, dy) > 10) touchMoved = true;
                if ((touchCtxFlags & TOUCH_SCROLLABLE) !== 0) { if (!listScrolling && Math.abs(dy) > 8) { listScrolling = true; if (longPressTimer !== null) { clearTimeout(longPressTimer); longPressTimer = null; } } if (listScrolling) { scrollAccumY += stepY; while (Math.abs(scrollAccumY) >= 18) { var dir = scrollAccumY > 0 ? 1 : -1; scrollAccumY -= dir * 18; canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: startX, clientY: startY, deltaY: dir * 120 })); } } e.preventDefault(); return; }
                if (buildPending || buildDragging) { if (buildPending && Math.hypot(dx, dy) > 6) { clearPendingPlacement(); buildPending = false; buildDragging = true; moveAndPress(startX, startY, 0, 1); heldButton = 0; } if (buildDragging) emitMouse('mousemove', lastX, lastY, 0, 1); e.preventDefault(); return; }
                if (!panning && !longPressed && Math.hypot(dx, dy) > 10) { if (longPressTimer !== null) { clearTimeout(longPressTimer); longPressTimer = null; } clearPendingPlacement(); panning = true; moveAndPress(startX, startY, 2, 2); heldButton = 2; }
                if (panning) emitMouse('mousemove', lastX, lastY, 2, 2); e.preventDefault();
            }
            function end(e) {
                var touches = getTouches(e);
                if (e.changedTouches && e.changedTouches.length) { lastX = e.changedTouches[0].clientX; lastY = e.changedTouches[0].clientY; }
                if (longPressTimer !== null) { clearTimeout(longPressTimer); longPressTimer = null; }
                if (pinchActive) { if (heldButton !== null) { releaseHeld(); twoFingerPanning = false; } if (!touches || touches.length === 0) { pinchActive = false; lastDist = 0; lastMidX = 0; lastMidY = 0; activeTouch = false; } e.preventDefault(); return; }
                if (listScrolling) { listScrolling = false; scrollAccumY = 0; activeTouch = false; e.preventDefault(); return; }
                if (heldButton !== null) { releaseHeld(); panning = false; buildDragging = false; buildPending = false; activeTouch = false; e.preventDefault(); return; }
                if (!touchMoved && !longPressed && (buildPending || (!panning && activeTouch)) && (!touches || touches.length === 0)) { buildPending = false; activeTouch = false; var tapC = toCanvasCoords(lastX, lastY); var tapFlags = getTouchContext(tapC.x, tapC.y); if ((tapFlags & TOUCH_MAIN_VIEWPORT) !== 0 && (tapFlags & TOUCH_HAS_PLACE_TOOL) !== 0 && (tapFlags & TOUCH_CONFIRMABLE_PLACE) !== 0) { emitMouse('mousemove', lastX, lastY, 0, 0); var centerTile = window.openttdBookmarks && typeof window.openttdBookmarks.getWorldView === 'function' ? window.openttdBookmarks.getWorldView().center_tile : null; pendingPlacement = { canvas: canvas, x: lastX, y: lastY, centerTile: centerTile, touchFlags: tapFlags }; notifyPlacementPreview(); } else { clearPendingPlacement(); moveAndPress(lastX, lastY, 0, 1); emitMouse('mouseup', lastX, lastY, 0, 0); } e.preventDefault(); }
                longPressed = false;
            }
            function cancel(e) { var touches = getTouches(e); cancelPending(); listScrolling = false; scrollAccumY = 0; twoFingerPanning = false; lastMidX = 0; lastMidY = 0; if (!touches || touches.length === 0) { pinchActive = false; lastDist = 0; } activeTouch = false; e.preventDefault(); }
            canvas.addEventListener('touchstart', start, { passive: false }); canvas.addEventListener('touchmove', move, { passive: false }); canvas.addEventListener('touchend', end, { passive: false }); canvas.addEventListener('touchcancel', cancel, { passive: false });
            function clearPlacementOnViewportChange() { clearPendingPlacement(); }
            window.addEventListener('resize', clearPlacementOnViewportChange); window.addEventListener('orientationchange', clearPlacementOnViewportChange);
            var uninstall = function() { cancelPending(); clearPendingPlacement(); window.removeEventListener('resize', clearPlacementOnViewportChange); window.removeEventListener('orientationchange', clearPlacementOnViewportChange); canvas.removeEventListener('touchstart', start); canvas.removeEventListener('touchmove', move); canvas.removeEventListener('touchend', end); canvas.removeEventListener('touchcancel', cancel); if (installedCanvases instanceof Array) installedCanvases = installedCanvases.filter(function(entry) { return entry.canvas !== canvas; }); else installedCanvases.delete(canvas); };
            canvasSet(canvas, uninstall); return uninstall;
        }
        window.openttdMobile = {
            isTouchDevice: isTouchDevice,
            onTextInputFocus: function(active) { textInputActive = Boolean(active); textFocusListeners.slice().forEach(function(fn) { try { fn(textInputActive); } catch (_e) {} }); },
            onTextFocusChange: function(fn) { if (typeof fn !== 'function') return function() {}; textFocusListeners.push(fn); return function() { var i = textFocusListeners.indexOf(fn); if (i >= 0) textFocusListeners.splice(i, 1); }; },
            sendTextInput: function(text) { var value = String(text); if (typeof TextEncoder === 'function') new TextEncoder().encode(value); return callBridge('em_openttd_send_text_input', 'number', ['string'], [value]); },
            sendKey: function(action) { return callBridge('em_openttd_send_key', 'number', ['number'], [action]); },
            setGuiScale: function(scale) { return callBridge('em_openttd_set_gui_scale', 'number', ['number'], [scale]); },
            getTouchMode: function() { return touchMode; },
            setTouchMode: function(mode) { if (mode === 'pan' || mode === 'build') touchMode = mode; return touchMode; },
            getTouchContext: getTouchContext,
            cancelPlaceTool: cancelPlaceTool,
            onPlacementPreviewChange: function(fn) { if (typeof fn !== 'function') return function() {}; placementPreviewListeners.push(fn); return function() { var i = placementPreviewListeners.indexOf(fn); if (i >= 0) placementPreviewListeners.splice(i, 1); }; },
            confirmPendingPlacement: confirmPendingPlacement,
            cancelPendingPlacement: cancelPendingPlacement,
            getPendingPlacement: function() { return pendingPlacement ? { x: pendingPlacement.x, y: pendingPlacement.y } : null; },
            installCanvasTouchBridge: installCanvasTouchBridge,
            isTextInputActive: function() { return textInputActive; }
        };
    })();
})();

(function() {
    'use strict';

    var STORAGE_KEY = 'openttd.world_bookmarks.v1';
    var MAX_WORLDS = 50;
    var MAX_BOOKMARKS_PER_WORLD = 32;

    function fallbackView() {
        return { in_game: false, world_key: '', stations: [] };
    }

    function getModule() {
        return typeof Module !== 'undefined' && Module ? Module : null;
    }

    function callBridge(name, returnType, argTypes, args) {
        var moduleRef = getModule();
        if (!moduleRef) return null;
        if (typeof moduleRef.cwrap === 'function') {
            try {
                return moduleRef.cwrap(name, returnType, argTypes)(...(args || []));
            } catch (_err) {
                return null;
            }
        }
        var direct = moduleRef['_' + name];
        if (typeof direct !== 'function') return null;
        try {
            var value = direct.apply(moduleRef, args || []);
            if (returnType === 'string' && typeof value === 'number' && typeof moduleRef.UTF8ToString === 'function') {
                return moduleRef.UTF8ToString(value);
            }
            return value;
        } catch (_err) {
            return null;
        }
    }

    function normalizeWorldKey(worldKey) {
        if (typeof worldKey !== 'string') return '';
        var key = worldKey.trim();
        if (!key || key.length > 128 || /[\u0000-\u001f\u007f]/.test(key)) return '';
        return key;
    }

    function validCoordinate(value) {
        return Number.isSafeInteger(value) && value >= 0;
    }

    function sanitizeEntry(entry) {
        if (!entry || typeof entry !== 'object') return null;
        if (!validCoordinate(entry.tile) || !validCoordinate(entry.x) || !validCoordinate(entry.y)) return null;
        var label = typeof entry.label === 'string' ? entry.label.trim().slice(0, 64) : '';
        if (!label) label = 'Tile (' + entry.x + ', ' + entry.y + ')';
        var id = typeof entry.id === 'string' ? entry.id.trim().slice(0, 128) : '';
        if (!id) return null;
        var createdAt = Number.isSafeInteger(entry.createdAt) && entry.createdAt >= 0 ? entry.createdAt : 0;
        return { id: id, label: label, tile: entry.tile, x: entry.x, y: entry.y, createdAt: createdAt };
    }

    function readStore() {
        try {
            var raw = window.localStorage.getItem(STORAGE_KEY);
            if (!raw) return {};
            var parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch (_err) {
            return {};
        }
    }

    function writeStore(store) {
        try {
            window.localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
        } catch (_err) {
            /* Private browsing or storage policy can make localStorage unavailable. */
        }
    }

    function listBookmarks(worldKey) {
        var key = normalizeWorldKey(worldKey);
        if (!key) return [];
        var store = readStore();
        var raw = store[key];
        if (!Array.isArray(raw)) return [];
        return raw.map(sanitizeEntry).filter(Boolean);
    }

    function addBookmark(worldKey, entry) {
        var key = normalizeWorldKey(worldKey);
        if (!key || !entry || typeof entry !== 'object') return [];
        var clean = sanitizeEntry({
            id: 'bookmark-' + Date.now() + '-' + Math.random().toString(16).slice(2, 10),
            label: entry.label,
            tile: entry.tile,
            x: entry.x,
            y: entry.y,
            createdAt: Date.now(),
        });
        if (!clean) return listBookmarks(key);

        var store = readStore();
        var bookmarks = Array.isArray(store[key]) ? store[key].map(sanitizeEntry).filter(Boolean) : [];
        var duplicate = bookmarks.find(function(item) { return item.tile === clean.tile; });
        if (duplicate) {
            duplicate.label = clean.label;
        } else {
            bookmarks.push(clean);
            if (bookmarks.length > MAX_BOOKMARKS_PER_WORLD) bookmarks.shift();
        }
        store[key] = bookmarks;

        var keys = Object.keys(store).filter(function(world) {
            return normalizeWorldKey(world) && Array.isArray(store[world]);
        });
        while (keys.length > MAX_WORLDS) {
            var oldestKey = keys[0];
            var oldestAt = Infinity;
            keys.forEach(function(world) {
                var entries = store[world].map(sanitizeEntry).filter(Boolean);
                var firstAt = entries.length ? Math.min.apply(Math, entries.map(function(item) { return item.createdAt; })) : 0;
                if (firstAt < oldestAt) {
                    oldestAt = firstAt;
                    oldestKey = world;
                }
            });
            delete store[oldestKey];
            keys = keys.filter(function(world) { return world !== oldestKey; });
        }

        writeStore(store);
        return listBookmarks(key);
    }

    function removeBookmark(worldKey, id) {
        var key = normalizeWorldKey(worldKey);
        if (!key || typeof id !== 'string') return [];
        var store = readStore();
        var bookmarks = Array.isArray(store[key]) ? store[key].map(sanitizeEntry).filter(Boolean) : [];
        store[key] = bookmarks.filter(function(item) { return item.id !== id; });
        writeStore(store);
        return listBookmarks(key);
    }

    window.openttdBookmarks = {
        getWorldView: function() {
            try {
                var raw = callBridge('em_openttd_get_world_view_json', 'string', [], []);
                if (typeof raw !== 'string') return fallbackView();
                var parsed = JSON.parse(raw);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallbackView();
                if (parsed.in_game !== true || typeof parsed.world_key !== 'string' || !Array.isArray(parsed.stations)) return fallbackView();
                return parsed;
            } catch (_err) {
                return fallbackView();
            }
        },
        scrollToTile: function(tile) {
            if (!validCoordinate(tile)) return false;
            return callBridge('em_openttd_scroll_to_tile', 'number', ['number'], [tile]) === 1;
        },
        listBookmarks: listBookmarks,
        addBookmark: addBookmark,
        removeBookmark: removeBookmark,
    };
})();

(function() {
    'use strict';

    function callBridge(name, returnType, argTypes, args) {
        if (typeof Module === 'undefined' || !Module) return null;
        if (typeof Module.cwrap !== 'function') return null;
        try {
            return Module.cwrap(name, returnType, argTypes)(...(args || []));
        } catch (_err) {
            return null;
        }
    }

    function emptyStatus() {
        return { in_game: false, has_company: false, company_id: 255, money: 0, cash_reserve: 0, spendable: 0, max_reserve: 1000000000 };
    }

    window.openttdCompanyReserve = {
        getStatus: function() {
            var raw = callBridge('em_openttd_get_company_reserve_json', 'string', [], []);
            try {
                var status = typeof raw === 'string' ? JSON.parse(raw) : null;
                return status && typeof status === 'object' && !Array.isArray(status) ? status : emptyStatus();
            } catch (_err) {
                return emptyStatus();
            }
        },
        setReserve: function(amount) {
            if (typeof amount !== 'number' || !Number.isFinite(amount) || !Number.isInteger(amount) || amount < 0 || amount > 1000000000) return false;
            return callBridge('em_openttd_set_company_reserve', 'number', ['string'], [String(amount)]) === 1;
        },
    };
})();
