#!/usr/bin/env node
/* OpenTTD Overhaul Web Bundle Staging CLI (Phase C3 — Hardened Round 4)
 * Verifies required Emscripten + PWA core assets (symlink-safe, single-read Buffer),
 * optionally verifies & stages pinned OpenGFX 7.1 GPLv2 tar, stamps
 * BUILD_MANIFEST_VERSION into sw.js, and emits deterministic build-manifest.json
 * into a strictly separate --out-dir. Zero external dependencies.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

export const PINNED_OPENGFX_ID = 'opengfx-7.1';
export const PINNED_OPENGFX_PATH = 'baseset/opengfx-7.1.tar';
export const PINNED_OPENGFX_SHA256 = '87b287d4e9cad5f04e4f7c78ab6016a50f7a19c3b4c4bd8cc00aa273b15d60be';
export const PINNED_OPENGFX_SOURCE_URL = 'https://www.openttd.org/downloads/opengfx-releases/7.1';
export const PINNED_OPENSFX_ID = 'opensfx-1.0.3';
export const PINNED_OPENSFX_PATH = 'baseset/opensfx-1.0.3.tar';
export const PINNED_OPENSFX_SHA256 = '531a243c5f0742e34d53704263302bbb847a3dc1e618831097ee940088b7b879';
export const PINNED_OPENSFX_SOURCE_URL = 'https://www.openttd.org/downloads/opensfx-releases/1.0.3';
export const PINNED_OPENMSX_ID = 'openmsx-0.4.2';
export const PINNED_OPENMSX_PATH = 'baseset/openmsx-0.4.2.tar';
export const PINNED_OPENMSX_SHA256 = 'd8c8062d1c1cc7df2a89e7ce3bdaceab58d966a86142b09c788aa38940223191';
export const PINNED_OPENMSX_SOURCE_URL = 'https://www.openttd.org/downloads/openmsx-releases/0.4.2';
export const PINNED_OPENMSX_TRACKS_DIR = 'music/openmsx-0.4.2';

export const MANIFEST_CORE_ASSET_FILES = [
    'THIRD_PARTY_NOTICES.txt',
    'icons/openttd-128.png',
    'icons/openttd-256.png',
    'icons/openttd-512.png',
    'manifest.webmanifest',
    'openttd.data',
    'openttd.html',
    'openttd.js',
    'openttd.wasm',
    'web_shell.js',
];

export const REQUIRED_CORE_FILES = [
    ...MANIFEST_CORE_ASSET_FILES,
    'sw.js',
];

const BUILD_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NOTICES_REL_PATH = 'THIRD_PARTY_NOTICES.txt';
const COMMIT_MARKER = '__CORRESPONDING_SOURCE_COMMIT__';
const URL_MARKER = '__CORRESPONDING_SOURCE_URL__';
const REV_REL_PATH = 'generated/rev.cpp';
const SOURCE_REPO_URL = 'https://github.com/haikalthrq/OpenTTD-Overhaul';
const DIRTY_NOTICE_TAG = '[DEVELOPMENT BUILD — DIRTY WORKING TREE]';
const COMMIT_REGEX = /^[0-9a-f]{40}$/;
const O_NOFOLLOW = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
const PRECOMPRESS_EXTENSIONS = new Set(['.wasm', '.data', '.js', '.mjs', '.css', '.html', '.json', '.txt', '.tar']);
const PRECOMPRESS_SKIP_EXTENSIONS = new Set(['.mp3', '.ogg', '.png', '.ico', '.webmanifest']);

function writePrecompressedSidecars(filePath) {
    const extension = path.extname(filePath).toLowerCase();
    if (!PRECOMPRESS_EXTENSIONS.has(extension) || PRECOMPRESS_SKIP_EXTENSIONS.has(extension)) return;
    const raw = fs.readFileSync(filePath);
    const quality = raw.length <= 2 * 1024 * 1024 ? 9 : 6;
    const outputs = [
        [`${filePath}.br`, zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality } })],
        [`${filePath}.gz`, zlib.gzipSync(raw, { level: 6 })],
    ];
    for (const [sidecarPath, compressed] of outputs) {
        if (compressed.length >= raw.length) {
            try {
                const sidecarStat = fs.lstatSync(sidecarPath);
                const outputDir = fs.realpathSync(path.dirname(filePath));
                if (sidecarStat.isFile() || (sidecarStat.isSymbolicLink() && isSameOrSubpath(outputDir, fs.realpathSync(sidecarPath)))) {
                    fs.unlinkSync(sidecarPath);
                }
            } catch (error) {
                if (error?.code !== 'ENOENT') throw error;
            }
        } else {
            writeBufferNoSymlink(path.dirname(sidecarPath), path.basename(sidecarPath), compressed, compressed.length, crypto.createHash('sha256').update(compressed).digest('hex'));
        }
    }
}

function usage() {
    return [
        'Usage: node tools/stage-web-bundle.mjs --build-dir <dir> --out-dir <dir> [options]',
        '',
        'Options:',
        '  --build-dir <dir>        Directory containing built web assets (required)',
        '  --out-dir <dir>          Separate output directory (required; must not overlap --build-dir)',
        '  --opengfx <tarPath>      Path to OpenGFX 7.1 tar to verify and stage into baseset/',
        '  --opensfx <tarPath>      Optional OpenSFX 1.0.3 tar to verify and stage into baseset/',
        '  --openmsx <tarPath>      Optional OpenMSX 0.4.2 tar to verify and stage into baseset/',
        '  --openmsx-tracks <dir>   Pre-rendered OpenMSX .mp3 tracks (requires --openmsx)',
        '  --build-id <id>          Explicit build identifier (^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$, not __DEV__)',
        '  --source-commit <sha>    40-hex commit of the corresponding source (default: git HEAD)',
        '  --source-url <url>       Immutable https source archive URL (default: GitHub archive of the commit)',
        '  --allow-dirty            Allow a dirty tree or unverified build artifacts (local previews only)',
        '  --allow-custom-opengfx   Skip pinned OpenGFX 7.1 SHA-256 check (testing only)',
        '  --allow-custom-opensfx   Skip pinned OpenSFX 1.0.3 SHA-256 check (testing only)',
        '  --allow-custom-openmsx   Skip pinned OpenMSX 0.4.2 SHA-256 check (testing only)',
        '  --help, -h               Show this help message',
    ].join('\n');
}

export function parseArgs(argv) {
    const opts = {
        buildDir: null,
        outDir: null,
        opengfx: null,
        opensfx: null,
        openmsx: null,
        openmsxTracks: null,
        buildId: null,
        sourceCommit: null,
        sourceUrl: null,
        allowCustomOpengfx: false,
        allowCustomOpensfx: false,
        allowCustomOpenmsx: false,
        allowDirty: false,
        help: false,
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') {
            opts.help = true;
            continue;
        }
        if (arg === '--allow-dirty') {
            opts.allowDirty = true;
            continue;
        }
        if (arg === '--allow-custom-opengfx') {
            opts.allowCustomOpengfx = true;
            continue;
        }
        if (arg === '--allow-custom-opensfx') {
            opts.allowCustomOpensfx = true;
            continue;
        }
        if (arg === '--allow-custom-openmsx') {
            opts.allowCustomOpenmsx = true;
            continue;
        }

        let flag = arg;
        let value = null;
        const eqIdx = arg.indexOf('=');
        if (eqIdx !== -1) {
            flag = arg.slice(0, eqIdx);
            value = arg.slice(eqIdx + 1);
        }

        const takeValue = () => {
            if (value !== null) return value;
            if (i + 1 >= argv.length) {
                throw new Error(`Missing value for ${flag}`);
            }
            i += 1;
            return argv[i];
        };

        if (flag === '--build-dir') {
            opts.buildDir = takeValue();
        } else if (flag === '--out-dir') {
            opts.outDir = takeValue();
        } else if (flag === '--opengfx') {
            opts.opengfx = takeValue();
        } else if (flag === '--opensfx') {
            opts.opensfx = takeValue();
        } else if (flag === '--openmsx') {
            opts.openmsx = takeValue();
        } else if (flag === '--openmsx-tracks') {
            opts.openmsxTracks = takeValue();
        } else if (flag === '--build-id') {
            opts.buildId = takeValue();
        } else if (flag === '--source-commit') {
            opts.sourceCommit = takeValue();
        } else if (flag === '--source-url') {
            opts.sourceUrl = takeValue();
        } else {
            throw new Error(`Unknown option: ${arg}`);
        }
    }

    if (!opts.help) {
        if (opts.openmsxTracks && !opts.openmsx) throw new Error('--openmsx-tracks requires --openmsx');
        if (opts.openmsx && !opts.openmsxTracks) throw new Error('--openmsx requires --openmsx-tracks');
        if (!opts.buildDir) {
            throw new Error('--build-dir is required.');
        }
        if (!opts.outDir) {
            throw new Error('--out-dir is required (in-place staging into --build-dir is prohibited).');
        }
    }
    return opts;
}

function isSameOrSubpath(parent, child) {
    const rel = path.relative(parent, child);
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function assertNoSymlinksInPath(targetPath, label, { mustExist = true } = {}) {
    const abs = path.resolve(targetPath);
    const parsed = path.parse(abs);
    const rest = abs.slice(parsed.root.length);
    const parts = rest.split(path.sep).filter(Boolean);

    let current = parsed.root;
    let lastStat = fs.lstatSync(current);
    if (lastStat.isSymbolicLink()) {
        throw new Error(`Refusing symlink (${label}): ${current}`);
    }

    for (const part of parts) {
        current = path.join(current, part);
        try {
            lastStat = fs.lstatSync(current);
        } catch (err) {
            if (err && err.code === 'ENOENT') {
                if (mustExist) {
                    throw new Error(`Missing required path (${label}): ${abs}`);
                }
                return null;
            }
            throw err;
        }
        if (lastStat.isSymbolicLink()) {
            throw new Error(`Refusing symlink (${label}): ${current}`);
        }
    }
    return lastStat;
}

function readRegularFileNoSymlink(filePath, label, containmentRoot = null) {
    const st = assertNoSymlinksInPath(filePath, label, { mustExist: true });
    if (!st.isFile()) {
        throw new Error(`Expected regular file (${label}): ${filePath}`);
    }

    const abs = path.resolve(filePath);
    const realFile = fs.realpathSync(abs);
    if (realFile !== abs) {
        throw new Error(`Refusing symlinked path (${label}): ${filePath}`);
    }
    if (containmentRoot !== null) {
        if (!isSameOrSubpath(containmentRoot, realFile) || realFile === containmentRoot) {
            throw new Error(`Source file escapes root (${label}): ${filePath}`);
        }
    }

    const fd = fs.openSync(abs, fs.constants.O_RDONLY | O_NOFOLLOW);
    try {
        const fdStat = fs.fstatSync(fd);
        if (!fdStat.isFile()) {
            throw new Error(`Expected regular file descriptor (${label}): ${filePath}`);
        }
        const buffer = fs.readFileSync(fd);
        const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
        return {
            buffer,
            size_bytes: buffer.byteLength,
            sha256,
        };
    } finally {
        fs.closeSync(fd);
    }
}

function isValidUstarTar(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.byteLength < 1024 || buffer.byteLength % 512 !== 0) return false;
    let offset = 0;
    let sawEnd = false;
    while (offset + 512 <= buffer.byteLength) {
        const header = buffer.subarray(offset, offset + 512);
        if (header.every((byte) => byte === 0)) {
            sawEnd = true;
            break;
        }
        const magic = buffer.subarray(offset + 257, offset + 263).toString('ascii');
        if (magic !== 'ustar\0' && magic !== 'ustar ') return false;
        const checksumField = buffer.subarray(offset + 148, offset + 156).toString('ascii').replace(/[\0 ]+$/g, '').trim();
        if (!/^[0-7]+$/.test(checksumField)) return false;
        const expectedChecksum = parseInt(checksumField, 8);
        let actualChecksum = 0;
        for (let i = 0; i < 512; i++) actualChecksum += i >= 148 && i < 156 ? 32 : header[i];
        if (actualChecksum !== expectedChecksum) return false;
        const sizeField = buffer.subarray(offset + 124, offset + 136).toString('ascii').replace(/[\0 ]+$/g, '').trim();
        const size = sizeField ? (/^[0-7]+$/.test(sizeField) ? parseInt(sizeField, 8) : NaN) : 0;
        if (!Number.isSafeInteger(size) || size < 0) return false;
        const next = offset + 512 + Math.ceil(size / 512) * 512;
        if (next > buffer.byteLength) return false;
        offset = next;
    }
    if (!sawEnd) return false;
    for (let i = offset; i < buffer.byteLength; i++) if (buffer[i] !== 0) return false;
    return true;
}

function ustarEntryNames(buffer) {
    const names = new Set();
    let offset = 0;
    while (offset + 512 <= buffer.byteLength) {
        const header = buffer.subarray(offset, offset + 512);
        if (header.every((byte) => byte === 0)) break;
        const field = (start, end) => buffer.subarray(offset + start, offset + end).toString('utf8').replace(/\0.*$/s, '').trim();
        const name = field(0, 100);
        const prefix = field(345, 500);
        if (name) names.add(`${prefix ? `${prefix}/` : ''}${name}`);
        const sizeField = field(124, 136);
        const size = sizeField ? parseInt(sizeField, 8) : 0;
        offset += 512 + Math.ceil(size / 512) * 512;
    }
    return names;
}

function readOpenmsxTracks(dirPath, tarBuffer) {
    const rootStat = assertNoSymlinksInPath(dirPath, '--openmsx-tracks', { mustExist: true });
    if (!rootStat.isDirectory()) throw new Error(`Expected directory for --openmsx-tracks: ${dirPath}`);
    const root = path.resolve(dirPath);
    const realRoot = fs.realpathSync(root);
    if (realRoot !== root) throw new Error(`Refusing symlinked --openmsx-tracks: ${root}`);
    const midiStems = [...ustarEntryNames(tarBuffer)]
        .map((name) => path.posix.basename(name))
        .filter((name) => name.endsWith('.mid'))
        .map((name) => name.slice(0, -4));
    const files = [];
    const visit = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            const st = fs.lstatSync(full);
            if (st.isSymbolicLink()) throw new Error(`Refusing symlink (--openmsx-tracks): ${full}`);
            if (st.isDirectory()) { visit(full); continue; }
            if (!st.isFile()) continue;
            if (!entry.name.toLowerCase().endsWith('.mp3')) continue;
            if (!/^[a-z0-9_.-]+\.mp3$/.test(entry.name)) throw new Error(`Invalid OpenMSX track filename: ${entry.name}`);
            const info = readRegularFileNoSymlink(full, '--openmsx-tracks', realRoot);
            const stem = entry.name.slice(0, -4).toLowerCase();
            if (!midiStems.includes(stem)) {
                throw new Error(`OpenMSX track has no matching MIDI composition in tar: ${stem}.mid`);
            }
            if (files.some((item) => item.filename.toLowerCase() === entry.name.toLowerCase())) {
                throw new Error(`Duplicate OpenMSX track filename: ${entry.name}`);
            }
            files.push({ filename: entry.name, key: `${stem}.mid`, info });
        }
    };
    visit(root);
    if (files.length === 0) throw new Error('--openmsx-tracks must contain at least one .mp3 file');
    const coveredStems = new Set(files.map((file) => file.key.slice(0, -4)));
    const missingTracks = midiStems.filter((stem) => !coveredStems.has(stem));
    if (missingTracks.length > 0) {
        throw new Error(`Missing OpenMSX MP3 tracks for MIDI compositions: ${missingTracks.map((stem) => `${stem}.mp3`).join(', ')}`);
    }
    return files.sort((a, b) => a.filename.localeCompare(b.filename));
}

function ensureDirNoSymlink(outDir, relDir) {
    const existingOutStat = assertNoSymlinksInPath(outDir, '--out-dir', { mustExist: false });
    if (existingOutStat === null) {
        fs.mkdirSync(outDir, { recursive: true });
    } else if (!existingOutStat.isDirectory()) {
        throw new Error(`Expected directory for --out-dir: ${outDir}`);
    }
    const realOutDir = fs.realpathSync(outDir);
    if (realOutDir !== outDir) {
        throw new Error(`Refusing symlinked --out-dir: ${outDir}`);
    }

    if (relDir && relDir !== '.') {
        const parts = relDir.split(path.sep).filter(Boolean);
        let current = outDir;
        for (const part of parts) {
            current = path.join(current, part);
            let st = null;
            try {
                st = fs.lstatSync(current);
            } catch (err) {
                if (err && err.code !== 'ENOENT') throw err;
            }
            if (st) {
                if (st.isSymbolicLink()) {
                    throw new Error(`Refusing symlink destination directory: ${current}`);
                }
                if (!st.isDirectory()) {
                    throw new Error(`Expected directory at destination: ${current}`);
                }
            } else {
                fs.mkdirSync(current);
            }
            const realCur = fs.realpathSync(current);
            if (!isSameOrSubpath(realOutDir, realCur)) {
                throw new Error(`Destination directory escapes --out-dir: ${current}`);
            }
        }
    }
    return realOutDir;
}

function writeBufferNoSymlink(outDir, relPath, expectedBuf, expectedSize, expectedSha256) {
    const realOutDir = ensureDirNoSymlink(outDir, path.dirname(relPath));
    const destPath = path.join(outDir, relPath);

    const assertReplaceableDestination = () => {
        let destStat;
        try {
            destStat = fs.lstatSync(destPath);
        } catch (err) {
            if (err && err.code === 'ENOENT') return;
            throw err;
        }
        if (destStat.isSymbolicLink()) {
            throw new Error(`Refusing symlink destination file: ${destPath}`);
        }
        if (!destStat.isFile()) {
            throw new Error(`Expected regular file at destination: ${destPath}`);
        }
        if (destStat.nlink > 1) {
            throw new Error(`Refusing hard-linked destination file: ${destPath}`);
        }
    };
    assertReplaceableDestination();

    // Never truncate an existing inode: write an exclusive sibling, verify, then rename over.
    const tmpPath = path.join(
        path.dirname(destPath),
        `.${path.basename(destPath)}.${crypto.randomBytes(8).toString('hex')}.tmp`
    );
    const writeFd = fs.openSync(
        tmpPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW,
        0o644
    );
    try {
        try {
            fs.writeFileSync(writeFd, expectedBuf);
        } finally {
            fs.closeSync(writeFd);
        }
        const verify = readRegularFileNoSymlink(tmpPath, `written ${relPath}`, realOutDir);
        if (verify.size_bytes !== expectedSize || verify.sha256 !== expectedSha256) {
            throw new Error(`Integrity verification failed after writing ${relPath}.`);
        }
        assertReplaceableDestination();
        fs.renameSync(tmpPath, destPath);
        return verify;
    } catch (err) {
        fs.rmSync(tmpPath, { force: true });
        throw err;
    }
}

function runGit(cwd, args) {
    try {
        return execFileSync('git', args, {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
    } catch (_err) {
        return null;
    }
}

/* Same rules as os/emscripten/web_shell.js: a source archive naming the exact commit. */
function assertImmutableSourceUrl(rawUrl, commit) {
    let url;
    try {
        url = new URL(rawUrl);
    } catch (_err) {
        throw new Error(`Invalid --source-url: ${rawUrl}`);
    }
    if (url.protocol !== 'https:' || url.username || url.password || /[\s"'<>\\]/.test(rawUrl)) {
        throw new Error(`--source-url must be a plain https URL without credentials: ${rawUrl}`);
    }
    const pathname = url.pathname;
    if (rawUrl.includes('#')
        || !/\.(tar\.gz|tgz|tar\.xz|zip)$/i.test(pathname)
        || /\/(tree|blob|heads|latest|refs)\//.test(pathname)
        || !new RegExp(`(^|[^0-9A-Fa-f])${commit}($|[^0-9A-Fa-f])`).test(pathname)) {
        throw new Error(
            `--source-url must be a source archive (.tar.gz, .tgz, .tar.xz, .zip) whose path names commit ${commit}: ${rawUrl}`
        );
    }
    return url.href;
}

/* True when the checkout has uncommitted or untracked files. Fails closed if a checkout
 * cannot be inspected; a directory that is not a checkout has no working tree. */
function isWorkingTreeDirty(repoRoot) {
    const inside = runGit(repoRoot, ['rev-parse', '--is-inside-work-tree']);
    if (inside !== 'true' && !fs.existsSync(path.join(repoRoot, '.git'))) return false;
    const status = runGit(repoRoot, ['status', '--porcelain', '--untracked-files=all']);
    if (status === null) {
        throw new Error(`Cannot verify that the git working tree is clean: ${repoRoot}`);
    }
    return status !== '';
}

function resolveCorrespondingSource(rawOpts, repoRoot) {
    const dirty = isWorkingTreeDirty(repoRoot);
    if (dirty && !rawOpts.allowDirty) {
        throw new Error(
            'Git working tree has uncommitted or untracked changes, so no commit matches this build. ' +
            'Commit them first, or pass --allow-dirty for a local development preview.'
        );
    }
    let commit = rawOpts.sourceCommit ? String(rawOpts.sourceCommit).toLowerCase() : null;
    if (commit !== null && !COMMIT_REGEX.test(commit)) {
        throw new Error(`Invalid --source-commit (need 40 hex characters): ${rawOpts.sourceCommit}`);
    }
    const warning = dirty
        ? 'DEVELOPMENT BUILD from a dirty working tree; the source archive does not match this build.'
        : null;
    if (commit === null) {
        const head = runGit(repoRoot, ['rev-parse', 'HEAD']);
        if (head && COMMIT_REGEX.test(head)) {
            commit = head;
        }
    }

    if (commit === null && rawOpts.sourceUrl) {
        commit = (/(?<![0-9A-Fa-f])[0-9a-f]{40}(?![0-9A-Fa-f])/.exec(String(rawOpts.sourceUrl)) || [null])[0];
    }
    if (commit === null) {
        throw new Error('Cannot determine corresponding source: pass --source-url (and --source-commit), or stage from a git checkout.');
    }
    const url = assertImmutableSourceUrl(rawOpts.sourceUrl || `${SOURCE_REPO_URL}/archive/${commit}.tar.gz`, commit);
    return { commit, url, warning, dirty };
}

/* Why the compiled artifacts cannot be tied to `commit`, or null when they can. */
function findBuildMismatch(buildDir, realBuildDir, wasm, commit) {
    let text;
    try {
        text = readRegularFileNoSymlink(path.join(buildDir, REV_REL_PATH), REV_REL_PATH, realBuildDir)
            .buffer.toString('utf8');
    } catch (err) {
        return `cannot read ${REV_REL_PATH}: ${err.message}`;
    }
    const single = (pattern) => {
        const matches = [...text.matchAll(pattern)];
        return matches.length === 1 ? matches[0][1] : null;
    };
    const revision = single(/^const char _openttd_revision\[\] = "([^"\\\r\n]+)";/gm);
    const hash = single(/^const char _openttd_revision_hash\[\] = "([0-9a-f]{40})";/gm);
    const modified = single(/^const uint8_t _openttd_revision_modified = (\d+);/gm);
    if (revision === null || hash === null || modified === null) {
        return `${REV_REL_PATH} lacks a single revision string, 40-hex revision hash and modified flag`;
    }
    if (Number(modified) !== 0) {
        return `build was compiled from a modified or unknown tree (_openttd_revision_modified = ${modified})`;
    }
    if (hash !== commit) {
        return `build was compiled from commit ${hash}, not source commit ${commit}`;
    }
    if (!wasm.includes(Buffer.from(`${commit}\0`, 'utf8')) || !wasm.includes(Buffer.from(`${revision}\0`, 'utf8'))) {
        return `openttd.wasm does not embed NUL-terminated commit ${commit} and revision "${revision}" (stale or modified binary?)`;
    }
    return null;
}

function stampNotices(info, source) {
    let text = info.buffer.toString('utf8');
    const commitText = source.commit;
    const hasCommitMarker = text.includes(COMMIT_MARKER);
    const hasUrlMarker = text.includes(URL_MARKER);
    if (hasCommitMarker && hasUrlMarker) {
        text = text.split(COMMIT_MARKER).join(commitText).split(URL_MARKER).join(source.url);
    } else if (hasCommitMarker || hasUrlMarker || !text.includes(source.url) || !text.includes(commitText)) {
        throw new Error(
            `${NOTICES_REL_PATH} must contain ${COMMIT_MARKER} and ${URL_MARKER} (or already name this exact source).`
        );
    }
    if (source.dirty && !text.startsWith(DIRTY_NOTICE_TAG)) {
        text = `${DIRTY_NOTICE_TAG}\n` +
            'This bundle was staged from uncommitted changes or unverified build artifacts. The commit and\n' +
            'archive named below are NOT its exact corresponding source. Do not redistribute this bundle.\n\n' +
            text.replace('for this exact build:', 'for the last commit (NOT an exact match for this build):');
    }
    const buffer = Buffer.from(text, 'utf8');
    return {
        buffer,
        size_bytes: buffer.byteLength,
        sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    };
}

/* Returns `source` with comments AND string/regex contents blanked, preserving offsets. */
function maskNonCode(source) {
    const out = source.split('');
    const blank = (from, to) => {
        for (let k = from; k < to && k < out.length; k++) {
            if (out[k] !== '\n') out[k] = ' ';
        }
    };
    let lastToken = '';
    let i = 0;
    while (i < source.length) {
        const c = source[i];
        const next = source[i + 1];
        if (c === '/' && next === '/') {
            const end = source.indexOf('\n', i);
            const stop = end === -1 ? source.length : end;
            blank(i, stop);
            i = stop;
        } else if (c === '/' && next === '*') {
            const end = source.indexOf('*/', i + 2);
            const stop = end === -1 ? source.length : end + 2;
            blank(i, stop);
            i = stop;
        } else if (c === "'" || c === '"' || c === '`') {
            let j = i + 1;
            while (j < source.length && source[j] !== c) j += source[j] === '\\' ? 2 : 1;
            blank(i + 1, j);
            i = j + 1;
            lastToken = 'value';
        } else if (c === '/' && (lastToken === '' || lastToken === 'return' || /^[(,=:[!&|?{};+\-*%<>~^]$/.test(lastToken))) {
            let j = i + 1;
            let inClass = false;
            while (j < source.length && source[j] !== '\n' && (inClass || source[j] !== '/')) {
                if (source[j] === '\\') j++;
                else if (source[j] === '[') inClass = true;
                else if (source[j] === ']') inClass = false;
                j++;
            }
            blank(i + 1, j);
            i = j + 1;
            lastToken = 'value';
        } else if (/[A-Za-z0-9_$]/.test(c)) {
            let j = i + 1;
            while (j < source.length && /[A-Za-z0-9_$]/.test(source[j])) j++;
            lastToken = source.slice(i, j);
            i = j;
        } else {
            if (!/\s/.test(c)) lastToken = c;
            i++;
        }
    }
    return out.join('');
}

function braceDepthAt(code, index) {
    let depth = 0;
    for (let i = 0; i < index; i++) {
        if (code[i] === '{' || code[i] === '(' || code[i] === '[') depth++;
        else if (code[i] === '}' || code[i] === ')' || code[i] === ']') depth--;
    }
    return depth;
}

const JS_TOKEN_REGEX = />>>=|===|!==|>>>|\*\*=|<<=|>>=|&&=|\|\|=|\?\?=|\.\.\.|=>|==|!=|<=|>=|&&|\|\||\?\?|\+\+|--|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|\*\*|<<|>>|[A-Za-z0-9_$]+|\S/g;
const ASSIGNMENT_OPERATORS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=']);
const DECLARATION_KEYWORDS = new Set(['var', 'let', 'const', 'function', 'class']);

/* Whether the comma at `commaIndex` separates declarators of a var/let/const statement. */
function isDeclaratorComma(tokens, commaIndex) {
    let depth = 0;
    for (let i = commaIndex - 1; i >= 0; i--) {
        const text = tokens[i].text;
        if (text === ')' || text === ']' || text === '}') {
            depth++;
        } else if (text === '(' || text === '[' || text === '{') {
            if (depth === 0) return false;
            depth--;
        } else if (depth === 0) {
            if (text === ';') return false;
            if (text === 'var' || text === 'let' || text === 'const') return true;
        }
    }
    return false;
}

/* Locates the single top-level `var|const <name> = '...';` in comment/string-stripped code. */
function findSwDeclaration(swSource, code, name, swSrcPath) {
    const tokens = [...code.matchAll(JS_TOKEN_REGEX)].map((m) => ({ text: m[0], index: m.index }));
    const textAt = (i) => (tokens[i] ? tokens[i].text : '');
    const declarations = [];
    let mutations = 0;
    tokens.forEach((token, i) => {
        if (token.text !== name) return;
        if (DECLARATION_KEYWORDS.has(textAt(i - 1))) {
            declarations.push(i - 1);
            return;
        }
        if (textAt(i - 1) === ',' && isDeclaratorComma(tokens, i - 1)) mutations++;
        // Look through any parentheses wrapping the identifier: `(NAME) = ...`.
        let open = 0;
        while (textAt(i - 1 - open) === '(') open++;
        let close = 0;
        while (close < open && textAt(i + 1 + close) === ')') close++;
        const before = textAt(i - 1 - open);
        const after = textAt(i + 1 + close);
        if (ASSIGNMENT_OPERATORS.has(after) || after === '++' || after === '--' ||
            before === '++' || before === '--' ||
            (before === 'for' && (after === 'in' || after === 'of'))) {
            mutations++;
        }
    });
    const destructured = new RegExp(`[\\[{][^\\[\\]{}()=;]*\\b${name}\\b[^\\[\\]{}()=;]*[\\]}]\\s*=(?!=)`).test(code);
    if (declarations.length !== 1 || mutations !== 0 || destructured) {
        throw new Error(
            `Expected exactly 1 var ${name} declaration in ${swSrcPath}, found ` +
            `${declarations.length} declaration(s) and ${mutations} other assignment(s).`
        );
    }
    const start = tokens[declarations[0]].index;
    const match = new RegExp(`^(var|const)\\s+${name}\\s*=\\s*(?:'[^'\\n]*'|"[^"\\n]*")\\s*;`).exec(swSource.slice(start));
    if (!match) {
        throw new Error(`Invalid var ${name} declaration in ${swSrcPath}: expected a single-declarator string.`);
    }
    if (braceDepthAt(code, start) !== 0 || !/(^|[;}])\s*$/.test(code.slice(0, start))) {
        throw new Error(`Expected exactly 1 var ${name} declaration at top level in ${swSrcPath}.`);
    }
    return { name, keyword: match[1], start, end: start + match[0].length };
}

function findSwStampDeclarations(swSource, swSrcPath) {
    // Template interpolations are blanked by maskNonCode, so they may not mention the stamps at all.
    if (/`[^`]*\$\{[^`]*BUILD_MANIFEST_(?:VERSION|SHA256)[^`]*`/.test(swSource)) {
        throw new Error(`Expected exactly 1 var BUILD_MANIFEST_VERSION declaration in ${swSrcPath}; template use is not allowed.`);
    }
    const code = maskNonCode(swSource);
    return ['BUILD_MANIFEST_VERSION', 'BUILD_MANIFEST_SHA256']
        .map((name) => findSwDeclaration(swSource, code, name, swSrcPath));
}

export async function stageWebBundle(rawOpts) {
    if (!rawOpts || !rawOpts.buildDir) {
        throw new Error('--build-dir is required.');
    }
    if (!rawOpts.outDir) {
        throw new Error('--out-dir is required (in-place staging into --build-dir is prohibited).');
    }

    const buildDir = path.resolve(rawOpts.buildDir);
    const outDir = path.resolve(rawOpts.outDir);

    // Reject overlapping buildDir and outDir before touching filesystem.
    if (isSameOrSubpath(buildDir, outDir) || isSameOrSubpath(outDir, buildDir)) {
        throw new Error(
            `--out-dir (${outDir}) must be strictly separate from --build-dir (${buildDir}) and must not be nested inside or contain it.`
        );
    }

    // Reject symlinks on --build-dir and --out-dir (target and existing ancestors).
    const buildDirStat = assertNoSymlinksInPath(buildDir, '--build-dir', { mustExist: true });
    if (!buildDirStat.isDirectory()) {
        throw new Error(`Expected directory for --build-dir: ${buildDir}`);
    }
    const realBuildDir = fs.realpathSync(buildDir);
    if (realBuildDir !== buildDir) {
        throw new Error(`Refusing symlinked --build-dir: ${buildDir}`);
    }

    const outDirStat = assertNoSymlinksInPath(outDir, '--out-dir', { mustExist: false });
    if (outDirStat !== null) {
        if (!outDirStat.isDirectory()) {
            throw new Error(`Expected directory for --out-dir: ${outDir}`);
        }
        const realOutDir = fs.realpathSync(outDir);
        if (realOutDir !== outDir) {
            throw new Error(`Refusing symlinked --out-dir: ${outDir}`);
        }
        if (isSameOrSubpath(realBuildDir, realOutDir) || isSameOrSubpath(realOutDir, realBuildDir)) {
            throw new Error(`Resolved --out-dir (${realOutDir}) overlaps --build-dir (${realBuildDir}).`);
        }
    }

    // Read every required source file ONCE into a Buffer after symlink + regular-file checks.
    const coreFileData = new Map();
    for (const rel of REQUIRED_CORE_FILES) {
        const srcPath = path.join(buildDir, rel);
        coreFileData.set(rel, readRegularFileNoSymlink(srcPath, rel, realBuildDir));
    }

    // Validate both sw.js stamp declarations before writing anything.
    const swSrcPath = path.join(buildDir, 'sw.js');
    const swSource = coreFileData.get('sw.js').buffer.toString('utf8');
    const swDecls = findSwStampDeclarations(swSource, swSrcPath);

    const repoRoot = rawOpts.repoRoot
        ? path.resolve(rawOpts.repoRoot)
        : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const source = resolveCorrespondingSource(rawOpts, repoRoot);
    const mismatch = findBuildMismatch(buildDir, realBuildDir, coreFileData.get('openttd.wasm').buffer, source.commit);
    if (mismatch !== null) {
        if (!rawOpts.allowDirty) {
            throw new Error(
                `Build artifacts do not correspond to the release source: ${mismatch}. ` +
                'Rebuild from the committed tree, or pass --allow-dirty for a local development preview.'
            );
        }
        source.dirty = true;
        source.warning = `DEVELOPMENT BUILD; the source archive is not verified to match this build: ${mismatch}.`;
    }
    // Stamp before hashing so the manifest describes the staged notices file.
    coreFileData.set(NOTICES_REL_PATH, stampNotices(coreFileData.get(NOTICES_REL_PATH), source));

    const sortedAssets = [...MANIFEST_CORE_ASSET_FILES].sort();
    const coreAssets = sortedAssets.map((rel) => {
        const info = coreFileData.get(rel);
        return {
            path: rel,
            size_bytes: info.size_bytes,
            sha256: info.sha256,
        };
    });

    let opengfxData = null;
    if (rawOpts.opengfx) {
        const resolvedOpengfx = path.resolve(rawOpts.opengfx);
        opengfxData = readRegularFileNoSymlink(resolvedOpengfx, '--opengfx');
        if (!rawOpts.allowCustomOpengfx && opengfxData.sha256 !== PINNED_OPENGFX_SHA256) {
            throw new Error(
                `OpenGFX 7.1 SHA-256 mismatch: expected ${PINNED_OPENGFX_SHA256}, got ${opengfxData.sha256}. ` +
                'Refusing to stage unverified base graphics (pass --allow-custom-opengfx only for testing).'
            );
        }
    }

    let opensfxData = null;
    if (rawOpts.opensfx) {
        const resolvedOpensfx = path.resolve(rawOpts.opensfx);
        opensfxData = readRegularFileNoSymlink(resolvedOpensfx, '--opensfx');
        if (!isValidUstarTar(opensfxData.buffer)) {
            throw new Error('OpenSFX 1.0.3 archive is not a valid USTAR tar file.');
        }
        if (!rawOpts.allowCustomOpensfx && opensfxData.sha256 !== PINNED_OPENSFX_SHA256) {
            throw new Error(
                `OpenSFX 1.0.3 SHA-256 mismatch: expected ${PINNED_OPENSFX_SHA256}, got ${opensfxData.sha256}. ` +
                'Refusing to stage unverified sound assets (pass --allow-custom-opensfx only for testing).'
            );
        }
    }

    if (rawOpts.openmsxTracks && !rawOpts.openmsx) throw new Error('--openmsx-tracks requires --openmsx');
    if (rawOpts.openmsx && !rawOpts.openmsxTracks) throw new Error('--openmsx requires --openmsx-tracks');
    let openmsxData = null;
    let openmsxTracks = [];
    if (rawOpts.openmsx) {
        openmsxData = readRegularFileNoSymlink(path.resolve(rawOpts.openmsx), '--openmsx');
        if (!isValidUstarTar(openmsxData.buffer)) throw new Error('OpenMSX 0.4.2 archive is not a valid USTAR tar file.');
        if (!rawOpts.allowCustomOpenmsx && openmsxData.sha256 !== PINNED_OPENMSX_SHA256) {
            throw new Error(
                `OpenMSX 0.4.2 SHA-256 mismatch: expected ${PINNED_OPENMSX_SHA256}, got ${openmsxData.sha256}. ` +
                'Refusing to stage unverified music assets (pass --allow-custom-openmsx only for testing).'
            );
        }
        openmsxTracks = readOpenmsxTracks(rawOpts.openmsxTracks, openmsxData.buffer);
    }

    let buildId;
    if (rawOpts.buildId !== null && rawOpts.buildId !== undefined && rawOpts.buildId !== '') {
        if (rawOpts.buildId.trim().toLowerCase() === '__dev__') {
            throw new Error('Invalid --build-id "__DEV__" (reserved placeholder).');
        }
        if (!BUILD_ID_REGEX.test(rawOpts.buildId)) {
            throw new Error(`Invalid --build-id "${rawOpts.buildId}" (must match ${BUILD_ID_REGEX}).`);
        }
        buildId = rawOpts.buildId;
    } else {
        const combined = crypto.createHash('sha256');
        for (const entry of coreAssets) {
            combined.update(`${entry.path}\0${entry.sha256}\n`);
        }
        combined.update(opengfxData
            ? `baseset:${PINNED_OPENGFX_ID}\0${opengfxData.size_bytes}\0${opengfxData.sha256}\n`
            : 'baseset:none\n');
        combined.update(opensfxData
            ? `optional:${PINNED_OPENSFX_ID}\0${opensfxData.size_bytes}\0${opensfxData.sha256}\n`
            : 'optional:opensfx:none\n');
        combined.update(openmsxData
            ? `optional:${PINNED_OPENMSX_ID}\0${openmsxData.size_bytes}\0${openmsxData.sha256}\n`
            : 'optional:openmsx:none\n');
        for (const track of openmsxTracks) combined.update(`track:${track.key}\0${track.info.size_bytes}\0${track.info.sha256}\n`);
        combined.update(`source:${source.commit || source.url}\n`);
        const shortBundle = combined.digest('hex').slice(0, 12);
        buildId = source.commit ? `bundle-${shortBundle}-${source.commit.slice(0, 9)}` : `bundle-${shortBundle}`;
    }

    // All validation passed; now write verified Buffers safely to outDir.
    ensureDirNoSymlink(outDir, '.');

    for (const rel of sortedAssets) {
        const info = coreFileData.get(rel);
        writeBufferNoSymlink(outDir, rel, info.buffer, info.size_bytes, info.sha256);
        writePrecompressedSidecars(path.join(outDir, rel));
    }

    let basesetEntry = null;
    if (opengfxData) {
        writeBufferNoSymlink(outDir, PINNED_OPENGFX_PATH, opengfxData.buffer, opengfxData.size_bytes, opengfxData.sha256);
        writePrecompressedSidecars(path.join(outDir, PINNED_OPENGFX_PATH));
        basesetEntry = {
            id: PINNED_OPENGFX_ID,
            path: PINNED_OPENGFX_PATH,
            size_bytes: opengfxData.size_bytes,
            sha256: opengfxData.sha256,
            license: 'GPL-2.0-only',
            source_url: PINNED_OPENGFX_SOURCE_URL,
        };
    }

    let optionalAssets = undefined;
    if (opensfxData) {
        writeBufferNoSymlink(outDir, PINNED_OPENSFX_PATH, opensfxData.buffer, opensfxData.size_bytes, opensfxData.sha256);
        writePrecompressedSidecars(path.join(outDir, PINNED_OPENSFX_PATH));
        optionalAssets = {
            opensfx: {
                id: PINNED_OPENSFX_ID,
                path: PINNED_OPENSFX_PATH,
                sha256: opensfxData.sha256,
                bytes: opensfxData.size_bytes,
                license: 'CC-BY-SA-3.0 / GPL-2.0-or-later / CDDL-1.1',
                source_url: PINNED_OPENSFX_SOURCE_URL,
            },
        };
    }
    if (openmsxData) {
        writeBufferNoSymlink(outDir, PINNED_OPENMSX_PATH, openmsxData.buffer, openmsxData.size_bytes, openmsxData.sha256);
        writePrecompressedSidecars(path.join(outDir, PINNED_OPENMSX_PATH));
        const tracks = {};
        for (const track of openmsxTracks) {
            const relPath = `${PINNED_OPENMSX_TRACKS_DIR}/${track.filename}`;
            writeBufferNoSymlink(outDir, relPath, track.info.buffer, track.info.size_bytes, track.info.sha256);
            tracks[track.key] = { path: relPath, bytes: track.info.size_bytes, sha256: track.info.sha256 };
        }
        optionalAssets ??= {};
        optionalAssets.openmsx = {
            id: PINNED_OPENMSX_ID,
            path: PINNED_OPENMSX_PATH,
            sha256: openmsxData.sha256,
            bytes: openmsxData.size_bytes,
            license: 'GPL-2.0-only',
            source_url: PINNED_OPENMSX_SOURCE_URL,
            soundfont_license: 'MIT (FluidR3 GM SoundFont via FluidSynth LGPL-2.1)',
            tracks,
        };
    }

    const manifest = {
        schema: 1,
        build_id: buildId,
        core_assets: coreAssets,
        baseset: basesetEntry,
        ...(optionalAssets ? { optional_assets: optionalAssets } : {}),
        corresponding_source: {
            commit: source.commit,
            url: source.url,
            license: 'GPL-2.0-only',
            ...(source.dirty ? { dirty_working_tree: true } : {}),
        },
    };

    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    const manifestSha = crypto.createHash('sha256').update(manifestBuf).digest('hex');

    // sw.js is not a core asset, so pinning the manifest digest inside it is not circular.
    const stampValues = { BUILD_MANIFEST_VERSION: buildId, BUILD_MANIFEST_SHA256: manifestSha };
    let stampedSw = swSource;
    for (const decl of [...swDecls].sort((a, b) => b.start - a.start)) {
        stampedSw = stampedSw.slice(0, decl.start)
            + `${decl.keyword} ${decl.name} = '${stampValues[decl.name]}';`
            + stampedSw.slice(decl.end);
    }
    const stampedSwBuf = Buffer.from(stampedSw, 'utf8');
    const stampedSwSha = crypto.createHash('sha256').update(stampedSwBuf).digest('hex');
    writeBufferNoSymlink(outDir, 'sw.js', stampedSwBuf, stampedSwBuf.byteLength, stampedSwSha);
    writeBufferNoSymlink(outDir, 'build-manifest.json', manifestBuf, manifestBuf.byteLength, manifestSha);

    return {
        outDir,
        manifestPath: path.join(outDir, 'build-manifest.json'),
        swOutPath: path.join(outDir, 'sw.js'),
        manifest,
        sourceWarning: source.warning,
    };
}

async function main() {
    let opts;
    try {
        opts = parseArgs(process.argv.slice(2));
    } catch (err) {
        console.error(`Error: ${err.message}\n\n${usage()}`);
        process.exitCode = 1;
        return;
    }

    if (opts.help) {
        console.log(usage());
        return;
    }

    try {
        const result = await stageWebBundle(opts);
        if (result.sourceWarning) console.error(`Warning: ${result.sourceWarning}`);
        console.log(JSON.stringify({
            ok: true,
            build_id: result.manifest.build_id,
            out_dir: result.outDir,
            manifest: result.manifestPath,
            core_asset_count: result.manifest.core_assets.length,
            baseset: result.manifest.baseset ? result.manifest.baseset.path : null,
            corresponding_source: result.manifest.corresponding_source.url,
            ...(result.manifest.optional_assets?.openmsx ? { openmsx: result.manifest.optional_assets.openmsx } : {}),
        }, null, 2));
    } catch (err) {
        console.error(`Error: ${err.message}`);
        process.exitCode = 1;
    }
}

const isDirectRun = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
    main();
}
