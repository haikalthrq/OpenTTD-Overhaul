Module.arguments.push('-mnull', '-snull', '-vsdl');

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
    var NUMERIC_DOT_REGEX = /^\d+(?:\.\d+)*$/;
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
        if (NUMERIC_DOT_REGEX.test(host)) {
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
    };
})();

Module['websocket'] = { url: function(host, port, proto) {
    /* openttd.org hosts a WebSocket proxy for the content service. */
    if (host == "content.openttd.org" && port == 3978 && proto == "tcp") {
        return "wss://bananas-server.openttd.org/";
    }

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
    FS.mount(IDBFS, {}, personal_dir);

    window.openttd_fs_load_failed = false;
    var syncfsInitialInFlight = true;
    var syncfsWriteInFlight = false;
    var syncfsPendingCallbacks = [];
    var syncfsLoadError = null;

    function reportSyncFsError(err, phase) {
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

    function startWriteFlush(callbacks) {
        syncfsWriteInFlight = true;
        var finished = false;
        function onWriteDone(err) {
            if (finished) return;
            finished = true;
            if (err) {
                reportSyncFsError(err, 'save');
            } else if (!window.openttd_syncfs_shown_warning) {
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

            invokeCallbacks(callbacks, err);

            if (syncfsPendingCallbacks.length > 0) {
                var nextBatch = syncfsPendingCallbacks;
                syncfsPendingCallbacks = [];
                startWriteFlush(nextBatch);
            } else {
                syncfsWriteInFlight = false;
            }
        }

        try {
            FS.syncfs(false, onWriteDone);
        } catch (syncErr) {
            onWriteDone(syncErr);
        }
    }

    Module.addRunDependency('syncfs');
    var initialDone = false;
    function onInitialSyncDone(err) {
        if (initialDone) return;
        initialDone = true;
        syncfsInitialInFlight = false;
        if (err) {
            window.openttd_fs_load_failed = true;
            syncfsLoadError = err;
            reportSyncFsError(err, 'load');
        }
        Module.removeRunDependency('syncfs');

        if (syncfsPendingCallbacks.length > 0) {
            var queued = syncfsPendingCallbacks;
            syncfsPendingCallbacks = [];
            if (window.openttd_fs_load_failed) {
                invokeCallbacks(queued, syncfsLoadError);
            } else {
                startWriteFlush(queued);
            }
        }
    }
    try {
        FS.syncfs(true, onInitialSyncDone);
    } catch (initErr) {
        onInitialSyncDone(initErr);
    }

    window.openttd_syncfs_shown_warning = false;
    window.openttd_syncfs = function(callback) {
        if (window.openttd_fs_load_failed) {
            if (typeof console !== 'undefined' && console && typeof console.error === 'function') {
                console.error('[openttd-fs] Skipping FS.syncfs write because initial IDBFS load failed.');
            }
            if (typeof callback === 'function') {
                callback(syncfsLoadError);
            }
            return;
        }
        if (syncfsInitialInFlight || syncfsWriteInFlight) {
            syncfsPendingCallbacks.push(callback);
            return;
        }
        /* Copy the virtual FS to the persistent storage. */
        startWriteFlush([callback]);
    };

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
});
