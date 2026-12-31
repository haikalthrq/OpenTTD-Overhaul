/* OpenTTD Overhaul Service Worker (Phase C3 — Hardened Round 4)
 * Implements strict 3-class data separation with scope-namespaced atomic caches:
 *   1. Engine cache:  openttd-engine-<scopeId>-<buildId>-gen-<nonce>
 *                     (isolated candidate; promoted ONLY after completion marker write)
 *   2. Baseset cache: openttd-baseset-<scopeId>-<basesetId>-<sha256[0..16]> (immutable by digest)
 *                     (independently integrity-verified and reused across engine upgrades)
 *   3. Never cached:  non-GET, cross-origin, Authorization headers, non-200/opaque/
 *                     redirected responses, dynamic/private API/WS/room/auth/cloud/save paths.
 * Never touches IndexedDB saves.
 */
const BUILD_MANIFEST_VERSION = '__DEV__';
const BUILD_MANIFEST_SHA256 = '__DEV__';

var ENGINE_CACHE_BASE_PREFIX = 'openttd-engine-';
var BASESET_CACHE_BASE_PREFIX = 'openttd-baseset-';
var WARM_CACHE_BASE_PREFIX = 'openttd-warm-';
var MANIFEST_REL_PATH = 'build-manifest.json';
var COMPLETION_MARKER_REL_PATH = '__openttd_engine_complete__';
var SW_REL_PATH = 'sw.js';

var REQUIRED_CORE_ASSETS = [
    'openttd.html',
    'openttd.js',
    'openttd.wasm',
    'openttd.data',
    'web_shell.js',
    'manifest.webmanifest',
    'icons/openttd-128.png',
    'icons/openttd-256.png',
    'icons/openttd-512.png',
    'THIRD_PARTY_NOTICES.txt',
];

var ALLOWED_CORE_ASSET_SET = (function() {
    var map = Object.create(null);
    for (var i = 0; i < REQUIRED_CORE_ASSETS.length; i++) {
        map[REQUIRED_CORE_ASSETS[i]] = true;
    }
    return map;
})();

var DENY_PATH_PREFIXES = [
    '/api/',
    '/ws',
    '/rooms',
    '/auth',
    '/sessions',
    '/cloud',
    '/saves',
    '/lobby',
];

var BUILD_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
var SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
var BASESET_PATH_REGEX = /^baseset\/[A-Za-z0-9][A-Za-z0-9._-]*\.tar$/;
var WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d];
var PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
var MAX_OBG_BYTES = 1024 * 1024;
var MAX_TAR_HEADERS = 4096;
var GRAPHICS_FILE_KEYS = ['base', 'logos', 'arctic', 'tropical', 'toyland', 'extra'];
var CACHE_LOCK_BASE_NAME = 'openttd-sw-cache-';
var ENCODED_SEPARATOR_REGEX = /%(?:2f|5c|00)/i;

/* Exact media types accepted per asset class (parameters such as charset are ignored). */
var MIME_BY_EXTENSION = {
    html: ['text/html'],
    js: ['text/javascript', 'application/javascript', 'application/x-javascript'],
    wasm: ['application/wasm'],
    json: ['application/json'],
    webmanifest: ['application/manifest+json', 'application/json'],
    png: ['image/png'],
    txt: ['text/plain'],
    data: ['application/octet-stream', 'application/x-tar'],
    tar: ['application/octet-stream', 'application/x-tar'],
};

var lastResolvedBuildId = null;
var lastPromotedEngineCacheName = null;
var candidateNonceCounter = 0;
var lastCompletedAtMs = 0;
var cacheMutationQueue = Promise.resolve();
var inFlightAssetLoads = Object.create(null);
var cacheClearInFlight = false;
var clearGeneration = 0;
var inFlightPromotion = null;
var SHELL_PRECACHE_PATHS = ['openttd.html', 'web_shell.js', 'manifest.webmanifest', 'icons/openttd-128.png', 'icons/openttd-256.png', 'icons/openttd-512.png', 'THIRD_PARTY_NOTICES.txt'];

function isReservedBuildId(value) {
    return typeof value === 'string' && value.trim().toLowerCase() === '__dev__';
}

function sanitizeCacheSegment(value) {
    if (typeof value !== 'string') return 'dev';
    var cleaned = value.trim().replace(/[^A-Za-z0-9._-]/g, '-');
    return cleaned || 'dev';
}

function getScopeInfo() {
    var rawScope = (self.registration && typeof self.registration.scope === 'string' && self.registration.scope)
        ? self.registration.scope
        : self.location.href;
    var url = new URL(rawScope);
    var scopePath = url.pathname;
    if (scopePath.charAt(scopePath.length - 1) !== '/') {
        var lastSlash = scopePath.lastIndexOf('/');
        scopePath = lastSlash >= 0 ? scopePath.slice(0, lastSlash + 1) : '/';
        url.pathname = scopePath;
    }
    url.search = '';
    url.hash = '';
    return {
        origin: url.origin,
        baseUrl: url.href,
        scopePath: scopePath,
    };
}

function getScopeId() {
    var hasRegScope = Boolean(
        self.registration &&
        typeof self.registration.scope === 'string' &&
        self.registration.scope.trim()
    );
    if (!hasRegScope) return 'root';
    var input = getScopeInfo().baseUrl;
    var h1 = 0x811c9dc5;
    var h2 = 0x9e3779b9;
    for (var i = 0; i < input.length; i++) {
        var c = input.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    }
    h1 = (h1 ^ (h1 >>> 16)) >>> 0;
    h2 = (h2 ^ (h2 >>> 13)) >>> 0;
    var hex1 = ('00000000' + h1.toString(16)).slice(-8);
    var hex2 = ('0000' + (h2 & 0xffff).toString(16)).slice(-4);
    return hex1 + hex2;
}

function getEngineCachePrefix(scopeId) {
    return ENGINE_CACHE_BASE_PREFIX + (scopeId || getScopeId()) + '-';
}

function getBasesetCachePrefix(scopeId) {
    return BASESET_CACHE_BASE_PREFIX + (scopeId || getScopeId()) + '-';
}

function getWarmCacheName(scopeId) {
    return WARM_CACHE_BASE_PREFIX + (scopeId || getScopeId());
}

function getBasesetCacheName(scopeId, basesetId, sha256) {
    return getBasesetCachePrefix(scopeId) + sanitizeCacheSegment(basesetId || 'default') + '-' + sha256.slice(0, 16);
}

function makeCandidateEngineCacheName(scopeId, buildId) {
    candidateNonceCounter += 1;
    var randPart = '';
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.getRandomValues === 'function') {
        var buf = new Uint8Array(4);
        crypto.getRandomValues(buf);
        for (var i = 0; i < buf.length; i++) {
            var h = buf[i].toString(16);
            randPart += h.length === 1 ? '0' + h : h;
        }
    } else {
        randPart = Math.random().toString(36).slice(2, 10);
    }
    var nonce = Date.now().toString(36) + '-' + candidateNonceCounter + '-' + randPart;
    return getEngineCachePrefix(scopeId) + sanitizeCacheSegment(buildId) + '-gen-' + nonce;
}

function nextCompletedAtIso() {
    var nowMs = Date.now();
    if (nowMs <= lastCompletedAtMs) {
        nowMs = lastCompletedAtMs + 1;
    }
    lastCompletedAtMs = nowMs;
    return new Date(nowMs).toISOString();
}

function getStampedBuildId() {
    if (typeof BUILD_MANIFEST_VERSION !== 'string') return null;
    var trimmed = BUILD_MANIFEST_VERSION.trim();
    if (trimmed === '__DEV__') return null;
    if (isReservedBuildId(trimmed) || !BUILD_ID_REGEX.test(trimmed)) {
        throw new Error('Invalid stamped BUILD_MANIFEST_VERSION: ' + trimmed);
    }
    return trimmed;
}

/* Pinned manifest digest for stamped builds; null only for unstamped (__DEV__) workers. */
function getStampedManifestDigest() {
    if (getStampedBuildId() === null) return null;
    if (typeof BUILD_MANIFEST_SHA256 !== 'string' || !SHA256_HEX_REGEX.test(BUILD_MANIFEST_SHA256)) {
        throw new Error('Stamped service worker lacks a valid BUILD_MANIFEST_SHA256 (fail-closed).');
    }
    return BUILD_MANIFEST_SHA256;
}

function pathMatchesDenyPrefix(pathname) {
    for (var i = 0; i < DENY_PATH_PREFIXES.length; i++) {
        var prefix = DENY_PATH_PREFIXES[i];
        if (prefix.charAt(prefix.length - 1) === '/') {
            var bare = prefix.slice(0, -1);
            if (pathname === bare || pathname.indexOf(prefix) === 0) {
                return true;
            }
        } else if (pathname === prefix || pathname.indexOf(prefix + '/') === 0) {
            return true;
        }
    }
    return false;
}

function isDenylistedPathname(pathname, scopePath) {
    if (pathMatchesDenyPrefix(pathname)) return true;
    if (scopePath && scopePath !== '/' && pathname.indexOf(scopePath) === 0) {
        var rel = '/' + pathname.slice(scopePath.length);
        if (pathMatchesDenyPrefix(rel)) return true;
    }
    return false;
}

function isAllowedCorePath(relPath) {
    return Object.prototype.hasOwnProperty.call(ALLOWED_CORE_ASSET_SET, relPath);
}

function isAllowedBasesetPath(relPath) {
    if (!BASESET_PATH_REGEX.test(relPath)) return false;
    var filename = relPath.slice('baseset/'.length);
    if (filename.indexOf('..') !== -1) return false;
    return true;
}

/* Single shared static-asset allowlist + denylist validator across ALL ingress paths
 * (install, WARM_CACHE, fetch, and internal manifest/marker resolution).
 * kind: 'core' | 'baseset' | 'manifest' | 'marker' | 'any'
 */
function validateStaticAssetPath(rawPath, kind) {
    if (typeof rawPath !== 'string' || rawPath.length === 0) return null;
    if (/[\u0000-\u001f\u007f\s\\?#]/.test(rawPath)) return null;
    if (rawPath.charAt(0) === '/' || rawPath.charAt(rawPath.length - 1) === '/') return null;
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(rawPath)) return null;

    var parts = rawPath.split('/');
    for (var i = 0; i < parts.length; i++) {
        var seg = parts[i];
        if (!seg || seg === '.' || seg === '..') return null;
        if (/%2e|%2f|%5c/i.test(seg)) return null;
    }

    var normalized = parts.join('/');
    if (normalized === SW_REL_PATH) return null;
    if (pathMatchesDenyPrefix('/' + normalized)) return null;

    var mode = kind || 'any';
    var allowed = false;
    if (mode === 'core') {
        allowed = isAllowedCorePath(normalized);
    } else if (mode === 'baseset') {
        allowed = isAllowedBasesetPath(normalized);
    } else if (mode === 'manifest') {
        allowed = normalized === MANIFEST_REL_PATH;
    } else if (mode === 'marker') {
        allowed = normalized === COMPLETION_MARKER_REL_PATH;
    } else if (mode === 'any') {
        allowed = isAllowedCorePath(normalized)
            || isAllowedBasesetPath(normalized)
            || normalized === MANIFEST_REL_PATH
            || /^music\/openmsx-0\.4\.2\/[A-Za-z0-9_.-]+\.mp3$/.test(normalized);
    }
    if (!allowed) return null;

    var scope = getScopeInfo();
    var resolved;
    try {
        resolved = new URL(normalized, scope.baseUrl);
    } catch (_err) {
        return null;
    }
    if (resolved.origin !== scope.origin) return null;
    if (resolved.pathname.indexOf(scope.scopePath) !== 0) return null;
    if (isDenylistedPathname(resolved.pathname, scope.scopePath)) return null;
    return resolved.href;
}

function isCacheableResponse(res) {
    if (!res) return false;
    if (res.status !== 200) return false;
    if (res.type === 'opaque' || res.type === 'error') return false;
    if (res.ok === false) return false;
    if (res.redirected === true) return false;
    return true;
}

function getContentType(res) {
    if (!res || !res.headers || typeof res.headers.get !== 'function') return '';
    var raw = res.headers.get('content-type');
    return raw ? String(raw).toLowerCase() : '';
}

function getMediaType(res) {
    return getContentType(res).split(';')[0].trim();
}

function startsWithBytes(bytes, magic) {
    if (!bytes || bytes.byteLength < magic.length) return false;
    for (var i = 0; i < magic.length; i++) {
        if (bytes[i] !== magic[i]) return false;
    }
    return true;
}

function validateMimeType(assetPath, res) {
    var ext = assetPath.slice(assetPath.lastIndexOf('.') + 1);
    var allowed = Object.prototype.hasOwnProperty.call(MIME_BY_EXTENSION, ext) ? MIME_BY_EXTENSION[ext] : null;
    var mediaType = getMediaType(res);
    if (allowed && allowed.indexOf(mediaType) !== -1) return;
    if (ext !== 'html' && (mediaType === 'text/html' || mediaType === 'application/xhtml+xml')) {
        throw new Error('Rejected HTML Content-Type for non-HTML asset: ' + assetPath);
    }
    throw new Error('Rejected Content-Type "' + mediaType + '" for asset: ' + assetPath);
}

function decodeUtf8Strict(assetPath, bytes) {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (_err) {
        throw new Error('Rejected invalid UTF-8 in ' + assetPath);
    }
}

function parseJsonAsset(assetPath, bytes) {
    var text = decodeUtf8Strict(assetPath, bytes);
    try {
        return JSON.parse(text);
    } catch (_err) {
        throw new Error('Rejected invalid JSON in ' + assetPath);
    }
}

function textPrefix(bytes) {
    return new TextDecoder('utf-8').decode(bytes.subarray(0, 1024)).trim().toLowerCase();
}

/* Looks past a BOM, whitespace and any number of leading HTML comments. */
function looksLikeHtmlBody(bytes) {
    var limit = 4096;
    for (;;) {
        var rest = new TextDecoder('utf-8').decode(bytes.subarray(0, limit)).replace(/^[\s\uFEFF]+/, '');
        while (rest.indexOf('<!--') === 0) {
            var end = rest.indexOf('-->', 2);
            if (end < 0) break;
            rest = rest.slice(end + 3).replace(/^[\s\uFEFF]+/, '');
        }
        var undecided = rest.length < 16 || rest.indexOf('<!--') === 0;
        if (!undecided || limit >= bytes.byteLength) {
            return /^<(?:!doctype|html|head|body|title|meta)(?![a-z0-9-])/i.test(rest);
        }
        limit *= 8;
    }
}

function readAsciiZ(bytes, start, length) {
    var out = '';
    for (var i = start; i < start + length && bytes[i] !== 0; i++) {
        out += String.fromCharCode(bytes[i]);
    }
    return out;
}

function parseOctalField(bytes, start, length) {
    var match = /^ *([0-7]*)(?: |$)/.exec(readAsciiZ(bytes, start, length));
    if (!match) return null;
    return match[1] ? parseInt(match[1], 8) : 0;
}

function hasValidTarChecksum(header) {
    var sum = 0;
    for (var i = 0; i < 512; i++) {
        sum += (i >= 148 && i < 156) ? 32 : header[i];
    }
    return parseOctalField(header, 148, 8) === sum;
}

/* Native tar lookup lowercases names (SimplifyFileName, ASCII only). */
function lowerAscii(value) {
    return value.replace(/[A-Z]+/g, function(run) { return run.toLowerCase(); });
}

/* Six distinct .grf names of a complete graphics descriptor, or null. */
function parseObgGrfNames(bytes) {
    if (bytes.indexOf(0) !== -1) return null;
    var groups = Object.create(null);
    var group = null;
    var lines = new TextDecoder('utf-8').decode(bytes).split(/\r?\n/);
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
    var names = [];
    for (var k = 0; k < GRAPHICS_FILE_KEYS.length; k++) {
        var fileName = files[GRAPHICS_FILE_KEYS[k]];
        if (!fileName || !/\.grf$/i.test(fileName) || /[\\/]/.test(fileName)) return null;
        if (!/^[0-9a-fA-F]{32}$/.test(md5s[fileName] || '')) return null;
        var identity = lowerAscii(fileName);
        if (names.indexOf(identity) !== -1) return null;
        names.push(identity);
    }
    return names;
}

/* POSIX ustar archive holding a complete .obg and all six referenced .grf files. */
function isValidBasesetTar(bytes) {
    if (bytes.byteLength < 1024) return false;
    var offset = 0;
    var entrySizes = Object.create(null);
    var descriptors = [];
    for (var h = 0; offset + 512 <= bytes.byteLength; h++) {
        var header = bytes.subarray(offset, offset + 512);
        if (header.every(function(b) { return b === 0; })) break;
        if (h >= MAX_TAR_HEADERS) return false;
        var magic = readAsciiZ(header, 257, 6);
        if (magic !== 'ustar' && magic !== 'ustar ') return false;
        if (!hasValidTarChecksum(header)) return false;
        var size = parseOctalField(header, 124, 12);
        if (size === null || offset + 512 + size > bytes.byteLength) return false;
        var name = readAsciiZ(header, 0, 100);
        var prefix = magic === 'ustar' ? readAsciiZ(header, 345, 155) : '';
        var fullName = lowerAscii((prefix ? (prefix + '/' + name) : name).replace(/^(\.\/)+/, ''));
        if (header[156] === 0 || header[156] === 48) {
            if (fullName in entrySizes) return false;
            entrySizes[fullName] = size;
            if (/\.obg$/i.test(fullName) && size > 0 && size <= MAX_OBG_BYTES) {
                descriptors.push({ name: fullName, offset: offset + 512, size: size });
            }
        }
        offset += 512 + Math.ceil(size / 512) * 512;
    }
    // Nothing may hide after the end-of-archive block.
    for (var t = offset; t < bytes.byteLength; t++) {
        if (bytes[t] !== 0) return false;
    }
    return descriptors.some(function(obg) {
        var dir = obg.name.slice(0, obg.name.lastIndexOf('/') + 1);
        var grfNames = parseObgGrfNames(bytes.subarray(obg.offset, obg.offset + obg.size));
        return Boolean(grfNames) && grfNames.every(function(grfName) {
            return entrySizes[dir + grfName] > 0;
        });
    });
}

function validateMimeAndMagic(assetPath, res, bytes) {
    validateMimeType(assetPath, res);
    if (/\.wasm$/.test(assetPath) && !startsWithBytes(bytes, WASM_MAGIC)) {
        throw new Error('Rejected invalid WebAssembly magic bytes for ' + assetPath);
    }
    if (/\.png$/.test(assetPath) && !startsWithBytes(bytes, PNG_MAGIC)) {
        throw new Error('Rejected invalid PNG magic bytes for ' + assetPath);
    }
    if (/\.html$/.test(assetPath)) {
        var prefix = textPrefix(bytes);
        if (prefix.indexOf('<!doctype html') === -1 && prefix.indexOf('<html') === -1) {
            throw new Error('Rejected invalid HTML document for ' + assetPath);
        }
    }
    if (/\.(js|txt)$/.test(assetPath) && looksLikeHtmlBody(bytes)) {
        throw new Error('Rejected HTML body for ' + assetPath);
    }
    if (/\.webmanifest$/.test(assetPath)) {
        var web = parseJsonAsset(assetPath, bytes);
        var isText = function(v) { return typeof v === 'string' && v.trim() !== ''; };
        if (!web || typeof web !== 'object' || Array.isArray(web) || !isText(web.start_url) ||
            !(isText(web.name) || isText(web.short_name))) {
            throw new Error('Rejected invalid web app manifest: ' + assetPath);
        }
    }
    if (/\.json$/.test(assetPath)) {
        parseAndValidateManifest(parseJsonAsset(assetPath, bytes), getScopeId(), false);
    }
    if (/\.tar$/.test(assetPath) && (looksLikeHtmlBody(bytes) || !isValidBasesetTar(bytes))) {
        throw new Error('Rejected invalid baseset tar structure for ' + assetPath);
    }
}

function isValidUstarTar(bytes) {
    if (!bytes || bytes.byteLength < 1024 || bytes.byteLength % 512 !== 0) return false;
    var offset = 0;
    var sawEntry = false;
    var sawEnd = false;
    while (offset + 512 <= bytes.byteLength) {
        var header = bytes.subarray(offset, offset + 512);
        if (header.every(function(b) { return b === 0; })) {
            sawEnd = true;
            break;
        }
        var magic = readAsciiZ(header, 257, 6);
        if (magic !== 'ustar' && magic !== 'ustar ') return false;
        if (!hasValidTarChecksum(header)) return false;
        var size = parseOctalField(header, 124, 12);
        if (size === null || offset + 512 + size > bytes.byteLength) return false;
        sawEntry = true;
        offset += 512 + Math.ceil(size / 512) * 512;
    }
    if (!sawEntry || !sawEnd) return false;
    for (var i = offset; i < bytes.byteLength; i++) if (bytes[i] !== 0) return false;
    return true;
}

function hasMimeType(assetPath, res) {
    try {
        validateMimeType(assetPath, res);
        return true;
    } catch (_err) {
        return false;
    }
}

function makeCryptoError(message) {
    var err = new Error(message);
    err.code = 'CRYPTO_UNAVAILABLE';
    return err;
}

function computeSha256HexStrict(buffer) {
    var subtle = (typeof crypto !== 'undefined' && crypto && crypto.subtle && typeof crypto.subtle.digest === 'function')
        ? crypto.subtle
        : null;
    if (!subtle) {
        return Promise.reject(makeCryptoError('Web Crypto SHA-256 is unavailable (fail-closed).'));
    }
    var digestPromise;
    try {
        digestPromise = Promise.resolve(subtle.digest('SHA-256', buffer));
    } catch (err) {
        return Promise.reject(makeCryptoError('Web Crypto SHA-256 failed: ' + (err && err.message ? err.message : String(err))));
    }
    return digestPromise.then(function(digest) {
        var view = new Uint8Array(digest);
        if (view.byteLength !== 32) {
            throw makeCryptoError('Unexpected SHA-256 digest length: ' + view.byteLength);
        }
        var hex = '';
        for (var i = 0; i < view.length; i++) {
            var h = view[i].toString(16);
            hex += h.length === 1 ? '0' + h : h;
        }
        return hex;
    }, function(err) {
        throw makeCryptoError('Web Crypto SHA-256 digest rejected: ' + (err && err.message ? err.message : String(err)));
    });
}

function verifyResponseIntegrity(spec, res) {
    if (!isCacheableResponse(res)) {
        return Promise.reject(new Error('Uncacheable response for ' + spec.path));
    }
    if (typeof res.clone !== 'function') {
        return Promise.reject(new Error('Response cannot be cloned for verification: ' + spec.path));
    }
    return res.clone().arrayBuffer().then(function(buf) {
        var bytes = new Uint8Array(buf);
        if (bytes.byteLength === 0) {
            throw new Error('Asset is empty: ' + spec.path);
        }
        if (spec.optionalAsset === 'opensfx') {
            validateMimeType(spec.path, res);
            if (looksLikeHtmlBody(bytes) || !isValidUstarTar(bytes)) {
                throw new Error('Rejected invalid optional OpenSFX tar structure for ' + spec.path);
            }
        } else {
            validateMimeAndMagic(spec.path, res, bytes);
        }
        if (bytes.byteLength !== spec.sizeBytes) {
            throw new Error(
                'Size mismatch for ' + spec.path +
                ' (expected ' + spec.sizeBytes + ', got ' + bytes.byteLength + ').'
            );
        }
        return computeSha256HexStrict(buf).then(function(actualHex) {
            if (actualHex !== spec.sha256) {
                throw new Error(
                    'SHA-256 mismatch for ' + spec.path +
                    ' (expected ' + spec.sha256 + ', got ' + actualHex + ').'
                );
            }
            return true;
        });
    });
}

function hasAuthorizationHeader(request) {
    if (!request || !request.headers) return false;
    if (typeof request.headers.has === 'function' && request.headers.has('authorization')) {
        return true;
    }
    if (typeof request.headers.get === 'function') {
        var val = request.headers.get('authorization');
        if (val !== null && val !== undefined && String(val) !== '') {
            return true;
        }
    }
    return false;
}

function isEligibleGetRequest(request) {
    if (!request || request.method !== 'GET') return null;
    if (hasAuthorizationHeader(request)) return null;

    var scope = getScopeInfo();
    var url;
    try {
        url = new URL(request.url);
    } catch (_err) {
        return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.origin !== scope.origin) return null;
    if (url.pathname.indexOf(scope.scopePath) !== 0) return null;

    return { url: url, scope: scope };
}

/* Canonical (percent-decoded) scope-relative path, or null when the request must be
 * refused: encoded separators/NUL, malformed escapes or traversal. */
function decodeScopeRelPath(rawRelPath) {
    if (ENCODED_SEPARATOR_REGEX.test(rawRelPath)) return null;
    var decoded;
    try {
        decoded = decodeURIComponent(rawRelPath);
    } catch (_err) {
        return null;
    }
    return decoded.split('/').indexOf('..') === -1 ? decoded : null;
}

function validateIntegrityFields(entry, label) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error('Invalid manifest entry for ' + label + '.');
    }
    if (typeof entry.size_bytes !== 'number' || !Number.isSafeInteger(entry.size_bytes) || entry.size_bytes <= 0) {
        throw new Error('Manifest entry missing positive integer size_bytes for ' + label + '.');
    }
    if (typeof entry.sha256 !== 'string') {
        throw new Error('Manifest entry missing sha256 for ' + label + '.');
    }
    var sha = entry.sha256.trim().toLowerCase();
    if (!SHA256_HEX_REGEX.test(sha)) {
        throw new Error('Manifest entry has invalid 64-hex sha256 for ' + label + '.');
    }
    return {
        sizeBytes: entry.size_bytes,
        sha256: sha,
    };
}

function parseAndValidateManifest(parsed, scopeId, requireStampedMatch) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('build-manifest.json must be a JSON object.');
    }

    if (parsed.schema !== 1) {
        throw new Error('Unsupported build-manifest.json schema (expected 1).');
    }

    var rawBuildId = typeof parsed.build_id === 'string' ? parsed.build_id.trim() : '';
    if (!rawBuildId || isReservedBuildId(rawBuildId) || !BUILD_ID_REGEX.test(rawBuildId)) {
        throw new Error('Manifest build_id is missing, reserved, or invalid.');
    }

    var stamped = getStampedBuildId();
    if (requireStampedMatch && stamped !== null && rawBuildId !== stamped) {
        throw new Error(
            'Manifest build_id mismatch (expected ' + stamped + ', got ' + rawBuildId + ').'
        );
    }

    if (!Array.isArray(parsed.core_assets) || parsed.core_assets.length === 0) {
        throw new Error('Manifest core_assets must be a non-empty array.');
    }

    var seen = Object.create(null);
    var coreSpecs = [];
    for (var i = 0; i < parsed.core_assets.length; i++) {
        var item = parsed.core_assets[i];
        if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.path !== 'string') {
            throw new Error('Manifest core_assets entries must be objects with path, size_bytes, and sha256.');
        }
        var rel = item.path;
        var resolvedUrl = validateStaticAssetPath(rel, 'core');
        if (!resolvedUrl) {
            throw new Error('Rejected disallowed core asset path in build-manifest.json: ' + rel);
        }
        if (seen[rel]) {
            throw new Error('Duplicate core asset path in build-manifest.json: ' + rel);
        }
        var integrity = validateIntegrityFields(item, rel);
        seen[rel] = true;
        coreSpecs.push({
            path: rel,
            url: resolvedUrl,
            sizeBytes: integrity.sizeBytes,
            sha256: integrity.sha256,
        });
    }

    var missingRequired = [];
    for (var r = 0; r < REQUIRED_CORE_ASSETS.length; r++) {
        var reqPath = REQUIRED_CORE_ASSETS[r];
        if (!seen[reqPath]) {
            missingRequired.push(reqPath);
        }
    }
    if (missingRequired.length > 0) {
        throw new Error('Manifest missing required core asset(s): ' + missingRequired.join(', '));
    }

    var baseset = null;
    if (parsed.baseset !== null && parsed.baseset !== undefined) {
        if (typeof parsed.baseset !== 'object' || Array.isArray(parsed.baseset)) {
            throw new Error('Manifest baseset must be an object or null.');
        }
        var rawB = parsed.baseset;
        var bUrl = validateStaticAssetPath(rawB.path, 'baseset');
        if (!bUrl) {
            throw new Error('Rejected disallowed baseset path in build-manifest.json.');
        }
        var bId = typeof rawB.id === 'string' ? rawB.id.trim() : '';
        if (!bId || !BUILD_ID_REGEX.test(bId) || isReservedBuildId(bId)) {
            throw new Error('Manifest baseset id is missing or invalid.');
        }
        var bIntegrity = validateIntegrityFields(rawB, rawB.path);
        baseset = {
            id: bId,
            path: rawB.path,
            url: bUrl,
            cacheName: getBasesetCacheName(scopeId, bId, bIntegrity.sha256),
            sizeBytes: bIntegrity.sizeBytes,
            sha256: bIntegrity.sha256,
        };
    }

    var optionalAssets = Object.create(null);
    if (parsed.optional_assets !== null && parsed.optional_assets !== undefined) {
        if (typeof parsed.optional_assets !== 'object' || Array.isArray(parsed.optional_assets)) {
            throw new Error('Manifest optional_assets must be an object.');
        }
        if (parsed.optional_assets.opensfx !== null && parsed.optional_assets.opensfx !== undefined) {
            var rawOpenSfx = parsed.optional_assets.opensfx;
            if (typeof rawOpenSfx !== 'object' || Array.isArray(rawOpenSfx)) {
                throw new Error('Manifest optional_assets.opensfx must be an object.');
            }
            var opensfxId = typeof rawOpenSfx.id === 'string' ? rawOpenSfx.id.trim() : '';
            if (opensfxId !== 'opensfx-1.0.3' || rawOpenSfx.path !== 'baseset/opensfx-1.0.3.tar') {
                throw new Error('Manifest optional OpenSFX entry has an unsupported id or path.');
            }
            var opensfxUrl = validateStaticAssetPath(rawOpenSfx.path, 'baseset');
            var opensfxBytes = rawOpenSfx.bytes;
            var opensfxSha = typeof rawOpenSfx.sha256 === 'string' ? rawOpenSfx.sha256.trim().toLowerCase() : '';
            if (!opensfxUrl || !Number.isSafeInteger(opensfxBytes) || opensfxBytes <= 0 || !SHA256_HEX_REGEX.test(opensfxSha)) {
                throw new Error('Manifest optional OpenSFX entry has invalid bytes or sha256.');
            }
            optionalAssets.opensfx = {
                id: opensfxId,
                path: rawOpenSfx.path,
                url: opensfxUrl,
                sizeBytes: opensfxBytes,
                sha256: opensfxSha,
                optionalAsset: 'opensfx',
            };
        }
        if (parsed.optional_assets.openmsx && typeof parsed.optional_assets.openmsx === 'object' && !Array.isArray(parsed.optional_assets.openmsx)) {
            optionalAssets.openmsx = parsed.optional_assets.openmsx;
        }
    }

    return {
        buildId: rawBuildId,
        coreSpecs: coreSpecs,
        coreAssets: coreSpecs.map(function(s) { return s.path; }),
        baseset: baseset,
        optionalAssets: optionalAssets,
    };
}

function fetchStrict(expectedUrl, fetchOptions) {
    var init = {
        cache: fetchOptions && fetchOptions.allowHttpCache === true ? 'default' : 'no-store',
        redirect: 'error',
        credentials: 'same-origin',
    };
    if (fetchOptions && fetchOptions.priority === 'low') init.priority = 'low';
    return fetch(expectedUrl, {
        ...init,
    }).then(function(res) {
        if (res && res.redirected === true) {
            throw new Error('Rejected redirected response for ' + expectedUrl);
        }
        if (!isCacheableResponse(res)) {
            var code = res ? (res.type === 'opaque' ? 'opaque' : res.status) : 'network';
            throw new Error('Failed to cache ' + expectedUrl + ' (HTTP ' + code + ')');
        }
        if (res.url !== expectedUrl) {
            throw new Error('Rejected unexpected response URL for ' + expectedUrl + ' (got ' + res.url + ')');
        }
        return res;
    });
}

function parseCompletionMarker(raw, scopeId, requiredBuildId) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.schema !== 1) return null;
    if (raw.scope_id !== scopeId) return null;
    if (typeof raw.build_id !== 'string') return null;
    var buildId = raw.build_id.trim();
    if (!buildId || isReservedBuildId(buildId) || !BUILD_ID_REGEX.test(buildId)) return null;
    if (requiredBuildId !== null && buildId !== requiredBuildId) return null;
    if (typeof raw.completed_at !== 'string') return null;
    var completedAtMs = Date.parse(raw.completed_at);
    if (!Number.isFinite(completedAtMs)) return null;
    var generationId = Number.isSafeInteger(raw.generation_id) && raw.generation_id > 0 ? raw.generation_id : 0;
    return {
        schema: 1,
        generationId: generationId,
        buildId: buildId,
        manifestSha256: typeof raw.manifest_sha256 === 'string' && SHA256_HEX_REGEX.test(raw.manifest_sha256)
            ? raw.manifest_sha256
            : null,
        scopeId: scopeId,
        completedAt: raw.completed_at,
        completedAtMs: completedAtMs,
    };
}

/* Non-creating read: caches.open() would resurrect a concurrently deleted cache. */
function matchExisting(cacheName, url) {
    return Promise.resolve().then(function() {
        return caches.match(url, { cacheName: cacheName });
    }).catch(function(err) {
        if (err && err.name === 'NotFoundError') return undefined;
        throw err;
    });
}

/* Resolves { kind: 'ok', marker } | { kind: 'missing' } | { kind: 'invalid' } | { kind: 'io_error', error }. */
function readVerifiedCompletionMarker(cacheName, scopeId, requiredBuildId) {
    var markerUrl = validateStaticAssetPath(COMPLETION_MARKER_REL_PATH, 'marker');
    return matchExisting(cacheName, markerUrl).then(function(res) {
        if (!res) return { kind: 'missing' };
        if (!isCacheableResponse(res) || getMediaType(res) !== 'application/json') {
            return { kind: 'invalid' };
        }
        return res.text().then(function(text) {
            var marker = null;
            try {
                marker = parseCompletionMarker(JSON.parse(text), scopeId, requiredBuildId);
            } catch (_err) {
                marker = null;
            }
            return marker ? { kind: 'ok', marker: marker } : { kind: 'invalid' };
        });
    }).catch(function(err) {
        return { kind: 'io_error', error: err };
    });
}

/* Verifies the raw build-manifest.json bytes (pinned digest when given, then schema) and
 * attaches a Response built from exactly those bytes. */
function verifyManifestResponse(res, scopeId, expectedSha256, requireStampedMatch) {
    return Promise.resolve().then(function() {
        if (!isCacheableResponse(res)) {
            throw new Error('Uncacheable response for ' + MANIFEST_REL_PATH);
        }
        validateMimeType(MANIFEST_REL_PATH, res);
        return res.clone().arrayBuffer();
    }).then(function(buf) {
        return computeSha256HexStrict(buf).then(function(actual) {
            if (expectedSha256 !== null && actual !== expectedSha256) {
                throw new Error('SHA-256 mismatch for ' + MANIFEST_REL_PATH +
                    ' (expected ' + expectedSha256 + ', got ' + actual + ').');
            }
            return actual;
        }).then(function(manifestSha256) {
            var parsed = parseJsonAsset(MANIFEST_REL_PATH, new Uint8Array(buf));
            var manifest = parseAndValidateManifest(parsed, scopeId, requireStampedMatch);
            manifest.sha256 = manifestSha256;
            manifest.response = new Response(buf, {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
            return manifest;
        });
    });
}

function readValidatedCachedManifest(cacheName, scopeId, requiredBuildId, onStorageError) {
    var manifestUrl = validateStaticAssetPath(MANIFEST_REL_PATH, 'manifest');
    return matchExisting(cacheName, manifestUrl).catch(function(err) {
        if (onStorageError) onStorageError(err);
        throw err;
    }).then(function(res) {
        return verifyManifestResponse(res, scopeId, getStampedManifestDigest(), requiredBuildId !== null);
    }).then(function(manifest) {
        return requiredBuildId !== null && manifest.buildId !== requiredBuildId ? null : manifest;
    }).catch(function() {
        return null;
    });
}

/* Reads any worker's manifest for cleanup bookkeeping only (never served). Trusted only when
 * its bytes match that cache's own completion marker; null means "may reference anything". */
function readMarkedManifest(cacheName, scopeId, marker) {
    if (!marker.manifestSha256) return Promise.resolve(null);
    var manifestUrl = validateStaticAssetPath(MANIFEST_REL_PATH, 'manifest');
    return matchExisting(cacheName, manifestUrl).then(function(res) {
        return verifyManifestResponse(res, scopeId, marker.manifestSha256, false);
    }).then(function(manifest) {
        return manifest.buildId === marker.buildId ? manifest : null;
    }).catch(function() {
        return null;
    });
}

function resolveActiveState() {
    var scopeId = getScopeId();
    var enginePrefix = getEngineCachePrefix(scopeId);
    var stamped;
    try {
        stamped = getStampedBuildId();
    } catch (_err) {
        return Promise.resolve({
            scopeId: scopeId,
            buildId: null,
            engineCacheName: null,
            complete: false,
            manifestFound: false,
            coreSpecs: [],
            coreAssets: REQUIRED_CORE_ASSETS.slice(),
            baseset: null,
            optionalAssets: null,
            basesetCacheName: null,
            basesetPath: null,
            basesetUrl: null,
        });
    }

    var storageError = null;
    function noteStorageError(err) {
        storageError = storageError || err || new Error('unknown storage error');
    }

    return caches.keys().then(function(keys) {
        var engineCandidates = keys.filter(function(k) {
            return k.indexOf(enginePrefix) === 0;
        });
        return Promise.all(engineCandidates.map(function(cacheName) {
            return readVerifiedCompletionMarker(cacheName, scopeId, stamped).then(function(result) {
                if (result.kind === 'io_error') noteStorageError(result.error);
                var marker = result.marker;
                if (!marker) return null;
                return readValidatedCachedManifest(cacheName, scopeId, marker.buildId, noteStorageError).then(function(manifest) {
                    if (!manifest) return null;
                    return {
                        cacheName: cacheName,
                        marker: marker,
                        manifest: manifest,
                    };
                });
            });
        }));
    }).then(function(results) {
        var valid = results.filter(Boolean);
        if (valid.length === 0) {
            return {
                scopeId: scopeId,
                storageError: storageError,
                buildId: stamped || lastResolvedBuildId || 'dev',
                engineCacheName: null,
                complete: false,
                manifestFound: false,
                coreSpecs: [],
                coreAssets: REQUIRED_CORE_ASSETS.slice(),
                baseset: null,
                optionalAssets: null,
                basesetCacheName: null,
                basesetPath: null,
                basesetUrl: null,
            };
        }

        valid.sort(function(a, b) {
            if (b.marker.generationId !== a.marker.generationId) {
                return b.marker.generationId - a.marker.generationId;
            }
            if (b.marker.completedAtMs !== a.marker.completedAtMs) {
                return b.marker.completedAtMs - a.marker.completedAtMs;
            }
            var aLast = a.cacheName === lastPromotedEngineCacheName ? 1 : 0;
            var bLast = b.cacheName === lastPromotedEngineCacheName ? 1 : 0;
            if (bLast !== aLast) return bLast - aLast;
            if (b.cacheName > a.cacheName) return 1;
            if (b.cacheName < a.cacheName) return -1;
            return 0;
        });

        var chosen = valid[0];
        return {
            scopeId: scopeId,
            storageError: storageError,
            buildId: chosen.manifest.buildId,
            manifestSha256: chosen.manifest.sha256,
            engineCacheName: chosen.cacheName,
            complete: true,
            manifestFound: true,
            coreSpecs: chosen.manifest.coreSpecs,
            coreAssets: chosen.manifest.coreAssets,
            baseset: chosen.manifest.baseset,
            optionalAssets: chosen.manifest.optionalAssets,
            basesetCacheName: chosen.manifest.baseset ? chosen.manifest.baseset.cacheName : null,
            basesetPath: chosen.manifest.baseset ? chosen.manifest.baseset.path : null,
            basesetUrl: chosen.manifest.baseset ? chosen.manifest.baseset.url : null,
            manifestResponse: chosen.manifest.response,
        };
    });
}

function noop() {}

/* Serialize every cache mutation inside this worker AND across workers of the same scope. */
function withCacheMutationLock(task) {
    var run = cacheMutationQueue.then(function() {
        var locks = (typeof navigator !== 'undefined' && navigator && navigator.locks &&
            typeof navigator.locks.request === 'function') ? navigator.locks : null;
        if (!locks) return task();
        return locks.request(CACHE_LOCK_BASE_NAME + getScopeId(), function() {
            return task();
        });
    });
    cacheMutationQueue = run.then(noop, noop);
    return run;
}

function listScopeCaches(scopeId) {
    var enginePrefix = getEngineCachePrefix(scopeId);
    var basesetPrefix = getBasesetCachePrefix(scopeId);
    return caches.keys().then(function(keys) {
        return {
            engine: keys.filter(function(k) { return k.indexOf(enginePrefix) === 0; }),
            baseset: keys.filter(function(k) { return k.indexOf(basesetPrefix) === 0; }),
        };
    });
}

function hasPendingWorker() {
    return Boolean(self.registration && (self.registration.installing || self.registration.waiting));
}

/* Same build id with different manifest bytes is still a different build. */
function isDifferentBuild(marker, keep) {
    return marker.buildId !== keep.buildId || marker.manifestSha256 !== keep.manifestSha256;
}

function describeError(err) {
    return err && err.message ? err.message : String(err);
}

/* Collects why cleanup had to be deferred. */
function makeCleanupDoubt() {
    var reasons = Object.create(null);
    return {
        add: function(name, reason) { reasons[name + ': ' + reason] = true; },
        list: function() { return Object.keys(reasons); },
    };
}

/* While a newer worker is installing/waiting, keep the complete generations of other builds
 * (and their basesets): they belong to that worker, not to this one. Anything that cannot be
 * read is kept, and recorded in `doubt`. */
function findCachesOwnedByPendingWorker(scopeId, engineNames, keep, doubt) {
    var owned = [];
    if (!hasPendingWorker()) return Promise.resolve(owned);
    return Promise.all(engineNames.map(function(name) {
        return readVerifiedCompletionMarker(name, scopeId, null).then(function(result) {
            if (result.kind === 'io_error') {
                owned.push(name);
                doubt.add(name, 'marker read failed (' + describeError(result.error) + ')');
                return undefined;
            }
            var marker = result.marker;
            if (!marker || !isDifferentBuild(marker, keep)) return undefined;
            owned.push(name);
            return readMarkedManifest(name, scopeId, marker).then(function(manifest) {
                if (!manifest) doubt.add(name, 'cached manifest is unreadable or does not match its marker');
                else if (manifest.baseset) owned.push(manifest.baseset.cacheName);
            });
        });
    })).then(function() {
        return owned;
    });
}

/* Re-scans the scope as it is NOW. Resolves null when no baseset may be deleted (an unmarked
 * candidate, an unreadable marker or manifest, or an engine cache that appeared mid-scan),
 * else the baseset names in use. */
function findBasesetsInUse(scopeId, doubt) {
    return listScopeCaches(scopeId).then(function(current) {
        var inUse = [];
        var unsafe = false;
        return Promise.all(current.engine.map(function(name) {
            return readVerifiedCompletionMarker(name, scopeId, null).then(function(result) {
                if (!result.marker) {
                    unsafe = true;
                    if (result.kind === 'io_error') {
                        doubt.add(name, 'marker read failed (' + describeError(result.error) + ')');
                    }
                    return undefined;
                }
                return readMarkedManifest(name, scopeId, result.marker).then(function(manifest) {
                    // An untrusted manifest may reference any baseset.
                    if (!manifest) {
                        unsafe = true;
                        doubt.add(name, 'cached manifest is unreadable or does not match its marker');
                    } else if (manifest.baseset) {
                        inUse.push(manifest.baseset.cacheName);
                    }
                });
            });
        })).then(function() {
            return listScopeCaches(scopeId);
        }).then(function(latest) {
            var appeared = latest.engine.some(function(name) {
                return current.engine.indexOf(name) === -1;
            });
            return unsafe || appeared ? null : inUse;
        });
    });
}

/* Deletes only caches listed in `prior`. Engine caches need a completion marker that is
 * superseded: unmarked ones may be another worker's in-progress candidate. */
function cleanupSupersededCaches(scopeId, prior, keep, includeOtherBuilds) {
    var superseded = [];
    var failures = [];
    var owned = [];
    var doubt = makeCleanupDoubt();
    function deleteAll(targets) {
        return Promise.all(targets.filter(function(name) {
            return owned.indexOf(name) === -1;
        }).map(function(name) {
            return Promise.resolve().then(function() {
                return caches.delete(name);
            }).catch(function(err) {
                failures.push(name + ': ' + describeError(err));
            });
        }));
    }
    return Promise.all(prior.engine.map(function(name) {
        if (name === keep.engineCacheName) return undefined;
        return readVerifiedCompletionMarker(name, scopeId, null).then(function(result) {
            if (result.kind === 'io_error') {
                doubt.add(name, 'marker read failed (' + describeError(result.error) + ')');
            }
            var marker = result.marker;
            if (marker && ((!isDifferentBuild(marker, keep) && marker.generationId < keep.generationId) ||
                (includeOtherBuilds && isDifferentBuild(marker, keep)))) {
                superseded.push(name);
            }
        });
    })).then(function() {
        return findCachesOwnedByPendingWorker(scopeId, prior.engine, keep, doubt);
    }).then(function(found) {
        owned = found;
        return deleteAll(superseded);
    }).then(function() {
        return findBasesetsInUse(scopeId, doubt);
    }).then(function(inUse) {
        // Any doubt raised above, even a transient one, keeps every baseset.
        if (inUse === null || doubt.list().length > 0) return undefined;
        return deleteAll(prior.baseset.filter(function(name) {
            return name !== keep.basesetCacheName && inUse.indexOf(name) === -1;
        }));
    }).then(function() {
        var problems = [];
        if (failures.length > 0) {
            problems.push('Failed to delete superseded cache(s): ' + failures.join('; '));
        }
        if (doubt.list().length > 0) {
            problems.push('Cache cleanup deferred: ' + doubt.list().join('; '));
        }
        if (problems.length > 0) throw new Error(problems.join(' | '));
    });
}

/* A storage read failure aborts allocation: guessing would regress the generation id. */
function nextGenerationId(scopeId, engineNames) {
    return Promise.all(engineNames.map(function(name) {
        return readVerifiedCompletionMarker(name, scopeId, null);
    })).then(function(results) {
        var maxGen = results.reduce(function(max, result) {
            if (result.kind === 'io_error') {
                throw new Error('Cannot allocate a cache generation: marker read failed (' +
                    (result.error && result.error.message ? result.error.message : String(result.error)) + ').');
            }
            return result.marker && result.marker.generationId > max ? result.marker.generationId : max;
        }, 0);
        if (maxGen >= Number.MAX_SAFE_INTEGER) {
            throw new Error('Generation counter exhausted');
        }
        return maxGen + 1;
    });
}

/* Deletes a baseset this attempt created, only if a fresh scan proves nothing may use it. */
function discardNewBaseset(scopeId, basesetCacheName) {
    return findBasesetsInUse(scopeId, makeCleanupDoubt()).then(function(inUse) {
        if (inUse === null || inUse.indexOf(basesetCacheName) !== -1) return false;
        return caches.delete(basesetCacheName);
    });
}

function fetchVerified(spec) {
    return fetchStrict(spec.url).then(function(res) {
        return verifyResponseIntegrity(spec, res).then(function() {
            return res;
        });
    });
}

function fetchVerifyAndCacheSingleFlight(relPath, targetCacheName, expectedSpec, fetchOptions) {
    var capturedGen = clearGeneration;
    var existing = inFlightAssetLoads[relPath];
    if (existing) return existing.then(function(result) {
        return new Response(result.buffer.slice(0), { status: 200, headers: result.headers });
    });
    var task = fetchStrict(expectedSpec.url, fetchOptions).then(function(res) {
        return verifyResponseIntegrity(expectedSpec, res).then(function() {
            return res;
        }, function(err) {
            if (!(fetchOptions && fetchOptions.allowHttpCache === true)) throw err;
            return fetchStrict(expectedSpec.url, { priority: fetchOptions.priority, allowHttpCache: false }).then(function(fresh) {
                return verifyResponseIntegrity(expectedSpec, fresh).then(function() { return fresh; });
            });
        }).then(function(verifiedRes) {
            res = verifiedRes;
            return res.arrayBuffer().then(function(buffer) {
                var headers = {};
                if (res.headers && typeof res.headers.get === 'function') {
                    ['content-type', 'cache-control', 'last-modified', 'etag'].forEach(function(name) {
                        var value = res.headers.get(name);
                        if (value) headers[name] = value;
                    });
                }
                var clean = new Response(buffer.slice(0), { status: 200, headers: headers });
                if (capturedGen !== clearGeneration || cacheClearInFlight) return { buffer: buffer, headers: headers };
                return caches.open(targetCacheName).then(function(cache) {
                    if (capturedGen !== clearGeneration || cacheClearInFlight) return undefined;
                    return cache.put(expectedSpec.url, clean.clone());
                }).catch(function() { return undefined; }).then(function() { return { buffer: buffer, headers: headers }; });
            });
        });
    });
    inFlightAssetLoads[relPath] = task;
    return task.then(function(result) {
        return new Response(result.buffer.slice(0), { status: 200, headers: result.headers });
    }).finally(function() {
        if (inFlightAssetLoads[relPath] === task) delete inFlightAssetLoads[relPath];
    });
}

function makeIntegrityErrorResponse() {
    return new Response('Integrity verification failed', {
        status: 503,
        statusText: 'Service Unavailable',
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    });
}

function handleStampedOpenMsxTrackFetch(relPath, assetUrl) {
    var capturedGen = clearGeneration;
    return resolveTrustedState().then(function(trusted) {
        var tracks = trusted.optionalAssets && trusted.optionalAssets.openmsx && trusted.optionalAssets.openmsx.tracks;
        var spec = null;
        if (tracks && typeof tracks === 'object') {
            Object.keys(tracks).some(function(key) {
                if (tracks[key] && tracks[key].path === relPath) { spec = tracks[key]; return true; }
                return false;
            });
        }
        if (!spec || !Number.isSafeInteger(spec.bytes) || spec.bytes <= 0 || !/^[a-f0-9]{64}$/i.test(String(spec.sha256 || ''))) {
            return makeIntegrityErrorResponse();
        }
        var warmName = getWarmCacheName();
        return matchExisting(warmName, assetUrl).catch(function() { return null; }).then(function(cached) {
            if (!cached) return null;
            return cached.clone().arrayBuffer().then(function(buf) {
                return computeSha256HexStrict(buf).then(function(hash) {
                    return buf.byteLength === spec.bytes && hash === String(spec.sha256).toLowerCase() ? cached : null;
                });
            }).catch(function() { return null; });
        }).then(function(cached) {
            if (cached) return cached;
            var existing = inFlightAssetLoads[relPath];
            if (existing) return existing.then(function(item) {
                return new Response(item.buffer.slice(0), { status: 200, headers: item.headers });
            });
            var task = fetchStrict(assetUrl).then(function(res) {
                return res.arrayBuffer().then(function(buffer) {
                    return computeSha256HexStrict(buffer).then(function(hash) {
                        if (buffer.byteLength !== spec.bytes || hash !== String(spec.sha256).toLowerCase()) throw new Error('OpenMSX track integrity mismatch');
                        var headers = { 'content-type': (res.headers && res.headers.get('content-type')) || 'audio/mpeg' };
                        var item = { buffer: buffer, headers: headers };
                        if (capturedGen !== clearGeneration || cacheClearInFlight) return item;
                        return caches.open(warmName).then(function(cache) {
                            if (capturedGen !== clearGeneration || cacheClearInFlight) return item;
                            return cache.put(assetUrl, new Response(buffer.slice(0), { status: 200, headers: headers })).catch(function() {
                                /* Cache API quota and write failures never block serving verified network bytes. */
                                return undefined;
                            }).then(function() { return item; });
                        }).catch(function() { return item; });
                    });
                });
            });
            inFlightAssetLoads[relPath] = task;
            return task.then(function(item) {
                return new Response(item.buffer.slice(0), { status: 200, headers: item.headers });
            }).finally(function() {
                if (inFlightAssetLoads[relPath] === task) delete inFlightAssetLoads[relPath];
            });
        });
    }).catch(function() { return makeIntegrityErrorResponse(); });
}

/* Returns the cached response only if it verifies; otherwise a verified network copy;
 * otherwise an error response. Unverified bytes are never returned. */
function serveVerified(spec, cacheNames, allowWarmWrite) {
    return caches.keys().then(function(existingNames) {
    return cacheNames.filter(function(name) { return existingNames.indexOf(name) !== -1; }).reduce(function(chain, cacheName) {
        return chain.then(function(found) {
            if (found) return found;
            return matchExisting(cacheName, spec.url).then(function(cached) {
                if (!cached) return null;
                return verifyResponseIntegrity(spec, cached).then(function() {
                    return cached;
                });
            }).catch(function() {
                return null;
            });
        });
    }, Promise.resolve(null)).then(function(verified) {
        if (verified) return verified;
        if (allowWarmWrite && !cacheNames.includes(getWarmCacheName()) && !cacheClearInFlight) {
            return fetchVerified(spec).catch(makeIntegrityErrorResponse);
        }
        if (allowWarmWrite && !cacheClearInFlight) {
            return caches.keys().then(function(names) {
                if (names.indexOf(getWarmCacheName()) === -1) return fetchVerified(spec);
                return fetchVerifyAndCacheSingleFlight(spec.path, getWarmCacheName(), spec);
            }).catch(makeIntegrityErrorResponse);
        }
        return fetchVerified(spec).catch(makeIntegrityErrorResponse);
    });
    });
}

function getVerifiedCached(spec, cacheNames) {
    return (cacheNames || []).reduce(function(chain, cacheName) {
        return chain.then(function(found) {
            if (found) return found;
            return matchExisting(cacheName, spec.url).then(function(cached) {
                if (!cached) return null;
                return verifyResponseIntegrity(spec, cached).then(function() { return cached; }, function() { return null; });
            }).catch(function() { return null; });
        });
    }, Promise.resolve(null));
}

function precacheShell() {
    return withCacheMutationLock(function() {
    var scopeId = getScopeId();
    var manifestUrl = validateStaticAssetPath(MANIFEST_REL_PATH, 'manifest');
    var shellCacheName = getWarmCacheName(scopeId);
    return fetchStrict(manifestUrl).then(function(res) {
        return verifyManifestResponse(res, scopeId, getStampedManifestDigest(), getStampedBuildId() !== null).then(function(manifest) {
            return caches.open(shellCacheName).then(function(cache) {
                return cache.put(manifestUrl, manifest.response.clone()).then(function() {
                    return Promise.all(SHELL_PRECACHE_PATHS.map(function(relPath) {
                        var url = new URL(relPath, getScopeInfo().baseUrl).href;
                        var spec = findCoreSpec(manifest, relPath);
                        return fetchStrict(url).then(function(asset) {
                            if (spec) return verifyResponseIntegrity(spec, asset).then(function() { return asset; });
                            return asset.clone().arrayBuffer().then(function(buf) {
                                if (!isCacheableResponse(asset) || buf.byteLength === 0) throw new Error('Invalid shell response: ' + relPath);
                                return asset;
                            });
                        }).then(function(asset) { return cache.put(url, asset); });
                    }));
                });
            });
        });
    });
    });
}

function cacheEngineAndBaseset(cleanupSuperseded) {
    return withCacheMutationLock(function() {
        return buildAndPromoteCandidate(cleanupSuperseded);
    });
}

function buildAndPromoteCandidate(cleanupSuperseded) {
    var scopeId = getScopeId();
    var manifestUrl = validateStaticAssetPath(MANIFEST_REL_PATH, 'manifest');
    var prior;
    var generationId;
    var manifestDigest;
    var manifestRes;
    var parsedManifest;
    var candidateCacheName = null;
    var candidateCreated = false;
    var newBasesetCacheName = null;
    var coreToStore = [];
    var basesetToStore = null;

    var commit = Promise.resolve().then(function() {
        // Validate the stamped build id and manifest digest before making network requests.
        manifestDigest = getStampedManifestDigest();
        return listScopeCaches(scopeId);
    }).then(function(snapshot) {
        prior = snapshot;
        return nextGenerationId(scopeId, prior.engine);
    }).then(function(nextId) {
        generationId = nextId;
        return matchExisting(getWarmCacheName(scopeId), manifestUrl).then(function(cached) {
            return cached || fetchStrict(manifestUrl);
        });
    }).then(function(res) {
        return verifyManifestResponse(res, scopeId, manifestDigest, true);
    }).then(function(manifest) {
        parsedManifest = manifest;
        manifestRes = manifest.response;
        candidateCacheName = makeCandidateEngineCacheName(scopeId, parsedManifest.buildId);

        // Fetch and integrity-verify ALL required core assets strictly before mutating caches.
        return Promise.all(parsedManifest.coreSpecs.map(function(spec) {
            return getVerifiedCached(spec, [getWarmCacheName(scopeId)].concat(prior.engine)).then(function(cached) {
                if (cached) return cached;
                return fetchVerifyAndCacheSingleFlight(spec.path, getWarmCacheName(scopeId), spec, { priority: 'low', allowHttpCache: true });
            }).then(function(res) {
                return { url: spec.url, res: res };
            });
        }));
    }).then(function(verifiedCore) {
        coreToStore = verifiedCore;
        coreToStore.push({ url: manifestUrl, res: manifestRes });

        var basesetSpec = parsedManifest.baseset;
        // The unmarked candidate must exist before a cached baseset is relied upon:
        // it tells other workers' cleanup to leave basesets alone.
        candidateCreated = true;
        return caches.open(candidateCacheName).then(function() {
            if (!basesetSpec) return null;
            return getVerifiedCached(basesetSpec, [getWarmCacheName(scopeId), basesetSpec.cacheName]).then(function(cached) {
                if (cached) return { cacheName: basesetSpec.cacheName, url: basesetSpec.url, res: cached };
                return fetchVerifyAndCacheSingleFlight(basesetSpec.path, getWarmCacheName(scopeId), basesetSpec, { priority: 'low', allowHttpCache: true }).then(function(bRes) {
                    return { cacheName: basesetSpec.cacheName, url: basesetSpec.url, res: bRes };
                });
            });
        });
    }).then(function(bEntry) {
        basesetToStore = bEntry;
        return caches.open(candidateCacheName);
    }).then(function(candidateCache) {
        var writes = coreToStore.map(function(item) {
            return candidateCache.put(item.url, item.res);
        });
        return Promise.all(writes).then(function() {
            if (!basesetToStore) return undefined;
            if (prior.baseset.indexOf(basesetToStore.cacheName) === -1) {
                newBasesetCacheName = basesetToStore.cacheName;
            }
            return caches.open(basesetToStore.cacheName).then(function(bCache) {
                return bCache.put(basesetToStore.url, basesetToStore.res);
            });
        }).then(function() {
            var markerPayload = JSON.stringify({
                schema: 1,
                build_id: parsedManifest.buildId,
                manifest_sha256: parsedManifest.sha256,
                scope_id: scopeId,
                generation_id: generationId,
                completed_at: nextCompletedAtIso(),
            });
            var markerUrl = validateStaticAssetPath(COMPLETION_MARKER_REL_PATH, 'marker');
            var markerRes = new Response(markerPayload, {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
            // Write the completion marker as the VERY FINAL step of candidate promotion.
            return candidateCache.put(markerUrl, markerRes);
        });
    }).then(function() {
        return readVerifiedCompletionMarker(candidateCacheName, scopeId, parsedManifest.buildId);
    }).then(function(verified) {
        if (verified.kind !== 'ok' || verified.marker.generationId !== generationId ||
            verified.marker.manifestSha256 !== parsedManifest.sha256) {
            throw new Error('Failed to verify candidate completion marker.');
        }
    }).catch(function(err) {
        // Pre-commit failure: discard ONLY what this attempt created.
        var discard = candidateCreated
            ? Promise.resolve().then(function() { return caches.delete(candidateCacheName); }).catch(noop)
            : Promise.resolve();
        return discard.then(function() {
            return newBasesetCacheName ? discardNewBaseset(scopeId, newBasesetCacheName) : undefined;
        }).catch(noop).then(function() {
            throw err;
        });
    });

    // Commit boundary: from here on the promoted caches are never deleted on failure.
    return commit.then(function() {
        lastResolvedBuildId = parsedManifest.buildId;
        lastPromotedEngineCacheName = candidateCacheName;
        var warmName = getWarmCacheName(scopeId);
        var staged = parsedManifest.coreSpecs.slice();
        staged.push({ url: manifestUrl });
        if (parsedManifest.baseset) staged.push({ url: parsedManifest.baseset.url });
        return caches.keys().then(function(names) {
            if (names.indexOf(warmName) === -1) return undefined;
            return caches.open(warmName).then(function(cache) {
                return Promise.all(staged.map(function(spec) { return cache.delete(spec.url); }));
            });
        }).catch(noop).then(function() {
        return caches.keys().then(function(names) {
            if (names.indexOf(warmName) === -1) return undefined;
            return caches.open(warmName).then(function(cache) {
                return cache.keys().then(function(entries) {
                    if (entries.length === 0) return caches.delete(warmName);
                    return undefined;
                });
            });
        }).catch(noop);
        }).then(function() {
        if (!cleanupSuperseded) return { ok: true };
        return cleanupSupersededCaches(scopeId, prior, {
            buildId: parsedManifest.buildId,
            manifestSha256: parsedManifest.sha256,
            generationId: generationId,
            engineCacheName: candidateCacheName,
            basesetCacheName: parsedManifest.baseset ? parsedManifest.baseset.cacheName : null,
        }, false).then(function() {
            return { ok: true };
        }, function(err) {
            return { ok: true, cleanupWarning: err && err.message ? err.message : String(err) };
        });
        });
    });
}

function getOfflineStatus() {
    return resolveActiveState().then(function(active) {
        var storageError = active.storageError || null;
        function noteStorageError(err) {
            storageError = storageError || err || new Error('unknown storage error');
            throw err;
        }
        function storageFailureStatus() {
            return {
                ok: false,
                buildId: active.buildId,
                swActive: true,
                engineReady: false,
                basesetReady: false,
                missingCoreAssets: [],
                basesetPath: null,
                engineCacheName: null,
                basesetCacheName: null,
                error: 'Cache storage read failed: ' + describeError(storageError),
            };
        }
        if (!active.complete || !active.engineCacheName) {
            if (storageError) return storageFailureStatus();
            return {
                ok: true,
                buildId: active.buildId,
                swActive: true,
                engineReady: false,
                basesetReady: false,
                missingCoreAssets: REQUIRED_CORE_ASSETS.slice(),
                basesetPath: null,
                engineCacheName: null,
                basesetCacheName: null,
            };
        }

        var checkEngine = Promise.all(active.coreSpecs.map(function(spec) {
            return matchExisting(active.engineCacheName, spec.url).catch(noteStorageError).then(function(hit) {
                if (!hit) return spec.path;
                return verifyResponseIntegrity(spec, hit).then(function() {
                    return null;
                });
            }).catch(function() {
                return spec.path;
            });
        })).then(function(results) {
            return results.filter(Boolean);
        });

        var checkBaseset = active.baseset
            ? matchExisting(active.baseset.cacheName, active.baseset.url).catch(noteStorageError).then(function(hit) {
                if (!hit) return false;
                return verifyResponseIntegrity(active.baseset, hit).then(function() {
                    return true;
                });
            }).catch(function() {
                return false;
            })
            : Promise.resolve(false);

        return Promise.all([checkEngine, checkBaseset]).then(function(parts) {
            if (storageError) return storageFailureStatus();
            var missingCoreAssets = parts[0];
            var basesetReady = parts[1];
            var engineReady = active.coreSpecs.length === REQUIRED_CORE_ASSETS.length
                && missingCoreAssets.length === 0;
            return {
                ok: true,
                buildId: active.buildId,
                swActive: true,
                engineReady: engineReady,
                basesetReady: basesetReady,
                missingCoreAssets: missingCoreAssets,
                basesetPath: active.basesetPath,
                engineCacheName: active.engineCacheName,
                basesetCacheName: active.basesetCacheName,
            };
        });
    });
}

function clearManagedCaches() {
    cacheClearInFlight = true;
    return withCacheMutationLock(function() {
        clearGeneration += 1;
        return deleteManagedCaches();
    }).finally(function() {
        cacheClearInFlight = false;
    });
}

function deleteManagedCaches() {
    var scopeId = getScopeId();
    var enginePrefix = getEngineCachePrefix(scopeId);
    var basesetPrefix = getBasesetCachePrefix(scopeId);
    var warmCacheName = getWarmCacheName(scopeId);
    return caches.keys().then(function(keys) {
        var targets = keys.filter(function(name) {
            return name.indexOf(enginePrefix) === 0 || name.indexOf(basesetPrefix) === 0 || name === warmCacheName;
        });
        // Hold the mutation lock until every deletion has settled, successful or not.
        return Promise.allSettled(targets.map(function(name) {
            return Promise.resolve().then(function() {
                return caches.delete(name);
            });
        })).then(function(results) {
            lastResolvedBuildId = null;
            lastPromotedEngineCacheName = null;
            var deleted = [];
            var failures = [];
            results.forEach(function(result, i) {
                if (result.status === 'fulfilled' && result.value !== false) {
                    deleted.push(targets[i]);
                    return;
                }
                var reason = result.status === 'rejected'
                    ? (result.reason && result.reason.message ? result.reason.message : String(result.reason))
                    : 'delete returned false';
                failures.push(targets[i] + ': ' + reason);
            });
            if (failures.length > 0) {
                var err = new Error('Failed to delete cache(s): ' + failures.join('; '));
                err.deletedCaches = deleted;
                throw err;
            }
            return {
                ok: true,
                deletedCaches: deleted,
            };
        });
    });
}

function findCoreSpec(active, relPath) {
    for (var i = 0; i < active.coreSpecs.length; i++) {
        if (active.coreSpecs[i].path === relPath) return active.coreSpecs[i];
    }
    return null;
}

/* Trust source for a stamped build: the verified cached generation, else the manifest
 * fetched strictly from network and checked against the pinned digest (no cache writes). */
function resolveTrustedState() {
    return resolveActiveState().then(function(active) {
        if (active.complete && active.engineCacheName) {
            return {
                complete: true,
                coreSpecs: active.coreSpecs,
                baseset: active.baseset,
                optionalAssets: active.optionalAssets,
                response: active.manifestResponse,
                engineCacheNames: [active.engineCacheName],
            };
        }
        var scopeId = getScopeId();
        var digest = getStampedManifestDigest();
        var manifestUrl = validateStaticAssetPath(MANIFEST_REL_PATH, 'manifest');
        return matchExisting(getWarmCacheName(scopeId), manifestUrl).then(function(cached) {
            return cached || fetchStrict(manifestUrl);
        }).then(function(res) {
            return verifyManifestResponse(res, scopeId, digest, true);
        }).then(function(manifest) {
            return listScopeCaches(scopeId).then(function(current) {
                return current.engine;
            }, function() {
                return [];
            }).then(function(engineCacheNames) {
                return {
                    complete: false,
                    coreSpecs: manifest.coreSpecs,
                    baseset: manifest.baseset,
                    optionalAssets: manifest.optionalAssets,
                    response: manifest.response,
                engineCacheNames: [getWarmCacheName(scopeId)].concat(engineCacheNames),
                };
            });
        });
    });
}

/* OpenSFX is opt-in, so it lives in a separate warm cache and is never fetched during install. */
function handleOptionalOpenSfxFetch(assetUrl) {
    return resolveTrustedState().then(function(trusted) {
        var spec = trusted.optionalAssets && trusted.optionalAssets.opensfx;
        if (!spec || spec.url !== assetUrl) return makeIntegrityErrorResponse();
        var warmCacheName = getWarmCacheName();
        return matchExisting(warmCacheName, spec.url).then(function(cached) {
            if (!cached) return null;
            return verifyResponseIntegrity(spec, cached).then(function() {
                return cached;
            }, function() {
                return null;
            });
        }).then(function(verified) {
            if (verified) return verified;
            return fetchVerifyAndCacheSingleFlight(spec.path, warmCacheName, spec);
        });
    }).catch(function() {
        return makeIntegrityErrorResponse();
    });
}

function handleStampedOpenMsxFetch(assetUrl) {
    var relPath = 'baseset/openmsx-0.4.2.tar';
    var capturedGen = clearGeneration;
    return resolveTrustedState().then(function(trusted) {
        if (!trusted.complete && !trusted.baseset && !trusted.coreSpecs) return makeIntegrityErrorResponse();
        var warmName = getWarmCacheName();
        return matchExisting(warmName, assetUrl).catch(function() { return null; }).then(function(cached) {
            var optional = trusted.optionalAssets && trusted.optionalAssets.openmsx;
            if (cached) {
                return cached.clone().arrayBuffer().then(function(buffer) {
                    var bytes = new Uint8Array(buffer);
                    if (!bytes.length || !isValidUstarTar(bytes)) return null;
                    var expectedSize = optional && (optional.bytes || optional.sizeBytes);
                    if (expectedSize && expectedSize !== bytes.byteLength) return null;
                    if (!optional || !optional.sha256) return cached;
                    return computeSha256HexStrict(buffer).then(function(digest) {
                        return digest === String(optional.sha256).toLowerCase() ? cached : null;
                    });
                }).catch(function() { return null; });
            }
            return null;
        }).then(function(cached) {
            if (cached) return cached;
            var existing = inFlightAssetLoads[relPath];
            if (existing) return existing.then(function(item) { return new Response(item.buffer.slice(0), { status: 200, headers: item.headers }); });
            var optional = trusted.optionalAssets && trusted.optionalAssets.openmsx;
            var task = fetchStrict(assetUrl).then(function(res) { return res.arrayBuffer().then(function(buffer) {
                var bytes = new Uint8Array(buffer);
                if (!bytes.length || !isValidUstarTar(bytes)) throw new Error('Rejected invalid OpenMSX tar structure.');
                var digestPromise = optional && optional.sha256 ? computeSha256HexStrict(buffer) : Promise.resolve(null);
                return digestPromise.then(function(digest) {
                    var expectedSize = optional && (optional.bytes || optional.sizeBytes);
                    if (expectedSize && expectedSize !== bytes.byteLength) throw new Error('OpenMSX size mismatch.');
                    if (optional && optional.sha256 && digest !== String(optional.sha256).toLowerCase()) throw new Error('OpenMSX SHA-256 mismatch.');
                    var headers = { 'content-type': res.headers && res.headers.get('content-type') || 'application/octet-stream' };
                    if (capturedGen === clearGeneration && !cacheClearInFlight) {
                        return caches.open(warmName).then(function(cache) {
                            if (capturedGen !== clearGeneration || cacheClearInFlight) return undefined;
                            return cache.put(assetUrl, new Response(buffer.slice(0), { status: 200, headers: headers })).catch(function() {
                                /* Cache API quota and write failures never block serving verified network bytes. */
                                return undefined;
                            });
                        }).then(function() { return { buffer: buffer, headers: headers }; });
                    }
                    return { buffer: buffer, headers: headers };
                });
            }); });
            inFlightAssetLoads[relPath] = task;
            return task.then(function(item) { return new Response(item.buffer.slice(0), { status: 200, headers: item.headers }); })
                .finally(function() { if (inFlightAssetLoads[relPath] === task) delete inFlightAssetLoads[relPath]; });
        });
    }).catch(function() { return makeIntegrityErrorResponse(); });
}

/* Stamped builds: verified bytes or an integrity error, never an unchecked passthrough. */
function handleStampedFetch(relPath, assetUrl, waitUntil) {
    function promote(trusted) {
        var promotion = maybePromoteWarmToComplete(trusted);
        if (typeof waitUntil === 'function') waitUntil(promotion);
    }
    return resolveTrustedState().then(function(trusted) {
        if (relPath === MANIFEST_REL_PATH) return trusted.response;
        if (/^baseset\//.test(relPath)) {
            if (!trusted.baseset || trusted.baseset.url !== assetUrl) return makeIntegrityErrorResponse();
            return serveVerified(trusted.baseset, trusted.complete ? [trusted.baseset.cacheName] : [getWarmCacheName(), trusted.baseset.cacheName], !trusted.complete).then(function(response) {
                promote(trusted);
                return response;
            });
        }
        var spec = findCoreSpec(trusted, relPath);
        if (!spec) return makeIntegrityErrorResponse();
        return serveVerified(spec, trusted.complete ? trusted.engineCacheNames : [getWarmCacheName()].concat(trusted.engineCacheNames), !trusted.complete).then(function(response) {
            promote(trusted);
            return response;
        });
    }).catch(function() {
        return makeIntegrityErrorResponse();
    });
}

function maybePromoteWarmToComplete(manifest) {
    if (manifest.complete === true) return Promise.resolve(false);
    if (inFlightPromotion) return inFlightPromotion;
    var capturedGen = clearGeneration;
    var warmName = getWarmCacheName();
    var specs = manifest.coreSpecs.slice();
    if (manifest.baseset) specs.push(manifest.baseset);
    inFlightPromotion = Promise.all(specs.map(function(spec) { return getVerifiedCached(spec, [warmName]); })).then(function(found) {
        if (capturedGen !== clearGeneration) return false;
        if (found.some(function(item) { return !item; })) return false;
        // Promotion reuses every verified warm copy and commits its marker last.
        return withCacheMutationLock(function() {
            if (capturedGen !== clearGeneration) return false;
            return buildAndPromoteCandidate(true).then(function() { return true; });
        });
    }).catch(noop).finally(function() { inFlightPromotion = null; });
    return inFlightPromotion;
}

/* Unstamped development worker: verify against the cached generation if there is one. */
function handleDevFetch(request, relPath, assetUrl) {
    return resolveActiveState().then(function(active) {
        if (!active.complete || !active.engineCacheName) return fetch(request);
        if (relPath === MANIFEST_REL_PATH) return active.manifestResponse;
        if (isAllowedBasesetPath(relPath)) {
            if (!active.baseset || active.baseset.url !== assetUrl) return fetch(request);
            return serveVerified(active.baseset, [active.baseset.cacheName]);
        }
        var spec = findCoreSpec(active, relPath);
        if (!spec) return makeIntegrityErrorResponse();
        return serveVerified(spec, [active.engineCacheName]);
    });
}

function sendReply(event, payload) {
    if (event && event.ports && event.ports[0] && typeof event.ports[0].postMessage === 'function') {
        event.ports[0].postMessage(payload);
        return;
    }
    if (event && event.source && typeof event.source.postMessage === 'function') {
        event.source.postMessage(payload);
    }
}

self.addEventListener('install', function(event) {
    event.waitUntil(precacheShell().then(function() {
        if (typeof self.skipWaiting === 'function') return self.skipWaiting();
        return undefined;
    }));
});

self.addEventListener('activate', function(event) {
    event.waitUntil(
        withCacheMutationLock(function() {
            return resolveActiveState().then(function(active) {
                if (active.storageError || !active.complete || !active.engineCacheName) {
                    return undefined;
                }
                return listScopeCaches(active.scopeId).then(function(prior) {
                    return readVerifiedCompletionMarker(active.engineCacheName, active.scopeId, null).then(function(result) {
                        if (!result.marker) return undefined;
                        return cleanupSupersededCaches(active.scopeId, prior, {
                            buildId: active.buildId,
                            manifestSha256: active.manifestSha256,
                            generationId: result.marker.generationId,
                            engineCacheName: active.engineCacheName,
                            basesetCacheName: active.basesetCacheName,
                        }, true);
                    });
                });
            });
        }).catch(noop).then(function() {
            if (self.clients && typeof self.clients.claim === 'function') {
                return self.clients.claim();
            }
            return undefined;
        })
    );
});

self.addEventListener('fetch', function(event) {
    var eligible = isEligibleGetRequest(event && event.request);
    if (!eligible) {
        return;
    }
    var url = eligible.url;
    var scope = eligible.scope;
    var stamped = BUILD_MANIFEST_VERSION !== '__DEV__';
    var decodedPath = decodeScopeRelPath(url.pathname.slice(scope.scopePath.length));
    if (decodedPath === null) {
        if (stamped) event.respondWith(Promise.resolve(makeIntegrityErrorResponse()));
        return;
    }
    if (isDenylistedPathname(scope.scopePath + decodedPath, scope.scopePath)) return;
    if (decodedPath === SW_REL_PATH) return;
    var isNav = decodedPath === '' || decodedPath === 'openttd.html';
    var relPath = isNav ? 'openttd.html' : decodedPath;
    // Stamped builds keep managed paths under verification even with a query string.
    if (!isNav && !stamped && (url.search || url.hash)) {
        return;
    }
    var assetUrl = validateStaticAssetPath(relPath, 'any');
    if (/^music\/openmsx-0\.4\.2\/.+\.mp3$/i.test(relPath)) {
        if (!stamped) return;
        var rangeHeader = event.request && event.request.headers && typeof event.request.headers.get === 'function'
            ? event.request.headers.get('range') : null;
        if (rangeHeader) return;
        event.respondWith(assetUrl
            ? handleStampedOpenMsxTrackFetch(relPath, assetUrl)
            : Promise.resolve(makeIntegrityErrorResponse()));
        return;
    }
    if (relPath === 'baseset/openmsx-0.4.2.tar') {
        event.respondWith(assetUrl
            ? (stamped ? handleStampedOpenMsxFetch(assetUrl) : fetchStrict(assetUrl).catch(function() { return makeIntegrityErrorResponse(); }))
            : Promise.resolve(makeIntegrityErrorResponse()));
        return;
    }
    if (stamped && relPath === 'baseset/opensfx-1.0.3.tar') {
        event.respondWith(assetUrl
            ? handleOptionalOpenSfxFetch(assetUrl)
            : Promise.resolve(makeIntegrityErrorResponse()));
        return;
    }
    if (stamped && /^baseset\/.*\.tar$/i.test(relPath)) {
        // Undeclared or oddly named archives are rejected, not passed through.
        event.respondWith(assetUrl
            ? handleStampedFetch(relPath, assetUrl, event.waitUntil && event.waitUntil.bind(event))
            : Promise.resolve(makeIntegrityErrorResponse()));
        return;
    }
    if (!assetUrl) {
        return;
    }
    event.respondWith(stamped
        ? handleStampedFetch(relPath, assetUrl, event.waitUntil && event.waitUntil.bind(event))
        : handleDevFetch(event.request, relPath, assetUrl));
});

self.addEventListener('message', function(event) {
    var data = event && event.data;
    if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;

    var task;
    if (data.type === 'GET_OFFLINE_STATUS') {
        var replyStatusError = function(err) {
            sendReply(event, {
                ok: false,
                swActive: true,
                engineReady: false,
                basesetReady: false,
                missingCoreAssets: [],
                error: err && err.message ? err.message : String(err),
            });
        };
        try {
            task = getOfflineStatus().then(function(status) {
                sendReply(event, status);
            }).catch(replyStatusError);
        } catch (err) {
            replyStatusError(err);
        }
    } else if (data.type === 'WARM_CACHE') {
        task = (data.background === true
            ? getOfflineStatus().then(function(status) {
                if (status.ok && status.engineReady && status.basesetReady && status.missingCoreAssets.length === 0 &&
                    (!getStampedBuildId() || status.buildId === getStampedBuildId())) return { status: status, skipped: true };
                return cacheEngineAndBaseset(true).then(function(result) { return { result: result }; });
            })
            : cacheEngineAndBaseset(true).then(function(result) { return { result: result }; })
        ).then(function(warmResult) {
            if (warmResult.skipped) return warmResult.status;
            var result = warmResult.result;
            return getOfflineStatus().then(function(status) {
                if (result.cleanupWarning) status.cleanupWarning = result.cleanupWarning;
                return status;
            });
        }).then(function(status) {
            sendReply(event, status);
        }).catch(function(err) {
            return getOfflineStatus().then(function(status) {
                status.ok = false;
                status.error = err && err.message ? err.message : String(err);
                sendReply(event, status);
            }, function() {
                sendReply(event, {
                    ok: false,
                    swActive: true,
                    error: err && err.message ? err.message : String(err),
                });
            });
        });
    } else if (data.type === 'CLEAR_CACHE') {
        task = clearManagedCaches().then(function(result) {
            sendReply(event, result);
        }).catch(function(err) {
            sendReply(event, {
                ok: false,
                deletedCaches: (err && err.deletedCaches) || [],
                error: err && err.message ? err.message : String(err),
            });
        });
    } else {
        return;
    }

    if (typeof event.waitUntil === 'function') {
        event.waitUntil(task);
    }
});
