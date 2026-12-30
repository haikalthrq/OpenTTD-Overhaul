import { validateRoomManifest } from '../room-manifest/manifest.mjs';

export const ALLOWED_MAP_SIZES = Object.freeze([256, 512, 1024]);
export const ALLOWED_LANDSCAPES = Object.freeze(['temperate', 'arctic', 'tropic', 'toyland']);
export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 16;
export const MIN_STARTING_YEAR = 1950;
export const MAX_STARTING_YEAR = 2020;

function freezeDeep(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const child of Object.values(value)) freezeDeep(child);
    }
    return value;
}

const presetSeeds = [
    {
        id: 'p0-vanilla', preset_revision: 'p0-v1',
        name: 'JGRPP Standard (No NewGRF)',
        description: 'Default JGRPP 0.74.0 ruleset without extra NewGRF packages.',
        newgrfs: [], total_download_bytes: 0,
    },
    {
        id: 'p1-ogfx-rv', preset_revision: 'p1-v1',
        name: 'OpenGFX+ Road Vehicles',
        description: 'Verified BaNaNaS road vehicle enhancement matching OpenGFX.',
        newgrfs: [{ grfid: '4f472b32', engine_md5: 'b46f2d7781158dd122f2e4b2afc9f38f', params: [], source: 'bananas', download_bytes: 110834, license_ref: 'GPL-2.0-only (BaNaNaS)', name: 'OpenGFX+ Road Vehicles' }],
        total_download_bytes: 110834,
    },
    {
        id: 'p2-multi-trucks', preset_revision: 'p2-v1',
        name: 'ISR Objects & CZTR Trucks',
        description: 'ISR/DWE-style station objects and CZTR 32bpp truck set.',
        newgrfs: [
            { grfid: '504a0013', engine_md5: '8c19753cb66905e869534611828c2654', params: [], source: 'bananas', download_bytes: 1267711, license_ref: 'GPL-2.0-only (BaNaNaS)', name: 'ISR/DWE-style Objects' },
            { grfid: '4d490203', engine_md5: '2607a7620a7d12da457763d798d5d790', params: [], source: 'bananas', download_bytes: 22850005, license_ref: 'BaNaNaS verified', name: 'CZTR Truck set' },
        ],
        total_download_bytes: 24117716,
    },
];

export const PRESET_CATALOG = Object.freeze(presetSeeds.map((preset) => {
    const checked = validateRoomManifest({
        schema: 1, room_id: preset.id, build_id: 'preset-catalog-validation',
        world_generation: 1, preset_revision: preset.preset_revision, newgrfs: preset.newgrfs,
    });
    return freezeDeep({ ...preset, newgrfs: checked.newgrfs });
}));

export function getPresetById(presetId) {
    return PRESET_CATALOG.find((preset) => preset.id === presetId) ?? null;
}

export function listPresets() {
    return [...PRESET_CATALOG];
}

export function candidateNewgrfNames(entry) {
    const grfid = String(entry?.grfid ?? '').toLowerCase();
    const md5 = String(entry?.engine_md5 ?? '').toLowerCase();
    const shortMd5 = md5.slice(0, 8);
    return [
        `${grfid}-${shortMd5}.grf`, `${grfid}-${shortMd5}.tar`,
        `${grfid}-${md5}.grf`, `${grfid}-${md5}.tar`,
        `${grfid}_${shortMd5}.grf`, `${grfid}_${shortMd5}.tar`,
        `${grfid}_${md5}.grf`, `${grfid}_${md5}.tar`,
        `${grfid}.grf`, `${grfid}.tar`,
    ];
}

function invalid(message) {
    throw new TypeError(message);
}

export function validateRoomCreateOptions(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('Room options must be an object.');
    const name = input.name;
    if (typeof name !== 'string') invalid('name must be a string.');
    const normalizedName = name.trim();
    if (normalizedName.length < 3 || normalizedName.length > 64) invalid('name must contain 3 to 64 characters.');
    if (/[\u0000-\u001f\u007f]/.test(normalizedName)) invalid('name must not contain control characters.');

    const visibility = input.visibility ?? 'public';
    if (visibility !== 'public' && visibility !== 'private') invalid("visibility must be 'public' or 'private'.");
    const preset_id = input.preset_id ?? 'p0-vanilla';
    if (!getPresetById(preset_id)) invalid('preset_id must identify a known preset.');
    const map_width = input.map_width ?? 256;
    const map_height = input.map_height ?? 256;
    for (const [field, value] of [['map_width', map_width], ['map_height', map_height]]) {
        if (!Number.isInteger(value) || !ALLOWED_MAP_SIZES.includes(value)) invalid(`${field} must be one of ${ALLOWED_MAP_SIZES.join(', ')}.`);
    }
    const landscape = input.landscape ?? 'temperate';
    if (!ALLOWED_LANDSCAPES.includes(landscape)) invalid(`landscape must be one of ${ALLOWED_LANDSCAPES.join(', ')}.`);
    const starting_year = input.starting_year ?? 1970;
    if (!Number.isInteger(starting_year) || starting_year < MIN_STARTING_YEAR || starting_year > MAX_STARTING_YEAR) invalid(`starting_year must be an integer from ${MIN_STARTING_YEAR} to ${MAX_STARTING_YEAR}.`);
    const max_players = input.max_players ?? 8;
    if (!Number.isInteger(max_players) || max_players < MIN_PLAYERS || max_players > MAX_PLAYERS) invalid(`max_players must be an integer from ${MIN_PLAYERS} to ${MAX_PLAYERS}.`);
    const source_snapshot_id = input.source_snapshot_id ?? null;
    if (source_snapshot_id !== null && (typeof source_snapshot_id !== 'string' || !/^[a-zA-Z0-9_-]{8,64}$/.test(source_snapshot_id))) {
        invalid('source_snapshot_id must be null or a safe identifier of 8 to 64 characters.');
    }
    return { name: normalizedName, visibility, preset_id, map_width, map_height, landscape, starting_year, max_players, source_snapshot_id };
}

export function buildRoomManifestForRoom(room, preset) {
    if (!room || !preset) throw new TypeError('room and preset are required.');
    return validateRoomManifest({
        schema: 1,
        room_id: room.room_id,
        build_id: room.build_id,
        world_generation: room.world_generation,
        preset_revision: room.preset_revision,
        newgrfs: preset.newgrfs,
    });
}
