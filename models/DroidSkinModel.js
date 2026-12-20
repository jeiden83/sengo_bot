// models/DroidSkinModel.js
// Catálogo de skins publicadas para el renderer de osu!droid (tabla `droid_skins`)
// y preferencia de skin predeterminada por usuario (`users.droid_skin_slug`).

const { getSupabaseClient } = require('../db/database.js');

const TABLE = 'droid_skins';
const SKINS_SELECT = 'id,slug,name,author,sha256,size,meta,updated_at';
const CACHE_TTL_MS = 60 * 1000;
const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;

let skinsCache = { data: null, ts: 0 };

/**
 * Skins publicadas y activas, ordenadas por nombre.
 * Usa una caché corta en memoria (60s) para autocomplete y búsquedas rápidas.
 * @param {{ forceRefresh?: boolean }} [opts]
 * @returns {Promise<Array<object>>}
 */
async function listSkins({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && skinsCache.data && (now - skinsCache.ts) < CACHE_TTL_MS) {
        return skinsCache.data;
    }

    const db = getSupabaseClient();
    if (!db) throw new Error('Base de datos no disponible');

    const { data, error } = await db
        .from(TABLE)
        .select(SKINS_SELECT)
        .eq('enabled', true)
        .order('name');

    if (error) throw new Error(error.message);

    const list = data || [];
    skinsCache = { data: list, ts: now };
    return list;
}

/**
 * Busca una skin publicada por slug exacto.
 * @param {string} slug
 * @returns {Promise<object|null>}
 */
async function findSkinBySlug(slug) {
    const want = String(slug || '').trim().toLowerCase();
    if (!SLUG_REGEX.test(want)) return null;

    const db = getSupabaseClient();
    if (!db) throw new Error('Base de datos no disponible');

    const { data, error } = await db
        .from(TABLE)
        .select(SKINS_SELECT)
        .eq('enabled', true)
        .eq('slug', want)
        .maybeSingle();

    if (error) throw new Error(error.message);
    return data || null;
}

/**
 * Resuelve una consulta de usuario contra el catálogo de skins:
 * 1) Palabra clave "default"/"none" -> skin por defecto de osu!droid.
 * 2) Match exacto por slug.
 * 3) Match parcial case-insensitive por slug o nombre (único resultado = resuelta).
 * ponytail: el catálogo de skins publicadas es pequeño (decenas); si creciera a cientos, migrar a ilike en SQL.
 * @param {string} query
 * @param {{ forceRefresh?: boolean }} [opts]
 * @returns {Promise<{ skin: object|null, matches: Array<object>, isDefault?: boolean }>}
 */
async function resolveSkin(query, opts = {}) {
    const raw = String(query || '').trim().toLowerCase();
    if (!raw || raw === 'default' || raw === 'none' || raw === 'ninguna' || raw === 'reset') {
        return { skin: null, matches: [], isDefault: true };
    }

    const skins = await listSkins(opts);

    // 1. Coincidencia exacta por slug
    const exact = skins.find(s => s.slug.toLowerCase() === raw);
    if (exact) {
        return { skin: exact, matches: [exact] };
    }

    // 2. Coincidencia parcial por slug o nombre
    const normalizedQuery = raw.replace(/[-_\s]+/g, ' ').trim();
    const matches = skins.filter(s => {
        const slugLower = String(s.slug || '').toLowerCase();
        const nameLower = String(s.name || '').toLowerCase();
        const slugNorm = slugLower.replace(/[-_]+/g, ' ');
        return (
            slugLower.includes(raw) ||
            nameLower.includes(raw) ||
            slugNorm.includes(normalizedQuery) ||
            nameLower.includes(normalizedQuery)
        );
    });

    if (matches.length === 1) {
        return { skin: matches[0], matches };
    }

    return { skin: null, matches };
}

/**
 * Lee el slug de la skin predeterminada de osu!droid del usuario (tabla `users`).
 * Si la columna aún no existe o hay error de red, devuelve null para no bloquear el render.
 * @param {string} discordId
 * @returns {Promise<string|null>}
 */
async function getUserDefaultSkin(discordId) {
    if (!discordId) return null;
    const db = getSupabaseClient();
    if (!db) return null;

    try {
        const { data, error } = await db
            .from('users')
            .select('droid_skin_slug')
            .eq('discord_id', discordId)
            .maybeSingle();

        if (error) {
            console.warn(`[DroidSkinModel] No se pudo leer droid_skin_slug para ${discordId}:`, error.message);
            return null;
        }
        return data?.droid_skin_slug || null;
    } catch (err) {
        console.warn(`[DroidSkinModel] Error al consultar skin por defecto de ${discordId}:`, err.message);
        return null;
    }
}

/**
 * Guarda o limpia la skin predeterminada de osu!droid del usuario en `users.droid_skin_slug`.
 * @param {string} discordId
 * @param {string|null} slug
 * @returns {Promise<string|null>}
 */
async function setUserDefaultSkin(discordId, slug) {
    if (!discordId) throw new Error('Se requiere la ID de Discord para guardar la skin predeterminada.');
    const db = getSupabaseClient();
    if (!db) throw new Error('Base de datos no disponible');

    const value = slug ? String(slug).trim().toLowerCase() : null;
    if (value && !SLUG_REGEX.test(value)) {
        throw new Error('Slug de skin inválido.');
    }

    const { error } = await db
        .from('users')
        .upsert(
            { discord_id: discordId, droid_skin_slug: value },
            { onConflict: 'discord_id' }
        );

    if (error) throw new Error(error.message);
    return value;
}

/** Limpia la caché en memoria (útil para tests o recarga). */
function clearCache() {
    skinsCache = { data: null, ts: 0 };
}

module.exports = {
    TABLE,
    listSkins,
    findSkinBySlug,
    resolveSkin,
    getUserDefaultSkin,
    setUserDefaultSkin,
    clearCache
};
