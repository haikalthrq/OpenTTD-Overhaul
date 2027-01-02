import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash, webcrypto } from 'node:crypto';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SHELL_HTML_PATH = path.join(REPO_ROOT, 'os/emscripten/shell.html');
const SHELL_HTML_SOURCE = fs.readFileSync(SHELL_HTML_PATH, 'utf8');
const WEB_SHELL_PATH = path.join(REPO_ROOT, 'os/emscripten/web_shell.js');
const WEB_SHELL_SOURCE = fs.readFileSync(WEB_SHELL_PATH, 'utf8');
const CMAKE_PATH = path.join(REPO_ROOT, 'CMakeLists.txt');
const CMAKE_SOURCE = fs.readFileSync(CMAKE_PATH, 'utf8');

class MockElement {
    constructor(tag, id = '') {
        this.tagName = tag.toUpperCase();
        this.id = id;
        this.className = '';
        this.textContent = '';
        this.type = '';
        this.disabled = false;
        this.hidden = false;
        this.open = false;
        this.returnValue = '';
        this.value = '';
        this.files = [];
        this.style = { display: '' };
        this.querySelector = () => null;
        this.dataset = {};
        this.children = [];
        this.parentNode = null;
        this.listeners = new Map();
        this.focused = false;
        this.clicked = false;
        this.attributes = {};
        this.classList = {
            contains: (name) => String(this.className).split(/\s+/).includes(name),
            toggle: (name, force) => {
                const classes = String(this.className).split(/\s+/).filter(Boolean);
                const has = classes.includes(name);
                const add = force === undefined ? !has : Boolean(force);
                if (add && !has) classes.push(name);
                if (!add && has) classes.splice(classes.indexOf(name), 1);
                this.className = classes.join(' ');
                return add;
            },
        };
        this._rect = { left: 100, right: 500, top: 100, bottom: 400 };
    }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return this.attributes[name] ?? null; }
    removeAttribute(name) { delete this.attributes[name]; if (name === 'value') this.value = ''; }
    get firstChild() {
        return this.children.length > 0 ? this.children[0] : null;
    }
    appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
    }
    removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx !== -1) {
            this.children.splice(idx, 1);
            child.parentNode = null;
        }
        return child;
    }
    addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
    }
    dispatch(type, ev = {}) {
        const event = { target: this, ...ev };
        const list = this.listeners.get(type) || [];
        for (const fn of list) fn.call(this, event);
    }
    showModal() {
        this.open = true;
    }
    close() {
        this.open = false;
        this.dispatch('close');
    }
    focus() {
        this.focused = true;
        this.dispatch('focus');
    }
    blur() {
        this.focused = false;
    }
    click() {
        this.clicked = true;
    }
    getBoundingClientRect() {
        return this._rect;
    }
}

function loadWebShell({
    hasClosedBy = true,
    hasAriaNotify = false,
    storageApi = null,
    prevOnSyncFsError = null,
    prevOnSyncFsStatus = null,
    onReload = null,
    serviceWorkerImpl = undefined,
    onLine = true,
    protocol = 'https:',
    hash = '',
    pathname = '/builds/test/openttd.html',
    fetchImpl = undefined,
    setTimeoutImpl = undefined,
    fullscreenEnabled = true,
    hasRequestFullscreen = true,
    webkitFullscreen = false,
    mobileApi = null,
    musicApi = null,
    turnstileApi = null,
    musicDisabled = false,
    innerWidth = 1024,
    innerHeight = 768,
} = {}) {
    const elements = new Map();
    const register = (tag, id) => {
        const el = new MockElement(tag, id);
        if (id === 'mobile-place-bar') el.hidden = true;
        elements.set(id, el);
        return el;
    };

    const body = new MockElement('body');
    const createdDownloads = [];
    const revokedUrls = [];
    const notifications = [];

    const ids = [
        ...['newgrf-join-dialog','newgrf-import-success-banner','newgrf-import-success-text','newgrf-scroll-cue','newgrf-sr-status','newgrf-room-meta','newgrf-close-btn','newgrf-build-mismatch-banner','newgrf-build-mismatch-text','newgrf-build-redirect-link','newgrf-tab-lock-banner','newgrf-tab-lock-text','newgrf-quota-banner','newgrf-quota-text','newgrf-generation-banner','newgrf-generation-text','newgrf-review-updated-btn','newgrf-summary-section','newgrf-summary-packages','newgrf-summary-size','newgrf-summary-storage','newgrf-summary-sources','newgrf-packages-section','newgrf-packages-count','newgrf-package-list','newgrf-scroll-hint','newgrf-deps-section','newgrf-deps-list','newgrf-progress-section','newgrf-progress-label','newgrf-progress-bar','newgrf-progress-detail','newgrf-failure-section','newgrf-failure-summary','newgrf-preserved-note','newgrf-failed-list','newgrf-retry-btn','newgrf-manual-import-btn','newgrf-manual-hint','newgrf-manual-import-section','newgrf-manual-import-form','newgrf-manual-file-input','newgrf-manual-submit-btn','newgrf-manual-import-feedback','newgrf-consent-note','newgrf-cancel-btn','newgrf-confirm-btn'].map(id => [id === 'newgrf-join-dialog' ? 'dialog' : 'div', id]),
        ['div', 'save-hud'],
        ['span', 'save-hud-dot'],
        ['span', 'save-hud-label'],
        ['button', 'saves-open-btn'],
        ['button', 'btn-bookmarks'],
        ['button', 'btn-mobile-menu'],
        ['button', 'btn-close-mobile-menu'],
        ['div', 'mobile-menu-drawer'],
        ['span', 'hud-account-badge'], ['button', 'btn-hud-signout'],
        ['div', 'mobile-menu-backdrop'],
        ['div', 'mobile-drawer-storage-note'],
        ['div', 'filesystem'],
        ['span', 'filesystem-message'],
        ['div', 'landscape-prompt'],
        ['div', 'mobile-place-bar'],
        ['span', 'mobile-place-label'],
        ['button', 'btn-place-confirm'],
        ['button', 'btn-place-cancel'],
        ['button', 'btn-landscape-enter'],
        ['button', 'btn-landscape-dismiss'],
        ['button', 'btn-sound'],
        ['button', 'btn-fullscreen'],
        ['button', 'btn-music'],
        ['button', 'btn-touch-mode'],
        ['button', 'btn-mobile-kbd'],
        ['input', 'mobile-kbd-input'],
        ['dialog', 'lobby-overlay-dialog'],
        ['iframe', 'lobby-overlay-frame'],
        ['button', 'btn-close-lobby-overlay'],
        ['a', 'lobby-return-link'],
        ['a', 'btn-room-back-lobby'],
        ['div', 'sr-status'],
        ['dialog', 'saves-dialog'],
        ['dialog', 'auth-gate-dialog'], ['button', 'btn-auth-gate-close'], ['form', 'auth-gate-form'], ['button', 'btn-auth-tab-login'], ['button', 'btn-auth-tab-register'],
        ['input', 'auth-gate-username'], ['input', 'auth-gate-password'], ['input', 'auth-gate-password-confirm'], ['div', 'auth-gate-confirm-group'],
        ['p', 'auth-gate-username-hint'], ['p', 'auth-gate-feedback'], ['button', 'btn-auth-gate-submit'], ['button', 'btn-auth-gate-toggle-password'],
        ['div', 'auth-gate-offline-bar'], ['p', 'auth-gate-offline-text'], ['button', 'btn-auth-offline-solo'], ['button', 'btn-auth-retry-online'],
        ['div', 'auth-gate-turnstile-wrap'], ['div', 'auth-gate-turnstile-widget'], ['section', 'room-save-section'], ['button', 'btn-download-room-save'], ['p', 'room-save-feedback'],
        ['div', 'dialog-sr-status'],
        ['button', 'saves-close-btn'],
        ['dialog', 'bookmarks-dialog'],
        ['button', 'bookmarks-close-btn'],
        ['p', 'bookmarks-world-meta'],
        ['p', 'bookmarks-feedback'],
        ['form', 'bookmark-add-form'],
        ['input', 'bookmark-label-input'],
        ['button', 'bookmark-add-btn'],
        ['section', 'company-reserve-section'],
        ['p', 'company-reserve-summary'],
        ['form', 'company-reserve-form'],
        ['input', 'company-reserve-input'],
        ['button', 'company-reserve-set-btn'],
        ['button', 'company-reserve-clear-btn'],
        ['ul', 'bookmarks-list'],
        ['ul', 'bookmarks-stations-list'],
        ['div', 'bookmarks-sr-status'],
        ['dd', 'storage-state-text'],
        ['dd', 'storage-cloud-state-text'],
        ['dd', 'storage-last-saved'],
        ['dd', 'storage-build-id'],
        ['dd', 'storage-usage-text'],
        ['dd', 'storage-persisted-text'],
        ['button', 'btn-request-persist'],
        ['p', 'persist-feedback'],
        ['div', 'tab-lock-banner'],
        ['div', 'tab-lock-text'],
        ['button', 'btn-reload-lock'],
        ['div', 'load-failed-banner'],
        ['span', 'saves-count'],
        ['button', 'btn-refresh-saves'],
        ['ul', 'saves-list'],
        ['p', 'saves-scroll-hint'],
        ['p', 'saves-list-feedback'],
        ['span', 'cloud-quota-text'],
        ['div', 'cloud-offline-banner'],
        ['div', 'cloud-account-bar'],
        ['span', 'cloud-account-text'],
        ['button', 'btn-cloud-signout'],
        ['form', 'cloud-auth-form'],
        ['input', 'cloud-username-input'],
        ['input', 'cloud-password-input'],
        ['input', 'cloud-password-confirm-input'], ['div', 'cloud-password-confirm-group'],
        ['button', 'btn-cloud-toggle-password'],
        ['button', 'btn-cloud-signin'],
        ['button', 'btn-cloud-register'],
        ['form', 'cloud-upload-form'],
        ['select', 'cloud-local-save-select'],
        ['select', 'cloud-slot-select'],
        ['button', 'btn-cloud-upload'],
        ['button', 'btn-refresh-cloud'],
        ['progress', 'cloud-transfer-progress'],
        ['p', 'cloud-saves-feedback'],
        ['div', 'cloud-confirm-bar'],
        ['p', 'cloud-confirm-text'],
        ['button', 'btn-cloud-confirm-yes'],
        ['button', 'btn-cloud-confirm-cancel'],
        ['ul', 'cloud-slots-list'],
        ['p', 'import-blocked-note'],
        ['input', 'import-sav-input'],
        ['input', 'import-meta-input'],
        ['button', 'btn-import-save'],
        ['p', 'import-status'],
        ['ul', 'import-warnings'],
        ['span', 'offline-hud-badge'],
        ['dd', 'offline-network-text'],
        ['dd', 'offline-sw-text'],
        ['dd', 'offline-engine-text'],
        ['dd', 'offline-baseset-text'],
        ['p', 'offline-status-text'],
        ['button', 'btn-warm-offline'],
        ['button', 'btn-clear-cache'],
        ['p', 'offline-feedback'],
        ['div', 'syncfs-error'],
        ['canvas', 'canvas'],
        ['a', 'source-code-link'],
    ];
    for (const [tag, id] of ids) register(tag, id);
    elements.get('btn-sound').textContent = 'Sound: On';
    elements.get('btn-sound').setAttribute('aria-pressed', 'true');
    elements.get('btn-fullscreen').textContent = 'Fullscreen';
    elements.get('btn-fullscreen').setAttribute('aria-pressed', 'false');
    elements.get('lobby-overlay-frame').contentWindow = {};

    const joinBody = new MockElement('div');
    joinBody.scrollHeight = 0; joinBody.clientHeight = 0; joinBody.scrollTop = 0;
    elements.get('newgrf-join-dialog').querySelector = selector => selector === '.dialog-body' ? joinBody : null;

    const HTMLDialogElement = function() {};
    HTMLDialogElement.prototype = hasClosedBy ? { closedBy: 'any' } : {};

    const documentListeners = new Map();
    const document = {
        body,
        activeElement: null,
        fullscreenEnabled,
        fullscreenElement: null,
        webkitFullscreenEnabled: webkitFullscreen,
        webkitFullscreenElement: null,
        getElementById: (id) => elements.get(id) || null,
        querySelectorAll: (selector) => selector === 'dialog[open]'
            ? [...elements.values()].filter((el) => el.tagName === 'DIALOG' && el.open) : [],
        addEventListener(type, fn) {
            if (!documentListeners.has(type)) documentListeners.set(type, []);
            documentListeners.get(type).push(fn);
        },
        dispatch(type, ev = {}) {
            for (const fn of documentListeners.get(type) || []) fn(ev);
        },
        createTextNode: (text) => { const el = new MockElement('text'); el.textContent = text; return el; },
        createElement: (tag) => {
            const el = new MockElement(tag);
            if (tag === 'a') createdDownloads.push(el);
            return el;
        },
    };
    document.documentElement = {};
    if (hasRequestFullscreen) document.documentElement.requestFullscreen = () => {
            document.fullscreenElement = document.documentElement;
            document.dispatch('fullscreenchange');
            return Promise.resolve();
        };
    document.body.requestFullscreen = document.documentElement.requestFullscreen;
    document.exitFullscreen = () => {
        document.fullscreenElement = null;
        document.dispatch('fullscreenchange');
        return Promise.resolve();
    };
    if (webkitFullscreen) {
        document.fullscreenEnabled = false;
        document.exitFullscreen = undefined;
        document.documentElement.requestFullscreen = undefined;
        document.documentElement.webkitRequestFullscreen = () => {
            document.webkitFullscreenElement = document.documentElement;
            document.dispatch('webkitfullscreenchange');
            return Promise.resolve();
        };
        document.webkitExitFullscreen = () => {
            document.webkitFullscreenElement = null;
            document.dispatch('webkitfullscreenchange');
            return Promise.resolve();
        };
    }
    if (hasAriaNotify) {
        document.ariaNotify = (msg) => notifications.push(msg);
    }

    const Module = {};
    if (prevOnSyncFsError) Module.onSyncFsError = prevOnSyncFsError;
    if (prevOnSyncFsStatus) Module.onSyncFsStatus = prevOnSyncFsStatus;

    const windowListeners = new Map();
    const mutationCallbacks = [];
    const navigator = { onLine };
    const localStorageValues = new Map();
    const sessionStorageValues = new Map();
    const localStorage = {
        getItem(key) { return localStorageValues.has(key) ? localStorageValues.get(key) : null; },
        setItem(key, value) { localStorageValues.set(String(key), String(value)); },
        removeItem(key) { localStorageValues.delete(String(key)); },
    };
    if (musicDisabled) localStorage.setItem('openttd.music.enabled', '0');
    const sessionStorage = {
        getItem(key) { return sessionStorageValues.has(key) ? sessionStorageValues.get(key) : null; },
        setItem(key, value) { sessionStorageValues.set(String(key), String(value)); },
        removeItem(key) { sessionStorageValues.delete(String(key)); },
    };
    if (serviceWorkerImpl !== undefined) {
        navigator.serviceWorker = serviceWorkerImpl;
    }

    class MockMessageChannel {
        constructor() {
            const p1 = { onmessage: null, postMessage: (msg) => { if (p2.onmessage) p2.onmessage({ data: msg }); } };
            const p2 = { onmessage: null, postMessage: (msg) => { if (p1.onmessage) p1.onmessage({ data: msg }); } };
            this.port1 = p1;
            this.port2 = p2;
        }
    }

    const sandbox = {
        innerWidth,
        innerHeight,
        Module,
        document,
        navigator,
        screen: { orientation: { lock: () => Promise.resolve() } },
        localStorage,
        sessionStorage,
        crypto: webcrypto,
        TextEncoder,
        btoa: (value) => Buffer.from(value, 'binary').toString('base64'),
        HTMLDialogElement,
        MutationObserver: class { constructor(callback) { this.callback = callback; } observe() { mutationCallbacks.push(this.callback); } },
        AbortController,
        CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
        dispatchEvent(event) { for (const fn of windowListeners.get(event.type) || []) fn(event); },
        MessageChannel: MockMessageChannel,
        Blob,
        URL: Object.assign(URL, {
            createObjectURL: (blob) => {
                const url = `blob:mock-${createdDownloads.length}-${blob.size}`;
                return url;
            },
            revokeObjectURL: (url) => revokedUrls.push(url),
        }),
        location: {
            protocol,
            origin: `${protocol}//localhost`,
            pathname,
            hash,
            search: '',
            assigned: [],
            assign(url) { this.assigned.push(url); },
            reload: () => {
                if (onReload) onReload();
            },
        },
        addEventListener(type, fn) {
            if (!windowListeners.has(type)) windowListeners.set(type, []);
            windowListeners.get(type).push(fn);
        },
        setTimeout: (fn, ms) => {
            if (setTimeoutImpl) return setTimeoutImpl(fn, ms);
            if (ms === undefined || ms <= 1000) {
                fn();
                return 1;
            }
            return setTimeout(fn, ms);
        },
        clearTimeout: (id) => {
            if (id !== 1) clearTimeout(id);
        },
        console: { log() {}, warn() {}, error() {} },
    };
    if (mobileApi) sandbox.openttdMobile = mobileApi;
    if (musicApi) sandbox.openttdMusic = musicApi;
    if (turnstileApi) sandbox.turnstile = turnstileApi;
    if (storageApi) sandbox.openttdStorage = storageApi;
    if (fetchImpl) {
        sandbox.fetch = fetchImpl;
        sandbox.URL = Object.assign(class extends URL {}, sandbox.URL);
    }
    sandbox.window = sandbox;

    vm.runInContext(WEB_SHELL_SOURCE, vm.createContext(sandbox), { filename: WEB_SHELL_PATH });

    return {
        window: sandbox,
        screen: sandbox.screen,
        navigator,
        Module,
        elements,
        notifications,
        createdDownloads,
        revokedUrls,
        get: (id) => elements.get(id),
        document,
        localStorage,
        sessionStorage,
        triggerMutations: () => mutationCallbacks.forEach((callback) => callback()),
        dispatchWindow: (type, event = {}) => {
            for (const fn of windowListeners.get(type) || []) fn(event);
        },
    };
}

function attachBookmarksApi(env, initialView) {
    const storageKey = 'openttd.world_bookmarks.v1';
    let view = initialView;
    let nextId = 1;
    const scrollCalls = [];
    const readStore = () => {
        try { return JSON.parse(env.localStorage.getItem(storageKey) || '{}'); }
        catch { return {}; }
    };
    const writeStore = (store) => env.localStorage.setItem(storageKey, JSON.stringify(store));
    const api = {
        getWorldView: () => view,
        listBookmarks(worldKey) {
            const value = readStore()[worldKey];
            return Array.isArray(value) ? value : [];
        },
        addBookmark(worldKey, entry) {
            const store = readStore();
            const list = Array.isArray(store[worldKey]) ? store[worldKey] : [];
            const label = String(entry.label || '').trim().slice(0, 64) || `Tile (${entry.x}, ${entry.y})`;
            const duplicate = list.find((item) => item.tile === entry.tile);
            if (duplicate) duplicate.label = label;
            else list.push({ id: `bookmark-${nextId++}`, label, tile: entry.tile, x: entry.x, y: entry.y, createdAt: Date.now() });
            store[worldKey] = list;
            writeStore(store);
            return list;
        },
        removeBookmark(worldKey, id) {
            const store = readStore();
            store[worldKey] = (Array.isArray(store[worldKey]) ? store[worldKey] : []).filter((item) => item.id !== id);
            writeStore(store);
            return store[worldKey];
        },
        scrollToTile(tile) { scrollCalls.push(tile); return true; },
        setView(nextView) { view = nextView; },
        scrollCalls,
    };
    env.window.openttdBookmarks = api;
    return api;
}

function attachCompanyReserveApi(env, initialStatus) {
    const calls = [];
    const status = { ...initialStatus };
    env.window.openttdCompanyReserve = {
        getStatus: () => ({ ...status }),
        setReserve(amount) {
            calls.push(amount);
            status.cash_reserve = amount;
            status.spendable = Math.max(0, status.money - amount);
            return true;
        },
    };
    return { calls, status };
}

describe('os/emscripten/shell.html and CMakeLists.txt structure (Phase C1)', () => {
    test('init prefetches OpenMSX with the shared manifest unless music is saved off', async () => {
        const prefetched = [];
        let manifestFetches = 0;
        const api = { prefetchOpenMSX: ({ manifest }) => prefetched.push(manifest) };
        const env = loadWebShell({ musicApi: api, fetchImpl: async (url) => { if (!String(url).includes('build-manifest.json')) return { status: 404, ok: false, json: async () => ({}) }; manifestFetches++; return { status: 200, ok: true, json: async () => ({ build_id: 'prefetch-test' }) }; } });
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(prefetched.length, 1);
        assert.equal(prefetched[0].build_id, 'prefetch-test');
        assert.equal(manifestFetches, 1);

        const lateCalls = [];
        const lateEnv = loadWebShell({ fetchImpl: async () => ({ status: 200, json: async () => ({ build_id: 'late-prefetch' }) }) });
        lateEnv.window.openttdMusic = { prefetchOpenMSX: ({ manifest }) => lateCalls.push(manifest) };
        lateEnv.window.openttdWebShell.triggerOpenMsxPrefetch();
        lateEnv.window.openttdWebShell.triggerOpenMsxPrefetch();
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.deepEqual(lateCalls, [{ build_id: 'late-prefetch' }]);

        let skipped = 0;
        loadWebShell({ musicApi: { prefetchOpenMSX: () => skipped++ }, musicDisabled: true, fetchImpl: async () => ({ status: 200, json: async () => ({}) }) });
        assert.equal(skipped, 0);
    });
    test('cold OpenSFX waits for title audio, falls back, and cancels after Sound Off', async () => {
        const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
        const make = () => {
            const timers = [];
            const calls = [];
            let resolveTitle;
            const env = loadWebShell({
                musicApi: { whenTitleAudioReady: () => new Promise((resolve) => { resolveTitle = resolve; }) },
                fetchImpl: async () => ({ status: 200, json: async () => ({}) }),
                setTimeoutImpl: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
            });
            env.window.openttdAudio = { isOpenSfxCached: async () => false, enableOpenSFX: async (options) => { calls.push(options); return { ok: true }; } };
            env.Module.onRuntimeInitialized();
            return { env, calls, timers, resolveTitle: () => resolveTitle && resolveTitle() };
        };
        const waiting = make();
        await flush();
        assert.deepEqual(waiting.calls, []);
        assert.equal(waiting.timers.find((timer) => timer.ms === 3500) !== undefined, true);
        waiting.resolveTitle();
        await flush();
        assert.deepEqual(JSON.parse(JSON.stringify(waiting.calls)), [{ manifest: {}, priority: 'low' }]);
        waiting.timers.find((timer) => timer.ms === 3500).fn();
        await flush();
        assert.equal(waiting.calls.length, 1);

        const fallback = make();
        await flush();
        fallback.timers.find((timer) => timer.ms === 3500).fn();
        await flush();
        assert.deepEqual(JSON.parse(JSON.stringify(fallback.calls)), [{ manifest: {}, priority: 'low' }]);

        const cancelled = make();
        await flush();
        cancelled.env.get('btn-sound').dispatch('click');
        cancelled.env.localStorage.setItem('openttd.audio.enabled', '1');
        cancelled.resolveTitle();
        cancelled.timers.find((timer) => timer.ms === 3500).fn();
        await flush();
        assert.deepEqual(cancelled.calls, []);
    });
    test('includes preload hints, native boot progress, and mobile shell controls', () => {
        assert.match(SHELL_HTML_SOURCE, /<link rel="preload" href="openttd\.wasm" as="fetch" crossorigin fetchpriority="high">/);
        assert.match(SHELL_HTML_SOURCE, /<progress id="boot-progress" class="boot-progress" max="100" value="0"/);
        assert.match(SHELL_HTML_SOURCE, /id="btn-mobile-menu"[\s\S]*id="mobile-menu-drawer"/);
        assert.match(SHELL_HTML_SOURCE, /id="landscape-prompt"/);
    });

    test('mobile drawer opens and closes via button, Escape, backdrop, and secondary actions', () => {
        const env = loadWebShell({ mobileApi: { isTouchDevice: () => true } });
        const menu = env.get('btn-mobile-menu'), drawer = env.get('mobile-menu-drawer'), backdrop = env.get('mobile-menu-backdrop');
        menu.dispatch('click'); assert.equal(menu.getAttribute('aria-expanded'), 'true'); assert.equal(drawer.classList.contains('is-open'), true);
        env.document.dispatch('keydown', { key: 'Escape' }); assert.equal(menu.getAttribute('aria-expanded'), 'false');
        menu.dispatch('click'); backdrop.dispatch('click'); assert.equal(drawer.classList.contains('is-open'), false);
        menu.dispatch('click'); env.get('btn-bookmarks').dispatch('click'); assert.equal(menu.getAttribute('aria-expanded'), 'false');
    });

    test('narrow desktop drawer opens and focuses its close button', () => {
        const env = loadWebShell();
        env.get('btn-mobile-menu').dispatch('click');
        assert.equal(env.get('mobile-menu-drawer').classList.contains('is-open'), true);
        assert.equal(env.get('btn-close-mobile-menu').focused, true);
    });

    test('storage warning stays hidden until its inline warning display is active', () => {
        const env = loadWebShell({ mobileApi: { isTouchDevice: () => true } });
        const note = env.get('mobile-drawer-storage-note'), storage = env.get('filesystem');
        storage.style.display = '';
        env.get('btn-mobile-menu').dispatch('click');
        assert.equal(note.hidden, true);
        storage.style.display = 'inline-flex';
        env.triggerMutations();
        assert.equal(note.hidden, false);
    });

    test('mobile auto scale follows portrait and landscape heights', () => {
        for (const [innerWidth, innerHeight, expected] of [[390, 844, -150], [844, 390, -100]]) {
            const scales = [];
            const env = loadWebShell({ innerWidth, innerHeight, mobileApi: { isTouchDevice: () => true, setGuiScale: (value) => { scales.push(value); return 1; } } });
            env.Module.onRuntimeInitialized();
            assert.equal(scales[0], expected);
        }

        const scales = [];
        const env = loadWebShell({
            innerWidth: 844,
            innerHeight: 390,
            mobileApi: { isTouchDevice: () => true, setGuiScale: (value) => { scales.push(value); return value < 0 ? 150 : value; } },
        });
        env.localStorage.setItem('openttd.mobile.lastAutoScale', '150');
        env.Module.onRuntimeInitialized();
        assert.deepEqual(scales, [-100, 100]);

        const userScales = [];
        const userEnv = loadWebShell({
            innerWidth: 844,
            innerHeight: 390,
            mobileApi: { isTouchDevice: () => true, setGuiScale: (value) => { userScales.push(value); return value < 0 ? 200 : value; } },
        });
        userEnv.localStorage.setItem('openttd.mobile.lastAutoScale', '150');
        userEnv.Module.onRuntimeInitialized();
        assert.deepEqual(userScales, [-100]);
    });

    test('boot graphics progress uses byte totals and ignores status only updates', () => {
        const bootScript = SHELL_HTML_SOURCE.match(/var bootProgressLastPct = 0, bootProgressStage = 1[\s\S]*?\n      var Module =/)[0].replace(/\n      var Module =$/, '');
        const elements = new Map(['boot-progress', 'title', 'message', 'boot-progress-detail'].map((id) => [id, { value: 0, textContent: '' }]));
        const target = {};
        vm.runInNewContext(bootScript, { window: target, document: { getElementById: (id) => elements.get(id) } });
        target.openttdBootProgress.update({ stage: 'graphics', loadedBytes: 2621440, totalBytes: 5242880 });
        assert.equal(elements.get('boot-progress').value, 70);
        assert.match(elements.get('title').textContent, /^Step 2\/3 — Loading graphics/);
        assert.match(elements.get('boot-progress-detail').textContent, /OpenGFX 2\.5 \/ 5\.0 MB \(50%\)/);
        target.openttdBootProgress.update({ status: 'Running...' });
        assert.match(elements.get('title').textContent, /^Step 2\/3 — Loading graphics/);
        assert.match(elements.get('boot-progress-detail').textContent, /OpenGFX/);
    });

    test('landscape prompt dismisses and Enter requests fullscreen plus landscape lock', () => {
        const env = loadWebShell({ mobileApi: { isTouchDevice: () => true }, innerWidth: 390, innerHeight: 844 });
        assert.equal(env.get('landscape-prompt').hidden, false);
        env.get('btn-landscape-dismiss').dispatch('click'); assert.equal(env.sessionStorage.getItem('openttd.landscape.dismissed'), '1');
    });

    test('orientation lock waits for fullscreen to resolve', async () => {
        let resolveFullscreen;
        const calls = [];
        const env = loadWebShell({ mobileApi: { isTouchDevice: () => true } });
        env.screen.orientation.lock = (mode) => { calls.push(mode); return Promise.resolve(); };
        env.document.documentElement.requestFullscreen = () => new Promise((resolve) => { resolveFullscreen = resolve; });
        env.get('btn-landscape-enter').dispatch('click');
        assert.deepEqual(calls, []);
        resolveFullscreen();
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.deepEqual(calls, ['landscape']);
    });

    test('adds classic HUD sound/fullscreen controls and conditional canvas cursor rule', () => {
        assert.match(SHELL_HTML_SOURCE, /<div id="web-hud">[\s\S]*id="btn-sound"[^>]*>Sound: On<\/button>[\s\S]*id="btn-fullscreen"[^>]*>Fullscreen<\/button>/);
        assert.match(SHELL_HTML_SOURCE, /canvas\.emscripten\.ottd-cursor-active\s*\{\s*cursor:\s*none !important;/);
        assert.match(SHELL_HTML_SOURCE, /#fcf880/);
        assert.match(SHELL_HTML_SOURCE, /#101010/);
    });

    test('adds a hidden mobile placement bar with full-size touch targets', () => {
        assert.match(SHELL_HTML_SOURCE, /<div id="mobile-place-bar"[^>]*hidden>/);
        assert.match(SHELL_HTML_SOURCE, /id="mobile-place-label"/);
        assert.match(SHELL_HTML_SOURCE, /id="btn-place-confirm"[^>]*>Confirm<\/button>/);
        assert.match(SHELL_HTML_SOURCE, /id="btn-place-cancel"[^>]*>Cancel<\/button>/);
        assert.match(SHELL_HTML_SOURCE, /#btn-place-confirm\s*\{[^}]*min-height:\s*44px/s);
        assert.match(SHELL_HTML_SOURCE, /#btn-place-cancel\s*\{[^}]*min-height:\s*44px/s);
        assert.match(SHELL_HTML_SOURCE, /#mobile-place-bar\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
    });

    test('shows mobile placement controls only during placement preview', () => {
        let preview;
        let confirms = 0;
        let cancels = 0;
        const env = loadWebShell({ mobileApi: {
            isTouchDevice: () => true,
            onPlacementPreviewChange: callback => { preview = callback; },
            confirmPendingPlacement: () => { confirms++; },
            cancelPendingPlacement: () => { cancels++; },
        } });
        const bar = env.get('mobile-place-bar');
        assert.equal(bar.hidden, true);
        preview({ active: true });
        assert.equal(bar.hidden, false);
        env.get('btn-place-confirm').dispatch('click');
        env.get('btn-place-cancel').dispatch('click');
        assert.equal(confirms, 1);
        assert.equal(cancels, 1);
        preview({ active: false });
        assert.equal(bar.hidden, true);
    });

    test('sound button transitions Off → Loading → On → Off and reports unavailable OpenSFX', async () => {
        const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
        let resolveEnable;
        const env = loadWebShell({ fetchImpl: async () => ({ status: 200, json: async () => ({ optional_assets: { opensfx: {} } }) }) });
        env.localStorage.setItem('openttd.audio.enabled', '0');
        const muted = [];
        env.window.openttdAudio = {
            enableOpenSFX: () => new Promise((resolve) => { resolveEnable = resolve; }),
            setMuted: async (value) => { muted.push(value); },
        };
        const button = env.get('btn-sound');
        button.setAttribute('aria-pressed', 'false');
        button.dispatch('click');
        assert.equal(button.textContent, 'Sound: Loading…');
        await tick();
        resolveEnable({ ok: true, status: {} });
        await tick();
        assert.equal(button.textContent, 'Sound: On');
        assert.equal(button.getAttribute('aria-pressed'), 'true');
        button.dispatch('click');
        await tick();
        assert.deepEqual(muted, [true]);
        assert.equal(button.textContent, 'Sound: Off');
        assert.equal(button.getAttribute('aria-pressed'), 'false');

        const unavailable = loadWebShell({ fetchImpl: async () => ({ status: 200, json: async () => ({}) }) });
        unavailable.localStorage.setItem('openttd.audio.enabled', '0');
        unavailable.window.openttdAudio = { enableOpenSFX: async () => ({ ok: false, message: 'Audio unavailable (OpenSFX not staged).' }) };
        unavailable.get('btn-sound').setAttribute('aria-pressed', 'false');
        unavailable.get('btn-sound').dispatch('click');
        await tick();
        await tick();
        assert.equal(unavailable.get('btn-sound').textContent, 'Sound: Unavailable');
        assert.match(unavailable.get('btn-sound').title, /OpenSFX not staged/);
    });

    test('defaults OpenSFX on when preference is unset and keeps saved Off muted', async () => {
        const env = loadWebShell({ fetchImpl: async () => ({ status: 200, json: async () => ({ optional_assets: { opensfx: {} } }) }) });
        const enabled = [];
        env.window.openttdAudio = { enableOpenSFX: async () => { enabled.push(true); return { ok: true }; } };
        env.Module.onRuntimeInitialized();
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.deepEqual(enabled, [true]);
        assert.equal(env.get('btn-sound').textContent, 'Sound: On');
        assert.equal(env.get('btn-sound').getAttribute('aria-pressed'), 'true');

        const muted = [];
        const off = loadWebShell();
        off.localStorage.setItem('openttd.audio.enabled', '0');
        off.window.openttdAudio = { getStatus: () => ({ driver: 'sdl', paused: false }), setMuted: async value => muted.push(value) };
        off.Module.onRuntimeInitialized();
        assert.equal(off.get('btn-sound').textContent, 'Sound: Off');
        assert.deepEqual(muted, [true]);
    });

    test('hides fullscreen when iOS Safari has no fullscreen API', () => {
        const env = loadWebShell({ fullscreenEnabled: false, hasRequestFullscreen: false });
        assert.equal(env.get('btn-fullscreen').hidden, true);
    });

    test('supports webkit-only Safari fullscreen controls', () => {
        const env = loadWebShell({ webkitFullscreen: true, hasRequestFullscreen: false });
        const fullscreen = env.get('btn-fullscreen');
        assert.equal(fullscreen.hidden, false);
        fullscreen.dispatch('click');
        assert.equal(fullscreen.textContent, 'Exit fullscreen');
        fullscreen.dispatch('click');
        assert.equal(fullscreen.textContent, 'Fullscreen');
    });

    test('binds mobile touch controls, keyboard input, and narrow-screen GUI scale', async () => {
        const text = [], keys = [], scales = [], bridge = [], modes = [];
        let focusListener;
        let previewListener;
        let confirms = 0;
        let cancels = 0;
        const env = loadWebShell({ innerWidth: 390, innerHeight: 844,
            setTimeoutImpl: (fn, ms) => (ms === 0 ? setTimeout(fn, 0) : (fn(), 1)), mobileApi: {
            isTouchDevice: () => true,
            installCanvasTouchBridge: canvas => bridge.push(canvas.id),
            onTextFocusChange: callback => { focusListener = callback; },
            onPlacementPreviewChange: callback => { previewListener = callback; },
            confirmPendingPlacement: () => { confirms++; }, cancelPendingPlacement: () => { cancels++; },
            sendTextInput: value => text.push(value), sendKey: value => keys.push(value),
            setGuiScale: value => { scales.push(value); return 1; }, setTouchMode: value => modes.push(value),
        } });
        assert.equal(env.get('btn-touch-mode').hidden, false);
        assert.equal(env.get('btn-mobile-kbd').hidden, false);
        previewListener({ active: true });
        assert.equal(env.get('mobile-place-bar').hidden, false);
        env.get('btn-place-confirm').dispatch('click');
        env.get('btn-place-cancel').dispatch('click');
        assert.deepEqual([confirms, cancels], [1, 1]);
        previewListener({ active: false });
        assert.equal(env.get('mobile-place-bar').hidden, true);
        assert.deepEqual(bridge, ['canvas']);
        env.get('btn-touch-mode').dispatch('click');
        assert.equal(env.get('btn-touch-mode').textContent, 'Build');
        env.get('btn-touch-mode').dispatch('click');
        assert.deepEqual(modes, ['build', 'pan']);
        env.get('btn-mobile-kbd').dispatch('click');
        assert.equal(env.get('mobile-kbd-input').focused, true);
        focusListener(false);
        assert.equal(env.get('mobile-kbd-input').focused, false);
        const input = env.get('mobile-kbd-input');
        input.value = 'abc'; input.dispatch('input');
        let stopped = 0;
        let prevented = 0;
        input.dispatch('keydown', { key: 'Backspace', stopPropagation() { stopped++; }, preventDefault() { prevented++; } });
        input.dispatch('keydown', { key: 'Enter', stopPropagation() { stopped++; }, preventDefault() { prevented++; } });
        input.dispatch('keydown', { key: 'Escape', stopPropagation() { stopped++; }, preventDefault() { prevented++; } });
        input.dispatch('keydown', { key: 'Enter', isComposing: true, stopPropagation() { stopped++; }, preventDefault() { prevented++; } });
        input.dispatch('keydown', { key: 'Delete', stopPropagation() { stopped++; }, preventDefault() { prevented++; } });
        input.dispatch('keyup');
        let beforePrevented = 0;
        input.value = '\u200B';
        input.dispatch('beforeinput', { inputType: 'deleteContentBackward', preventDefault() { beforePrevented++; } });
        await new Promise((resolve) => setTimeout(resolve, 0));
        input.value = '\u200B';
        input.dispatch('beforeinput', { inputType: 'deleteContentBackward', preventDefault() { beforePrevented++; } });
        await new Promise((resolve) => setTimeout(resolve, 0));
        input.dispatch('keyup');
        input.value = '\u200B';
        input.dispatch('beforeinput', { inputType: 'deleteContentForward', preventDefault() { beforePrevented++; } });
        input.dispatch('keyup');
        input.value = '';
        input.dispatch('input');
        input.dispatch('keyup');
        input.value = '\u200B';
        input.dispatch('keydown', { key: 'Backspace', stopPropagation() {}, preventDefault() {} });
        input.dispatch('beforeinput', { inputType: 'deleteContentBackward', preventDefault() { beforePrevented++; } });
        input.value = '';
        input.dispatch('input');
        input.dispatch('keyup');
        assert.deepEqual(text, ['abc']);
        assert.deepEqual(keys, [1, 2, 3, 4, 1, 1, 4, 1, 1]);
        assert.equal(stopped, 4);
        assert.equal(prevented, 4);
        assert.equal(beforePrevented, 3);
        env.Module.onRuntimeInitialized();
        assert.deepEqual(scales, [-150]);
    });

    test('keeps a saved Sound: Off preference muted after SDL audio starts', async () => {
        const env = loadWebShell();
        const muted = [];
        env.localStorage.setItem('openttd.audio.enabled', '0');
        env.get('btn-sound').setAttribute('aria-pressed', 'false');
        env.window.openttdAudio = {
            getStatus: () => ({ driver: 'sdl', paused: false }),
            setMuted: async (value) => { muted.push(value); },
        };
        env.Module.onRuntimeInitialized();
        await Promise.resolve();
        assert.deepEqual(muted, [true]);
        assert.equal(env.get('btn-sound').textContent, 'Sound: Off');
        assert.equal(env.get('btn-sound').getAttribute('aria-pressed'), 'false');
    });

    test('turning Sound Off cancels automatic OpenSFX loading and keeps audio muted', async () => {
        let resolveEnable;
        const env = loadWebShell({ fetchImpl: async () => ({ status: 200, json: async () => ({}) }) });
        const muted = [];
        env.window.openttdAudio = {
            enableOpenSFX: () => new Promise(resolve => { resolveEnable = resolve; }),
            setMuted: async value => muted.push(value),
        };
        env.Module.onRuntimeInitialized();
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.equal(env.get('btn-sound').textContent, 'Sound: Loading…');
        env.get('btn-sound').dispatch('click');
        assert.equal(env.get('btn-sound').textContent, 'Sound: Off');
        assert.equal(env.localStorage.getItem('openttd.audio.enabled'), '0');
        resolveEnable({ ok: true });
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.equal(env.get('btn-sound').textContent, 'Sound: Off');
        assert.deepEqual(muted, [true, true]);
    });

    test('aborts pending Sound: Off mute retries after Sound: On is selected', () => {
        const preparePendingMute = (extra = {}) => {
            const timers = [];
            const env = loadWebShell({ ...extra, setTimeoutImpl: (fn) => { timers.push(fn); return timers.length; } });
            const muted = [];
            env.localStorage.setItem('openttd.audio.enabled', '0');
            env.window.openttdAudio = {
                getStatus: () => ({ driver: 'none', paused: false }),
                enableOpenSFX: () => new Promise(() => {}),
                setMuted: async (value) => { muted.push(value); },
            };
            env.Module.onRuntimeInitialized();
            assert.equal(timers.length, 1);
            return { env, muted, retry: timers.shift(), timers };
        };

        const preferenceCase = preparePendingMute();
        preferenceCase.env.localStorage.setItem('openttd.audio.enabled', '1');
        preferenceCase.retry();
        assert.deepEqual(preferenceCase.muted, []);
        assert.equal(preferenceCase.timers.length, 0);

        const clickCase = preparePendingMute({ fetchImpl: async () => ({ status: 200, json: async () => ({}) }) });
        clickCase.env.get('btn-sound').dispatch('click');
        assert.equal(clickCase.env.get('btn-sound').getAttribute('aria-busy'), 'true');
        clickCase.retry();
        assert.deepEqual(clickCase.muted, []);
        assert.equal(clickCase.timers.length, 0);
    });

    test('retries a failed build manifest fetch on the next Sound click', async () => {
        let fetchCount = 0;
        const env = loadWebShell({ fetchImpl: async (url) => {
            if (!String(url).includes('build-manifest.json')) return { status: 404, ok: false, json: async () => ({}) };
            fetchCount += 1;
            if (fetchCount === 1) throw new Error('temporary manifest failure');
            return { status: 200, json: async () => ({ optional_assets: { opensfx: {} } }) };
        } });
        env.window.openttdAudio = { enableOpenSFX: async () => ({ ok: true }) };
        const button = env.get('btn-sound');
        button.setAttribute('aria-pressed', 'false');
        button.dispatch('click');
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(button.textContent, 'Sound: Unavailable');
        button.dispatch('click');
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(fetchCount, 2);
        assert.equal(button.textContent, 'Sound: On');
    });

    test('fullscreen label follows fullscreenchange and canvas cursor follows modal dialogs', () => {
        const env = loadWebShell();
        const fullscreen = env.get('btn-fullscreen');
        fullscreen.dispatch('click');
        assert.equal(fullscreen.textContent, 'Exit fullscreen');
        assert.equal(fullscreen.getAttribute('aria-pressed'), 'true');
        fullscreen.dispatch('click');
        assert.equal(fullscreen.textContent, 'Fullscreen');
        assert.equal(fullscreen.getAttribute('aria-pressed'), 'false');

        const canvas = env.get('canvas');
        assert.equal(canvas.classList.contains('ottd-cursor-active'), true);
        env.window.openttdWebShell.openDialog();
        assert.equal(canvas.classList.contains('ottd-cursor-active'), false);
        env.window.openttdWebShell.closeDialog();
        assert.equal(canvas.classList.contains('ottd-cursor-active'), true);
        assert.equal(canvas.focused, true);
    });

    test('bookmarks dialog disables title-screen entry and isolates saved locations by world', () => {
        const titleEnv = loadWebShell();
        attachBookmarksApi(titleEnv, { in_game: false, world_key: '', stations: [] });
        titleEnv.get('btn-bookmarks').dispatch('click');
        assert.equal(titleEnv.get('bookmarks-dialog').open, true);
        assert.equal(titleEnv.get('bookmark-add-btn').disabled, true);
        assert.equal(titleEnv.get('bookmark-label-input').disabled, true);
        assert.match(titleEnv.get('bookmarks-world-meta').textContent, /Start or load a game/);
        assert.match(titleEnv.get('bookmarks-feedback').textContent, /Start or load a game/);

        const env = loadWebShell();
        const firstWorld = {
            in_game: true,
            world_key: '00112233-44556677-256x256',
            center_tile: 99,
            center_x: 9,
            center_y: 6,
            stations: [{ id: 7, name: 'North Yard', tile: 133, x: 13, y: 8 }],
        };
        const api = attachBookmarksApi(env, firstWorld);
        const storageKey = 'openttd.world_bookmarks.v1';
        const savedList = env.get('bookmarks-list');
        const findRow = (list, label) => list.children.find((row) => row.children.some((child) => child.textContent === label));
        const findButton = (row, label) => row.children.find((child) => child.tagName === 'BUTTON' && child.textContent === label);

        env.get('btn-bookmarks').dispatch('click');
        assert.equal(env.get('bookmark-add-btn').disabled, false);
        assert.equal(env.get('bookmark-label-input').disabled, false);
        env.get('bookmark-label-input').value = 'Central Hub';
        env.get('bookmark-add-form').dispatch('submit', { preventDefault() {} });
        assert.equal(env.get('bookmarks-feedback').textContent, 'Bookmark saved.');
        let stored = JSON.parse(env.localStorage.getItem(storageKey));
        assert.equal(stored[firstWorld.world_key][0].label, 'Central Hub');
        assert.equal(stored[firstWorld.world_key][0].tile, 99);

        const stationRow = findRow(env.get('bookmarks-stations-list'), 'North Yard');
        assert.ok(stationRow);
        findButton(stationRow, 'Pin').dispatch('click');
        stored = JSON.parse(env.localStorage.getItem(storageKey));
        assert.equal(stored[firstWorld.world_key].some((item) => item.label === 'North Yard' && item.tile === 133), true);

        const centralRow = findRow(savedList, 'Central Hub');
        assert.ok(centralRow);
        findButton(centralRow, 'Delete').dispatch('click');
        assert.equal(api.listBookmarks(firstWorld.world_key).some((item) => item.label === 'Central Hub'), false);
        assert.equal(env.get('bookmarks-feedback').textContent, 'Bookmark deleted.');

        env.get('bookmarks-close-btn').dispatch('click');
        const secondWorld = {
            in_game: true,
            world_key: '8899aabb-ccddeeff-128x128',
            center_tile: 12,
            center_x: 3,
            center_y: 4,
            stations: [],
        };
        api.setView(secondWorld);
        env.get('btn-bookmarks').dispatch('click');
        assert.equal(env.get('bookmarks-world-meta').textContent, 'Viewport (3, 4) · Map 128×128');
        assert.equal(env.get('bookmarks-world-meta').title, 'World key: 8899aabb-ccddeeff-128x128');
        assert.equal(api.listBookmarks(secondWorld.world_key).length, 0);
        env.get('bookmark-label-input').value = 'Second World Depot';
        env.get('bookmark-add-form').dispatch('submit', { preventDefault() {} });
        stored = JSON.parse(env.localStorage.getItem(storageKey));
        assert.equal(stored[secondWorld.world_key][0].label, 'Second World Depot');
        assert.equal(stored[firstWorld.world_key].some((item) => item.label === 'North Yard'), true);

        env.get('bookmarks-close-btn').dispatch('click');
        api.setView(firstWorld);
        env.get('btn-bookmarks').dispatch('click');
        const pinnedRow = findRow(savedList, 'North Yard');
        assert.ok(pinnedRow);
        findButton(pinnedRow, 'Go to').dispatch('click');
        assert.deepEqual(api.scrollCalls, [133]);
        assert.equal(env.get('bookmarks-dialog').open, false);
    });

    test('company reserve controls track company status and submit, clear, and validate amounts', () => {
        const titleEnv = loadWebShell();
        attachCompanyReserveApi(titleEnv, { in_game: false, has_company: false, money: 0, cash_reserve: 0, spendable: 0 });
        titleEnv.get('btn-bookmarks').dispatch('click');
        assert.equal(titleEnv.get('company-reserve-section').hidden, false);
        assert.equal(titleEnv.get('company-reserve-input').disabled, true);
        assert.equal(titleEnv.get('company-reserve-set-btn').disabled, true);
        assert.equal(titleEnv.get('company-reserve-clear-btn').disabled, true);
        assert.equal(titleEnv.get('company-reserve-summary').textContent, 'Join or start a company to configure a protected cash reserve.');

        const spectatorEnv = loadWebShell();
        attachCompanyReserveApi(spectatorEnv, { in_game: true, has_company: false, money: 0, cash_reserve: 0, spendable: 0 });
        spectatorEnv.get('btn-bookmarks').dispatch('click');
        assert.equal(spectatorEnv.get('company-reserve-set-btn').disabled, true);

        const env = loadWebShell();
        const api = attachCompanyReserveApi(env, { in_game: true, has_company: true, company_id: 2, money: 800000, cash_reserve: 150000, spendable: 650000 });
        env.get('btn-bookmarks').dispatch('click');
        assert.equal(env.get('company-reserve-input').disabled, false);
        assert.equal(env.get('company-reserve-input').value, '150000');
        assert.equal(env.get('company-reserve-summary').textContent, 'Cash: £800,000 · Reserve: £150,000 · Spendable: £650,000');

        env.get('company-reserve-input').value = '250000';
        env.get('company-reserve-form').dispatch('submit', { preventDefault() {} });
        assert.deepEqual(api.calls, [250000]);
        assert.equal(env.get('company-reserve-summary').textContent, 'Cash: £800,000 · Reserve: £250,000 · Spendable: £550,000');

        env.get('company-reserve-clear-btn').dispatch('click');
        assert.deepEqual(api.calls, [250000, 0]);
        assert.equal(env.get('company-reserve-summary').textContent, 'Cash: £800,000 · Reserve: £0 · Spendable: £800,000');

        env.get('company-reserve-input').value = '-1';
        env.get('company-reserve-form').dispatch('submit', { preventDefault() {} });
        assert.equal(env.get('bookmarks-feedback').dataset.kind, 'error');
        assert.match(env.get('bookmarks-feedback').textContent, /integer between 0 and 1000000000/);
        env.get('company-reserve-input').value = '1000000001';
        env.get('company-reserve-form').dispatch('submit', { preventDefault() {} });
        assert.equal(env.get('bookmarks-feedback').dataset.kind, 'error');
        assert.deepEqual(api.calls, [250000, 0]);
    });

    test('browser shortcut guard skips editable controls and every open dialog', () => {
        const env = loadWebShell();
        const keyEvent = (key, extra = {}) => {
            let prevented = false;
            env.dispatchWindow('keydown', { key, ctrlKey: true, preventDefault() { prevented = true; }, ...extra });
            return prevented;
        };
        env.document.activeElement = env.get('canvas');
        assert.equal(keyEvent('s'), true);
        assert.equal(keyEvent('F3', { ctrlKey: false }), true);
        env.document.activeElement = env.get('import-sav-input');
        assert.equal(keyEvent('s'), false);
        env.document.activeElement = env.get('canvas');
        env.get('newgrf-join-dialog').open = true;
        assert.equal(keyEvent('f'), false);
        env.get('newgrf-join-dialog').open = false;
        let middlePrevented = false;
        env.get('canvas').dispatch('mousedown', { button: 1, preventDefault() { middlePrevented = true; } });
        assert.equal(middlePrevented, true);
    });

    test('loads web_shell.js after inline Module and before {{{ SCRIPT }}}, and copies it in CMake', () => {
        const moduleScriptIdx = SHELL_HTML_SOURCE.indexOf("<script type='text/javascript'>");
        const webShellIdx = SHELL_HTML_SOURCE.indexOf('<script src="web_shell.js"></script>');
        const emscriptenIdx = SHELL_HTML_SOURCE.indexOf('{{{ SCRIPT }}}');
        assert.ok(moduleScriptIdx !== -1);
        assert.ok(webShellIdx > moduleScriptIdx);
        assert.ok(emscriptenIdx > webShellIdx);

        assert.match(CMAKE_SOURCE, /os\/emscripten\/web_shell\.js/);
        assert.match(CMAKE_SOURCE, /add_custom_target\(openttd_web_shell/);
        assert.match(CMAKE_SOURCE, /add_dependencies\(openttd openttd_web_shell\)/);
    });

    test('exposes the music button and secure lobby overlay messaging', () => {
        assert.match(SHELL_HTML_SOURCE, /<button id="btn-music"/);
        assert.match(SHELL_HTML_SOURCE, /<dialog id="lobby-overlay-dialog"[\s\S]*?<iframe id="lobby-overlay-frame"[^>]*loading="lazy"/);

        let reloadCount = 0;
        const env = loadWebShell({ onReload: () => { reloadCount += 1; } });
        const lobby = env.window.openttdLobby;
        assert.ok(lobby);
        assert.equal(lobby.open(), true);
        assert.equal(env.get('lobby-overlay-frame').src, '/lobby?embed=1');
        assert.equal(lobby.isOpen(), true);
        lobby.close();
        assert.equal(lobby.isOpen(), false);

        const frame = env.get('lobby-overlay-frame');
        const send = (origin, data) => env.dispatchWindow('message', { origin, source: frame.contentWindow, data });
        send('https://foreign.example', { type: 'openttd:close-lobby' });
        assert.equal(lobby.isOpen(), false);
        lobby.open();
        send('https://foreign.example', { type: 'openttd:join-room', url: '/builds/room-a' });
        send('https://localhost', { type: 'openttd:join-room', url: '/lobby/admin' });
        send('https://localhost', { type: 'openttd:join-room', url: '//foreign.example/builds/room-a' });
        assert.deepEqual(env.window.location.assigned, []);
        send('https://localhost', { type: 'openttd:close-lobby' });
        assert.equal(lobby.isOpen(), false);
        lobby.open();
        send('https://localhost', { type: 'openttd:join-room', url: '/builds/test/openttd.html#room=room_a' });
        assert.deepEqual(env.window.location.assigned, ['https://localhost/builds/test/openttd.html#room=room_a']);
        assert.equal(reloadCount, 1);
        for (const url of [
            '/builds/room-a',
            '/builds/test/openttd.html',
            '/builds/test/openttd.html#room=bad.room',
            '/builds/test/openttd.html?x=1#room=room_a',
            '/builds/../test/openttd.html#room=room_a',
        ]) send('https://localhost', { type: 'openttd:join-room', url });
        assert.equal(env.window.location.assigned.length, 1);

        const inviteEnv = loadWebShell({ hash: '#invite=abc123' });
        assert.equal(inviteEnv.window.openttdLobby.isOpen(), true);
        assert.equal(inviteEnv.get('lobby-overlay-frame').src, '/lobby?embed=1#invite=abc123');
    });

    test('follows native modal dialog and Modern Web accessibility/CSS requirements', () => {
        assert.match(
            SHELL_HTML_SOURCE,
            /<dialog[^>]*id="saves-dialog"[^>]*aria-labelledby="saves-dialog-title"[^>]*closedby="any"/
        );
        assert.doesNotMatch(SHELL_HTML_SOURCE, /<dialog[^>]*role="dialog"/);
        assert.doesNotMatch(SHELL_HTML_SOURCE, /<dialog[^>]*aria-modal=/);
        assert.match(SHELL_HTML_SOURCE, /<h1 id="saves-dialog-title">Local Saves &amp; Storage<\/h1>/);
        assert.match(SHELL_HTML_SOURCE, /<dialog id="bookmarks-dialog" closedby="any" aria-labelledby="bookmarks-dialog-title">/);
        assert.match(SHELL_HTML_SOURCE, /<h1 id="bookmarks-dialog-title">World Bookmarks &amp; Company Reserve<\/h1>/);
        assert.match(SHELL_HTML_SOURCE, /<header id="browser-topbar">[\s\S]*id="filesystem"[\s\S]*id="save-hud"/);
        assert.match(SHELL_HTML_SOURCE, /#browser-topbar\s*\{[^}]*height:\s*30px;[^}]*position:\s*fixed;[^}]*top:\s*0;[^}]*z-index:\s*5/);
        assert.match(SHELL_HTML_SOURCE, /#save-hud\s*\{\s*align-items:\s*center;\s*background:\s*transparent;[^}]*position:\s*static/);
        assert.match(SHELL_HTML_SOURCE, /canvas\.emscripten\s*\{[^}]*height:\s*calc\(100% - var\(--hud-height\) - env\(safe-area-inset-top, 0px\)\)[^}]*left:\s*0[^}]*top:\s*calc\(var\(--hud-height\) \+ env\(safe-area-inset-top, 0px\)\)/);
        assert.match(SHELL_HTML_SOURCE, /onWarningFs:\s*function\(\)[\s\S]*filesystem-dismiss-btn[\s\S]*filesystemWarningTimer/);
        assert.doesNotMatch(SHELL_HTML_SOURCE, /\.innerHTML/);
        assert.doesNotMatch(WEB_SHELL_SOURCE, /\.innerHTML/);
        assert.match(SHELL_HTML_SOURCE, /<button id="bookmarks-close-btn" type="button" class="btn-secondary btn-small" aria-label="Close">×<\/button>\s*<h1 id="bookmarks-dialog-title">/);
        assert.doesNotMatch(SHELL_HTML_SOURCE, /bookmarks-footer-close-btn/);
        assert.match(WEB_SHELL_SOURCE, /if \(bookmarksFooterCloseBtn && typeof bookmarksFooterCloseBtn\.addEventListener === 'function'\)/);
        assert.match(SHELL_HTML_SOURCE, /placeholder="Bookmark name"/);
        assert.match(SHELL_HTML_SOURCE, /dialog::backdrop\s*\{[^}]*background:\s*rgba\(0,\s*0,\s*0,\s*0\.30\)/);
        assert.match(SHELL_HTML_SOURCE, /::-webkit-scrollbar-button\s*\{[^}]*height:\s*14px;[^}]*width:\s*14px/);
        assert.match(SHELL_HTML_SOURCE, /<section id="company-reserve-section" class="company-reserve-section"/);
        assert.match(SHELL_HTML_SOURCE, /id="company-reserve-input" type="number" min="0" max="1000000000" step="1000"/);
        assert.match(SHELL_HTML_SOURCE, /id="bookmarks-feedback" class="feedback" role="status"/);
        assert.match(SHELL_HTML_SOURCE, /id="bookmarks-dialog"[\s\S]*id="bookmarks-sr-status"[^>]*aria-live="polite"[\s\S]*<\/dialog>/);
        assert.match(SHELL_HTML_SOURCE, /#bookmarks-dialog \.bookmarks-dialog-body\s*\{[^}]*scrollbar-width:\s*auto;[^}]*scrollbar-color:\s*auto/);
        assert.match(SHELL_HTML_SOURCE, /#bookmarks-dialog \.bookmarks-dialog-body::-webkit-scrollbar\s*\{\s*width:\s*14px/);
        assert.match(SHELL_HTML_SOURCE, /<button[^>]*id="saves-close-btn"[^>]*autofocus/);
        assert.match(SHELL_HTML_SOURCE, /<div id="sr-status"[^>]*aria-live="polite"/);
        assert.match(SHELL_HTML_SOURCE, /<div id="dialog-sr-status"[^>]*aria-live="polite"[^>]*aria-atomic="true"/);
        assert.ok(
            SHELL_HTML_SOURCE.indexOf('id="dialog-sr-status"') > SHELL_HTML_SOURCE.indexOf('<dialog id="saves-dialog"') &&
            SHELL_HTML_SOURCE.indexOf('id="dialog-sr-status"') < SHELL_HTML_SOURCE.indexOf('</dialog>')
        );
        assert.match(SHELL_HTML_SOURCE, /Last synced \(this session\)/);
        assert.match(SHELL_HTML_SOURCE, /GPLv2/);
        assert.match(SHELL_HTML_SOURCE, /Offline status/);

        // Visual polish scroll affordances (V-M01, V-L01).
        assert.match(SHELL_HTML_SOURCE, /\.saves-list\s*\{[^}]*scrollbar-gutter:\s*stable/);
        assert.match(SHELL_HTML_SOURCE, /\.saves-list\s*\{[^}]*scrollbar-width:\s*thin/);
        assert.match(SHELL_HTML_SOURCE, /\.saves-list\s*\{[^}]*scrollbar-color:\s*#6b7d93\s+#18212b/);
        assert.match(SHELL_HTML_SOURCE, /\.dialog-body\s*\{[^}]*scrollbar-gutter:\s*stable/);
        assert.match(SHELL_HTML_SOURCE, /\.dialog-footer\s*\{[^}]*box-shadow:\s*0 -6px 14px rgba\(0,\s*0,\s*0,\s*0\.35\)/);
        assert.match(SHELL_HTML_SOURCE, /id="saves-scroll-hint"/);

        // Mandatory dialog CSS invariants.
        assert.match(SHELL_HTML_SOURCE, /dialog:modal\s*\{[^}]*overscroll-behavior:\s*contain/);
        assert.match(SHELL_HTML_SOURCE, /dialog::backdrop\s*\{[^}]*overflow:\s*hidden[^}]*overscroll-behavior:\s*contain/);
        assert.match(SHELL_HTML_SOURCE, /dialog#saves-dialog\[open\]\s*\{[^}]*display:\s*flex/);
        // Must not set overflow: hidden or position: fixed on html/body.
        const bodyRule = /body\s*\{([^}]*)\}/.exec(SHELL_HTML_SOURCE);
        assert.ok(bodyRule);
        assert.doesNotMatch(bodyRule[1], /overflow\s*:\s*hidden|position\s*:\s*fixed/);
        assert.doesNotMatch(SHELL_HTML_SOURCE, /html\s*\{[^}]*(overflow\s*:\s*hidden|position\s*:\s*fixed)/);
    });
});

describe('Phase O authentication gate', () => {
    const response = (data, status = 200) => ({ status, ok: status >= 200 && status < 300, json: async () => data });
    test('requires account and opens a locked gate when cookie session is unauthorized', async () => {
        const env = loadWebShell({ fetchImpl: async (url) => url === '/api/config'
            ? response({ auth: { require_account: true } }) : response({}, 401) });
        await env.window.openttdWebShell.initAuthGate();
        assert.equal(env.get('auth-gate-dialog').open, true);
        assert.equal(env.window.openttdWebShell.getAuthState().locked, true);
        let prevented = false;
        env.get('auth-gate-dialog').dispatch('cancel', { preventDefault() { prevented = true; } });
        assert.equal(prevented, true);
    });

    test('hides registration controls and keeps the auth gate in login mode when registration is disabled', async () => {
        const env = loadWebShell({ fetchImpl: async (url) => url === '/api/config'
            ? response({ auth: { require_account: true, registration_enabled: false } }) : response({}, 401) });
        await env.window.openttdWebShell.initAuthGate();
        assert.equal(env.get('btn-auth-tab-register').hidden, true);
        assert.equal(env.get('btn-cloud-register').hidden, true);
        env.get('btn-auth-tab-register').dispatch('click');
        assert.equal(env.get('auth-gate-confirm-group').hidden, true);
        assert.equal(env.get('btn-auth-gate-submit').textContent, 'Sign In');
    });

    test('guest auth gate can close without reopening', () => {
        const env = loadWebShell({ fetchImpl: async () => response({ auth: { require_account: false } }) });
        env.window.openttdWebShell.initAuthGate();
        env.window.openttdWebShell.openAuthGate();
        const dialog = env.get('auth-gate-dialog');
        assert.equal(env.window.openttdWebShell.getAuthState().locked, false);
        assert.equal(env.get('btn-auth-gate-close').hidden, false);
        dialog.close();
        assert.equal(dialog.open, false);
    });

    test('guest mode restores cookie profile and leaves gate closed when unauthorized', async () => {
        const user = { user_id: 'u-guest', username: 'Mira', display_name: 'Mira', account_type: 'registered' };
        const signedIn = loadWebShell({ fetchImpl: async (url) => url === '/api/config' ? response({ auth: { require_account: false } }) : response({ user }) });
        await signedIn.window.openttdWebShell.initAuthGate();
        assert.equal(signedIn.window.openttdWebShell.getAuthState().user.username, 'Mira');
        assert.equal(signedIn.get('auth-gate-dialog').open, false);
        const signedOut = loadWebShell({ fetchImpl: async (url) => url === '/api/config' ? response({ auth: { require_account: false } }) : response({}, 401) });
        await signedOut.window.openttdWebShell.initAuthGate();
        assert.equal(signedOut.window.openttdWebShell.getAuthState().user, null);
        assert.equal(signedOut.get('auth-gate-dialog').open, false);
    });

    test('expired cloud auth clears cached signed-in profile', () => {
        const env = loadWebShell({ fetchImpl: async () => response({ auth: { require_account: false } }) });
        const user = { user_id: 'u-expired', username: 'Mira', display_name: 'Mira', account_type: 'registered' };
        env.localStorage.setItem('openttd.auth.profile', JSON.stringify(user));
        env.window.openttdWebShell.handleCloudAuthExpired('expired');
        assert.equal(env.window.openttdWebShell.getAuthState().user, null);
        assert.equal(env.get('hud-account-badge').hidden, true);
        assert.equal(env.localStorage.getItem('openttd.auth.profile'), null);
    });

    test('register validates confirmation and stores only a non-secret profile', async () => {
        const calls = [];
        const env = loadWebShell({ fetchImpl: async (url, options = {}) => { if (url === '/api/auth/register' || url === '/api/auth/login') calls.push({ url, options }); return response({ user: { user_id: 'u-1', username: 'Mira', display_name: 'Mira', account_type: 'registered' } }, 201); } });
        env.window.openttdWebShell.setAuthGateMode('register');
        env.get('auth-gate-username').value = 'Mira'; env.get('auth-gate-password').value = 'correct horse'; env.get('auth-gate-password-confirm').value = 'no match';
        await env.window.openttdWebShell.handleAuthGateSubmit({ preventDefault() {} });
        assert.equal(calls.length, 0);
        assert.equal(env.get('auth-gate-feedback').textContent, 'Passwords do not match.');
        env.get('auth-gate-password-confirm').value = 'correct horse';
        await env.window.openttdWebShell.handleAuthGateSubmit({ preventDefault() {} });
        assert.equal(JSON.parse(calls[0].options.body).password_confirm, 'correct horse');
        assert.equal(calls[0].options.credentials, 'same-origin');
        const profile = JSON.parse(env.localStorage.getItem('openttd.auth.profile'));
        assert.deepEqual(profile, { user_id: 'u-1', username: 'Mira', display_name: 'Mira', account_type: 'registered', cached_at: profile.cached_at });
        assert.equal(JSON.stringify(profile).includes('correct horse'), false);
        assert.equal(env.sessionStorage.getItem('openttd.lobby.session'), null);
    });

    test('renders Turnstile explicitly, resets after submit, and rerenders after tab switch', async () => {
        const renders = [], resets = [], removes = [], calls = [];
        const turnstile = { render(_target, options) { renders.push(options); return `widget-${renders.length}`; }, reset(id) { resets.push(id); }, remove(id) { removes.push(id); } };
        const user = { user_id: 'u-ts', username: 'Mira', display_name: 'Mira', account_type: 'registered' };
        const env = loadWebShell({ turnstileApi: turnstile, fetchImpl: async (url, options = {}) => {
            if (url === '/api/config') return response({ auth: { require_account: true, turnstile_enabled: true, turnstile_site_key: 'site-key' } });
            if (url === '/api/auth/me') return response({}, 401);
            if (url === '/api/auth/register' || url === '/api/auth/login') calls.push({ url, options });
            return response({ user }, 201);
        } });
        await env.window.openttdWebShell.initAuthGate();
        assert.equal(renders.length, 1);
        assert.equal(renders[0].action, 'login');
        assert.equal(renders[0].sitekey, 'site-key');
        env.get('btn-auth-tab-register').dispatch('click');
        assert.ok(removes.includes('widget-1'));
        assert.equal(renders.length, 2);
        assert.equal(renders[1].action, 'register');
        env.get('auth-gate-username').value = 'Mira';
        env.get('auth-gate-password').value = 'correct horse';
        env.get('auth-gate-password-confirm').value = 'correct horse';
        renders[1].callback('challenge-token');
        await env.window.openttdWebShell.handleAuthGateSubmit({ preventDefault() {} });
        assert.equal(JSON.parse(calls[0].options.body).turnstile_token, 'challenge-token');
        assert.deepEqual(resets, ['widget-2']);
    });

    test('uses a cached profile for offline solo and shows the sign-in notice without one', async () => {
        const cached = { user_id: 'u-cache', username: 'Mira', display_name: 'Mira', account_type: 'registered' };
        const withProfile = loadWebShell({ onLine: false });
        withProfile.localStorage.setItem('openttd.auth.profile', JSON.stringify(cached));
        await withProfile.window.openttdWebShell.initAuthGate();
        assert.equal(withProfile.window.openttdWebShell.getAuthState().offlineSolo, true);
        assert.equal(withProfile.get('hud-account-badge').textContent, 'Offline: Mira');
        const withoutProfile = loadWebShell({ onLine: false });
        await withoutProfile.window.openttdWebShell.initAuthGate();
        assert.match(withoutProfile.get('auth-gate-offline-text').textContent, /sign in once while online/i);
        assert.equal(withoutProfile.get('auth-gate-dialog').open, true);
    });

    test('global sign out clears profile and session storage', async () => {
        const user = { user_id: 'u-out', username: 'Mira', display_name: 'Mira', account_type: 'registered' };
        const env = loadWebShell({ fetchImpl: async (url) => url === '/api/config' ? response({ auth: { require_account: true } }) : response({ user }) });
        env.localStorage.setItem('openttd.auth.profile', JSON.stringify(user));
        env.sessionStorage.setItem('openttd.lobby.session', JSON.stringify({ token: 'secret', user }));
        await env.window.openttdWebShell.handleGlobalSignOut();
        assert.equal(env.localStorage.getItem('openttd.auth.profile'), null);
        assert.equal(env.sessionStorage.getItem('openttd.lobby.session'), null);
        assert.equal(env.window.openttdWebShell.getAuthState().user, null);
    });

    test('auth gate blocks SDL events, reopens while locked, and shell IDs are unique', async () => {
        const env = loadWebShell({ fetchImpl: async (url) => url === '/api/config' ? response({ auth: { require_account: true } }) : response({}, 401) });
        await env.window.openttdWebShell.initAuthGate();
        env.window.openttdWebShell.openAuthGate();
        const dialog = env.get('auth-gate-dialog');
        for (const type of ['keydown', 'keyup', 'keypress']) { let stopped = false; dialog.dispatch(type, { stopPropagation() { stopped = true; } }); assert.equal(stopped, true); }
        dialog.close();
        assert.equal(dialog.open, true);
        const ids = [...SHELL_HTML_SOURCE.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
        assert.equal(ids.length, new Set(ids).size, 'shell.html must not contain duplicate IDs');
    });

    test('sign out preserves signed-in state on network errors and 500, clears on 200 and 401', async () => {
        const user = { user_id: 'u-out', username: 'Mira', display_name: 'Mira', account_type: 'registered' };
        for (const failure of ['network', 500]) {
            const env = loadWebShell({ fetchImpl: async (url) => { if (url === '/api/config') return response({ auth: { require_account: true } }); if (url === '/api/auth/me') return response({ user }); if (url === '/api/auth/logout') { if (failure === 'network') throw new Error('offline'); return response({}, 500); } return response({}); } });
            await env.window.openttdWebShell.initAuthGate();
            await env.window.openttdWebShell.handleGlobalSignOut();
            assert.equal(env.window.openttdWebShell.getAuthState().user.username, 'Mira');
            assert.ok(env.localStorage.getItem('openttd.auth.profile'));
        }
        for (const status of [200, 401]) {
            const env = loadWebShell({ fetchImpl: async (url) => url === '/api/config' ? response({ auth: { require_account: true } }) : url === '/api/auth/me' ? response({ user }) : response({}, status) });
            await env.window.openttdWebShell.initAuthGate();
            await env.window.openttdWebShell.handleGlobalSignOut();
            assert.equal(env.window.openttdWebShell.getAuthState().user, null);
            assert.equal(env.localStorage.getItem('openttd.auth.profile'), null);
        }
    });

    test('room save download sends invite header and delays URL revocation; title state hides room save section', async () => {
        async function waitFor(predicate, timeoutMs = 1000) {
            const deadline = Date.now() + timeoutMs;
            while (!predicate()) {
                if (Date.now() >= deadline) throw new Error('Timed out waiting for condition');
                await new Promise((resolve) => setTimeout(resolve, 0));
            }
        }
        const calls = [], timers = [];
        const env = loadWebShell({ setTimeoutImpl: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, fetchImpl: async (url, options = {}) => {
            calls.push({ url, options });
            if (url.endsWith('/manifest')) return response({ room_id: 'room_a', build_id: 'build-a', world_generation: 1, preset_revision: 1 });
            if (url.endsWith('/save')) return { ok: true, status: 200, headers: { get: () => '' }, blob: async () => new Blob(['save']) };
            return response({});
        } });
        env.window.openttdNewGRF = { prepareRoomJoin: async () => ({ canProceed: true, phase: 'consent', items: [], dependencies: [], totalDownloadCount: 0, totalDownloadBytes: 0, quota: { status: 'available' } }) };
        env.window.openttdRoomManifest = { buildJoinPlan: async () => ({ room_id: 'room_a', build_id: 'build-a', world_generation: 1, preset_revision: 1 }) };
        const join = env.window.openttdWebShell.startLobbyRoomJoin('room_a', { apiBase: '', inviteToken: 'invite-test' });
        await waitFor(() => env.window.openttdWebShell.getNewGrfJoinState().phase === 'consent');
        assert.equal(await env.window.openttdWebShell.downloadCurrentRoomSave(), true);
        const saveCall = calls.find((call) => call.url.endsWith('/save'));
        assert.equal(saveCall.options.credentials, 'same-origin');
        assert.deepEqual({ ...saveCall.options.headers }, { 'X-Room-Invite': 'invite-test' });
        assert.equal(timers.some((timer) => timer.ms === 1000), true);
        assert.equal(env.revokedUrls.length, 0);
        env.window.openttdWebShell.setRoomHudState(null);
        assert.equal(env.get('room-save-section').hidden, true);
        env.window.openttdWebShell.cancelNewGrfJoin();
        await join;
    });
});

describe('os/emscripten/web_shell.js controller behavior (Phase C1)', () => {
    test('isolates SDL2 window listeners without manual Esc/Tab traps and handles light-dismiss fallback properly', () => {
        // When closedBy is supported, no pointerdown/pointerup fallback is attached.
        const nativeEnv = loadWebShell({ hasClosedBy: true });
        const nativeDlg = nativeEnv.get('saves-dialog');
        assert.equal(nativeDlg.listeners.has('pointerdown'), false);
        assert.equal(nativeDlg.listeners.has('pointerup'), false);

        // Return value is reset on close.
        nativeEnv.get('saves-open-btn').dispatch('click');
        assert.equal(nativeDlg.open, true);

        // All 6 events stop propagation on both #saves-dialog (when open) and #save-hud without preventDefault() (L5).
        const hud = nativeEnv.get('save-hud');
        for (const evtName of ['keydown', 'keyup', 'keypress', 'mousedown', 'mouseup', 'wheel']) {
            let dlgStopped = false;
            let dlgPrevented = false;
            nativeDlg.dispatch(evtName, {
                key: 'Escape',
                stopPropagation() { dlgStopped = true; },
                preventDefault() { dlgPrevented = true; },
            });
            assert.equal(dlgStopped, true, `dialog ${evtName}`);
            assert.equal(dlgPrevented, false, `dialog ${evtName}`);

            let hudStopped = false;
            let hudPrevented = false;
            hud.dispatch(evtName, {
                stopPropagation() { hudStopped = true; },
                preventDefault() { hudPrevented = true; },
            });
            assert.equal(hudStopped, true, `hud ${evtName}`);
            assert.equal(hudPrevented, false, `hud ${evtName}`);
        }
        assert.equal(nativeDlg.open, true);

        nativeDlg.returnValue = 'saved';
        nativeDlg.close();
        assert.equal(nativeDlg.returnValue, '');

        // When dialog is closed, dialog events must not stop propagation.
        let closedStopped = false;
        nativeDlg.dispatch('keydown', { stopPropagation() { closedStopped = true; } });
        assert.equal(closedStopped, false);

        // When closedBy is absent, bounding-rect pointerdown/pointerup light-dismiss closes only outside clicks.
        const fbEnv = loadWebShell({ hasClosedBy: false });
        const fbDlg = fbEnv.get('saves-dialog');
        assert.equal(fbDlg.listeners.has('pointerdown'), true);
        assert.equal(fbDlg.listeners.has('pointerup'), true);

        fbEnv.window.openttdWebShell.openDialog();
        // Inside click stays open.
        fbDlg.dispatch('pointerdown', { clientX: 200, clientY: 200 });
        fbDlg.dispatch('pointerup', { clientX: 200, clientY: 200 });
        assert.equal(fbDlg.open, true);
        // Drag from inside to outside stays open.
        fbDlg.dispatch('pointerdown', { clientX: 200, clientY: 200 });
        fbDlg.dispatch('pointerup', { clientX: 10, clientY: 10 });
        assert.equal(fbDlg.open, true);
        // Click outside dialog rect closes it.
        fbDlg.dispatch('pointerdown', { clientX: 10, clientY: 10 });
        fbDlg.dispatch('pointerup', { clientX: 10, clientY: 10 });
        assert.equal(fbDlg.open, false);
    });

    test('uses document.ariaNotify when available and routes fallback to #dialog-sr-status when modal open (L5)', () => {
        const ariaEnv = loadWebShell({ hasAriaNotify: true });
        ariaEnv.window.openttdWebShell.announce('Hello SR');
        assert.deepEqual(ariaEnv.notifications, ['Hello SR']);
        assert.equal(ariaEnv.get('sr-status').textContent, '');
        assert.equal(ariaEnv.get('dialog-sr-status').textContent, '');

        const fallbackEnv = loadWebShell({ hasAriaNotify: false });
        fallbackEnv.window.openttdWebShell.announce('Fallback closed');
        assert.equal(fallbackEnv.get('sr-status').textContent, 'Fallback closed');
        assert.equal(fallbackEnv.get('dialog-sr-status').textContent, '');

        fallbackEnv.window.openttdWebShell.openDialog();
        fallbackEnv.window.openttdWebShell.announce('Fallback open');
        assert.equal(fallbackEnv.get('dialog-sr-status').textContent, 'Fallback open');
        assert.equal(fallbackEnv.get('sr-status').textContent, 'Fallback closed');
    });

    test('renders honest HUD states, tab lock banner, reload button, and lock phase error handling', () => {
        let reloaded = false;
        const chainedErrors = [];
        const env = loadWebShell({
            onReload: () => { reloaded = true; },
            prevOnSyncFsError: (err, phase) => chainedErrors.push({ err, phase }),
        });

        // H3: While state === 'loading', all import controls start disabled.
        assert.equal(env.get('btn-import-save').disabled, true);
        assert.equal(env.get('import-sav-input').disabled, true);
        assert.equal(env.get('import-meta-input').disabled, true);
        assert.equal(env.get('import-blocked-note').hidden, false);

        env.Module.onSyncFsStatus({
            state: 'saved',
            phase: 'save',
            lastSavedAt: '2026-12-27T10:00:00.000Z',
            persisted: true,
            usageBytes: 2048,
            quotaBytes: 10485760,
            tabLocked: false,
            loadFailed: false,
            buildId: 'test-b1',
        });
        assert.equal(env.get('save-hud-label').textContent, 'Synced locally');
        assert.equal(env.get('save-hud-dot').dataset.state, 'saved');
        assert.equal(env.get('storage-build-id').textContent, 'test-b1');
        assert.equal(env.get('btn-request-persist').disabled, true);
        assert.equal(env.get('tab-lock-banner').hidden, true);
        assert.equal(env.get('btn-import-save').disabled, false);
        assert.equal(env.get('import-sav-input').disabled, false);
        assert.equal(env.get('import-meta-input').disabled, false);

        env.Module.onSyncFsStatus({
            state: 'locked',
            phase: 'lock',
            tabLocked: true,
            loadFailed: false,
            lockOwnerReleased: false,
            lockReason: 'other_tab',
        });
        assert.equal(env.get('save-hud-label').textContent, 'Read-only (other tab)');
        assert.equal(env.get('tab-lock-banner').hidden, false);
        assert.equal(env.get('btn-import-save').disabled, true);
        assert.equal(env.get('import-sav-input').disabled, true);
        assert.equal(env.get('import-meta-input').disabled, true);
        assert.match(env.get('tab-lock-text').textContent, /read-only/i);

        env.Module.onSyncFsStatus({
            state: 'locked',
            phase: 'lock',
            tabLocked: true,
            loadFailed: false,
            lockOwnerReleased: true,
        });
        assert.match(env.get('tab-lock-text').textContent, /has closed/i);
        env.get('btn-reload-lock').dispatch('click');
        assert.equal(reloaded, true);

        // Lock error updates #syncfs-error cleanly; save error delegates to previous hook.
        env.Module.onSyncFsError(new Error('locked'), 'lock');
        assert.equal(env.get('syncfs-error').dataset.phase, 'lock');
        assert.match(env.get('syncfs-error').textContent, /Read-only tab/i);
        assert.equal(chainedErrors.length, 0);

        env.Module.onSyncFsError(new Error('disk'), 'save');
        assert.equal(chainedErrors.length, 1);
        assert.equal(chainedErrors[0].phase, 'save');
    });

    test('renders save list safely, exports .sav + .meta.json, imports new slot, and requests persistence', async () => {
        const exportedCalls = [];
        const importCalls = [];
        let statusState = {
            state: 'ready',
            phase: 'load',
            persisted: false,
            usageBytes: 1024,
            quotaBytes: 1048576,
            tabLocked: false,
            loadFailed: false,
            buildId: 'c1-test',
        };
        let savePersisted = false;
        const storageApi = {
            getStatus: () => ({ ...statusState }),
            requestPersistence: async () => {
                statusState = { ...statusState, persisted: true };
                return { ...statusState };
            },
            listSaves: () => [
                {
                    name: '<img src=x>.sav',
                    path: '/home/web_user/.openttd/save/<img src=x>.sav',
                    folder: 'save',
                    sizeBytes: 2048,
                    codec: 'zstd',
                    mtime: Date.UTC(2026, 11, 27, 10, 0, 0),
                    persisted: savePersisted,
                },
            ],
            exportSave: async (p) => {
                exportedCalls.push(p);
                return {
                    filename: 'safe.sav',
                    bytes: new Uint8Array([79, 84, 84, 83]),
                    metadata: { schema: 1, codec: 'zstd' },
                };
            },
            importSave: async (name, bytes, meta) => {
                importCalls.push({ name, bytes, meta });
                return {
                    ok: true,
                    filename: 'cool_imported_1.sav',
                    codec: 'lzma',
                    sizeBytes: bytes.byteLength,
                    warnings: ['Save build_id differs.'],
                };
            },
        };

        const env = loadWebShell({ storageApi });
        assert.equal(env.get('storage-persisted-text').textContent, 'Browser may remove saved games');
        const list = env.get('saves-list');
        assert.equal(list.children.length, 1);
        const row = list.children[0];
        const nameSpan = row.children[0].children[0].children[0];
        // The hostile filename remains plain text.
        assert.equal(nameSpan.textContent, '<img src=x>.sav');
        assert.equal(nameSpan.children.length, 0);
        assert.equal(row.children[0].children.some((el) => /In memory only/.test(el.textContent)), true);

        env.get('saves-dialog').open = true;
        savePersisted = true;
        env.window.openttdWebShell.handleStatus({ state: 'saved' });
        const refreshedRow = env.get('saves-list').children[0];
        assert.equal(refreshedRow.children[0].children.some((el) => /In memory only/.test(el.textContent)), false);
        assert.equal(refreshedRow.children[0].children[1].children.some((el) => /Saved locally/.test(el.textContent)), true);

        // Export .sav and .meta.json buttons work.
        const actions = row.children[1];
        actions.children[0].dispatch('click');
        await new Promise((r) => setTimeout(r, 10));
        actions.children[1].dispatch('click');
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(exportedCalls.length, 2);
        assert.equal(env.createdDownloads.length, 2);
        assert.equal(env.createdDownloads[0].download, 'safe.sav');
        assert.equal(env.createdDownloads[1].download, 'safe.sav.meta.json');
        assert.equal(env.revokedUrls.length, 2);

        // Request persistence updates status and disables button.
        await env.window.openttdWebShell.handleRequestPersist();
        assert.equal(env.get('btn-request-persist').disabled, true);
        assert.match(env.get('persist-feedback').textContent, /granted/i);

        // Import into new slot displays filename & warnings.
        env.get('import-sav-input').files = [{
            name: 'cool.sav',
            arrayBuffer: async () => new Uint8Array([79, 84, 84, 88]).buffer,
        }];
        env.get('import-meta-input').files = [{
            name: 'cool.meta.json',
            text: async () => '{"schema":1}',
        }];
        await env.window.openttdWebShell.handleImportClick();
        assert.equal(importCalls.length, 1);
        assert.equal(importCalls[0].name, 'cool.sav');
        assert.equal(importCalls[0].meta, '{"schema":1}');
        assert.match(env.get('import-status').textContent, /cool_imported_1\.sav/);
        assert.equal(env.get('import-warnings').hidden, false);
        assert.equal(env.get('import-warnings').children.length, 1);

        // M4: Rejects empty .sav, >128 MiB .sav, and >1 MiB .meta.json BEFORE reading into memory.
        let readCalls = 0;
        env.get('import-sav-input').files = [{
            name: 'empty.sav',
            size: 0,
            arrayBuffer: async () => { readCalls += 1; return new ArrayBuffer(0); },
        }];
        await env.window.openttdWebShell.handleImportClick();
        assert.equal(readCalls, 0);
        assert.match(env.get('import-status').textContent, /empty/i);

        env.get('import-sav-input').files = [{
            name: 'huge.sav',
            size: 128 * 1024 * 1024 + 1,
            arrayBuffer: async () => { readCalls += 1; return new ArrayBuffer(0); },
        }];
        await env.window.openttdWebShell.handleImportClick();
        assert.equal(readCalls, 0);
        assert.match(env.get('import-status').textContent, /128 MiB/);

        env.get('import-sav-input').files = [{
            name: 'ok.sav',
            size: 16,
            arrayBuffer: async () => { readCalls += 1; return new Uint8Array(16).buffer; },
        }];
        env.get('import-meta-input').files = [{
            name: 'huge.meta.json',
            size: 1024 * 1024 + 1,
            text: async () => { readCalls += 1; return '{}'; },
        }];
        await env.window.openttdWebShell.handleImportClick();
        assert.equal(readCalls, 0);
        assert.match(env.get('import-status').textContent, /1 MiB/);

        // V-M01: Scroll hint appears only when saves.length > 4.
        assert.equal(env.get('saves-scroll-hint').hidden, true);
        const manySaves = Array.from({ length: 5 }, (_, i) => ({
            name: `s${i}.sav`,
            path: `/home/web_user/.openttd/save/s${i}.sav`,
            folder: 'save',
            sizeBytes: 1024,
            codec: 'zstd',
            mtime: i,
        }));
        const envMany = loadWebShell({
            storageApi: {
                getStatus: () => ({ ...statusState }),
                listSaves: () => manySaves,
            },
        });
        assert.equal(envMany.get('saves-scroll-hint').hidden, false);
        assert.match(envMany.get('saves-scroll-hint').textContent, /Scroll list to see all 5 saves/);

        // Clicking canvas resumes focus only when dialog is closed.
        const canvas = env.get('canvas');
        env.window.openttdWebShell.openDialog();
        canvas.dispatch('click');
        assert.equal(canvas.focused, false);
        env.window.openttdWebShell.closeDialog();
        canvas.dispatch('click');
        assert.equal(canvas.focused, true);
    });
});

describe('PWA manifest, shell.html metadata, CMake staging, and honest offline UI (Phase C3)', () => {
    test('manifest.webmanifest, shell.html head tags, footer, and CMakeLists.txt match C3 spec', () => {
        const manifestPath = path.join(REPO_ROOT, 'os/emscripten/manifest.webmanifest');
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        assert.equal(manifest.name, 'OpenTTD Overhaul (JGRPP Web)');
        assert.equal(manifest.short_name, 'OpenTTD Overhaul');
        assert.equal(manifest.start_url, './openttd.html');
        assert.equal(manifest.scope, './');
        assert.equal(manifest.display, 'standalone');
        assert.equal(manifest.background_color, '#1b2128');
        assert.equal(manifest.theme_color, '#25303b');
        assert.deepEqual(
            manifest.icons.map((i) => [i.src, i.sizes, i.type]),
            [
                ['./icons/openttd-128.png', '128x128', 'image/png'],
                ['./icons/openttd-256.png', '256x256', 'image/png'],
                ['./icons/openttd-512.png', '512x512', 'image/png'],
            ]
        );
        for (const sz of [128, 256, 512]) {
            assert.equal(fs.existsSync(path.join(REPO_ROOT, `media/openttd.${sz}.png`)), true);
        }

        assert.match(SHELL_HTML_SOURCE, /<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=overlays-content">/);
        assert.match(SHELL_HTML_SOURCE, /<meta name="theme-color" content="#25303b">/);
        assert.match(SHELL_HTML_SOURCE, /<link rel="manifest" href="manifest\.webmanifest">/);
        assert.match(SHELL_HTML_SOURCE, /<link rel="icon" type="image\/png" href="icons\/openttd-128\.png">/);
        assert.match(SHELL_HTML_SOURCE, /Clears cached engine &amp; OpenGFX files only/);
        assert.match(SHELL_HTML_SOURCE, /OpenGFX 7\.1 \(GPLv2\)/);
        assert.match(SHELL_HTML_SOURCE, /<a id="source-code-link" href="https:\/\/github\.com\/haikalthrq\/OpenTTD-Overhaul" target="_blank" rel="noopener noreferrer">Source Code \(GPLv2\)<\/a>/);
        assert.match(SHELL_HTML_SOURCE, /<a href="THIRD_PARTY_NOTICES\.txt" target="_blank" rel="noopener noreferrer">Third-Party Notices<\/a>/);

        assert.match(CMAKE_SOURCE, /os\/emscripten\/sw\.js/);
        assert.match(CMAKE_SOURCE, /os\/emscripten\/manifest\.webmanifest/);
        assert.match(CMAKE_SOURCE, /os\/emscripten\/THIRD_PARTY_NOTICES\.txt/);
        assert.match(CMAKE_SOURCE, /media\/openttd\.\$\{ICON_SIZE\}\.png/);
        assert.match(CMAKE_SOURCE, /OPTION_EMSCRIPTEN_REQUIRE_ZSTD/);
        assert.match(CMAKE_SOURCE, /LINK_DEPENDS[\s\S]*os\/emscripten\/pre\.js[\s\S]*os\/emscripten\/shell\.html/);
    });

    test('reports Offline Ready only when SW active + engine cached + baseset cached or local, and handles warm/clear/network', async () => {
        const sentTypes = [];
        let swState = {
            ok: true,
            swActive: true,
            engineReady: true,
            basesetReady: false,
            missingCoreAssets: [],
        };
        let localBaseset = false;
        let persistentBaseset = false;

        const controller = {
            postMessage(msg, ports) {
                sentTypes.push(msg.type);
                const reply = ports[0];
                if (msg.type === 'GET_OFFLINE_STATUS') {
                    reply.postMessage({ ...swState });
                } else if (msg.type === 'WARM_CACHE') {
                    swState = { ok: true, swActive: true, engineReady: true, basesetReady: true, missingCoreAssets: [] };
                    reply.postMessage({ ...swState });
                } else if (msg.type === 'CLEAR_CACHE') {
                    swState = { ok: true, swActive: true, engineReady: false, basesetReady: false, missingCoreAssets: ['openttd.html'] };
                    reply.postMessage({ ok: true, deletedCaches: ['openttd-engine-b1', 'openttd-baseset-opengfx-7.1'] });
                }
            },
        };

        const swMock = {
            controller,
            register: async () => ({ active: controller }),
            addEventListener() {},
        };

        const env = loadWebShell({
            serviceWorkerImpl: swMock,
            storageApi: {
                getStatus: () => ({ state: 'ready', buildId: 'c3-test' }),
                hasLocalBaseset: () => localBaseset,
                hasPersistentBaseset: () => persistentBaseset,
            },
        });
        await new Promise((r) => setImmediate(r));

        // SW active + engineReady, but NO baseset cached or persisted => NOT Offline Ready.
        assert.equal(env.window.openttdWebShell.computeOfflineReady(swState).offlineReady, false);
        assert.match(env.get('offline-status-text').textContent, /Not ready offline yet/i);
        assert.equal(env.get('offline-hud-badge').hidden, true);

        // M7: Volatile MEMFS alone (hasLocalBaseset=true, hasPersistentBaseset=false) MUST NOT count as Offline Ready!
        localBaseset = true;
        persistentBaseset = false;
        await env.window.openttdWebShell.refreshOfflineStatus();
        assert.equal(env.window.openttdWebShell.computeOfflineReady(swState).offlineReady, false);
        assert.match(env.get('offline-baseset-text').textContent, /Session only/i);
        assert.equal(env.get('offline-hud-badge').hidden, true);

        // Persistent baseset in IDBFS satisfies requirement #3.
        persistentBaseset = true;
        await env.window.openttdWebShell.refreshOfflineStatus();
        assert.equal(env.window.openttdWebShell.computeOfflineReady(swState).offlineReady, true);
        assert.match(env.get('offline-status-text').textContent, /Offline Ready/i);
        assert.equal(env.get('offline-hud-badge').hidden, false);
        assert.equal(env.get('offline-hud-badge').textContent, 'Offline Ready');
        assert.equal(env.get('offline-hud-badge').dataset.state, 'ready');

        // V-L02: Network offline event shows distinct "Playing Offline" badge (sky-blue offline-ready vs amber offline).
        env.navigator.onLine = false;
        env.dispatchWindow('offline');
        assert.equal(env.get('offline-network-text').textContent, 'Offline');
        assert.equal(env.get('offline-hud-badge').textContent, 'Playing Offline');
        assert.equal(env.get('offline-hud-badge').dataset.state, 'offline-ready');

        // WARM_CACHE updates status & shows honest feedback.
        localBaseset = false;
        persistentBaseset = false;
        await env.window.openttdWebShell.handleWarmCache();
        assert.match(env.get('offline-feedback').textContent, /verified/i);
        assert.equal(env.window.openttdWebShell.computeOfflineReady(swState).offlineReady, true);

        // CLEAR_CACHE deletes managed caches, updates honest status, and reassures saves are intact.
        await env.window.openttdWebShell.handleClearCache();
        assert.match(env.get('offline-feedback').textContent, /Cleared 2 cache\(s\).*not deleted/i);
        assert.match(env.get('offline-status-text').textContent, /Not ready offline yet/i);
        assert.equal(env.get('offline-hud-badge').dataset.state, 'offline');
        assert.equal(env.get('offline-hud-badge').textContent, 'Playing Offline');
        assert.ok(sentTypes.includes('WARM_CACHE'));
        assert.ok(sentTypes.includes('CLEAR_CACHE'));

        // Partial engine cache is never reported as Offline Ready.
        const partial = { swActive: true, engineReady: false, basesetReady: true, missingCoreAssets: ['openttd.wasm'] };
        assert.equal(env.window.openttdWebShell.computeOfflineReady(partial).offlineReady, false);
    });
});

describe('os/emscripten/web_shell.js Round 3 regression gates', () => {
    test('L-R2-4: lock messaging names the actual reason and only blames another tab when true', () => {
        const cases = [
            ['locks_unavailable', 'Read-only (lock unavailable)', /Web Locks/],
            ['bfcache', 'Read-only (reload needed)', /back\/forward cache/],
            ['released', 'Read-only (lock released)', /released its save lock/],
        ];
        for (const [lockReason, label, detail] of cases) {
            const env = loadWebShell({
                storageApi: { getStatus: () => ({ state: 'locked', tabLocked: true, lockReason }) },
            });
            env.Module.onSyncFsStatus({ state: 'locked', phase: 'lock', tabLocked: true, lockReason });
            env.Module.onSyncFsError(new Error('locked'), 'lock');
            assert.equal(env.get('save-hud-label').textContent, label);
            for (const id of ['tab-lock-text', 'syncfs-error', 'sr-status']) {
                assert.match(env.get(id).textContent, detail, `${lockReason} ${id}`);
                assert.doesNotMatch(env.get(id).textContent, /another browser tab/i, `${lockReason} ${id}`);
            }
        }
    });

    test('M-R2-9: footer source link binds to the manifest https archive only', async () => {
        const commit = 'a'.repeat(40);
        const url = `https://github.com/haikalthrq/OpenTTD-Overhaul/archive/${commit}.tar.gz`;
        const load = async (source) => {
            const env = loadWebShell({
                fetchImpl: async () => ({ status: 200, json: async () => ({ corresponding_source: source }) }),
            });
            await new Promise((r) => setImmediate(r));
            return env.get('source-code-link');
        };
        const bound = await load({ commit, url });
        assert.equal(bound.href, url);
        assert.match(bound.title, /aaaaaaaaaaaa/);
        assert.match(bound.textContent, /GPLv2, aaaaaaaaaaaa/);

        const repo = 'https://github.com/haikalthrq/OpenTTD-Overhaul';
        for (const bad of [
            'javascript:alert(1)',
            `${repo}/archive/refs/tags/v1.tar.gz`,
            `${repo}/releases/download/v1/source.tar.gz`,
            `${repo}/releases/download/${commit}/setup.exe`,
            `${repo}/archive/${'b'.repeat(40)}.tar.gz`,
            `${url}#x`,
            url.replace('https://', 'https://u:p@'),
        ]) {
            assert.equal((await load({ commit, url: bad })).href, undefined, bad);
        }
        assert.equal((await load({ url })).href, undefined, 'commit is required');
        assert.match(SHELL_HTML_SOURCE, /<a id="source-code-link" /);
    });
});

describe('os/emscripten/web_shell.js Round 5 regression gates', () => {
    test('L-R5-2: a dirty development build is not labelled as exact source', async () => {
        const commit = 'a'.repeat(40);
        const url = `https://example.com/${commit}.tar.gz`;
        const env = loadWebShell({
            fetchImpl: async () => ({
                status: 200,
                json: async () => ({ corresponding_source: { commit, url, dirty_working_tree: true } }),
            }),
        });
        await new Promise((r) => setImmediate(r));
        const link = env.get('source-code-link');
        assert.equal(link.href, url);
        assert.match(link.textContent, /^Base Commit Source \(Dev Dirty Build/);
        assert.match(link.title, /not the exact source/);
    });

    test('M-R4-4: footer link rejects commits embedded in longer mixed-case hex', async () => {
        const commit = 'a'.repeat(40);
        for (const token of [`${commit}A`, `F${commit}`]) {
            const url = `https://example.com/${token}.tar.gz`;
            const env = loadWebShell({
                fetchImpl: async () => ({ status: 200, json: async () => ({ corresponding_source: { commit, url } }) }),
            });
            await new Promise((r) => setImmediate(r));
            assert.equal(env.get('source-code-link').href, undefined, url);
        }
    });
});

describe('os/emscripten/web_shell.js NewGRF 1-click consent modal (Phase D2)', () => {
    const tick = () => new Promise(resolve => setImmediate(resolve));
    const plan = (overrides = {}) => ({
        manifest: { room_id: 'room', world_generation: 2, preset_revision: 3 },
        buildCheck: { matched: true }, classification: { summary: { installed: 1, manual_only: 0 } },
        items: [], dependencies: [], totalDownloadCount: 0, totalDownloadBytes: 0,
        quota: { status: 'ok', availableBytes: 2048, quotaBytes: 4096, requiredBytes: 1024 },
        canProceed: true, blockReason: null, ...overrides,
    });
    const item = { grfid: 'abcd', engine_md5: '1234567890', name: 'Train', status: 'missing', source: 'bananas', license_ref: 'GPLv2', resolvedBytes: 2048 };
    test('native dialog, progress, live region and CSS', () => {
        const markup = SHELL_HTML_SOURCE.match(/<dialog id="newgrf-join-dialog"[\s\S]*?<\/dialog>/)[0];
        assert.ok(markup.indexOf('id="newgrf-failure-section"') < markup.indexOf('id="newgrf-summary-section"'));
        assert.ok(markup.indexOf('id="newgrf-progress-section"') < markup.indexOf('id="newgrf-summary-section"'));
        assert.match(markup, /aria-labelledby="newgrf-dialog-title" closedby="closerequest"/);
        assert.match(markup, /NewGRF synchronization/);
        assert.doesNotMatch(markup, /role="dialog"|aria-modal=/);
        assert.match(markup, /<label[^>]*for="newgrf-progress-bar"/);
        assert.match(markup, /<progress id="newgrf-progress-bar"[^>]*><\/progress>/);
        assert.match(markup, /id="newgrf-sr-status"[^>]*aria-live="polite"/);
        assert.match(SHELL_HTML_SOURCE, /dialog#newgrf-join-dialog\[open\]\s*\{\s*display:\s*flex/);
        assert.match(SHELL_HTML_SOURCE, /progress\.newgrf-progress::-webkit-progress-value/);
        assert.match(SHELL_HTML_SOURCE, /progress\.newgrf-progress::-moz-progress-bar/);
    });
    test('scroll cue tracks remaining content and manual errors are localized', async () => {
        const markup = SHELL_HTML_SOURCE.match(/<dialog id="newgrf-join-dialog"[\s\S]*?<\/dialog>/)[0];
        assert.match(markup, /<div class="dialog-body">[\s\S]*?<\/div>\s*<div id="newgrf-scroll-cue"[^>]*>[^<]*<\/div>/);
        assert.match(markup, /id="newgrf-scroll-cue"[^>]*>[\s\S]*?<\/div>\s*<div class="dialog-footer newgrf-footer">/);
        const env = loadWebShell();
        const body = env.get('newgrf-join-dialog').querySelector('.dialog-body');
        body.scrollHeight = 500; body.clientHeight = 200; body.scrollTop = 0;
        env.window.openttdNewGRF = { prepareRoomJoin: async () => plan({ canProceed: false, blockReason: 'manual_required', error: 'Manual import required' }) };
        const done = env.window.openttdWebShell.openNewGrfJoinDialog({}, {}); await tick();
        assert.equal(env.get('newgrf-scroll-cue').hidden, false);
        assert.equal(env.get('newgrf-failure-summary').textContent, 'One or more required NewGRFs cannot be downloaded automatically and must be imported locally or fixed.');
        body.scrollTop = 300; body.dispatch('scroll');
        assert.equal(env.get('newgrf-scroll-cue').hidden, true);
        env.window.openttdWebShell.cancelNewGrfJoin(); await done;
    });
    test('renders empty, package, manual, build and quota previews', async () => {
        const cases = [
            [plan(), e => { assert.equal(e.get('newgrf-confirm-btn').textContent, 'Join game'); assert.equal(e.get('newgrf-summary-size').textContent, 'No download required'); assert.match(e.get('newgrf-package-list').children[0].textContent, /No NewGRFs required for this server/); }],
            [plan({ items: [item], dependencies: [{ name: 'Dependency' }], totalDownloadCount: 1, totalDownloadBytes: 2048 }), e => { assert.equal(e.get('newgrf-package-list').children[0].children[2].dataset.status, 'missing'); assert.equal(e.get('newgrf-deps-section').hidden, false); assert.match(e.get('newgrf-summary-size').textContent, /2.0 KiB/); assert.match(e.get('newgrf-summary-storage').textContent, /2\.0 KiB available of 4\.0 KiB.*including save headroom/); assert.equal(e.get('newgrf-room-meta').textContent, 'Server room · World Generation #2 · Preset Revision 3'); }],
            [plan({ items: [{ ...item, source: 'private', status: 'manual_only' }], canProceed: false, blockReason: 'manual_required' }), e => { assert.equal(e.get('newgrf-confirm-btn').disabled, true); assert.match(e.get('newgrf-summary-sources').textContent, /private/); assert.match(e.get('newgrf-package-list').children[0].children[3].textContent, /private/); assert.equal(e.get('newgrf-failure-summary').textContent, 'One or more required NewGRFs cannot be downloaded automatically and must be imported locally or fixed.'); }],
            [plan({ canProceed: false, blockReason: 'build_mismatch', buildCheck: { redirectUrl: '/build/' } }), e => { assert.equal(e.get('newgrf-build-mismatch-banner').hidden, false); assert.equal(e.get('newgrf-build-redirect-link').hidden, false); assert.equal(e.get('newgrf-confirm-btn').disabled, true); }],
            [plan({ canProceed: false, blockReason: 'quota_insufficient', quota: { status: 'insufficient', shortfallBytes: 100 } }), e => { assert.equal(e.get('newgrf-quota-banner').hidden, false); assert.equal(e.get('newgrf-confirm-btn').disabled, true); }],
        ];
        for (const [preview, check] of cases) {
            const env = loadWebShell(); env.window.openttdNewGRF = { prepareRoomJoin: async () => preview };
            const finished = env.window.openttdWebShell.openNewGrfJoinDialog(preview.manifest, {}); await tick(); check(env);
            env.window.openttdWebShell.cancelNewGrfJoin(); assert.equal((await finished).action, 'cancelled');
        }
    });
    test('executes progress and completes', async () => {
        const env = loadWebShell(); let calls = 0;
        env.window.openttdNewGRF = { prepareRoomJoin: async () => plan({ totalDownloadCount: 1 }), executeRoomJoin: async (_p, o) => { calls++; o.onProgress({ stage: 'download', percent: null }); assert.equal(env.get('newgrf-progress-bar').value, ''); o.onProgress({ stage: 'download', percent: 50 }); assert.equal(env.get('newgrf-progress-bar').value, 50); return { ok: true }; } };
        const done = env.window.openttdWebShell.openNewGrfJoinDialog({}, {}); await tick(); await env.window.openttdWebShell.confirmNewGrfJoin();
        assert.equal((await done).action, 'completed'); assert.equal(calls, 1); assert.equal(env.get('newgrf-join-dialog').open, false); assert.equal(env.get('newgrf-progress-bar').attributes.tabindex, undefined);
    });
    test('button and Escape abort active work', async () => {
        for (const escape of [false, true]) {
            const env = loadWebShell(); let signal;
            env.window.openttdNewGRF = { prepareRoomJoin: async () => plan(), executeRoomJoin: (_p, o) => new Promise(resolve => { signal = o.signal; signal.addEventListener('abort', () => resolve({ cancelled: true, stage: 'cancelled' })); }) };
            const done = env.window.openttdWebShell.openNewGrfJoinDialog({}, {}); await tick(); const executing = env.window.openttdWebShell.confirmNewGrfJoin();
            let prevented = false; if (escape) env.get('newgrf-join-dialog').dispatch('cancel', { preventDefault() { prevented = true; } }); else env.get('newgrf-cancel-btn').dispatch('click');
            assert.equal(signal.aborted, true); if (escape) assert.equal(prevented, true); await executing; assert.equal((await done).action, 'cancelled');
        }
    });
    test('failure preserves downloads, manual import and retry prepares again', async () => {
        const env = loadWebShell(); let prepares = 0, runs = 0, event;
        env.window.addEventListener('openttd:request-manual-newgrf-import', ev => { event = ev; });
        env.window.openttdNewGRF = { prepareRoomJoin: async () => { prepares++; return plan(); }, executeRoomJoin: async () => ++runs === 1 ? { stage: 'download_failed', error: 'failed', downloadedPackages: [item], failedPackages: [{ ...item, reason: 'network' }] } : { ok: true } };
        const done = env.window.openttdWebShell.openNewGrfJoinDialog({}, {}); await tick(); await env.window.openttdWebShell.confirmNewGrfJoin();
        assert.equal(env.get('newgrf-progress-section').hidden, true); assert.match(env.get('newgrf-consent-note').textContent, /packages failed to prepare/); assert.equal(env.get('newgrf-preserved-note').hidden, false); assert.match(env.get('newgrf-failed-list').children[0].textContent, /Train.*network/);
        env.get('newgrf-manual-import-btn').dispatch('click'); assert.equal(event.detail.failedPackages.length, 1); assert.equal(env.get('newgrf-manual-hint').hidden, false);
        env.get('newgrf-retry-btn').dispatch('click'); await tick(); assert.equal(env.window.openttdWebShell.getNewGrfJoinState().phase, 'consent'); assert.equal(prepares, 2); assert.equal(runs, 1); await env.window.openttdWebShell.confirmNewGrfJoin(); assert.equal((await done).action, 'completed'); assert.equal(runs, 2);
    });
    test('changed generation requires review and re-consent', async () => {
        const env = loadWebShell(); const updated = plan({ items: [item], totalDownloadCount: 1 });
        env.window.openttdNewGRF = { prepareRoomJoin: async () => plan(), executeRoomJoin: async () => ({ stage: 'world_generation_changed', previousGeneration: 2, currentGeneration: 3, latestPlan: updated }) };
        const done = env.window.openttdWebShell.openNewGrfJoinDialog({}, {}); await tick(); await env.window.openttdWebShell.confirmNewGrfJoin();
        assert.equal(env.get('newgrf-generation-banner').hidden, false); assert.match(env.get('newgrf-consent-note').textContent, /Server preset changed during download/); env.get('newgrf-review-updated-btn').dispatch('click'); assert.equal(env.window.openttdWebShell.getNewGrfJoinState().plan, updated); assert.equal(env.get('newgrf-confirm-btn').textContent, 'Download & Join'); env.window.openttdWebShell.cancelNewGrfJoin(); await done;
    });
    test('consent notes reflect preview and active states', async () => {
        for (const [preview, phrase] of [
            [plan(), /All required NewGRF packages are ready\. Click Join game to connect immediately\./],
            [plan({ totalDownloadCount: 1 }), /By clicking Download & Join/],
            [plan({ blockReason: 'manual_required', canProceed: false }), /cannot be downloaded automatically/],
            [plan({ blockReason: 'quota_insufficient', canProceed: false }), /Browser storage is insufficient/],
        ]) {
            const env = loadWebShell(); env.window.openttdNewGRF = { prepareRoomJoin: async () => preview };
            const done = env.window.openttdWebShell.openNewGrfJoinDialog({}, {}); await tick();
            assert.match(env.get('newgrf-consent-note').textContent, phrase);
            env.window.openttdWebShell.cancelNewGrfJoin(); await done;
        }
        const env = loadWebShell(); let signal;
        env.window.openttdNewGRF = { prepareRoomJoin: async () => plan(), executeRoomJoin: (_p, o) => new Promise(resolve => { signal = o.signal; signal.addEventListener('abort', () => resolve({ cancelled: true })); }) };
        const done = env.window.openttdWebShell.openNewGrfJoinDialog({}, {}); await tick(); const run = env.window.openttdWebShell.confirmNewGrfJoin();
        assert.match(env.get('newgrf-consent-note').textContent, /Downloading and synchronizing packages/);
        env.window.openttdWebShell.cancelNewGrfJoin(); assert.match(env.get('newgrf-consent-note').textContent, /Cancelling download and cleaning up temporary files/); await run; await done;
    });
    test('flush failure does not claim downloaded packages were persisted', async () => {
        const env = loadWebShell(); env.window.openttdNewGRF = { prepareRoomJoin: async () => plan(), executeRoomJoin: async () => ({ stage: 'flush_failed', downloadedPackages: [item] }) };
        const done = env.window.openttdWebShell.openNewGrfJoinDialog({}, {}); await tick(); await env.window.openttdWebShell.confirmNewGrfJoin();
        assert.equal(env.get('newgrf-preserved-note').hidden, true); assert.match(env.get('newgrf-consent-note').textContent, /Failed to sync to browser storage/);
        env.window.openttdWebShell.cancelNewGrfJoin(); await done;
    });
    test('force close aborts execution and queued close cannot cancel immediate reopen', async () => {
        const env = loadWebShell(); let signal;
        env.window.openttdNewGRF = { prepareRoomJoin: async () => plan(), executeRoomJoin: (_p, o) => new Promise(resolve => { signal = o.signal; o.onProgress({ stage: 'flushing', cancellable: false }); signal.addEventListener('abort', () => resolve({ cancelled: true })); }) };
        const dialog = env.get('newgrf-join-dialog'); const done = env.window.openttdWebShell.openNewGrfJoinDialog({}, {}); await tick(); const run = env.window.openttdWebShell.confirmNewGrfJoin();
        dialog.close(); assert.equal(signal.aborted, true); assert.equal((await done).action, 'cancelled'); assert.equal(env.window.openttdWebShell.getNewGrfJoinState().phase, 'idle'); await run;
        const next = env.window.openttdWebShell.openNewGrfJoinDialog({}, {}); dialog.dispatch('close'); await tick(); assert.equal(env.window.openttdWebShell.getNewGrfJoinState().phase, 'consent');
        env.window.openttdWebShell.cancelNewGrfJoin(); assert.equal((await next).action, 'cancelled');
    });
    test('cancelling preparation aborts lookup signal', async () => {
        const env = loadWebShell(); let signal;
        env.window.openttdNewGRF = { prepareRoomJoin: (_m, o) => new Promise(resolve => { signal = o.signal; signal.addEventListener('abort', () => resolve(plan())); }) };
        const done = env.window.openttdWebShell.openNewGrfJoinDialog({}, {}); env.window.openttdWebShell.cancelNewGrfJoin();
        assert.equal(signal.aborted, true); assert.equal((await done).action, 'cancelled');
    });
    test('isolates SDL events and canvas focus', async () => {
        const env = loadWebShell(); env.window.openttdNewGRF = { prepareRoomJoin: async () => plan() };
        const done = env.window.openttdWebShell.openNewGrfJoinDialog({}, {}); await tick();
        for (const type of ['keydown', 'keyup', 'keypress', 'mousedown', 'mouseup', 'wheel']) { let stopped = false, prevented = false; env.get('newgrf-join-dialog').dispatch(type, { stopPropagation() { stopped = true; }, preventDefault() { prevented = true; } }); assert.equal(stopped, true); assert.equal(prevented, false); }
        env.get('canvas').dispatch('click'); assert.equal(env.get('canvas').focused, false); env.window.openttdWebShell.cancelNewGrfJoin(); await done;
    });
});

describe('os/emscripten/web_shell.js local NewGRF fallback import UI (Phase D3)', () => {
    const tick = () => new Promise(resolve => setImmediate(resolve));
    const preview = installed => ({ items: [{ name: 'Kereta', grfid: 'abcd', engine_md5: '1234', status: installed ? 'installed' : 'manual_only' }], classification: { summary: { installed: installed ? 1 : 0, manual_only: installed ? 0 : 1 } }, quota: { status: 'ok' }, canProceed: installed, blockReason: installed ? null : 'manual_required', totalDownloadCount: 0 });
    const file = (name = 'kereta.grf', size = 8) => ({ name, size, arrayBuffer: async () => new Uint8Array(size).buffer });
    async function setup(api = {}) {
        const env = loadWebShell();
        env.window.openttdNewGRF = { prepareRoomJoin: async () => preview(false), importLocalNewGRF: async () => ({ ok: true }), ...api };
        const done = env.window.openttdWebShell.openNewGrfJoinDialog({ room_id: 'test' }, {}); await tick();
        return { env, done };
    }
    test('semantic form and local privacy notice', () => {
        const dialog = SHELL_HTML_SOURCE.match(/<dialog id="newgrf-join-dialog"[\s\S]*?<\/dialog>/)[0];
        assert.match(dialog, /<form id="newgrf-manual-import-form" aria-labelledby="newgrf-manual-import-heading">/);
        assert.equal((dialog.match(/<form\b/g) || []).length, 1);
        assert.match(dialog, /<label for="newgrf-manual-file-input">/);
        assert.match(dialog, /accept="\.grf,\.tar" multiple aria-describedby="newgrf-manual-file-help"/);
        assert.match(dialog, /id="newgrf-manual-import-btn"[^>]*aria-expanded="false" aria-controls="newgrf-manual-import-section"/);
        assert.match(dialog, /never uploaded to the server or shared publicly/);
    });
    test('disclosure focuses input and preserves event', async () => {
        const { env, done } = await setup(); let event, events = 0;
        env.window.addEventListener('openttd:request-manual-newgrf-import', e => { event = e; events++; });
        env.get('newgrf-manual-import-btn').dispatch('click');
        assert.equal(env.get('newgrf-manual-import-section').hidden, false);
        assert.equal(env.get('newgrf-manual-import-btn').attributes['aria-expanded'], 'true');
        assert.equal(env.get('newgrf-manual-file-input').focused, true); assert.equal(event.detail.manifest.room_id, 'test');
        env.get('newgrf-manual-import-btn').dispatch('click'); assert.equal(env.get('newgrf-manual-import-section').hidden, true); assert.equal(events, 1);
        env.window.openttdWebShell.cancelNewGrfJoin(); await done;
    });
    test('validation focuses input and change clears invalid state', async () => {
        const { env, done } = await setup(); const input = env.get('newgrf-manual-file-input');
        await env.window.openttdWebShell.handleManualNewGrfImport();
        assert.equal(input.attributes['aria-invalid'], 'true'); assert.equal(input.focused, true); assert.match(env.get('newgrf-manual-import-feedback').textContent, /Select at least one \.grf or \.tar file first/);
        input.dispatch('change'); assert.equal(input.attributes['aria-invalid'], undefined);
        input.files = [file('salah.txt')]; await env.window.openttdWebShell.handleManualNewGrfImport();
        assert.equal(input.attributes['aria-invalid'], 'true'); assert.match(env.get('newgrf-manual-import-feedback').textContent, /salah.txt/);
        input.files = [file('besar.tar', 128 * 1024 * 1024 + 1)]; await env.window.openttdWebShell.handleManualNewGrfImport(); assert.match(env.get('newgrf-manual-import-feedback').textContent, /128 MiB/);
        env.window.openttdWebShell.cancelNewGrfJoin(); await done;
    });
    test('successful import refreshes installed package and enables join', async () => {
        let installed = false, calls = 0, prepares = 0;
        const { env, done } = await setup({ prepareRoomJoin: async () => { prepares++; return preview(installed); }, importLocalNewGRF: async (name, bytes, options) => { calls++; assert.equal(name, 'kereta.grf'); assert.equal(bytes.length, 8); assert.equal(options.manifest.room_id, 'test'); installed = true; return { ok: true, filename: name }; } });
        env.get('newgrf-manual-import-btn').dispatch('click'); env.get('newgrf-manual-file-input').files = [file()];
        const result = await env.window.openttdWebShell.handleManualNewGrfImport({ preventDefault() {} });
        assert.equal(result.ok, true); assert.equal(calls, 1); assert.equal(prepares, 2); assert.equal(env.get('newgrf-package-list').children[0].children[2].textContent, 'Installed');
        assert.equal(env.get('newgrf-import-success-banner').hidden, false); assert.match(env.get('newgrf-import-success-text').textContent, /Successfully imported 1 local NewGRF file/); assert.equal(env.get('newgrf-failure-section').hidden, true); assert.equal(env.get('newgrf-confirm-btn').focused, true);
        assert.equal(env.get('newgrf-confirm-btn').disabled, false); assert.equal(env.get('newgrf-confirm-btn').textContent, 'Join game'); assert.match(env.get('newgrf-sr-status').textContent, /1 file\(s\) imported\./);
        env.window.openttdWebShell.cancelNewGrfJoin(); await done;
    });
    test('successful import explains remaining downloads', async () => {
        const { env, done } = await setup({ prepareRoomJoin: async () => ({ ...preview(true), totalDownloadCount: 2 }), importLocalNewGRF: async () => ({ ok: true }) });
        env.get('newgrf-manual-file-input').files = [file()];
        await env.window.openttdWebShell.handleManualNewGrfImport();
        assert.equal(env.get('newgrf-import-success-text').textContent, 'Successfully imported 1 local NewGRF file(s). Click Download & Join to download the remaining 2 package(s).');
        env.window.openttdWebShell.cancelNewGrfJoin(); await done;
    });
    test('pending import blocks retry and confirmation', async () => {
        let release, prepares = 0, executions = 0;
        const { env, done } = await setup({ prepareRoomJoin: async () => { prepares++; return preview(true); }, executeRoomJoin: async () => { executions++; return { ok: true }; }, importLocalNewGRF: () => new Promise(resolve => { release = resolve; }) });
        env.get('newgrf-manual-file-input').files = [file()];
        const importing = env.window.openttdWebShell.handleManualNewGrfImport(); await tick();
        assert.equal(env.get('newgrf-retry-btn').disabled, true); assert.equal(env.get('newgrf-confirm-btn').disabled, true); assert.equal(env.get('newgrf-manual-submit-btn').disabled, true);
        env.get('newgrf-retry-btn').dispatch('click'); env.get('newgrf-confirm-btn').dispatch('click'); await tick();
        assert.equal(prepares, 1); assert.equal(executions, 0);
        release({ ok: true }); await importing; env.window.openttdWebShell.cancelNewGrfJoin(); await done;
    });
    test('persisted file requiring rescan reports warning and clears input', async () => {
        const calls = [];
        const { env, done } = await setup({ prepareRoomJoin: async () => { calls.push('prepare'); return preview(false); }, rescanNewGRFs: async () => { calls.push('rescan'); }, importLocalNewGRF: async () => ({ ok: false, persisted: true, code: 'rescan_failed' }) });
        env.get('newgrf-manual-import-btn').dispatch('click'); const input = env.get('newgrf-manual-file-input'); input.files = [file()]; input.value = 'kereta.grf';
        await env.window.openttdWebShell.handleManualNewGrfImport();
        const feedback = env.get('newgrf-manual-import-feedback');
        assert.equal(input.value, ''); assert.equal(feedback.dataset.kind, 'warn'); assert.equal(feedback.textContent, 'File saved to browser storage, but rescan failed. Click Retry/Check Again or re-import the same file to rescan.');
        assert.doesNotMatch(feedback.textContent, /No files were imported/);
        env.get('newgrf-retry-btn').dispatch('click'); await tick();
        assert.deepEqual(calls, ['prepare', 'rescan', 'prepare']);
        env.window.openttdWebShell.cancelNewGrfJoin(); await done;
    });
    test('unmatched imported file warning stays visible while packages remain missing', async () => {
        const { env, done } = await setup({ importLocalNewGRF: async () => ({ ok: true, warning: 'File does not match the manifest.' }) });
        env.get('newgrf-manual-import-btn').dispatch('click'); env.get('newgrf-manual-file-input').files = [file()];
        await env.window.openttdWebShell.handleManualNewGrfImport();
        assert.equal(env.get('newgrf-manual-import-section').hidden, false); assert.equal(env.get('newgrf-manual-import-feedback').dataset.kind, 'warn'); assert.match(env.get('newgrf-manual-import-feedback').textContent, /File does not match the manifest/);
        env.window.openttdWebShell.cancelNewGrfJoin(); await done;
    });
    test('cancel during multi-file import stops remaining files and cleanly reopens', async () => {
        let release, calls = 0;
        const { env, done } = await setup({ importLocalNewGRF: () => { calls++; return new Promise(resolve => { release = resolve; }); } });
        const input = env.get('newgrf-manual-file-input'); input.files = [file(), file('lain.grf')]; input.value = 'selected';
        const importing = env.window.openttdWebShell.handleManualNewGrfImport(); await tick();
        env.window.openttdWebShell.cancelNewGrfJoin(); await done;
        const next = env.window.openttdWebShell.openNewGrfJoinDialog({ room_id: 'new' }, {}); await tick();
        assert.equal(input.value, ''); assert.equal(env.get('newgrf-manual-submit-btn').disabled, false);
        release({ ok: true }); await importing; assert.equal(calls, 1); assert.equal(env.get('newgrf-manual-submit-btn').disabled, false);
        env.window.openttdWebShell.cancelNewGrfJoin(); await next;
    });
    test('import errors and read-only lock remain in dialog', async () => {
        let calls = 0; const { env, done } = await setup({ importLocalNewGRF: async () => { calls++; return { ok: false, error: 'File is corrupt.' }; } });
        env.get('newgrf-manual-import-btn').dispatch('click'); env.get('newgrf-manual-file-input').files = [file()];
        await env.window.openttdWebShell.handleManualNewGrfImport();
        assert.equal(env.get('newgrf-manual-import-feedback').textContent, 'No files were imported. Failed: kereta.grf: File is corrupt.');
        assert.equal(env.get('newgrf-manual-import-feedback').dataset.kind, 'error'); assert.equal(env.get('newgrf-join-dialog').open, true);
        env.window.openttd_fs_tab_locked = true; await env.window.openttdWebShell.handleManualNewGrfImport();
        assert.equal(calls, 1); assert.match(env.get('newgrf-manual-import-feedback').textContent, /locked/); assert.equal(env.get('newgrf-manual-submit-btn').disabled, true);
        env.window.openttdWebShell.cancelNewGrfJoin(); await done;
    });
});

describe('os/emscripten/web_shell.js Cloud Saves UI (Phase H)', () => {
    const sessionKey = 'openttd.lobby.session';
    const session = { token: 'cloud-token', user: { user_id: 'user-1', username: 'railfan', display_name: 'Railfan', account_type: 'registered' } };
    const jsonResponse = (body = {}, status = 200, headers = {}) => {
        const values = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]));
        return {
            status,
            ok: status >= 200 && status < 300,
            json: async () => body,
            arrayBuffer: async () => new Uint8Array(0).buffer,
            headers: { get: (name) => values.get(String(name).toLowerCase()) ?? null },
        };
    };
    const slotsResponse = (withConflict = false) => ({
        quota: { max_slots: 3, used_slots: 1, max_bytes_per_slot: 25 * 1024 * 1024, max_revisions_per_slot: 2, total_bytes_used: 1234 },
        slots: [
            {
                slot: 1,
                state: withConflict ? 'conflict' : 'synced',
                current: { revision_id: 'rev1', save_name: 'Helsinki.sav', size_bytes: 1234, created_at: '2026-12-30T10:00:00.000Z', build_id: 'build-1', sha256: 'a'.repeat(64), metadata: {} },
                backups: [],
                conflicts: withConflict ? [{ revision_id: 'csr_123', save_name: 'Helsinki-device-b.sav', size_bytes: 2345, created_at: '2026-12-30T10:01:00.000Z', build_id: 'build-1', sha256: 'b'.repeat(64), metadata: {} }] : [],
                total_bytes: 1234,
            },
            { slot: 2, state: 'empty', current: null, backups: [], conflicts: [], total_bytes: 0 },
            { slot: 3, state: 'empty', current: null, backups: [], conflicts: [], total_bytes: 0 },
        ],
    });
    const makeStorage = (onImport = null) => {
        const saves = [{ path: '/save/Helsinki.sav', name: 'Helsinki.sav', sizeBytes: 1234, mtime: 1, folder: 'save', codec: 'zstd' }];
        return {
            getStatus: () => ({ state: 'ready', buildId: 'build-1', persisted: true }),
            listSaves: () => saves,
            exportSave: async () => ({ filename: 'Helsinki.sav', bytes: new Uint8Array([1, 2, 3]), metadata: { build_id: 'build-1', sha256: 'abc123', newgrfs: [], exported_at: '2026-12-30T10:00:00.000Z' } }),
            importSave: async (filename, bytes, metadata) => {
                if (onImport) return onImport(filename, bytes, metadata, saves);
                saves.push({ path: '/save/' + filename, name: filename, sizeBytes: bytes.byteLength, mtime: 2, folder: 'save', codec: 'zstd' });
                return { ok: true, filename, path: '/save/' + filename };
            },
        };
    };
    const treeText = (node) => [node.textContent, ...node.children.map(treeText)].join(' ');

    test('does not fetch cloud saves on init and shows offline notice when the dialog opens offline', async () => {
        const calls = [];
        const env = loadWebShell({
            onLine: false,
            fetchImpl: async (url, init) => {
                calls.push({ url: String(url), init });
                if (String(url).includes('build-manifest.json')) return jsonResponse({});
                return jsonResponse({ error: 'unexpected' }, 500);
            },
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(calls.some((call) => call.url === '/api/cloud-saves'), false);
        assert.equal(calls.some((call) => call.url.startsWith('/api/auth/')), false);
        env.window.openttdWebShell.openDialog();
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(env.get('cloud-offline-banner').hidden, false);
        assert.equal(env.get('cloud-auth-form').hidden, true);
        assert.equal(calls.filter((call) => call.url === '/api/cloud-saves').length, 0);
    });

    test('guest Lobby sessions show cloud authentication without fetching or clearing the guest session', async () => {
        const guest = { token: 'guest-token', user: { user_id: 'guest-1', account_type: 'guest' } };
        const calls = [];
        const env = loadWebShell({ fetchImpl: async (url) => { calls.push(String(url)); return jsonResponse({}); } });
        env.sessionStorage.setItem(sessionKey, JSON.stringify(guest));
        env.window.openttdWebShell.openDialog();
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(env.get('cloud-auth-form').hidden, false);
        assert.equal(env.get('cloud-slots-list').hidden, true);
        assert.equal(calls.includes('/api/cloud-saves'), false);
        assert.deepEqual(JSON.parse(env.sessionStorage.getItem(sessionKey)), guest);
    });

    test('sign in stores the Lobby session, loads three slots and quota, then sign out clears it', async () => {
        const calls = [];
        const env = loadWebShell({
            fetchImpl: async (url, init = {}) => {
                calls.push({ url: String(url), init });
                if (String(url).includes('build-manifest.json')) return jsonResponse({});
                if (url === '/api/auth/login') return jsonResponse(session);
                if (url === '/api/cloud-saves') return jsonResponse(slotsResponse());
                if (url === '/api/auth/logout') return jsonResponse({ ok: true });
                return jsonResponse({ error: 'unexpected request' }, 404);
            },
        });
        env.get('cloud-username-input').value = 'railfan';
        env.get('cloud-password-input').value = 'strong-password';
        await env.window.openttdWebShell.handleCloudAuthSubmit('login', { preventDefault() {} });
        assert.equal(env.sessionStorage.getItem(sessionKey), null);
        const profile = JSON.parse(env.localStorage.getItem('openttd.auth.profile'));
        assert.deepEqual({ user_id: profile.user_id, username: profile.username, display_name: profile.display_name, account_type: profile.account_type }, { user_id: session.user.user_id, username: session.user.username, display_name: session.user.display_name, account_type: session.user.account_type });
        assert.equal(Object.hasOwn(profile, 'token'), false);
        assert.equal(env.get('cloud-password-input').value, '');
        assert.equal(env.get('cloud-slots-list').children.length, 3);
        assert.equal(env.get('cloud-quota-text').textContent, '1/3 slots · 1.2 KiB / 75.0 MiB · 2 revisions/slot');
        assert.equal(calls.filter((call) => call.url === '/api/cloud-saves').length, 1);
        await env.window.openttdWebShell.handleCloudSignOut();
        assert.equal(calls.some((call) => call.url === '/api/auth/logout' && call.init.method === 'POST'), true);
        assert.equal(env.sessionStorage.getItem(sessionKey), null);
        assert.equal(env.localStorage.getItem('openttd.auth.profile'), null);
        assert.equal(env.get('cloud-auth-form').hidden, false);
    });

    test('upload sends save metadata and parent revision, and a later local save marks cloud sync dirty', async () => {
        const calls = [];
        const env = loadWebShell({
            storageApi: makeStorage(),
            fetchImpl: async (url, init = {}) => {
                calls.push({ url: String(url), init });
                if (String(url).includes('build-manifest.json')) return jsonResponse({});
                if (url === '/api/cloud-saves/slots/1' && init.method === 'PUT') return jsonResponse({ status: 'synced', revision: { revision_id: 'rev2' } }, 201);
                if (url === '/api/cloud-saves') return jsonResponse(slotsResponse());
                return jsonResponse({ error: 'unexpected request' }, 404);
            },
        });
        env.sessionStorage.setItem(sessionKey, JSON.stringify(session));
        env.window.openttdWebShell.openDialog();
        await new Promise((resolve) => setTimeout(resolve, 0));
        env.get('cloud-local-save-select').value = '/save/Helsinki.sav';
        env.get('cloud-slot-select').value = '1';
        assert.ok(await env.window.openttdWebShell.handleCloudUploadSubmit({ preventDefault() {} }));
        const upload = calls.find((call) => call.url === '/api/cloud-saves/slots/1' && call.init.method === 'PUT');
        assert.ok(upload);
        assert.equal(upload.init.headers['X-Parent-Revision'], '');
        assert.equal(upload.init.headers['X-Save-Sha256'], 'abc123');
        assert.equal(upload.init.headers['X-Save-Name'], 'Helsinki.sav');
        assert.equal(env.get('storage-cloud-state-text').textContent, 'Synced to cloud');
        env.window.openttdWebShell.handleStatus({ state: 'saved' });
        assert.equal(env.get('storage-cloud-state-text').textContent, 'Local changes not uploaded');
    });

    test('409 conflict renders keep/use controls and posts a conflict resolution action', async () => {
        const calls = [];
        const env = loadWebShell({
            storageApi: makeStorage(),
            fetchImpl: async (url, init = {}) => {
                calls.push({ url: String(url), init });
                if (String(url).includes('build-manifest.json')) return jsonResponse({});
                if (url === '/api/cloud-saves/slots/1' && init.method === 'PUT') return jsonResponse({ code: 'CLOUD_SAVE_CONFLICT', error: 'Conflict' }, 409);
                if (url === '/api/cloud-saves/slots/1/conflicts/csr_123/resolve') return jsonResponse(slotsResponse(false).slots[0]);
                if (url === '/api/cloud-saves') return jsonResponse(slotsResponse(true));
                return jsonResponse({ error: 'unexpected request' }, 404);
            },
        });
        env.sessionStorage.setItem(sessionKey, JSON.stringify(session));
        env.window.openttdWebShell.openDialog();
        await new Promise((resolve) => setTimeout(resolve, 0));
        env.get('cloud-local-save-select').value = '/save/Helsinki.sav';
        await env.window.openttdWebShell.handleCloudUploadSubmit({ preventDefault() {} });
        assert.match(treeText(env.get('cloud-slots-list')), /Keep current/);
        assert.match(treeText(env.get('cloud-slots-list')), /Use conflict copy/);
        assert.equal(env.get('storage-cloud-state-text').textContent, 'Conflict detected');
        await env.window.openttdWebShell.handleCloudResolveConflict(1, 'csr_123', 'use_conflict');
        const resolution = calls.find((call) => call.url === '/api/cloud-saves/slots/1/conflicts/csr_123/resolve');
        assert.ok(resolution);
        assert.equal(resolution.init.method, 'POST');
        assert.deepEqual(JSON.parse(resolution.init.body), { action: 'use_conflict' });
    });

    test('restore verifies downloaded bytes before importing into a new local save slot', async () => {
        const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
        const digest = createHash('sha256').update(bytes).digest('hex');
        let includeDigestHeader = false;
        const imports = [];
        const api = makeStorage(async (filename, data, metadata, saves) => {
            imports.push({ filename, bytes: Array.from(data), metadata });
            saves.push({ path: '/save/Helsinki-copy.sav', name: 'Helsinki-copy.sav', sizeBytes: data.byteLength, mtime: 2, folder: 'save', codec: 'zstd' });
            return { ok: true, filename: 'Helsinki-copy.sav', path: '/save/Helsinki-copy.sav' };
        });
        const env = loadWebShell({
            storageApi: api,
            fetchImpl: async (url) => {
                if (String(url).includes('build-manifest.json')) return jsonResponse({});
                if (String(url).endsWith('/download')) {
                    const headers = includeDigestHeader ? { 'X-Save-Sha256': digest, 'X-Save-Name': 'Helsinki.sav', 'X-Save-Build-Id': 'build-1' } : {};
                    const result = jsonResponse({}, 200, headers);
                    result.arrayBuffer = async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
                    return result;
                }
                return jsonResponse({ error: 'unexpected request' }, 404);
            },
        });
        env.sessionStorage.setItem(sessionKey, JSON.stringify(session));
        assert.equal(await env.window.openttdWebShell.handleCloudRestore(1, 'rev1', 'Helsinki.sav', '0'.repeat(64), {}), null);
        assert.equal(imports.length, 0);
        assert.match(env.get('cloud-saves-feedback').textContent, /verification failed/);
        includeDigestHeader = true;
        assert.ok(await env.window.openttdWebShell.handleCloudRestore(1, 'rev1', 'Helsinki.sav', digest, {}));
        assert.equal(imports.length, 1);
        assert.equal(imports[0].filename, 'Helsinki.sav');
        assert.deepEqual(imports[0].bytes, Array.from(bytes));
        assert.equal(imports[0].metadata.cloud_slot, 1);
        assert.equal(api.listSaves().some((entry) => entry.path === '/save/Helsinki-copy.sav'), true);
        assert.equal(env.get('cloud-saves-feedback').textContent, 'Restored Helsinki-copy.sav to local storage.');
    });

    test('deleting a backup preserves the stored parent while deleting current advances it', async () => {
        const calls = [];
        let deleteCount = 0;
        const env = loadWebShell({ fetchImpl: async (url, init = {}) => {
            calls.push({ url: String(url), init });
            if (String(url).includes('build-manifest.json')) return jsonResponse({});
            if (url === '/api/cloud-saves') return jsonResponse({ quota: {}, slots: [{ slot: 1, current: { revision_id: deleteCount > 1 ? 'current-2' : 'current-1' }, backups: [], conflicts: [] }] });
            if (init.method === 'DELETE') deleteCount++;
            return jsonResponse({ ok: true });
        }});
        env.sessionStorage.setItem(sessionKey, JSON.stringify(session));
        const key = 'openttd.cloud.parents.' + session.user.user_id;
        env.localStorage.setItem(key, JSON.stringify({ 1: 'parent-before' }));
        await env.window.openttdWebShell.refreshCloudSaves({ silent: true });
        await env.window.openttdWebShell.handleCloudDeleteRevision(1, 'backup-1');
        assert.equal(JSON.parse(env.localStorage.getItem(key))['1'], 'parent-before');
        await env.window.openttdWebShell.handleCloudDeleteRevision(1, 'current-1');
        assert.equal(JSON.parse(env.localStorage.getItem(key))['1'], 'current-2');
        assert.equal(calls.filter((call) => call.init.method === 'DELETE').length, 2);
    });

    test('upload preserves a conflict state in another slot after refreshing', async () => {
        const env = loadWebShell({ storageApi: makeStorage(), fetchImpl: async (url, init = {}) => {
            if (String(url).includes('build-manifest.json')) return jsonResponse({});
            if (url === '/api/cloud-saves/slots/2' && init.method === 'PUT') return jsonResponse({ revision: { revision_id: 'rev2' } }, 201);
            if (url === '/api/cloud-saves') return jsonResponse(slotsResponse(true));
            return jsonResponse({ error: 'unexpected request' }, 404);
        }});
        env.sessionStorage.setItem(sessionKey, JSON.stringify(session));
        await env.window.openttdWebShell.refreshCloudSaves({ silent: true });
        env.get('cloud-local-save-select').value = '/save/Helsinki.sav';
        env.get('cloud-slot-select').value = '2';
        await env.window.openttdWebShell.handleCloudUploadSubmit({ preventDefault() {} });
        assert.equal(env.get('storage-cloud-state-text').textContent, 'Conflict detected');
    });

    test('sign out cancels a pending cloud confirmation before it can issue a request', async () => {
        const calls = [];
        const env = loadWebShell({ fetchImpl: async (url, init = {}) => {
            calls.push({ url: String(url), init });
            if (String(url).includes('build-manifest.json')) return jsonResponse({});
            if (url === '/api/cloud-saves') return jsonResponse({ quota: {}, slots: [{ slot: 1, state: 'synced', current: { revision_id: 'rev1', save_name: 'Save', size_bytes: 1, created_at: '', build_id: 'b' }, backups: [], conflicts: [] }] });
            return jsonResponse({ ok: true });
        }});
        env.sessionStorage.setItem(sessionKey, JSON.stringify(session));
        await env.window.openttdWebShell.refreshCloudSaves({ silent: true });
        const findButton = (node, label) => {
            if (node.tagName === 'BUTTON' && node.textContent === label) return node;
            for (const child of node.children) { const found = findButton(child, label); if (found) return found; }
            return null;
        };
        const deleteButton = findButton(env.get('cloud-slots-list'), 'Delete slot');
        assert.ok(deleteButton);
        deleteButton.dispatch('click');
        assert.equal(env.get('cloud-confirm-bar').hidden, false);
        await env.window.openttdWebShell.handleCloudSignOut();
        assert.equal(env.get('cloud-confirm-bar').hidden, true);
        assert.equal(env.get('cloud-confirm-text').textContent, '');
        env.get('btn-cloud-confirm-yes').dispatch('click');
        assert.equal(calls.filter((call) => call.url === 'destructive-action').length, 0);
    });

    test('restoring a backup with current bytes does not persist the backup revision as parent', async () => {
        const bytes = new Uint8Array([1, 2, 3]);
        const digest = createHash('sha256').update(bytes).digest('hex');
        const env = loadWebShell({ storageApi: makeStorage(), fetchImpl: async (url) => {
            if (String(url).includes('build-manifest.json')) return jsonResponse({});
            if (url === '/api/cloud-saves') return jsonResponse({ quota: {}, slots: [{ slot: 1, current: { revision_id: 'current-1', sha256: digest }, backups: [], conflicts: [] }] });
            if (String(url).endsWith('/download')) {
                const response = jsonResponse({}, 200, { 'X-Save-Sha256': digest });
                response.arrayBuffer = async () => bytes.buffer;
                return response;
            }
            return jsonResponse({ error: 'unexpected request' }, 404);
        }});
        env.sessionStorage.setItem(sessionKey, JSON.stringify(session));
        const key = 'openttd.cloud.parents.' + session.user.user_id;
        env.localStorage.setItem(key, JSON.stringify({ 1: 'parent-before' }));
        await env.window.openttdWebShell.refreshCloudSaves({ silent: true });
        await env.window.openttdWebShell.handleCloudRestore(1, 'backup-1', 'backup.sav', digest, {});
        assert.equal(JSON.parse(env.localStorage.getItem(key))['1'], 'parent-before');
    });
});
