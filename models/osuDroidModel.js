// models/osuDroidModel.js
// Cliente y modelo de datos para la API v2 de osu!droid (new.osudroid.moe)

const { getSupabaseClient } = require('../db/database.js');

const DROID_API_BASE = 'https://new.osudroid.moe/api2';
const DROID_WEB_BASE = 'https://osudroid.moe';

// Caché en memoria para evitar saturar el rate limit (20 req/min por IP)
const cacheMap = new Map();
const CACHE_TTL_MS = 90 * 1000; // 90 segundos
const MAX_CACHE_ENTRIES = 120;

function getFromCache(key) {
    const entry = cacheMap.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiry) {
        cacheMap.delete(key);
        return null;
    }
    return entry.data;
}

function setInCache(key, data) {
    if (cacheMap.size >= MAX_CACHE_ENTRIES) {
        const firstKey = cacheMap.keys().next().value;
        cacheMap.delete(firstKey);
    }
    cacheMap.set(key, { data, expiry: Date.now() + CACHE_TTL_MS });
}

/**
 * Realiza una petición GET segura con timeout y caché a la API de osu!droid
 * @param {string} endpoint 
 * @returns {Promise<any|null>}
 */
async function fetchDroidApi(endpoint) {
    const cacheKey = `droid_${endpoint}`;
    const cached = getFromCache(cacheKey);
    if (cached !== null) return cached;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

    const url = `${DROID_API_BASE}${endpoint}`;
    const headers = {
        'User-Agent': 'SengoBot/2.9 (+https://github.com/jeiden83/sengo_bot)',
        'Accept': 'application/json'
    };

    try {
        const res = await fetch(url, { signal: controller.signal, headers });
        clearTimeout(timeout);

        if (res.status === 404) {
            return null;
        }

        if (res.status === 429) {
            console.warn(`[osuDroidModel] Rate limit 429 en ${url}`);
            const rateErr = new Error('DROID_RATE_LIMITED');
            rateErr.status = 429;
            throw rateErr;
        }

        if (!res.ok) {
            console.warn(`[osuDroidModel] Petición fallida (${res.status}): ${url}`);
            const apiErr = new Error(`DROID_API_ERROR_${res.status}`);
            apiErr.status = res.status;
            throw apiErr;
        }

        const data = await res.json();
        setInCache(cacheKey, data);
        return data;
    } catch (err) {
        clearTimeout(timeout);
        if (err.status === 429 || (err.message && err.message.startsWith('DROID_API_ERROR_'))) {
            throw err;
        }
        if (err.name === 'AbortError') {
            console.error(`[osuDroidModel] Timeout en ${endpoint}`);
            const timeoutErr = new Error('DROID_TIMEOUT');
            timeoutErr.status = 504;
            throw timeoutErr;
        }
        console.error(`[osuDroidModel] Error de red en ${endpoint}:`, err.message || err);
        const netErr = new Error('DROID_NETWORK_ERROR');
        netErr.status = 503;
        throw netErr;
    }
}

/**
 * Obtiene el perfil completo de un usuario por su nombre de usuario en osu!droid
 * @param {string} username 
 */
async function fetchProfileByUsername(username) {
    if (!username) return null;
    return fetchDroidApi(`/frontend/profile-username/${encodeURIComponent(username.trim())}`);
}

/**
 * Obtiene el perfil completo de un usuario por su UID numérico en osu!droid
 * @param {string|number} uid 
 */
async function fetchProfileByUid(uid) {
    if (!uid) return null;
    return fetchDroidApi(`/frontend/profile-uid/${encodeURIComponent(String(uid).trim())}`);
}

/**
 * Resuelve un usuario de osu!droid mediante username o UID numérico
 * @param {string} identifier 
 */
async function resolveDroidUser(identifier) {
    if (!identifier) return null;
    const cleanId = String(identifier).trim();

    // Si es puramente numérico, intentar buscar primero por UID
    if (/^\d+$/.test(cleanId)) {
        try {
            const byUid = await fetchProfileByUid(cleanId);
            if (byUid) return byUid;
        } catch (err) {
            if (err.status === 429 || err.message === 'DROID_TIMEOUT') throw err;
        }
    }

    // Buscar por nombre de usuario
    return fetchProfileByUsername(cleanId);
}

/**
 * Obtiene el leaderboard de un beatmap en osu!droid a partir de su hash MD5
 * @param {string} hash MD5 hash del beatmap
 * @param {number} page Página de resultados (por defecto 1)
 */
async function fetchLeaderboardByHash(hash, page = 1) {
    if (!hash) return null;
    return fetchDroidApi(`/game/leaderboard/?hash=${encodeURIComponent(hash.trim())}&page=${page}`);
}

/**
 * Busca las puntuaciones de un jugador en un mapa por UID y hash MD5
 * @param {string|number} uid 
 * @param {string} hash 
 */
async function searchScore(uid, hash) {
    if (!uid || !hash) return null;
    return fetchDroidApi(`/frontend/score-search?uid=${encodeURIComponent(String(uid).trim())}&hash=${encodeURIComponent(hash.trim())}`);
}

/**
 * Obtiene una página del ranking global o regional de PP en osu!droid
 * @param {string} [region='all'] - Código ISO del país (ej: 've', 'us') o 'all' para global
 * @param {number} [page=1] - Número de página (1-indexed, máx. 200)
 * @param {number} [limit=50] - Cantidad de resultados por página (máx. 50)
 */
async function fetchPlayerLeaderboard(region = 'all', page = 1, limit = 50) {
    const safeRegion = (!region || String(region).trim().toLowerCase() === 'all')
        ? 'all'
        : String(region).trim().toLowerCase();
    const safePage = Math.max(1, Math.min(200, Math.floor(Number(page) || 1)));
    const safeLimit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 50)));
    return fetchDroidApi(`/frontend/leaderboard/type=pp/region=${encodeURIComponent(safeRegion)}/page=${safePage}/limit=${safeLimit}`);
}

/**
 * Estima el ranking global o nacional que alcanzaría un jugador de osu!droid
 * con un valor de PP dado mediante búsqueda binaria sobre el leaderboard oficial.
 * @param {number} targetPP - Cantidad de PP simulado.
 * @param {string} [region='all'] - 'all' para ranking global o código ISO del país.
 * @param {number|null} [currentRank=null] - Posición actual para acotar la búsqueda.
 * @returns {Promise<number|null>} Posición estimada o null si no se puede determinar.
 */
async function estimateDroidRankByPP(targetPP, region = 'all', currentRank = null) {
    if (!targetPP || targetPP <= 0) return null;

    const regionParam = (!region || String(region).trim().toLowerCase() === 'all')
        ? 'all'
        : String(region).trim().toLowerCase();

    // ponytail: límite de 200 páginas (top 10,000) impuesto por la API v2 de osu!droid
    const MAX_API_PAGES = 200;

    try {
        const p1 = await fetchPlayerLeaderboard(regionParam, 1, 50);
        const firstResults = p1?.Results;
        if (!Array.isArray(firstResults) || firstResults.length === 0) return null;

        if (targetPP >= firstResults[0].OverallPP) return 1;

        const p1Last = firstResults[firstResults.length - 1].OverallPP;
        if (targetPP >= p1Last) {
            const idx = firstResults.findIndex(r => targetPP >= r.OverallPP);
            return idx >= 0 ? idx + 1 : firstResults.length;
        }

        const totalPages = Math.min(Number(p1.TotalPages) || 1, MAX_API_PAGES);
        if (totalPages <= 1) {
            return firstResults.length + 1;
        }

        let minPage = 2;
        let maxPage = (currentRank && currentRank > 0)
            ? Math.min(Math.ceil(currentRank / 50), totalPages)
            : totalPages;

        if (maxPage < minPage) {
            return 51;
        }

        let foundRank = null;
        let iterations = 0;

        while (minPage <= maxPage && iterations < 9) {
            iterations++;
            const midPage = Math.floor((minPage + maxPage) / 2);
            const data = await fetchPlayerLeaderboard(regionParam, midPage, 50);
            const results = data?.Results || [];

            if (results.length === 0) {
                maxPage = midPage - 1;
                continue;
            }

            const pFirst = results[0].OverallPP;
            const pLast = results[results.length - 1].OverallPP;

            if (targetPP < pLast) {
                minPage = midPage + 1;
            } else if (targetPP >= pFirst) {
                maxPage = midPage - 1;
            } else {
                let offset = results.length;
                for (let i = 0; i < results.length; i++) {
                    if (targetPP >= results[i].OverallPP) {
                        offset = i;
                        break;
                    }
                }
                foundRank = (midPage - 1) * 50 + offset + 1;
                break;
            }
        }

        if (foundRank === null) {
            if (minPage > totalPages) {
                return null;
            }
            if (minPage > maxPage) {
                foundRank = (maxPage * 50) + 1;
            }
        }

        return foundRank;
    } catch (err) {
        console.warn(`[osuDroidModel] No se pudo estimar ranking (${regionParam}):`, err.message || err);
        return null;
    }
}

/**
 * Formatea los mods de osu!droid en una cadena legible (+HD,DT,PR...)
 * @param {Array<object>|null} mods 
 * @returns {string}
 */
function formatDroidMods(mods) {
    if (!mods || !Array.isArray(mods) || mods.length === 0) {
        return '+NM';
    }

    const parts = mods.map(m => {
        if (!m || !m.acronym) return '';
        const acronym = m.acronym.toUpperCase();
        if (acronym === 'CS' && m.settings && m.settings.rateMultiplier) {
            return `CS(${m.settings.rateMultiplier}x)`;
        }
        return acronym;
    }).filter(Boolean);

    return parts.length > 0 ? `+${parts.join(',')}` : '+NM';
}

/**
 * Obtiene la URL de descarga directa del replay binario (.odr)
 * @param {number|string} scoreId 
 */
function getReplayUrl(scoreId) {
    if (!scoreId) return null;
    return `${DROID_WEB_BASE}/api/upload/${scoreId}.odr`;
}

/**
 * Comprueba (con caché en memoria) si el replay .odr existe en osudroid.moe usando HEAD.
 * @param {number|string} scoreId
 * @returns {Promise<boolean>}
 */
async function checkReplayExists(scoreId) {
    const url = getReplayUrl(scoreId);
    if (!url) return false;

    const cacheKey = `droid_replay_exists_${scoreId}`;
    const cached = getFromCache(cacheKey);
    if (cached !== null) return cached;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
        const res = await fetch(url, {
            method: 'HEAD',
            signal: controller.signal,
            headers: { 'User-Agent': 'SengoBot/2.9 (+https://github.com/jeiden83/sengo_bot)' }
        });
        const exists = res.ok;
        setInCache(cacheKey, exists);
        return exists;
    } catch {
        return false;
    } finally {
        clearTimeout(timeout);
    }
}

/**
 * Descarga el archivo binario del replay (.odr) de osu!droid
 * @param {number|string} scoreId
 * @returns {Promise<Buffer>}
 */
async function downloadReplay(scoreId) {
    const url = getReplayUrl(scoreId);
    if (!url) throw new Error('DROID_INVALID_SCORE_ID');

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
        const res = await fetch(url, {
            signal: controller.signal,
            headers: { 'User-Agent': 'SengoBot/2.9 (+https://github.com/jeiden83/sengo_bot)' }
        });
        if (res.status === 404) {
            const err = new Error('DROID_REPLAY_NOT_FOUND');
            err.status = 404;
            err.is404 = true;
            throw err;
        }
        if (!res.ok) {
            const err = new Error(`DROID_REPLAY_HTTP_${res.status}`);
            err.status = res.status;
            throw err;
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length === 0) throw new Error('DROID_REPLAY_EMPTY');
        return buf;
    } finally {
        clearTimeout(timeout);
    }
}

/**
 * Obtiene la URL del avatar del usuario de osu!droid
 * @param {number|string} userId 
 */
function getAvatarUrl(userId) {
    if (!userId) return null;
    return `${DROID_WEB_BASE}/user/avatar/${userId}.png`;
}

/**
 * Obtiene la URL del banner del usuario de osu!droid
 * @param {number|string} userId 
 */
function getBannerUrl(userId) {
    if (!userId) return null;
    return `${DROID_WEB_BASE}/user/banner/${userId}.png`;
}

/**
 * Obtiene el UID de osu!droid vinculado al Discord ID en Supabase
 * @param {string} discordId 
 */
async function getLinkedDroidUid(discordId) {
    const supabase = getSupabaseClient();
    if (!supabase || !discordId) return null;

    try {
        const { data, error } = await supabase
            .from('users')
            .select('droid_uid')
            .eq('discord_id', discordId)
            .maybeSingle();

        if (error) {
            console.error('[osuDroidModel] Error al buscar droid_uid en Supabase:', error);
            return null;
        }

        return data?.droid_uid || null;
    } catch (err) {
        console.error('[osuDroidModel] Excepción en getLinkedDroidUid:', err);
        return null;
    }
}

/**
 * Vincula una cuenta de osu!droid al usuario de Discord
 * @param {string} discordId 
 * @param {string|number} droidUid 
 */
async function linkDroidUser(discordId, droidUid) {
    const supabase = getSupabaseClient();
    if (!supabase || !discordId) return { success: false, error: 'Database unavailable' };

    try {
        const { data, error } = await supabase
            .from('users')
            .upsert({
                discord_id: discordId,
                droid_uid: String(droidUid)
            }, { onConflict: 'discord_id' })
            .select()
            .single();

        if (error) throw error;
        try {
            const { syncUserGuilds } = require('../services/guildsSync.js');
            syncUserGuilds(discordId).catch(() => {});
        } catch (syncErr) {
            console.error('[osuDroidModel] Error al invocar syncUserGuilds en linkDroidUser:', syncErr);
        }
        return { success: true, data };
    } catch (err) {
        console.error('[osuDroidModel] Error al vincular droid_uid:', err);
        return { success: false, error: err.message || err };
    }
}

/**
 * Desvincula la cuenta de osu!droid del usuario de Discord
 * @param {string} discordId 
 */
async function unlinkDroidUser(discordId) {
    const supabase = getSupabaseClient();
    if (!supabase || !discordId) return { success: false, error: 'Database unavailable' };

    try {
        const { data, error } = await supabase
            .from('users')
            .update({ droid_uid: null })
            .eq('discord_id', discordId)
            .select()
            .maybeSingle();

        if (error) throw error;
        return { success: true, data };
    } catch (err) {
        console.error('[osuDroidModel] Error al desvincular droid_uid:', err);
        return { success: false, error: err.message || err };
    }
}

/**
 * Obtiene usuarios con cuenta de osu!droid vinculada (opcionalmente filtrados por guildId)
 * @param {string|null} guildId
 * @returns {Promise<Array<{discord_id: string, droid_uid: string}>>}
 */
async function getLinkedDroidUsers(guildId = null) {
    const supabase = getSupabaseClient();
    if (!supabase) return [];

    try {
        let query = supabase
            .from('users')
            .select('discord_id, droid_uid')
            .not('droid_uid', 'is', null);

        if (guildId) {
            query = query.contains('guilds', [guildId]);
        }

        const { data, error } = await query;
        if (error) throw error;
        return (data || []).filter(u => u.droid_uid);
    } catch (err) {
        console.error('[osuDroidModel] Error al obtener usuarios droid vinculados:', err.message);
        return [];
    }
}

module.exports = {
    fetchProfileByUsername,
    fetchProfileByUid,
    resolveDroidUser,
    fetchLeaderboardByHash,
    fetchPlayerLeaderboard,
    estimateDroidRankByPP,
    searchScore,
    formatDroidMods,
    getReplayUrl,
    checkReplayExists,
    downloadReplay,
    getAvatarUrl,
    getBannerUrl,
    getLinkedDroidUid,
    getLinkedDroidUsers,
    linkDroidUser,
    unlinkDroidUser
};
