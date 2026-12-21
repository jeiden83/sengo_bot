const { Client, Auth } = require('osu-web.js');
const { auth } = require('osu-api-extended');
const { getSupabaseClient, addUser, deleteUser } = require('../db/database.js');
const { refreshAccessToken, fetchOsuMe } = require('../utils/osuAuth.js');
const { osuApiQueue, isExternalApiOutageError } = require('../utils/OsuApiQueue.js');
const CONFIG = require('../config.js');
const fs = require('fs/promises');
const path = require('path');
const axios = require('axios');
const { t } = require('../utils/i18n.js');

// Cachés locales en memoria
const userProfileCache = new Map();
const activeProfilePromises = new Map();
const activeRefreshPromises = new Map();
const PROFILE_CACHE_TTL = 300000; // 5 minutos de vigencia del perfil en caché

// Helper para limitar el tamaño de los mapas de caché
function setWithLimit(map, key, value, limit = 100) {
    if (map.size >= limit && !map.has(key)) {
        const firstKey = map.keys().next().value;
        map.delete(firstKey);
    }
    map.set(key, value);
}

let apiExtendedInitialized = null;
let webTokenPromise = null;

/**
 * Carga las credenciales públicas generales de la API de osu! para Sengo y las guarda localmente.
 * Soporta refresco automático y evita colisiones de peticiones.
 */
async function loadToken() {
    const tokenFilePath = path.resolve('osu_web_token.json');

    try {
        const fileContent = await fs.readFile(tokenFilePath, 'utf-8');
        const osu_token = JSON.parse(fileContent);
        if (osu_token && osu_token.expires_at && Date.now() < (osu_token.expires_at - 60000)) {
            return osu_token;
        }
    } catch (error) {
        // Ignorar error al leer y continuar a crear
    }

    if (webTokenPromise) {
        return webTokenPromise;
    }

    webTokenPromise = (async () => {
        try {
            const authClient = new Auth(CONFIG.OSU_CLIENT_ID, CONFIG.OSU_CLIENT_SECRET, "");
            const osu_token = await authClient.clientCredentialsGrant();

            const accessTokenData = {
                access_token: osu_token.access_token,
                expires_in: osu_token.expires_in,
                token_type: osu_token.token_type,
                expires_at: Date.now() + osu_token.expires_in * 1000
            };

            await fs.writeFile(tokenFilePath, JSON.stringify(accessTokenData, null, 2));
            console.log("# Token de Sengo (osu-web.js) recargado");
            return accessTokenData;
        } catch (err) {
            if (isExternalApiOutageError(err, { includeOsuExtendedTransport: true })) {
                osuApiQueue.recordOutage(err, 'OsuWebAuth');
            }
            throw err;
        } finally {
            webTokenPromise = null;
        }
    })();

    return webTokenPromise;
}

/**
 * Obtiene un access_token de cliente válido para peticiones directas a la API v2 de osu!
 * ponytail: reutiliza loadToken() / osu_web_token.json con margen de 1m para asegurar renovación automática de credenciales públicas
 */
async function getValidClientToken(forceRefresh = false) {
    try {
        if (forceRefresh) {
            const tokenFilePath = path.resolve('osu_web_token.json');
            try {
                await fs.unlink(tokenFilePath);
            } catch (e) {}
        }
        const tokenData = await loadToken();
        if (tokenData && tokenData.access_token) {
            return tokenData.access_token;
        }
    } catch (err) {
        console.error("[OsuUserModel] Error al obtener token de cliente:", err.message);
    }

    return process.env.OSU_CLIENT_TOKEN || null;
}

/**
 * Login alternativo de osu-api-extended para la sesión global pública de Sengo.
 * Utiliza una promesa singleton para evitar accesos concurrentes al archivo e iniciar sesión repetidamente.
 */
async function NewloadToken() {
    if (apiExtendedInitialized) {
        return apiExtendedInitialized;
    }

    apiExtendedInitialized = (async () => {
        try {
            const fs = require('fs');
            try {
                await auth.login({
                    type: 'v2',
                    client_id: CONFIG.OSU_CLIENT_ID,
                    client_secret: CONFIG.OSU_CLIENT_SECRET,
                    scopes: ['public'],
                    cachedTokenPath: './osu_api_extended_token.json'
                });
            } catch (loginErr) {
                if (isExternalApiOutageError(loginErr, { includeOsuExtendedTransport: true })) {
                    osuApiQueue.recordOutage(loginErr, 'OsuApiExtendedAuth');
                    throw loginErr;
                }
                console.warn("# Falló login inicial de osu-api-extended con caché, limpiando archivo...", loginErr.message);
                if (fs.existsSync('./osu_api_extended_token.json')) {
                    try {
                        fs.unlinkSync('./osu_api_extended_token.json');
                    } catch (e) {}
                }
                // Reintentar login limpio
                await auth.login({
                    type: 'v2',
                    client_id: CONFIG.OSU_CLIENT_ID,
                    client_secret: CONFIG.OSU_CLIENT_SECRET,
                    scopes: ['public']
                });
            }
            console.log("# Login de osu-api-extended para Sengo inicializado con éxito");
        } catch (err) {
            if (isExternalApiOutageError(err, { includeOsuExtendedTransport: true })) {
                osuApiQueue.recordOutage(err, 'OsuApiExtendedAuth');
            } else {
                console.error("# Error al inicializar login de osu-api-extended para Sengo:", err);
            }
            apiExtendedInitialized = null; // Permitir reintento
            throw err;
        }
    })();

    return apiExtendedInitialized;
}

/**
 * Realiza la búsqueda de un perfil de usuario de osu!, aplicando deduplicación y caché en memoria.
 * Soporta servidores Bancho (oficial) y Gatari (privado).
 */
async function getOsuUser(parsed_args) {
    const server = parsed_args.server || 'bancho';
    const look_gamemode = parsed_args.gamemode || 'osu';
    const username = parsed_args.username[0];
    const key = `${username}:${look_gamemode}:${server}`;

    if (activeProfilePromises.has(key)) {
        try {
            await activeProfilePromises.get(key);
        } catch (e) {
            console.error(`[PROFILE-DEDUPLICATOR] La consulta en progreso para ${username} falló:`, e);
        }
        return getOsuUser(parsed_args);
    }

    let resolveActivePromise;
    const p = new Promise(resolve => { resolveActivePromise = resolve; });
    activeProfilePromises.set(key, p);

    try {
        const result = await _getOsuUser(parsed_args);
        return result;
    } finally {
        resolveActivePromise();
        activeProfilePromises.delete(key);
    }
}

/**
 * Función interna de obtención de perfil.
 */
async function _getOsuUser(parsed_args) {
    const server = parsed_args.server || 'bancho';
    const look_gamemode = parsed_args.gamemode || 'osu';
    const username = parsed_args.username[0];
    const cacheKey = `${username}:${look_gamemode}:${server}`;
    const now = Date.now();
    
    let cached = userProfileCache.get(cacheKey);
    if (!cached && typeof username === 'string') {
        const cacheKeyLower = `${username.toLowerCase()}:${look_gamemode}:${server}`;
        cached = userProfileCache.get(cacheKeyLower);
    }

    if (cached && (now - cached.timestamp) < PROFILE_CACHE_TTL) {
        return cached.user;
    }

    const returnAndCache = (user) => {
        if (user && typeof user === 'object' && user.username !== undefined && user.username !== "El usuario no se encuentra en osu!" && user.username !== "El usuario no se encuentra en Gatari!") {
            setWithLimit(userProfileCache, cacheKey, { user, timestamp: now });
            if (user.id) {
                const keyById = `${user.id}:${look_gamemode}:${server}`;
                setWithLimit(userProfileCache, keyById, { user, timestamp: now });
            }
            if (user.username) {
                const keyByName = `${user.username}:${look_gamemode}:${server}`;
                setWithLimit(userProfileCache, keyByName, { user, timestamp: now });
                const keyByNameLower = `${user.username.toLowerCase()}:${look_gamemode}:${server}`;
                setWithLimit(userProfileCache, keyByNameLower, { user, timestamp: now });
            }
        }
        return user;
    };

    if (server === 'mameosu') {
        try {
            const queryParam = /^\d+$/.test(parsed_args.username[0])
                ? `id=${parsed_args.username[0]}`
                : `name=${encodeURIComponent(parsed_args.username[0])}`;
            const response = await fetch(`https://api.mamesosu.net/v1/get_player_info?${queryParam}&scope=all`, {
                headers: { 'User-Agent': 'osu!' }
            });
            const data = await response.json();
            if (data.status !== 'success' || !data.player) {
                throw new Error("User not found in Mameosu");
            }
            
            const u = data.player.info;
            const modeMap = { 'osu': '0', 'taiko': '1', 'fruits': '2', 'mania': '3' };
            const mKey = modeMap[look_gamemode] || '0';
            const s = data.player.stats[mKey] || {};
            const lvlVal = data.player.level?.[mKey] || 1;
            const lvl = Math.floor(lvlVal);
            const progress = Math.round((lvlVal % 1) * 100);

            // Mameosu no da lista de logros detallada de forma simple
            const achCount = []; 

            return returnAndCache({
                id: u.id,
                username: u.name,
                country_code: u.country.toUpperCase(),
                avatar_url: `https://a.mamesosu.net/${u.id}`,
                cover_url: `https://a.mamesosu.net/${u.id}`,
                join_date: new Date(u.creation_time * 1000).toISOString(),
                rank_highest: null,
                user_achievements: achCount,
                statistics: {
                    global_rank: s.global_rank_pp || 0,
                    pp: s.pp || 0,
                    hit_accuracy: s.acc || 0,
                    play_count: s.plays || 0,
                    play_time: s.playtime || 0,
                    total_hits: s.total_hits || 0,
                    level: { current: lvl, progress: progress },
                    rank: { country: s.country_rank_pp || 0 },
                    grade_counts: {
                        ss: s.x_count || 0,
                        ssh: s.xh_count || 0,
                        s: s.s_count || 0,
                        sh: s.sh_count || 0,
                        a: s.a_count || 0
                    }
                },
                server: 'mameosu',
                is_supporter: (u.priv & 4) !== 0
            });
        } catch (e) {
            if (/^\d+$/.test(parsed_args.username[0])) {
                return `El usuario no se encuentra en Mameosu!\n💡 **Consejo:** Si estás usando tu cuenta enlazada, recuerda que las IDs de Bancho y Mameosu son diferentes. Prueba buscando con tu nombre de usuario: \`/osu usuario:TuNombre servidor:Mameosu\``;
            }
            return `El usuario no se encuentra en Mameosu!`;
        }
    }

    if (server === 'gatari') {
        try {
            const response = await fetch(`https://api.gatari.pw/users/get?u=${parsed_args.username[0]}`);
            const data = await response.json();
            
            const modeMap = { 'osu': 0, 'taiko': 1, 'fruits': 2, 'mania': 3 };
            const m = modeMap[look_gamemode];
            const statsRes = await fetch(`https://api.gatari.pw/user/stats?u=${parsed_args.username[0]}&mode=${m}`);
            const statsData = await statsRes.json();

            let achCount = [];
            if (data.users && data.users.length > 0) {
                const u = data.users[0];
                const achRes = await fetch(`https://api.gatari.pw/user/achievements?u=${u.id}`);
                const achText = await achRes.text();
                if (achText) {
                    try {
                        const achData = JSON.parse(achText);
                        if (achData.data) {
                            Object.values(achData.data).forEach(cat => {
                                if (cat.achievements) {
                                    achCount.push(...cat.achievements.filter(a => a !== null));
                                }
                            });
                        }
                    } catch {}
                }
            }

            if (data.users && data.users.length > 0 && statsData.stats) {
                const u = data.users[0];
                const s = statsData.stats;
                return returnAndCache({
                    id: u.id,
                    username: u.username,
                    country_code: u.country,
                    avatar_url: `https://a.gatari.pw/${u.id}`,
                    cover_url: `https://a.gatari.pw/${u.id}`,
                    join_date: new Date(u.registered_on * 1000).toISOString(),
                    rank_highest: null,
                    user_achievements: achCount,
                    statistics: {
                        global_rank: s.rank,
                        pp: s.pp,
                        hit_accuracy: s.avg_accuracy,
                        play_count: s.playcount,
                        play_time: s.playtime,
                        level: { current: s.level, progress: s.level_progress },
                        rank: { country: s.country_rank }
                    },
                    server: 'gatari',
                    is_supporter: u.donor === 1 || u.donor === true || false
                });
            }
            throw new Error("User not found in Gatari");
        } catch (e) {
            const locale = parsed_args.locale || 'es';
            if (/^\d+$/.test(parsed_args.username[0])) {
                return t(locale, 'osu.gatari_not_found_tip');
            }
            return t(locale, 'osu.gatari_not_found');
        }
    }

    if (server === 'droid') {
        const targetUsername = parsed_args.username[0];
        const locale = parsed_args.locale || 'es';
        try {
            const osuDroidModel = require("./osuDroidModel.js");
            const droidUser = await osuDroidModel.resolveDroidUser(targetUsername);

            if (droidUser) {
                const countryCode = (droidUser.Region || "XX").toUpperCase();
                return returnAndCache({
                    id: droidUser.UserId,
                    username: droidUser.Username,
                    country_code: countryCode,
                    country: { code: countryCode, name: droidUser.Region },
                    avatar_url: osuDroidModel.getAvatarUrl(droidUser.UserId),
                    cover_url: osuDroidModel.getBannerUrl(droidUser.UserId) || osuDroidModel.getAvatarUrl(droidUser.UserId),
                    join_date: droidUser.Registered || new Date().toISOString(),
                    rank_highest: null,
                    user_achievements: [],
                    statistics: {
                        global_rank: droidUser.GlobalRank,
                        pp: droidUser.OverallPP,
                        hit_accuracy: (droidUser.OverallAccuracy || 0) * 100,
                        play_count: droidUser.OverallPlaycount,
                        play_time: 0,
                        total_score: droidUser.OverallScore,
                        level: { current: 100, progress: 0 },
                        rank: { country: droidUser.CountryRank },
                        grade_counts: { ssh: 0, ss: 0, sh: 0, s: 0, a: 0 }
                    },
                    server: 'droid',
                    is_supporter: !!droidUser.Supporter,
                    _droid_raw: droidUser
                });
            }
            if (/^\d+$/.test(targetUsername)) {
                return t(locale, 'droid.uid_not_found', { uid: targetUsername });
            }
            return t(locale, 'droid.user_not_found', { user: targetUsername });
        } catch (e) {
            if (e.status === 429 || e.message === 'DROID_RATE_LIMITED') {
                return t(locale, 'droid.err_rate_limited');
            }
            if (e.message === 'DROID_TIMEOUT' || e.message === 'DROID_NETWORK_ERROR' || e.name === 'AbortError') {
                return t(locale, 'droid.err_api');
            }
            console.error("Error en getOsuUser (droid):", e);
            if (/^\d+$/.test(targetUsername)) {
                return t(locale, 'droid.uid_not_found', { uid: targetUsername });
            }
            return t(locale, 'droid.user_not_found', { user: targetUsername });
        }
    }

    const osu_token = await loadToken();
    let res;

    try {
        res = await osuApiQueue.add(() => new Client(osu_token.access_token).users.getUser(parsed_args.username[0], { urlParams: { mode: look_gamemode } }));
        if (!res || res.username === "undefined") throw new Error("Usuario indefinido");
    } catch (error) {
        // En caso de error, verificamos si es un 404 real (usuario inexistente).
        // Si no lo es (p. ej., error de conexión 5xx, timeout, Cloudflare 403/522), propagamos el error.
        const status = error.status || error.statusCode || error.response?.status || error.response?.statusCode || (error.message && error.message.includes("404") ? 404 : null);
        if (status === 404 || (error.message && error.message.includes("404"))) {
            const locale = parsed_args.locale || 'es';
            res = t(locale, 'osu.profile.not_found', { username: parsed_args.username[0] });
        } else {
            console.error("Error en getOsuUser (no-404):", error.message || error);
            throw error;
        }
    }
    
    return returnAndCache(res);
}

/**
 * Consulta un usuario vinculado de la base de datos.
 */
async function getLinkedUser(User, discordId) {
    if (User && typeof User.findOne === 'function') {
        try {
            const user = await User.findOne({ discord_id: discordId });
            const oauthRecord = await getOAuthTokenRecord(discordId);
            if (user && (user.osu_id || user.droid_uid)) {
                if (oauthRecord) {
                    user.is_supporter = !!oauthRecord.is_supporter;
                    if (!user.osu_id && oauthRecord.osu_id) {
                        user.osu_id = oauthRecord.osu_id;
                        user.username = user.username || oauthRecord.username;
                        user.main_gamemode = user.main_gamemode || 'osu';
                    }
                }
                return user;
            }
            if (oauthRecord && oauthRecord.osu_id) {
                return {
                    discord_id: discordId,
                    osu_id: oauthRecord.osu_id,
                    username: oauthRecord.username,
                    main_gamemode: 'osu',
                    is_supporter: !!oauthRecord.is_supporter
                };
            }
            return null;
        } catch (err) {
            console.error(`Error al buscar vinculación para ${discordId} usando User.findOne:`, err);
            return null;
        }
    }

    const supabase = getSupabaseClient();
    if (!supabase) return null;

    try {
        const { data, error } = await supabase
            .from('users')
            .select('*')
            .eq('discord_id', discordId)
            .maybeSingle();

        if (error) throw error;
        
        const oauthRecord = await getOAuthTokenRecord(discordId);
        if (data && (data.osu_id || data.droid_uid)) {
            if (oauthRecord) {
                data.is_supporter = !!oauthRecord.is_supporter;
                if (!data.osu_id && oauthRecord.osu_id) {
                    data.osu_id = oauthRecord.osu_id;
                    data.username = data.username || oauthRecord.username;
                    data.main_gamemode = data.main_gamemode || 'osu';
                }
            }
            return data;
        }

        if (oauthRecord && oauthRecord.osu_id) {
            return {
                discord_id: discordId,
                osu_id: oauthRecord.osu_id,
                username: oauthRecord.username,
                main_gamemode: 'osu',
                is_supporter: !!oauthRecord.is_supporter
            };
        }
        return null;
    } catch (err) {
        console.error(`Error al buscar vinculación para ${discordId} en OsuUserModel:`, err);
        return null;
    }
}

/**
 * Vincula un usuario de Discord con osu! de forma tradicional en la base de datos.
 * Elimina cualquier credencial de OAuth previa para evitar conflictos.
 */
async function linkUser(User, discordId, osuId, mainGamemode) {
    const supabase = getSupabaseClient();
    if (supabase) {
        try {
            await supabase.from('oauth_tokens').delete().eq('discord_id', discordId);
        } catch (err) {
            console.error(`Error al eliminar token OAuth al vincular tradicionalmente a ${discordId}:`, err);
        }
    }
    const res = await addUser(User, discordId, osuId, mainGamemode);
    if (res && res.status === 1) {
        try {
            const { syncUserGuilds } = require("../services/guildsSync.js");
            syncUserGuilds(discordId).catch(() => {});
        } catch (syncErr) {
            console.error(`[OsuUserModel] Error al invocar syncUserGuilds en linkUser:`, syncErr);
        }
        try {
            if (!mainGamemode || mainGamemode === 'osu') {
                const osuTrackerService = require("../services/osuTrackerService.js");
                osuTrackerService.addSnipesOnlyUserInMemory({
                    osuId: String(osuId),
                    discordId
                });
            }
        } catch (trackErr) {
            console.error(`[OsuUserModel] Error al registrar usuario en modo solo-snipes:`, trackErr);
        }
    }
    return res;
}

/**
 * Desvincula por completo a un usuario (tabla 'users' y tabla 'oauth_tokens').
 */
async function unlinkUser(User, discordId) {
    const supabase = getSupabaseClient();
    if (supabase) {
        try {
            await supabase.from('oauth_tokens').delete().eq('discord_id', discordId);
        } catch (err) {
            console.error(`Error al eliminar token OAuth de ${discordId}:`, err);
        }
    }
    
    return await deleteUser(User, discordId);
}

async function getLinkedUsers(options = {}) {
    const supabase = getSupabaseClient();
    if (!supabase) return [];

    let guildId = null;
    let bypass = false;

    // Detectar si nos pasaron directamente el objeto Guild de Discord (tiene id y members)
    if (options && options.id && options.members) {
        guildId = options.id;
    } else if (options) {
        guildId = options.guildId || null;
        bypass = options.bypass || false;
    }

    try {
        let query = supabase
            .from('users')
            .select('discord_id, osu_id, main_gamemode')
            .not('osu_id', 'is', null);

        if (guildId && !bypass) {
            query = query.contains('guilds', [guildId]);
        }

        const { data: linkedUsers, error } = await query;
        if (error) throw error;

        return linkedUsers || [];
    } catch (err) {
        console.error('Error al obtener usuarios vinculados en OsuUserModel:', err);
        return [];
    }
}

/**
 * Construye un mapa estructurado de usuarios vinculados a partir de las tablas 'users' y 'oauth_tokens'.
 * Mapea osu_id (string) -> { discord_id, username }
 */
async function getLinkedUsersMap() {
    const supabase = getSupabaseClient();
    if (!supabase) return new Map();
    
    const linkedMap = new Map();
    try {
        const { data: dbUsers } = await supabase
            .from('users')
            .select('discord_id, osu_id')
            .not('osu_id', 'is', null);

        const { data: dbTokens } = await supabase
            .from('oauth_tokens')
            .select('discord_id, osu_id, username');
        
        if (dbTokens) {
            dbTokens.forEach(t => {
                linkedMap.set(t.osu_id.toString(), { discord_id: t.discord_id, username: t.username });
            });
        }

        if (dbUsers) {
            dbUsers.forEach(u => {
                const osuIdStr = u.osu_id.toString();
                if (!linkedMap.has(osuIdStr)) {
                    linkedMap.set(osuIdStr, { discord_id: u.discord_id, username: null });
                }
            });
        }
    } catch (err) {
        console.error("Error al consultar mapa de vinculados en OsuUserModel:", err);
    }
    return linkedMap;
}

/**
 * Resuelve el discord_id asociado a un osu_id consultando `users` con fallback a `oauth_tokens`.
 */
async function findDiscordIdByOsuId(osuId) {
    const supabase = getSupabaseClient();
    const idStr = String(osuId || '').trim();
    if (!supabase || !/^\d+$/.test(idStr)) return null;
    try {
        const { data: u } = await supabase
            .from('users')
            .select('discord_id')
            .eq('osu_id', idStr)
            .maybeSingle();
        if (u?.discord_id) return String(u.discord_id);
        const { data: tok } = await supabase
            .from('oauth_tokens')
            .select('discord_id')
            .eq('osu_id', idStr)
            .maybeSingle();
        return tok?.discord_id ? String(tok.discord_id) : null;
    } catch (err) {
        console.error(`[OsuUserModel] Error resolviendo discord_id para osu_id ${idStr}:`, err.message);
        return null;
    }
}

/**
 * Obtiene un registro de token de OAuth válido para un Discord ID.
 */
async function getOAuthTokenRecord(discordId) {
    const supabase = getSupabaseClient();
    if (!supabase) return null;

    try {
        const { data, error } = await supabase
            .from('oauth_tokens')
            .select('*')
            .eq('discord_id', discordId)
            .maybeSingle();

        if (error) throw error;
        return data;
    } catch (err) {
        console.error(`Error al obtener oauth_token para ${discordId}:`, err);
        return null;
    }
}

/**
 * Busca un registro de token de OAuth mediante el nombre de usuario de osu! (case insensitive o similar).
 */
async function getOAuthTokenRecordByUsernameOrId(filter) {
    const supabase = getSupabaseClient();
    if (!supabase) return null;

    try {
        let query = supabase.from('oauth_tokens').select('*');
        const cleanId = filter.replace(/[<@!>]/g, "");
        
        if (/^\d{17,19}$/.test(cleanId)) {
            query = query.eq('discord_id', cleanId);
        } else {
            query = query.ilike('username', filter);
        }

        const { data, error } = await query.maybeSingle();
        if (error) throw error;
        return data;
    } catch (err) {
        console.error(`Error al obtener oauth_token por filtro ${filter}:`, err);
        return null;
    }
}

/**
 * Obtiene un mapa de osu_id -> username de la tabla oauth_tokens.
 */
async function getOAuthUsernamesMap() {
    const supabase = getSupabaseClient();
    if (!supabase) return new Map();

    try {
        const { data: oauthTokens } = await supabase
            .from('oauth_tokens')
            .select('osu_id, username');

        return new Map(oauthTokens?.map(t => [t.osu_id.toString(), t.username]) || []);
    } catch (err) {
        console.error("Error al obtener usernames de OAuth:", err);
        return new Map();
    }
}

/**
 * Obtiene la lista de amigos en osu! de un usuario enlazado vía OAuth.
 */
async function getFriendsList(discordId) {
    const token = await getValidTokenForUser(discordId);
    if (!token) return null;

    return osuApiQueue.add(async () => {
        const res = await axios.get('https://osu.ppy.sh/api/v2/friends', {
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            timeout: 5000
        });
        return res.data;
    });
}

/**
 * Obtiene los detalles de la propia cuenta enlazada (/me).
 */
async function fetchMeDetails(discordId) {
    const token = await getValidTokenForUser(discordId);
    if (!token) return null;

    return osuApiQueue.add(async () => {
        const res = await axios.get('https://osu.ppy.sh/api/v2/me', {
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            timeout: 5000
        });
        return res.data;
    });
}

/**
 * Obtiene todos los registros de oauth_tokens con campos específicos de contribución.
 */
async function getAllOAuthUsers() {
    const supabase = getSupabaseClient();
    if (!supabase) return [];

    try {
        const { data, error } = await supabase
            .from('oauth_tokens')
            .select('discord_id, username, country_code, is_supporter');
        if (error) throw error;
        return data || [];
    } catch (err) {
        console.error("Error al obtener todos los usuarios OAuth:", err);
        return [];
    }
}

/**
 * Guarda o actualiza un token de OAuth en la base de datos de Supabase.
 */
async function saveOAuthToken(discordId, osuUser, tokenData) {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error("Supabase client not initialized");

    const expiresAt = new Date(Date.now() + tokenData.expires_in * 1000).toISOString();
    const isSupporter = !!osuUser.is_supporter;

    // ponytail: eliminar registros previos en oauth_tokens para el mismo osu_id para evitar conflictos de clave única si se vincula con otra cuenta de Discord
    try {
        await supabase
            .from('oauth_tokens')
            .delete()
            .eq('osu_id', osuUser.id.toString());
    } catch (err) {
        console.error(`[OAuth] Error al limpiar vinculación previa de osu_id ${osuUser.id} en oauth_tokens:`, err);
    }

    try {
        await supabase
            .from('users')
            .update({ osu_id: null })
            .eq('osu_id', osuUser.id.toString());
    } catch (err) {
        console.error(`[OAuth] Error al desvincular osu_id ${osuUser.id} en la tabla users:`, err);
    }

    // Guardar en oauth_tokens
    const { error: oauthError } = await supabase
        .from('oauth_tokens')
        .upsert({
            discord_id: discordId,
            osu_id: osuUser.id.toString(),
            username: osuUser.username,
            country_code: osuUser.country_code,
            access_token: tokenData.access_token,
            refresh_token: tokenData.refresh_token,
            expires_at: expiresAt,
            is_supporter: isSupporter,
            supporter_until: isSupporter ? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString() : null, // Si tiene supporter, asumimos 30 días nota orientativa
            created_at: new Date().toISOString()
        }, { onConflict: 'discord_id' });

    if (oauthError) throw oauthError;

    // Sincronizar automáticamente con la tabla 'users' para que quede enlazado en el bot!
    const { error: userError } = await supabase
        .from('users')
        .upsert({
            discord_id: discordId,
            osu_id: osuUser.id.toString(),
            main_gamemode: osuUser.playmode || 'osu'
        }, { onConflict: 'discord_id' });

    if (userError) throw userError;

    try {
        const { syncUserGuilds } = require("../services/guildsSync.js");
        const OsuTrackerModel = require("./OsuTrackerModel.js");
        const osuTrackerService = require("../services/osuTrackerService.js");
        if (!osuUser.playmode || osuUser.playmode === 'osu') {
            osuTrackerService.addSnipesOnlyUserInMemory({
                osuId: osuUser.id.toString(),
                osuUsername: osuUser.username,
                discordId
            });
        }
        syncUserGuilds(discordId).then(() => {
            return OsuTrackerModel.syncOAuthUserToTracking(discordId, osuUser.id.toString(), osuUser.username);
        }).catch((err) => {
            console.error(`[OsuUserModel] Error al sincronizar guilds o tracker para OAuth:`, err);
        });
    } catch (syncErr) {
        console.error(`[OsuUserModel] Error al invocar syncUserGuilds en saveOAuthToken:`, syncErr);
    }

    return { success: true, username: osuUser.username, is_supporter: isSupporter };
}

/**
 * Obtiene un token válido para un usuario de Discord específico (lo refresca si expiró).
 * Deduplica llamadas concurrentes y actualiza la base de datos de manera atómica para evitar
 * perder credenciales por fallos de red en llamadas secundarias (como /me).
 */
async function getValidTokenForUser(discordId, priority = 2, existingToken = null) {
    const supabase = getSupabaseClient();
    if (!supabase) return null;

    if (activeRefreshPromises.has(discordId)) {
        return activeRefreshPromises.get(discordId);
    }

    let data = existingToken;
    if (!data) {
        const { data: dbData, error } = await supabase
            .from('oauth_tokens')
            .select('*')
            .eq('discord_id', discordId)
            .maybeSingle();

        if (error || !dbData) return null;
        data = dbData;
    }

    const isExpired = new Date(data.expires_at) <= new Date(Date.now() + 60 * 1000); // 1 minuto de margen
    if (isExpired) {
        const refreshPromise = (async () => {
            try {
                // 1. Refrescar tokens
                const newTokens = await osuApiQueue.add(() => refreshAccessToken(data.refresh_token), priority);
                const expiresAt = new Date(Date.now() + newTokens.expires_in * 1000).toISOString();

                // 2. Guardar inmediatamente los nuevos tokens en base de datos.
                // Esto previene que si fallan los pasos siguientes (/me, etc), nos quedemos con un refresh_token viejo e inválido.
                await supabase
                    .from('oauth_tokens')
                    .update({
                        access_token: newTokens.access_token,
                        refresh_token: newTokens.refresh_token,
                        expires_at: expiresAt
                    })
                    .eq('discord_id', discordId);

                // 3. Opcional: Actualizar el perfil del usuario de paso, pero de forma no bloqueante/segura
                let isSupporter = data.is_supporter;
                let username = data.username;
                let countryCode = data.country_code;
                try {
                    const userMe = await osuApiQueue.add(() => fetchOsuMe(newTokens.access_token), priority);
                    if (userMe) {
                        isSupporter = !!userMe.is_supporter;
                        username = userMe.username;
                        countryCode = userMe.country_code;

                        // Actualizar detalles del perfil en la base de datos
                        await supabase
                            .from('oauth_tokens')
                            .update({
                                is_supporter: isSupporter,
                                username: username,
                                country_code: countryCode
                            })
                            .eq('discord_id', discordId);
                    }
                } catch (meErr) {
                    // Si falla obtener /me (ej: timeout, red), no invalidamos todo el flujo de refresco de token exitoso
                    console.error(`[OAuth] Error no crítico al obtener /me para ${discordId} después de refrescar:`, meErr);
                }

                return newTokens.access_token;
            } catch (err) {
                console.error(`Error refreshing OAuth token for user ${discordId}:`, err);
                const errMsg = err.message || '';
                
                // Determinar si es un error real de revocación o token inválido de osu!.
                // En la API de osu!, si el refresh_token es inválido o revocado, el endpoint /oauth/token responde
                // con un status 400 Bad Request y un JSON conteniendo {"error": "invalid_grant"}.
                const isTokenRevoked = 
                     errMsg.includes('invalid_grant') || 
                     errMsg.includes('invalid_request') || 
                     errMsg.includes('The refresh token is invalid') || 
                     errMsg.includes('Token has been revoked');
                 
                 // Solo si estamos 100% seguros de que el token fue revocado o es inválido,
                 // eliminamos el registro. Evitamos eliminarlo por errores genéricos de red o JSON inválido de Cloudflare.
                 if (isTokenRevoked) {
                     // ponytail: wait and re-check to handle race conditions where another concurrent process refreshed the token first
                     await new Promise(resolve => setTimeout(resolve, 2500));

                     const { data: latestDbData } = await supabase
                         .from('oauth_tokens')
                         .select('*')
                         .eq('discord_id', discordId)
                         .maybeSingle();

                     if (latestDbData && latestDbData.refresh_token !== data.refresh_token) {
                         console.log(`[OAuth] Evitando eliminación de token de ${discordId}: otro proceso concurrente lo refrescó primero.`);
                         return latestDbData.access_token;
                     }

                     console.log(`[OAuth] Token inválido o revocado para usuario Discord ${discordId}. Eliminando registro de la base de datos.`);
                     try {
                         await supabase
                             .from('oauth_tokens')
                             .delete()
                             .eq('discord_id', discordId)
                             .eq('refresh_token', data.refresh_token);
                     } catch (dbErr) {
                         console.error(`[OAuth] Error al intentar eliminar token de ${discordId}:`, dbErr);
                     }
                 }
                
                return null;
            } finally {
                activeRefreshPromises.delete(discordId);
            }
        })();

        activeRefreshPromises.set(discordId, refreshPromise);
        return refreshPromise;
    }

    return data.access_token;
}

/**
 * Obtiene un token válido de un usuario que tenga supporter para un país determinado.
 * Si no hay, o falla, intenta obtener cualquier supporter de la pool.
 */
async function getSupporterTokenForCountry(countryCode) {
    const supabase = getSupabaseClient();
    if (!supabase) return null;

    const isAny = !countryCode || countryCode.toUpperCase() === 'ANY';

    if (!isAny) {
        // Buscar usuarios con supporter para el país indicado
        const { data: countryUsers, error: err1 } = await supabase
            .from('oauth_tokens')
            .select('*')
            .eq('is_supporter', true)
            .eq('country_code', countryCode.toUpperCase());

        if (err1) {
            console.error("Error fetching country supporters:", err1);
        }

        // Si encontramos uno o más usuarios con supporter en el país
        if (countryUsers && countryUsers.length > 0) {
            // Barajar aleatoriamente para balancear carga
            const shuffled = countryUsers.sort(() => 0.5 - Math.random());
            for (const tokenData of shuffled) {
                const token = await getValidTokenForUser(tokenData.discord_id);
                if (token) {
                    return { token, username: tokenData.username, country: countryCode.toUpperCase(), fallback: false };
                }
            }
        }
        // No hacemos fallback si pidieron un país específico, ya que la API de osu! devolvería resultados del país del token de fallback
        return null;
    }

    // Fallback/ANY: Buscar cualquier usuario con supporter en toda la pool
    const { data: allSupporters, error: err2 } = await supabase
        .from('oauth_tokens')
        .select('*')
        .eq('is_supporter', true);

    if (err2) {
        console.error("Error fetching general supporters:", err2);
    }

    if (allSupporters && allSupporters.length > 0) {
        const shuffled = allSupporters.sort(() => 0.5 - Math.random());
        for (const tokenData of shuffled) {
            const token = await getValidTokenForUser(tokenData.discord_id);
            if (token) return { token, username: tokenData.username, fallback: true };
        }
    }

    return null;
}

/**
 * Actualiza el estado de supporter de un usuario en segundo plano (no bloqueante).
 */
async function updateSupporterStatusInBackground(osuId, isSupporter) {
    const supabase = getSupabaseClient();
    if (!supabase) return;

    try {
        const isSupp = !!isSupporter;
        // 1. Actualizar en oauth_tokens
        const { error: tokenError } = await supabase
            .from('oauth_tokens')
            .update({ 
                is_supporter: isSupp,
                supporter_until: isSupp ? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString() : null 
            })
            .eq('osu_id', osuId.toString());

        if (tokenError) {
            console.error(`[BACKGROUND-SUPPORTER] Error al actualizar oauth_tokens para osu_id ${osuId}:`, tokenError);
        }
    } catch (err) {
        console.error(`[BACKGROUND-SUPPORTER] Error inesperado actualizando estatus de supporter para osu_id ${osuId}:`, err);
    }
}

/**
 * Sincroniza forzosamente el estatus de supporter de todos los usuarios vinculados por oAuth.
 */
async function syncAllSupporterStatuses() {
    const supabase = getSupabaseClient();
    if (!supabase) {
        throw new Error("Cliente de Supabase no inicializado");
    }

    const oauthUsers = await getAllOAuthUsers();
    let successCount = 0;
    let failCount = 0;
    const changes = [];

    for (const user of oauthUsers) {
        if (osuApiQueue.isInCooldown()) {
            console.warn(`[Supporter Sync] Abortando sincronización restante por cooldown activo de la API de osu! (${Math.round(osuApiQueue.getCooldownRemainingMs() / 1000)}s).`);
            break;
        }

        try {
            const token = await getValidTokenForUser(user.discord_id, 0);
            if (!token) {
                failCount++;
                continue;
            }

            const me = await osuApiQueue.add(() => fetchOsuMe(token), 0);
            if (me) {
                const newSuppStatus = !!me.is_supporter;
                const oldSuppStatus = !!user.is_supporter;

                if (newSuppStatus !== oldSuppStatus) {
                    changes.push({
                        username: user.username,
                        oldStatus: oldSuppStatus,
                        newStatus: newSuppStatus
                    });
                }

                // Actualizar oauth_tokens
                await supabase
                    .from('oauth_tokens')
                    .update({
                        is_supporter: newSuppStatus,
                        username: me.username,
                        country_code: me.country_code,
                        supporter_until: newSuppStatus ? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString() : null
                    })
                    .eq('discord_id', user.discord_id);

                successCount++;
            } else {
                failCount++;
            }
        } catch (err) {
            console.error(`Error al sincronizar estatus de supporter para ${user.username}:`, err.message || err);
            failCount++;
            if (isExternalApiOutageError(err, { includeOsuExtendedTransport: true }) || osuApiQueue.isInCooldown()) {
                osuApiQueue.recordOutage(err, 'Supporter Sync');
                break;
            }
        }

        // Delay de 4000ms para no saturar la API
        await new Promise(resolve => setTimeout(resolve, 4000));
    }

    return { successCount, failCount, changes };
}

const rankingPageCache = new Map();
const RANKING_CACHE_TTL = 300000; // 5 minutos en ms

/**
 * Obtiene una página del ranking nacional para un modo y país específico,
 * combinando resultados si es necesario para retornar un chunk de 25 elementos.
 */
async function fetchRankingPage(countryFilter, gamemode, startIndex) {
    const embedPageSize = 10;
    const apiPageSize = 50;

    const apiPage1 = Math.floor(startIndex / apiPageSize) + 1;
    const apiPage2 = Math.floor((startIndex + embedPageSize - 1) / apiPageSize) + 1;

    const tokenData = await loadToken();
    const accessToken = tokenData.access_token;

    const fetchPage = async (page) => {
        const cacheKey = `${gamemode.toLowerCase()}_${countryFilter.toUpperCase()}_page_${page}`;
        const now = Date.now();
        if (rankingPageCache.has(cacheKey)) {
            const cached = rankingPageCache.get(cacheKey);
            if (now - cached.timestamp < RANKING_CACHE_TTL) {
                return cached.data;
            }
        }

        const data = await osuApiQueue.add(async () => {
            const url = `https://osu.ppy.sh/api/v2/rankings/${gamemode}/performance?country=${countryFilter}&page=${page}`;
            const res = await axios.get(url, {
                headers: {
                    'Authorization': `Bearer ${accessToken}`,
                    'Content-Type': 'application/json',
                    'x-api-version': '20240728'
                },
                timeout: 5000
            });
            return res.data;
        });

        rankingPageCache.set(cacheKey, { data, timestamp: now });
        return data;
    };

    let rankings = [];
    let total = 0;

    const data1 = await fetchPage(apiPage1);
    rankings = data1.ranking || [];
    total = Math.min(data1.total || 0, 10000);

    if (apiPage1 !== apiPage2) {
        try {
            const data2 = await fetchPage(apiPage2);
            rankings = rankings.concat(data2.ranking || []);
        } catch (e) {
            console.error("Error al obtener la segunda página de ranking:", e);
        }
    }

    const offset = startIndex % apiPageSize;
    const chunk = rankings.slice(offset, offset + embedPageSize);

    return { chunk, total };
}

const globalTopPlaysCache = new Map();

/**
 * Obtiene una página del ranking global de osu! (Bancho, Gatari, Mamesosu u osu!droid).
 * En Bancho soporta rankingType ('performance'|'score'), ?filter=friends y ?variant=4k|7k (mania).
 * En Mamesosu soporta sort=pp y sort=rscore.
 */
async function fetchGlobalRankingPage({ gamemode = 'osu', startIndex = 0, server = 'bancho', friendsToken = null, friendsOwnerKey = null, rankingType = 'performance', variant = null } = {}) {
    const embedPageSize = 10;
    const apiPageSize = 50;
    const modeNumMap = { osu: 0, taiko: 1, fruits: 2, mania: 3 };
    const modeNum = modeNumMap[gamemode] ?? 0;

    const apiPage1 = Math.floor(startIndex / apiPageSize) + 1;
    const apiPage2 = Math.floor((startIndex + embedPageSize - 1) / apiPageSize) + 1;

    const fetchPage = async (page) => {
        const cacheKey = `global_${server}_${gamemode}_${rankingType}_${variant || 'std'}_${friendsOwnerKey ? 'friends_' + friendsOwnerKey : 'all'}_page_${page}`;
        const now = Date.now();
        if (rankingPageCache.has(cacheKey)) {
            const cached = rankingPageCache.get(cacheKey);
            if (now - cached.timestamp < RANKING_CACHE_TTL) {
                return cached.data;
            }
        }

        let result;
        if (server === 'bancho') {
            const accessToken = friendsToken || (await loadToken()).access_token;
            const filterQuery = friendsToken ? '&filter=friends' : '';
            const variantQuery = (gamemode === 'mania' && rankingType === 'performance' && variant) ? `&variant=${variant}` : '';
            const url = `https://osu.ppy.sh/api/v2/rankings/${gamemode}/${rankingType}?page=${page}${filterQuery}${variantQuery}`;
            const data = await osuApiQueue.add(async () => {
                const res = await axios.get(url, {
                    headers: {
                        'Authorization': `Bearer ${accessToken}`,
                        'Content-Type': 'application/json',
                        'x-api-version': '20240728'
                    },
                    timeout: 8000
                });
                return res.data;
            });
            result = {
                items: data.ranking || [],
                total: Math.min(data.total || 0, 10000)
            };
        } else if (server === 'gatari') {
            // ponytail: Gatari API no expone total de jugadores; estimamos según si la página vino llena (tope 10000).
            const url = `https://api.gatari.pw/leaderboard?m=${modeNum}&p=${page}`;
            const res = await axios.get(url, { timeout: 8000 });
            const list = res.data?.leaderboard || [];
            const items = list.map((r, idx) => ({
                user_id: r.user,
                username: r.username,
                pp: Number(r.pp || 0),
                ranked_score: Number(r.ranked_score || 0),
                hit_accuracy: r.accuracy != null ? Number(r.accuracy) : null,
                play_count: Number(r.playcount || 0),
                global_rank: (page - 1) * apiPageSize + idx + 1,
                user: { id: r.user, username: r.username, country_code: (r.country || 'XX').toUpperCase() }
            }));
            const estimatedTotal = list.length >= apiPageSize
                ? Math.min(Math.max(1000, page * apiPageSize + apiPageSize), 10000)
                : (page - 1) * apiPageSize + list.length;
            result = { items, total: estimatedTotal };
        } else if (server === 'mameosu') {
            // ponytail: Mamesosu API no expone total de jugadores; estimamos según si la página vino llena (tope 10000).
            const offset = (page - 1) * apiPageSize;
            const sortParam = rankingType === 'score' ? 'rscore' : 'pp';
            const url = `https://api.mamesosu.net/v1/get_leaderboard?mode=${modeNum}&sort=${sortParam}&limit=${apiPageSize}&offset=${offset}`;
            const res = await axios.get(url, { timeout: 8000 });
            const list = res.data?.leaderboard || [];
            const items = list.map((r, idx) => ({
                user_id: r.player_id,
                username: r.name,
                pp: Number(r.pp || 0),
                ranked_score: Number(r.rscore || 0),
                hit_accuracy: r.acc != null ? Number(r.acc) : null,
                play_count: Number(r.plays || 0),
                global_rank: offset + idx + 1,
                user: { id: r.player_id, username: r.name, country_code: (r.country || 'XX').toUpperCase() }
            }));
            const estimatedTotal = list.length >= apiPageSize
                ? Math.min(Math.max(1000, page * apiPageSize + apiPageSize), 10000)
                : offset + list.length;
            result = { items, total: estimatedTotal };
        } else if (server === 'droid') {
            const osuDroidModel = require("./osuDroidModel.js");
            const apiData = await osuDroidModel.fetchPlayerLeaderboard('', page, apiPageSize);
            const list = apiData?.Results || [];
            const totalPagesApi = Math.min(Number(apiData?.TotalPages) || 1, 200);
            const totalItems = totalPagesApi > 1 ? totalPagesApi * apiPageSize : list.length;
            const items = list.map((r, idx) => {
                const rawAcc = r.OverallAccuracy ?? r.Accuracy;
                return {
                    user_id: r.UserId,
                    username: r.Username,
                    pp: Number(r.OverallPP || 0),
                    hit_accuracy: rawAcc != null ? (rawAcc <= 1 ? rawAcc * 100 : rawAcc) : null,
                    play_count: Number(r.OverallPlaycount || 0),
                    global_rank: r.GlobalRank || ((page - 1) * apiPageSize + idx + 1),
                    user: { id: r.UserId, username: r.Username, country_code: (r.Region || 'XX').toUpperCase() }
                };
            });
            result = { items, total: totalItems };
        } else {
            throw new Error(`Servidor no soportado para ranking global: ${server}`);
        }

        rankingPageCache.set(cacheKey, { data: result, timestamp: now });
        return result;
    };

    const data1 = await fetchPage(apiPage1);
    let rankings = data1.items || [];
    let total = data1.total || 0;

    if (apiPage1 !== apiPage2) {
        try {
            const data2 = await fetchPage(apiPage2);
            rankings = rankings.concat(data2.items || []);
            if (data2.total > total) total = data2.total;
        } catch (e) {
            console.error("Error al obtener la segunda página de ranking global:", e);
        }
    }

    const offset = startIndex % apiPageSize;
    const chunk = rankings.slice(offset, offset + embedPageSize);

    return { chunk, total };
}

/**
 * Obtiene las mejores jugadas globales (top-plays) desde https://osu.ppy.sh/rankings/top-plays/{gamemode}.
 * ponytail: osu! API v2 no expone /rankings/top-plays aún; parseamos el JSON SSR en data-props (actualizar si ppy abre endpoint API v2).
 */
async function fetchGlobalTopPlaysPage(gamemode = 'osu', startIndex = 0, pageSize = 5) {
    const webPageSize = 100;
    const webPage = Math.max(1, Math.min(10, Math.floor(startIndex / webPageSize) + 1));
    const cacheKey = `top_plays_${gamemode}_page_${webPage}`;
    const now = Date.now();

    let pageData = null;
    if (globalTopPlaysCache.has(cacheKey)) {
        const cached = globalTopPlaysCache.get(cacheKey);
        if (now - cached.timestamp < RANKING_CACHE_TTL) {
            pageData = cached.data;
        }
    }

    if (!pageData) {
        const url = `https://osu.ppy.sh/rankings/top-plays/${gamemode}?page=${webPage}`;
        const html = await osuApiQueue.add(async () => {
            const res = await axios.get(url, {
                headers: {
                    'Accept': 'text/html',
                    'User-Agent': 'SengoBot/1.0'
                },
                timeout: 10000
            });
            return res.data;
        });

        const match = typeof html === 'string' && html.match(/class="u-contents js-react"[\s\S]*?data-props="([^"]+)"/);
        if (!match) {
            throw new Error("No se encontraron datos de top-plays en la respuesta de osu.ppy.sh");
        }

        const decoded = match[1]
            .replace(/&quot;/g, '"')
            .replace(/&amp;/g, '&')
            .replace(/&#039;/g, "'")
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>');
        const parsed = JSON.parse(decoded);
        const firstRank = Number(parsed.first_score_rank) || ((webPage - 1) * webPageSize + 1);
        const scores = (parsed.scores || []).map((s, idx) => ({
            ...s,
            originalRank: firstRank + idx
        }));

        const pageNums = [...html.matchAll(/page=(\d+)/g)].map(x => Number(x[1])).filter(n => !isNaN(n));
        const maxWebPage = Math.max(webPage, ...pageNums, 1);
        const total = scores.length < webPageSize
            ? (firstRank - 1 + scores.length)
            : maxWebPage * webPageSize;

        pageData = { scores, total };
        globalTopPlaysCache.set(cacheKey, { data: pageData, timestamp: now });
    }

    const offset = startIndex % webPageSize;
    const chunk = pageData.scores.slice(offset, offset + pageSize);
    return { chunk, total: pageData.total };
}

/**
 * Obtiene múltiples páginas de top-plays globales (en paralelo, usando caché) para aplicar filtros locales.
 * ponytail: top 500 (5 páginas web) cubre filtros habituales sin saturar osu.ppy.sh; ampliar a 10 si se requiere el top 1000 completo.
 */
async function fetchGlobalTopPlaysBulk(gamemode = 'osu', maxWebPages = 5) {
    const pages = Array.from({ length: maxWebPages }, (_, i) => i);
    const results = await Promise.all(
        pages.map(i => fetchGlobalTopPlaysPage(gamemode, i * 100, 100).catch(() => ({ chunk: [], total: 0 })))
    );
    const allScores = [];
    for (const r of results) {
        if (r && Array.isArray(r.chunk)) allScores.push(...r.chunk);
    }
    return allScores;
}

const discordServerRankingCache = new Map();
const SERVER_RANKING_CACHE_TTL = 180000; // 3 minutos

/**
 * Construye el ranking de miembros vinculados de un servidor de Discord para Bancho u osu!droid.
 */
async function fetchDiscordServerRanking({ linkedUsers = [], gamemode = 'osu', server = 'bancho', rankingType = 'performance', guildKey = 'global' } = {}) {
    const cacheKey = `srv_${guildKey}_${server}_${gamemode}_${rankingType}`;
    const now = Date.now();
    if (discordServerRankingCache.has(cacheKey)) {
        const cached = discordServerRankingCache.get(cacheKey);
        if (now - cached.timestamp < SERVER_RANKING_CACHE_TTL) {
            return cached.data;
        }
    }

    let items = [];
    if (server === 'droid') {
        const osuDroidModel = require("./osuDroidModel.js");
        const droidUsers = linkedUsers.filter(u => u && u.droid_uid);
        const batchSize = 5;
        for (let i = 0; i < droidUsers.length; i += batchSize) {
            const batch = droidUsers.slice(i, i + batchSize);
            const profiles = await Promise.all(
                batch.map(u => osuDroidModel.fetchPlayerProfile(u.droid_uid).catch(() => null))
            );
            for (const p of profiles) {
                if (!p || !p.UserId) continue;
                const rawAcc = p.OverallAccuracy ?? p.Accuracy;
                items.push({
                    user_id: p.UserId,
                    username: p.Username,
                    pp: Number(p.OverallPP || 0),
                    ranked_score: Number(p.OverallScore || 0),
                    hit_accuracy: rawAcc != null ? (rawAcc <= 1 ? rawAcc * 100 : rawAcc) : null,
                    play_count: Number(p.OverallPlaycount || 0),
                    global_rank: p.GlobalRank || null,
                    user: { id: p.UserId, username: p.Username, country_code: (p.Region || 'XX').toUpperCase() }
                });
            }
        }
        items = items.filter(x => x.pp > 0).sort((a, b) => b.pp - a.pp);
    } else {
        // Bancho batch endpoint: hasta 50 usuarios por petición con statistics_rulesets de todos los modos
        const validIds = [...new Set(linkedUsers.map(u => u && u.osu_id).filter(Boolean).map(String))];
        const accessToken = (await loadToken()).access_token;
        for (let i = 0; i < validIds.length; i += 50) {
            const batch = validIds.slice(i, i + 50);
            const params = batch.map(id => `ids[]=${encodeURIComponent(id)}`).join('&');
            try {
                const data = await osuApiQueue.add(async () => {
                    const res = await axios.get(`https://osu.ppy.sh/api/v2/users?${params}`, {
                        headers: {
                            'Authorization': `Bearer ${accessToken}`,
                            'Content-Type': 'application/json',
                            'x-api-version': '20240728'
                        },
                        timeout: 10000
                    });
                    return res.data;
                });
                const users = data?.users || [];
                for (const u of users) {
                    const st = u.statistics_rulesets?.[gamemode];
                    if (!st) continue;
                    items.push({
                        user_id: u.id,
                        username: u.username,
                        pp: Number(st.pp || 0),
                        ranked_score: Number(st.ranked_score || 0),
                        hit_accuracy: st.hit_accuracy != null ? Number(st.hit_accuracy) : null,
                        play_count: Number(st.play_count || 0),
                        global_rank: st.global_rank || null,
                        user: { id: u.id, username: u.username, country_code: (u.country_code || 'XX').toUpperCase() }
                    });
                }
            } catch (e) {
                console.error("Error al consultar lote de usuarios para ranking de servidor:", e.message);
            }
        }
        if (rankingType === 'score') {
            items = items.filter(x => x.ranked_score > 0).sort((a, b) => b.ranked_score - a.ranked_score);
        } else {
            items = items.filter(x => x.pp > 0).sort((a, b) => b.pp - a.pp);
        }
    }

    discordServerRankingCache.set(cacheKey, { data: items, timestamp: now });
    return items;
}

const globalRankEstimateCache = new Map();
const countryRankEstimateCache = new Map();

/**
 * Estima el ranking global correspondiente a un valor de PP total usando osudaily.
 * @param {number} pp - Cantidad de PP total a consultar.
 * @param {string} [gamemode='osu'] - Modo de juego.
 * @returns {Promise<number|null>} Ranking global estimado o null.
 */
async function estimateGlobalRankByPP(pp, gamemode = 'osu') {
    if (!pp || pp <= 0) return null;
    const modeMap = { 'osu': 0, 'taiko': 1, 'fruits': 2, 'catch': 2, 'ctb': 2, 'mania': 3 };
    const m = modeMap[gamemode.toLowerCase()] ?? 0;
    const roundedPP = Math.round(pp * 100) / 100;

    const cacheKey = `${m}_${roundedPP}`;
    if (globalRankEstimateCache.has(cacheKey)) {
        const cached = globalRankEstimateCache.get(cacheKey);
        if (Date.now() - cached.timestamp < 3600000) {
            return cached.rank;
        }
    }

    try {
        const res = await axios.get(`https://osudaily.net/data/getPPRank.php?t=pp&v=${roundedPP}&m=${m}`, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
            timeout: 4000
        });
        const rank = parseInt(String(res.data).trim().replace(/\s+/g, ''), 10);
        if (!isNaN(rank) && rank > 0) {
            setWithLimit(globalRankEstimateCache, cacheKey, { rank, timestamp: Date.now() }, 200);
            return rank;
        }
    } catch (e) {
        // Fallback silencioso si osudaily no responde
    }
    return null;
}

/**
 * Estima la posición nacional (country rank) que alcanzaría un usuario con un valor de PP dado
 * mediante búsqueda binaria sobre el ranking oficial de performance del país en osu! v2.
 * @param {string} countryCode - Código ISO del país (ej: 'CL', 'VE', 'ES').
 * @param {number} targetPP - Cantidad de PP simulado.
 * @param {string} [gamemode='osu'] - Modo de juego.
 * @param {number|null} [currentCountryRank=null] - Ranking nacional actual para optimizar la búsqueda.
 * @returns {Promise<number|null>} Posición nacional teórica o null.
 */
async function estimateCountryRankByPP(countryCode, targetPP, gamemode = 'osu', currentCountryRank = null) {
    if (!countryCode || !targetPP || targetPP <= 0) return null;

    const tokenData = await loadToken();
    const accessToken = tokenData?.access_token;
    if (!accessToken) return null;

    const cacheKey = `${gamemode.toLowerCase()}_${countryCode.toUpperCase()}_${Math.round(targetPP * 10) / 10}`;
    if (countryRankEstimateCache.has(cacheKey)) {
        const cached = countryRankEstimateCache.get(cacheKey);
        if (Date.now() - cached.timestamp < 1800000) {
            return cached.rank;
        }
    }

    const fetchPage = async (page) => {
        const pageKey = `${gamemode.toLowerCase()}_${countryCode.toUpperCase()}_page_${page}`;
        const now = Date.now();
        if (rankingPageCache.has(pageKey)) {
            const cached = rankingPageCache.get(pageKey);
            if (now - cached.timestamp < RANKING_CACHE_TTL) {
                return cached.data;
            }
        }

        const data = await osuApiQueue.add(async () => {
            const url = `https://osu.ppy.sh/api/v2/rankings/${gamemode}/performance?country=${countryCode}&page=${page}`;
            const res = await axios.get(url, {
                headers: {
                    'Authorization': `Bearer ${accessToken}`,
                    'Content-Type': 'application/json',
                    'x-api-version': '20240728'
                },
                timeout: 5000
            });
            return res.data;
        });

        rankingPageCache.set(pageKey, { data, timestamp: now });
        return data;
    };

    try {
        let minPage = 1;
        let maxPage = currentCountryRank && currentCountryRank > 0 ? Math.ceil(currentCountryRank / 50) : 200;

        const p1 = await fetchPage(1);
        const total = p1.total || 0;
        if (total === 0 || !p1.ranking || p1.ranking.length === 0) return null;

        const totalPages = Math.min(Math.ceil(total / 50), 200);
        maxPage = Math.min(maxPage, totalPages);

        if (targetPP >= p1.ranking[0].pp) {
            setWithLimit(countryRankEstimateCache, cacheKey, { rank: 1, timestamp: Date.now() }, 200);
            return 1;
        }

        let foundRank = null;
        let iterations = 0;

        while (minPage <= maxPage && iterations < 8) {
            iterations++;
            const midPage = Math.floor((minPage + maxPage) / 2);
            const data = await fetchPage(midPage);
            const ranking = data.ranking || [];
            if (ranking.length === 0) {
                maxPage = midPage - 1;
                continue;
            }

            const pFirst = ranking[0].pp;
            const pLast = ranking[ranking.length - 1].pp;

            if (targetPP < pLast) {
                minPage = midPage + 1;
            } else if (targetPP >= pFirst) {
                maxPage = midPage - 1;
            } else {
                let offset = 0;
                for (let i = 0; i < ranking.length; i++) {
                    if (targetPP >= ranking[i].pp) {
                        offset = i;
                        break;
                    }
                    offset = i + 1;
                }
                foundRank = (midPage - 1) * 50 + offset + 1;
                break;
            }
        }

        if (foundRank === null && minPage > maxPage) {
            foundRank = (maxPage * 50) + 1;
        }

        if (foundRank) {
            setWithLimit(countryRankEstimateCache, cacheKey, { rank: foundRank, timestamp: Date.now() }, 200);
        }
        return foundRank;
    } catch (e) {
        return null;
    }
}

/**
 * Obtiene los primeros 1000 jugadores de un país y modo de juego,
 * ordenándolos por precisión (acc) de forma descendente, con caché persistente de 2 horas.
 */
async function fetchRankingAcc(countryFilter, gamemode, onProgress) {
    const cacheKey = `${countryFilter.toUpperCase()}_${gamemode.toLowerCase()}`;
    const cacheFile = path.join(__dirname, "../data/nacional_acc_cache.json");

    let cache = {};
    try {
        const data = await fs.readFile(cacheFile, "utf-8");
        cache = JSON.parse(data);
    } catch (e) {}

    const now = Date.now();
    const TTL = 7200000; // 2 horas

    if (cache[cacheKey] && (now - cache[cacheKey].timestamp < TTL)) {
        console.log(`[CACHE]: Utilizando ranking nacional de Acc en caché para ${cacheKey}`);
        return cache[cacheKey].players;
    }

    const totalPages = 20;
    const tokenData = await loadToken();
    const accessToken = tokenData.access_token;

    const fetchPage = async (page) => {
        return osuApiQueue.add(async () => {
            const url = `https://osu.ppy.sh/api/v2/rankings/${gamemode}/performance?country=${countryFilter}&page=${page}`;
            const res = await axios.get(url, {
                headers: {
                    'Authorization': `Bearer ${accessToken}`,
                    'Content-Type': 'application/json',
                    'x-api-version': '20240728'
                },
                timeout: 5000
            });
            return res.data;
        });
    };

    let allPlayers = [];

    for (let p = 1; p <= totalPages; p++) {
        try {
            const data = await fetchPage(p);
            if (data.ranking && data.ranking.length > 0) {
                allPlayers = allPlayers.concat(data.ranking);
                if (data.ranking.length < 50) {
                    break;
                }
            } else {
                break;
            }
        } catch (err) {
            console.error(`Error al obtener página ${p} de ranking para Acc:`, err);
            if (p === 1) throw err;
            break;
        }

        if (onProgress) {
            await onProgress(allPlayers.length, 1000);
        }
    }

    allPlayers.sort((a, b) => b.hit_accuracy - a.hit_accuracy);

    cache[cacheKey] = {
        timestamp: now,
        players: allPlayers
    };

    try {
        await fs.mkdir(path.dirname(cacheFile), { recursive: true });
        await fs.writeFile(cacheFile, JSON.stringify(cache, null, 2), "utf-8");
    } catch (e) {
        console.error("Error al escribir caché de ranking nacional de Acc:", e);
    }

    return allPlayers;
}

/**
 * Obtiene los primeros 1000 jugadores de un país y modo de juego,
 * ordenándolos por ranked score de forma descendente, con caché persistente de 2 horas.
 */
async function fetchRankingScore(countryFilter, gamemode, onProgress) {
    const cacheKey = `${countryFilter.toUpperCase()}_${gamemode.toLowerCase()}`;
    const cacheFile = path.join(__dirname, "../data/nacional_score_cache.json");

    let cache = {};
    try {
        const data = await fs.readFile(cacheFile, "utf-8");
        cache = JSON.parse(data);
    } catch (e) {}

    const now = Date.now();
    const TTL = 7200000; // 2 horas

    if (cache[cacheKey] && (now - cache[cacheKey].timestamp < TTL)) {
        console.log(`[CACHE]: Utilizando ranking nacional de Score en caché para ${cacheKey}`);
        return cache[cacheKey].players;
    }

    const totalPages = 20;
    const tokenData = await loadToken();
    const accessToken = tokenData.access_token;

    const fetchPage = async (page) => {
        return osuApiQueue.add(async () => {
            const url = `https://osu.ppy.sh/api/v2/rankings/${gamemode}/performance?country=${countryFilter}&page=${page}`;
            const res = await axios.get(url, {
                headers: {
                    'Authorization': `Bearer ${accessToken}`,
                    'Content-Type': 'application/json',
                    'x-api-version': '20240728'
                },
                timeout: 5000
            });
            return res.data;
        });
    };

    let allPlayers = [];

    for (let p = 1; p <= totalPages; p++) {
        try {
            const data = await fetchPage(p);
            if (data.ranking && data.ranking.length > 0) {
                allPlayers = allPlayers.concat(data.ranking);
                if (data.ranking.length < 50) {
                    break;
                }
            } else {
                break;
            }
        } catch (err) {
            console.error(`Error al obtener página ${p} de ranking para Score:`, err);
            if (p === 1) throw err;
            break;
        }

        if (onProgress) {
            await onProgress(allPlayers.length, 1000);
        }
    }

    allPlayers.sort((a, b) => (b.ranked_score || 0) - (a.ranked_score || 0));

    cache[cacheKey] = {
        timestamp: now,
        players: allPlayers
    };

    try {
        await fs.mkdir(path.dirname(cacheFile), { recursive: true });
        await fs.writeFile(cacheFile, JSON.stringify(cache, null, 2), "utf-8");
    } catch (e) {
        console.error("Error al escribir caché de ranking nacional de Score:", e);
    }

    return allPlayers;
}

/**
 * Obtiene los primeros 1000 jugadores de un país y modo de juego,
 * ordenándolos por score total de forma descendente, con caché persistente de 2 horas.
 */
async function fetchRankingTotalScore(countryFilter, gamemode, onProgress) {
    const cacheKey = `${countryFilter.toUpperCase()}_${gamemode.toLowerCase()}`;
    const cacheFile = path.join(__dirname, "../data/nacional_totalscore_cache.json");

    let cache = {};
    try {
        const data = await fs.readFile(cacheFile, "utf-8");
        cache = JSON.parse(data);
    } catch (e) {}

    const now = Date.now();
    const TTL = 7200000; // 2 horas

    if (cache[cacheKey] && (now - cache[cacheKey].timestamp < TTL)) {
        console.log(`[CACHE]: Utilizando ranking nacional de Score Total en caché para ${cacheKey}`);
        return cache[cacheKey].players;
    }

    const totalPages = 20;
    const tokenData = await loadToken();
    const accessToken = tokenData.access_token;

    const fetchPage = async (page) => {
        return osuApiQueue.add(async () => {
            const url = `https://osu.ppy.sh/api/v2/rankings/${gamemode}/performance?country=${countryFilter}&page=${page}`;
            const res = await axios.get(url, {
                headers: {
                    'Authorization': `Bearer ${accessToken}`,
                    'Content-Type': 'application/json',
                    'x-api-version': '20240728'
                },
                timeout: 5000
            });
            return res.data;
        });
    };

    let allPlayers = [];

    for (let p = 1; p <= totalPages; p++) {
        try {
            const data = await fetchPage(p);
            if (data.ranking && data.ranking.length > 0) {
                allPlayers = allPlayers.concat(data.ranking);
                if (data.ranking.length < 50) {
                    break;
                }
            } else {
                break;
            }
        } catch (err) {
            console.error(`Error al obtener página ${p} de ranking para Score Total:`, err);
            if (p === 1) throw err;
            break;
        }

        if (onProgress) {
            await onProgress(allPlayers.length, 1000);
        }
    }

    allPlayers.sort((a, b) => (b.total_score || 0) - (a.total_score || 0));

    cache[cacheKey] = {
        timestamp: now,
        players: allPlayers
    };

    try {
        await fs.mkdir(path.dirname(cacheFile), { recursive: true });
        await fs.writeFile(cacheFile, JSON.stringify(cache, null, 2), "utf-8");
    } catch (e) {
        console.error("Error al escribir caché de ranking nacional de Score Total:", e);
    }

    return allPlayers;
}

const regionalRankingCacheFile = path.join(__dirname, "../data/regional_rankings_cache.json");
let regionalRankingCache = {};
let regionalRankingCacheLoaded = false;

const REGIONAL_CACHE_TTL = 300000; // 5 minutos en ms

async function loadRegionalRankingCache() {
    if (regionalRankingCacheLoaded) return;
    try {
        const data = await fs.readFile(regionalRankingCacheFile, "utf-8");
        regionalRankingCache = JSON.parse(data);
    } catch {}
    regionalRankingCacheLoaded = true;
}

const osuWorldUserCacheFile = path.join(__dirname, "../data/osuworld_users_cache.json");
let osuWorldUserCache = {};
let osuWorldUserCacheLoaded = false;

async function loadOsuWorldUserCache() {
    if (osuWorldUserCacheLoaded) return;
    try {
        const data = await fs.readFile(osuWorldUserCacheFile, "utf-8");
        osuWorldUserCache = JSON.parse(data);
    } catch {}
    osuWorldUserCacheLoaded = true;
}

/**
 * Obtiene los detalles de un usuario en osu!World con caché persistente y fallback en caso de error.
 */
async function getOsuWorldUser(osuId, mode = null) {
    await loadOsuWorldUserCache();
    const now = Date.now();
    let osuWorldMode = null;
    if (mode) {
        osuWorldMode = mode.toLowerCase();
        if (osuWorldMode === 'ctb' || osuWorldMode === 'fruits') {
            osuWorldMode = 'fruits';
        }
    }
    const cacheKey = osuWorldMode ? `${osuId}_${osuWorldMode}` : String(osuId);
    const TTL = 86400000; // 24 horas

    if (osuWorldUserCache[cacheKey]) {
        const cached = osuWorldUserCache[cacheKey];
        if (now - cached.timestamp < TTL) {
            return cached.data;
        }
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    try {
        let url = `https://osuworld.octo.moe/api/users/${osuId}`;
        if (osuWorldMode) {
            url += `?mode=${osuWorldMode}`;
        }
        const response = await fetch(url, {
            signal: controller.signal
        });
        clearTimeout(timeout);
        
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        
        const data = await response.json();
        osuWorldUserCache[cacheKey] = { data, timestamp: now };
        
        try {
            await fs.mkdir(path.dirname(osuWorldUserCacheFile), { recursive: true });
            await fs.writeFile(osuWorldUserCacheFile, JSON.stringify(osuWorldUserCache, null, 2), "utf-8");
        } catch (e) {
            console.error("Error al escribir caché de osu!World:", e);
        }
        return data;
    } catch (err) {
        clearTimeout(timeout);
        if (osuWorldUserCache[cacheKey]) {
            return osuWorldUserCache[cacheKey].data;
        }
        return null;
    }
}

/**
 * Obtiene una página de ranking regional desde osu!World.
 */
async function fetchRegionalRankingPage(countryFilter, regionFilter, gamemode, page = 1) {
    await loadRegionalRankingCache();
    const cacheKey = `${gamemode.toLowerCase()}_${countryFilter.toUpperCase()}_${regionFilter.toUpperCase()}_page_${page}`;
    const now = Date.now();
    if (regionalRankingCache[cacheKey]) {
        const cached = regionalRankingCache[cacheKey];
        if (now - cached.timestamp < REGIONAL_CACHE_TTL) {
            return cached.data;
        }
    }

    // Convert catch/fruits mode name correctly
    let osuWorldMode = gamemode.toLowerCase();
    if (osuWorldMode === 'fruits' || osuWorldMode === 'ctb') {
        osuWorldMode = 'fruits';
    }

    const url = `https://osuworld.octo.moe/api/${countryFilter.toUpperCase()}/${regionFilter.toUpperCase()}/top/${osuWorldMode}?page=${page}`;
    
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

    try {
        const response = await fetch(url, { signal: controller.signal });
        clearTimeout(timeout);
        
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        
        const data = await response.json();
        
        const chunk = (data.top || []).map(item => ({
            pp: item.pp,
            global_rank: item.rank,
            user: {
                username: item.username,
                id: item.id,
                country_code: countryFilter
            }
        }));

        const result = {
            chunk,
            pages: data.pages || 1,
            total: (data.pages || 1) * 10
        };

        regionalRankingCache[cacheKey] = { data: result, timestamp: now };
        
        try {
            await fs.mkdir(path.dirname(regionalRankingCacheFile), { recursive: true });
            await fs.writeFile(regionalRankingCacheFile, JSON.stringify(regionalRankingCache, null, 2), "utf-8");
        } catch (e) {
            console.error("Error al escribir caché de ranking regional:", e);
        }
        
        return result;
    } catch (err) {
        clearTimeout(timeout);
        if (regionalRankingCache[cacheKey]) {
            return regionalRankingCache[cacheKey].data;
        }
        throw err;
    }
}

const mapperTopCacheFile = path.join(__dirname, "../data/mapper_top_cache.json");
let mapperTopCache = null;

async function getMapperTop(forceUpdate = false, onProgress = null) {
    const supabase = getSupabaseClient();
    if (!supabase) return [];
    
    // Obtener todos los usuarios vinculados
    const { data: users, error } = await supabase
        .from('users')
        .select('*');
        
    if (error) {
        console.error("Error al obtener usuarios para ranking de mappers:", error);
        return [];
    }

    const linkedOsuIds = users.filter(u => u.osu_id).map(u => String(u.osu_id));

    if (!forceUpdate && linkedOsuIds.length > 0) {
        const { data: dbMappers } = await supabase
            .from('mapper_statistics')
            .select('*')
            .in('osu_id', linkedOsuIds);

        if (dbMappers && dbMappers.length > 0) {
            return dbMappers
                .map(m => ({
                    ...m,
                    kudosu: { total: m.kudosu_total, available: m.kudosu_available }
                }))
                .filter(m => {
                    const total = (m.ranked_count || 0) + (m.loved_count || 0) + (m.pending_count || 0) + (m.graveyard_count || 0) + (m.guest_count || 0);
                    return total > 0 || (m.kudosu_total || 0) > 0;
                });
        }
    }

    const token = await loadToken();
    const client = new Client(token.access_token);
    
    let dbMappersMap = new Map();
    if (linkedOsuIds.length > 0) {
        const { data: dbMappers } = await supabase
            .from('mapper_statistics')
            .select('*')
            .in('osu_id', linkedOsuIds);
        if (dbMappers) {
            dbMappers.forEach(m => dbMappersMap.set(String(m.osu_id), m));
        }
    }

    const mappersToUpsert = [];
    const totalUsers = users.length;
    const now = Date.now();
    
    for (let idx = 0; idx < totalUsers; idx++) {
        const u = users[idx];
        if (!u.osu_id) continue;
        
        if (onProgress && typeof onProgress === 'function') {
            await onProgress(idx + 1, totalUsers, u.username || u.osu_id);
        }
        
        const osuIdStr = String(u.osu_id);
        const existing = dbMappersMap.get(osuIdStr);
        
        if (existing && existing.playmode) {
            mappersToUpsert.push({
                osu_id: existing.osu_id,
                username: existing.username,
                country_code: existing.country_code,
                kudosu_total: existing.kudosu_total,
                kudosu_available: existing.kudosu_available,
                ranked_count: existing.ranked_count,
                loved_count: existing.loved_count,
                pending_count: existing.pending_count,
                graveyard_count: existing.graveyard_count,
                guest_count: existing.guest_count,
                followers: existing.followers,
                subscribers: existing.subscribers,
                last_updated: existing.last_updated,
                playmode: existing.playmode
            });
            continue;
        }
        
        try {
            const profile = await client.users.getUser(u.osu_id, { urlParams: { mode: 'osu' } });
            
            let last_updated = null;
            const totalMaps = (profile.ranked_and_approved_beatmapset_count || 0) +
                              (profile.loved_beatmapset_count || 0) +
                              (profile.pending_beatmapset_count || 0) +
                              (profile.graveyard_beatmapset_count || 0) +
                              (profile.guest_beatmapset_count || 0);
            
            if (totalMaps > 0) {
                const typesToCheck = [];
                if (profile.pending_beatmapset_count > 0) typesToCheck.push('pending');
                if (profile.graveyard_beatmapset_count > 0) typesToCheck.push('graveyard');
                if (profile.ranked_and_approved_beatmapset_count > 0) typesToCheck.push('ranked');
                if (profile.loved_beatmapset_count > 0) typesToCheck.push('loved');
                if (profile.guest_beatmapset_count > 0) typesToCheck.push('guest');
                
                const dates = [];
                for (const t of typesToCheck) {
                    try {
                        const sets = await client.users.getUserBeatmaps(profile.id, t, { query: { limit: 1 } });
                        if (sets && sets.length > 0) {
                            dates.push(new Date(sets[0].last_updated || sets[0].submitted_date).getTime());
                        }
                    } catch (err) {
                        console.error(`Error al obtener beatmaps tipo ${t} de ${profile.username}:`, err.message);
                    }
                }
                
                if (dates.length > 0) {
                    last_updated = new Date(Math.max(...dates)).toISOString();
                }
            }
            
            mappersToUpsert.push({
                osu_id: String(profile.id),
                username: profile.username,
                country_code: profile.country_code,
                kudosu_total: profile.kudosu.total,
                kudosu_available: profile.kudosu.available,
                ranked_count: profile.ranked_and_approved_beatmapset_count,
                loved_count: profile.loved_beatmapset_count,
                pending_count: profile.pending_beatmapset_count,
                graveyard_count: profile.graveyard_beatmapset_count,
                guest_count: profile.guest_beatmapset_count,
                followers: profile.follower_count || 0,
                subscribers: profile.mapping_follower_count || 0,
                last_updated,
                playmode: profile.playmode
            });
        } catch (err) {
            console.error(`Error al consultar mapper ${u.osu_id}:`, err.message);
        }

        // Upsert parcial cada 25 mappers para robustez
        if (mappersToUpsert.length > 0 && mappersToUpsert.length % 25 === 0) {
            try {
                await supabase
                    .from('mapper_statistics')
                    .upsert(mappersToUpsert.map(m => ({
                        ...m,
                        updated_at: new Date().toISOString()
                    })), { onConflict: 'osu_id' });
            } catch (e) {
                console.error("Error en upsert parcial:", e);
            }
        }
    }

    if (mappersToUpsert.length > 0) {
        try {
            await supabase
                .from('mapper_statistics')
                .upsert(mappersToUpsert.map(m => ({
                    ...m,
                    updated_at: new Date().toISOString()
                })), { onConflict: 'osu_id' });
        } catch (e) {
            console.error("Error al guardar mappers vinculados en BD:", e);
        }
    }
    
    return mappersToUpsert
        .map(m => ({
            ...m,
            kudosu: { total: m.kudosu_total, available: m.kudosu_available }
        }))
        .filter(m => {
            const total = (m.ranked_count || 0) + (m.loved_count || 0) + (m.pending_count || 0) + (m.graveyard_count || 0) + (m.guest_count || 0);
            return total > 0 || (m.kudosu_total || 0) > 0;
        });
}

async function getNationalMapperTop(countryFilter, forceUpdate = false, onProgress = null, startPage = 1, endPage = null) {
    const supabase = getSupabaseClient();
    if (!supabase) return [];
    
    if (!forceUpdate) {
        const { data: dbMappers } = await supabase
            .from('mapper_statistics')
            .select('*')
            .eq('country_code', countryFilter.toUpperCase())
            .order('ranked_count', { ascending: false })
            .order('kudosu_total', { ascending: false })
            .range(0, 4999);
            
        if (dbMappers && dbMappers.length > 0) {
            return dbMappers
                .map(m => ({
                    ...m,
                    kudosu: { total: m.kudosu_total, available: m.kudosu_available }
                }))
                .filter(m => {
                    const total = (m.ranked_count || 0) + (m.loved_count || 0) + (m.pending_count || 0) + (m.graveyard_count || 0) + (m.guest_count || 0);
                    return total > 0 || (m.kudosu_total || 0) > 0;
                });
        }
    }
    
    const token = await loadToken();
    const client = new Client(token.access_token);
    
    // ponytail: paginación dinámica — soporta rangos de páginas especificados o hasta cursor:null
    let allPlayers = [];
    
    const fetchPage = async (page) => {
        return osuApiQueue.add(async () => {
            const url = `https://osu.ppy.sh/api/v2/rankings/osu/performance?country=${countryFilter.toUpperCase()}&page=${page}`;
            const res = await axios.get(url, {
                headers: {
                    'Authorization': `Bearer ${token.access_token}`,
                    'Content-Type': 'application/json',
                    'x-api-version': '20240728'
                },
                timeout: 10000
            });
            return res.data;
        });
    };
    
    let page = Math.max(1, startPage || 1);
    while (true) {
        if (endPage && page > endPage) break;
        if (onProgress && typeof onProgress === 'function') {
            await onProgress(page, endPage || (page + 1), `Obteniendo ranking nacional pág ${page}...`);
        }
        try {
            const data = await fetchPage(page);
            if (data.ranking && data.ranking.length > 0) {
                allPlayers = allPlayers.concat(data.ranking);
            } else {
                break;
            }
            // Si no hay cursor de siguiente página, terminamos
            if (!data.cursor || data.cursor.page === null) break;
            page++;
        } catch (err) {
            console.error(`Error al obtener pág ${page} de ranking de ${countryFilter}:`, err.message);
            break;
        }
    }
    const totalPages = page - Math.max(1, startPage || 1) + 1;
    
    const playerIds = allPlayers.filter(p => p.user && p.user.id).map(p => String(p.user.id));
    let dbMappersMap = new Map();
    if (playerIds.length > 0) {
        const { data: dbMappers } = await supabase
            .from('mapper_statistics')
            .select('*')
            .in('osu_id', playerIds);
        if (dbMappers) {
            dbMappers.forEach(m => dbMappersMap.set(String(m.osu_id), m));
        }
    }

    const mappersToUpsert = [];
    const totalPlayers = allPlayers.length;
    const now = Date.now();
    
    for (let idx = 0; idx < totalPlayers; idx++) {
        const player = allPlayers[idx];
        if (!player.user || !player.user.id) continue;
        
        if (onProgress && typeof onProgress === 'function') {
            await onProgress(totalPages + idx + 1, totalPages + totalPlayers, player.user.username);
        }
        
        const playerOsuId = String(player.user.id);
        const existing = dbMappersMap.get(playerOsuId);
        
        if (existing && existing.playmode) {
            mappersToUpsert.push({
                osu_id: existing.osu_id,
                username: existing.username,
                country_code: existing.country_code,
                kudosu_total: existing.kudosu_total,
                kudosu_available: existing.kudosu_available,
                ranked_count: existing.ranked_count,
                loved_count: existing.loved_count,
                pending_count: existing.pending_count,
                graveyard_count: existing.graveyard_count,
                guest_count: existing.guest_count,
                followers: existing.followers,
                subscribers: existing.subscribers,
                last_updated: existing.last_updated,
                playmode: existing.playmode
            });
            continue;
        }
        
        try {
            const profile = await osuApiQueue.add(async () => {
                return client.users.getUser(player.user.id, { urlParams: { mode: 'osu' } });
            });
            
            let last_updated = null;
            const totalMaps = (profile.ranked_and_approved_beatmapset_count || 0) +
                              (profile.loved_beatmapset_count || 0) +
                              (profile.pending_beatmapset_count || 0) +
                              (profile.graveyard_beatmapset_count || 0) +
                              (profile.guest_beatmapset_count || 0);
            
            if (totalMaps > 0) {
                const typesToCheck = [];
                if (profile.pending_beatmapset_count > 0) typesToCheck.push('pending');
                if (profile.graveyard_beatmapset_count > 0) typesToCheck.push('graveyard');
                if (profile.ranked_and_approved_beatmapset_count > 0) typesToCheck.push('ranked');
                if (profile.loved_beatmapset_count > 0) typesToCheck.push('loved');
                if (profile.guest_beatmapset_count > 0) typesToCheck.push('guest');
                
                const dates = [];
                for (const t of typesToCheck) {
                    try {
                        const sets = await osuApiQueue.add(async () => {
                            return client.users.getUserBeatmaps(profile.id, t, { query: { limit: 1 } });
                        });
                        if (sets && sets.length > 0) {
                            dates.push(new Date(sets[0].last_updated || sets[0].submitted_date).getTime());
                        }
                    } catch (err) {
                        // ignorar
                    }
                }
                
                if (dates.length > 0) {
                    last_updated = new Date(Math.max(...dates)).toISOString();
                }
            }
            
            mappersToUpsert.push({
                osu_id: String(profile.id),
                username: profile.username,
                country_code: profile.country_code,
                kudosu_total: profile.kudosu.total,
                kudosu_available: profile.kudosu.available,
                ranked_count: profile.ranked_and_approved_beatmapset_count,
                loved_count: profile.loved_beatmapset_count,
                pending_count: profile.pending_beatmapset_count,
                graveyard_count: profile.graveyard_beatmapset_count,
                guest_count: profile.guest_beatmapset_count,
                followers: profile.follower_count || 0,
                subscribers: profile.mapping_follower_count || 0,
                last_updated,
                playmode: profile.playmode
            });
        } catch (err) {
            console.error(`Error al consultar mapper nacional ${player.user.id}:`, err.message);
        }

        // Upsert parcial cada 25 mappers para robustez
        if (mappersToUpsert.length > 0 && mappersToUpsert.length % 25 === 0) {
            try {
                await supabase
                    .from('mapper_statistics')
                    .upsert(mappersToUpsert.map(m => ({
                        ...m,
                        updated_at: new Date().toISOString()
                    })), { onConflict: 'osu_id' });
            } catch (e) {
                console.error("Error en upsert parcial nacional:", e);
            }
        }
    }
    
    if (mappersToUpsert.length > 0) {
        try {
            await supabase
                .from('mapper_statistics')
                .upsert(mappersToUpsert.map(m => ({
                    ...m,
                    updated_at: new Date().toISOString()
                })), { onConflict: 'osu_id' });
        } catch (e) {
            console.error("Error al guardar mappers nacionales en BD:", e);
        }
    }
    
    return mappersToUpsert
        .map(m => ({
            ...m,
            kudosu: { total: m.kudosu_total, available: m.kudosu_available }
        }))
        .filter(m => {
            const total = (m.ranked_count || 0) + (m.loved_count || 0) + (m.pending_count || 0) + (m.graveyard_count || 0) + (m.guest_count || 0);
            return total > 0 || (m.kudosu_total || 0) > 0;
        });
}

async function getGlobalKudosuMapperTop(forceUpdate = false, onProgress = null) {
    const supabase = getSupabaseClient();
    if (!supabase) return [];
    
    if (!forceUpdate) {
        const { data: dbMappers } = await supabase
            .from('mapper_statistics')
            .select('*')
            .order('kudosu_total', { ascending: false })
            .limit(250);
            
        if (dbMappers && dbMappers.length > 200) {
            return dbMappers
                .map(m => ({
                    ...m,
                    kudosu: { total: m.kudosu_total, available: m.kudosu_available }
                }))
                .filter(m => {
                    const total = (m.ranked_count || 0) + (m.loved_count || 0) + (m.pending_count || 0) + (m.graveyard_count || 0) + (m.guest_count || 0);
                    return total > 0 || (m.kudosu_total || 0) > 0;
                });
        }
    }
    
    const token = await loadToken();
    const client = new Client(token.access_token);
    
    const totalPages = 5;
    let allPlayers = [];
    
    const fetchPage = async (page) => {
        return osuApiQueue.add(async () => {
            const url = `https://osu.ppy.sh/api/v2/rankings/kudosu?page=${page}`;
            const res = await axios.get(url, {
                headers: {
                    'Authorization': `Bearer ${token.access_token}`,
                    'Content-Type': 'application/json',
                    'x-api-version': '20240728'
                },
                timeout: 5000
            });
            return res.data;
        });
    };
    
    for (let p = 1; p <= totalPages; p++) {
        if (onProgress && typeof onProgress === 'function') {
            await onProgress(p, totalPages + 1, `Obteniendo ranking Kudosu global pág ${p}...`);
        }
        try {
            const data = await fetchPage(p);
            if (data.ranking && data.ranking.length > 0) {
                allPlayers = allPlayers.concat(data.ranking);
            } else {
                break;
            }
        } catch (err) {
            console.error(`Error al obtener pág ${p} de ranking Kudosu global:`, err.message);
            break;
        }
    }
    
    const playerIds = allPlayers.filter(p => p && p.id).map(p => String(p.id));
    let dbMappersMap = new Map();
    if (playerIds.length > 0) {
        const { data: dbMappers } = await supabase
            .from('mapper_statistics')
            .select('*')
            .in('osu_id', playerIds);
        if (dbMappers) {
            dbMappers.forEach(m => dbMappersMap.set(String(m.osu_id), m));
        }
    }

    const mappersToUpsert = [];
    const totalPlayers = allPlayers.length;
    const now = Date.now();
    
    for (let idx = 0; idx < totalPlayers; idx++) {
        const player = allPlayers[idx];
        if (!player || !player.id) continue;
        
        if (onProgress && typeof onProgress === 'function') {
            await onProgress(totalPages + idx + 1, totalPages + totalPlayers, player.username);
        }
        
        const playerOsuId = String(player.id);
        const existing = dbMappersMap.get(playerOsuId);
        
        if (existing && existing.playmode) {
            mappersToUpsert.push({
                osu_id: existing.osu_id,
                username: existing.username,
                country_code: existing.country_code,
                kudosu_total: existing.kudosu_total,
                kudosu_available: existing.kudosu_available,
                ranked_count: existing.ranked_count,
                loved_count: existing.loved_count,
                pending_count: existing.pending_count,
                graveyard_count: existing.graveyard_count,
                guest_count: existing.guest_count,
                followers: existing.followers,
                subscribers: existing.subscribers,
                last_updated: existing.last_updated,
                playmode: existing.playmode
            });
            continue;
        }
        
        try {
            const profile = await osuApiQueue.add(async () => {
                return client.users.getUser(player.id, { urlParams: { mode: 'osu' } });
            });
            
            let last_updated = null;
            const totalMaps = (profile.ranked_and_approved_beatmapset_count || 0) +
                              (profile.loved_beatmapset_count || 0) +
                              (profile.pending_beatmapset_count || 0) +
                              (profile.graveyard_beatmapset_count || 0) +
                              (profile.guest_beatmapset_count || 0);
            
            if (totalMaps > 0) {
                const typesToCheck = [];
                if (profile.pending_beatmapset_count > 0) typesToCheck.push('pending');
                if (profile.graveyard_beatmapset_count > 0) typesToCheck.push('graveyard');
                if (profile.ranked_and_approved_beatmapset_count > 0) typesToCheck.push('ranked');
                if (profile.loved_beatmapset_count > 0) typesToCheck.push('loved');
                if (profile.guest_beatmapset_count > 0) typesToCheck.push('guest');
                
                const dates = [];
                for (const t of typesToCheck) {
                    try {
                        const sets = await osuApiQueue.add(async () => {
                            return client.users.getUserBeatmaps(profile.id, t, { query: { limit: 1 } });
                        });
                        if (sets && sets.length > 0) {
                            dates.push(new Date(sets[0].last_updated || sets[0].submitted_date).getTime());
                        }
                    } catch (err) {
                        // ignorar
                    }
                }
                
                if (dates.length > 0) {
                    last_updated = new Date(Math.max(...dates)).toISOString();
                }
            }
            
            mappersToUpsert.push({
                osu_id: String(profile.id),
                username: profile.username,
                country_code: profile.country_code,
                kudosu_total: profile.kudosu.total,
                kudosu_available: profile.kudosu.available,
                ranked_count: profile.ranked_and_approved_beatmapset_count,
                loved_count: profile.loved_beatmapset_count,
                pending_count: profile.pending_beatmapset_count,
                graveyard_count: profile.graveyard_beatmapset_count,
                guest_count: profile.guest_beatmapset_count,
                followers: profile.follower_count || 0,
                subscribers: profile.mapping_follower_count || 0,
                last_updated,
                playmode: profile.playmode
            });
        } catch (err) {
            console.error(`Error al consultar mapper Kudosu global ${player.id}:`, err.message);
        }

        // Upsert parcial cada 25 mappers para robustez
        if (mappersToUpsert.length > 0 && mappersToUpsert.length % 25 === 0) {
            try {
                await supabase
                    .from('mapper_statistics')
                    .upsert(mappersToUpsert.map(m => ({
                        ...m,
                        updated_at: new Date().toISOString()
                    })), { onConflict: 'osu_id' });
            } catch (e) {
                console.error("Error en upsert parcial global:", e);
            }
        }
    }
    
    if (mappersToUpsert.length > 0) {
        try {
            await supabase
                .from('mapper_statistics')
                .upsert(mappersToUpsert.map(m => ({
                    ...m,
                    updated_at: new Date().toISOString()
                })), { onConflict: 'osu_id' });
        } catch (e) {
            console.error("Error al guardar mappers Kudosu en BD:", e);
        }
    }
    
    return mappersToUpsert
        .map(m => ({
            ...m,
            kudosu: { total: m.kudosu_total, available: m.kudosu_available }
        }))
        .filter(m => {
            const total = (m.ranked_count || 0) + (m.loved_count || 0) + (m.pending_count || 0) + (m.graveyard_count || 0) + (m.guest_count || 0);
            return total > 0 || (m.kudosu_total || 0) > 0;
        });
}

async function upsertMapperFromProfile(profile, client) {
    const supabase = getSupabaseClient();
    if (!supabase) return;
    
    let last_updated = null;
    const totalMaps = (profile.ranked_and_approved_beatmapset_count || 0) +
                      (profile.loved_beatmapset_count || 0) +
                      (profile.pending_beatmapset_count || 0) +
                      (profile.graveyard_beatmapset_count || 0) +
                      (profile.guest_beatmapset_count || 0);
    
    if (totalMaps > 0) {
        const typesToCheck = [];
        if (profile.pending_beatmapset_count > 0) typesToCheck.push('pending');
        if (profile.graveyard_beatmapset_count > 0) typesToCheck.push('graveyard');
        if (profile.ranked_and_approved_beatmapset_count > 0) typesToCheck.push('ranked');
        if (profile.loved_beatmapset_count > 0) typesToCheck.push('loved');
        if (profile.guest_beatmapset_count > 0) typesToCheck.push('guest');
        
        const dates = [];
        for (const t of typesToCheck) {
            try {
                const sets = await osuApiQueue.add(async () => {
                    return client.users.getUserBeatmaps(profile.id, t, { query: { limit: 1 } });
                });
                if (sets && sets.length > 0) {
                    dates.push(new Date(sets[0].last_updated || sets[0].submitted_date).getTime());
                }
            } catch (err) {
                // ignorar
            }
        }
        
        if (dates.length > 0) {
            last_updated = new Date(Math.max(...dates)).toISOString();
        }
    }
    
    const mapperData = {
        osu_id: String(profile.id),
        username: profile.username,
        country_code: profile.country_code,
        kudosu_total: profile.kudosu.total,
        kudosu_available: profile.kudosu.available,
        ranked_count: profile.ranked_and_approved_beatmapset_count,
        loved_count: profile.loved_beatmapset_count,
        pending_count: profile.pending_beatmapset_count,
        graveyard_count: profile.graveyard_beatmapset_count,
        guest_count: profile.guest_beatmapset_count,
        followers: profile.follower_count || 0,
        subscribers: profile.mapping_follower_count || 0,
        last_updated,
        playmode: profile.playmode,
        updated_at: new Date().toISOString()
    };
    
    await supabase
        .from('mapper_statistics')
        .upsert(mapperData, { onConflict: 'osu_id' });
}

async function backgroundUpdateMappers(mappersList) {
    if (!mappersList || mappersList.length === 0) return;
    
    // Ejecutar de forma totalmente asíncrona (en segundo plano)
    (async () => {
        try {
            const token = await loadToken();
            const client = new Client(token.access_token);
            for (const mapper of mappersList) {
                if (!mapper.osu_id) continue;
                try {
                    // Esperar 2 segundos entre consultas para respetar límites de la API
                    await new Promise(resolve => setTimeout(resolve, 2000));
                    
                    const profile = await osuApiQueue.add(() => client.users.getUser(mapper.osu_id, { urlParams: { mode: 'osu' } }));
                    if (profile) {
                        await upsertMapperFromProfile(profile, client);
                    }
                } catch (e) {
                    // Fallo silencioso en segundo plano
                }
            }
        } catch (err) {
            console.error("Error en backgroundUpdateMappers:", err);
        }
    })();
}

const scrapedCountriesCache = new Map();
const SCRAPED_CACHE_TTL = 10 * 60 * 1000; // 10 minutos en RAM (0 peso en DB)

async function isCountryScraped(countryCode) {
    const code = (countryCode || '').toUpperCase();
    if (!code) return false;

    const cached = scrapedCountriesCache.get(code);
    // Si el país ya fue confirmado como completado (isScraped === true), usamos caché de 10 min.
    // Si es false (aún poblándose), usamos caché corta de 10 segundos para actualizar inmediatamente al llegar al 100%.
    const ttl = (cached && cached.isScraped) ? SCRAPED_CACHE_TTL : 10 * 1000;
    if (cached && (Date.now() - cached.timestamp) < ttl) {
        return cached.isScraped;
    }

    const supabase = getSupabaseClient();
    if (!supabase) return false;
    try {
        const { data } = await supabase
            .from('scraped_countries')
            .select('is_scraped')
            .eq('country_code', code)
            .maybeSingle();

        const isScraped = data ? Boolean(data.is_scraped) : false;
        scrapedCountriesCache.set(code, { isScraped, timestamp: Date.now() });
        return isScraped;
    } catch (err) {
        console.error(`Error al verificar estado de scrapeo para ${code}:`, err);
        return false;
    }
}

async function setCountryScraped(countryCode, isScraped = true) {
    const code = (countryCode || '').toUpperCase();
    if (!code) return;

    // Actualizar la caché en RAM de inmediato para reflejar el estado sin demoras
    scrapedCountriesCache.set(code, { isScraped, timestamp: Date.now() });

    const supabase = getSupabaseClient();
    if (!supabase) return;
    try {
        await supabase
            .from('scraped_countries')
            .upsert({
                country_code: code,
                is_scraped: isScraped,
                last_scraped_at: new Date().toISOString()
            }, { onConflict: 'country_code' });
    } catch (err) {
        console.error(`Error al establecer estado de scrapeo para ${code}:`, err);
    }
}

const VALID_OSU_SERVERS = new Set(['bancho', 'droid', 'gatari', 'mameosu']);

function resolveDefaultServer(userFound) {
    const saved = userFound?.osu_server ? String(userFound.osu_server).toLowerCase() : null;
    if (saved && saved !== 'bancho' && VALID_OSU_SERVERS.has(saved)) {
        return saved;
    }
    if (userFound && !userFound.osu_id && userFound.droid_uid) {
        return 'droid';
    }
    return 'bancho';
}

async function setPreferredServer(discordId, server) {
    const normalized = String(server || '').toLowerCase().trim();
    if (!VALID_OSU_SERVERS.has(normalized)) {
        return { success: false, error: 'INVALID_SERVER' };
    }
    const supabase = getSupabaseClient();
    if (!supabase || !discordId) return { success: false, error: 'Database unavailable' };
    try {
        const { data, error } = await supabase
            .from('users')
            .upsert({
                discord_id: discordId,
                osu_server: normalized
            }, { onConflict: 'discord_id' })
            .select('discord_id, osu_server')
            .single();
        if (error) throw error;
        return { success: true, server: normalized, data };
    } catch (err) {
        console.error(`Error al guardar servidor preferido para ${discordId}:`, err);
        return { success: false, error: err.message || err };
    }
}

async function setPreferredScoreMode(discordId, scoreMode) {
    const supabase = getSupabaseClient();
    if (!supabase) return;
    try {
        await supabase
            .from('users')
            .upsert({
                discord_id: discordId,
                preferred_score_mode: scoreMode
            }, { onConflict: 'discord_id' });
    } catch (err) {
        console.error(`Error al guardar modo de score preferido para ${discordId}:`, err);
    }
}

async function getSkins(discordId) {
    const supabase = getSupabaseClient();
    if (!supabase) return {};
    try {
        const { data } = await supabase
            .from('users')
            .select('skins')
            .eq('discord_id', discordId)
            .maybeSingle();
        return data && data.skins ? data.skins : {};
    } catch (err) {
        console.error(`Error al obtener skins para ${discordId}:`, err);
        return {};
    }
}

async function setSkinByMode(discordId, mode, url, name) {
    const supabase = getSupabaseClient();
    if (!supabase) return;
    try {
        const skins = await getSkins(discordId) || {};
        
        if (url === null) {
            delete skins[mode];
        } else {
            if (!skins[mode]) skins[mode] = {};
            if (url !== undefined) skins[mode].url = url;
            if (name !== undefined) skins[mode].name = name;
        }

        await supabase
            .from('users')
            .upsert({
                discord_id: discordId,
                skins: skins
            }, { onConflict: 'discord_id' });
    } catch (err) {
        console.error(`Error al guardar skin para ${discordId} en modo ${mode}:`, err);
        throw err;
    }
}

async function clearAllSkins(discordId) {
    const supabase = getSupabaseClient();
    if (!supabase) return;
    try {
        await supabase
            .from('users')
            .update({ skins: null })
            .eq('discord_id', discordId);
    } catch (err) {
        console.error(`Error al borrar todas las skins para ${discordId}:`, err);
        throw err;
    }
}

async function getQueue(discordId) {
    const supabase = getSupabaseClient();
    if (!supabase) return null;
    try {
        const { data, error } = await supabase
            .from('mapper_queues')
            .select('message, link, link_name, status, modes, updated_at')
            .eq('discord_id', discordId)
            .maybeSingle();

        if (error || !data) return null;

        return {
            message: data.message,
            link: data.link,
            linkName: data.link_name,
            status: data.status,
            modes: data.modes || ['osu'],
            updatedAt: data.updated_at ? new Date(data.updated_at).getTime() : Date.now()
        };
    } catch (err) {
        console.error(`Error al obtener queue para ${discordId}:`, err);
        return null;
    }
}

async function setQueue(discordId, queueData) {
    const supabase = getSupabaseClient();
    if (!supabase) return;
    try {
        if (queueData === null) {
            await supabase
                .from('mapper_queues')
                .delete()
                .eq('discord_id', discordId);
        } else {
            await supabase
                .from('mapper_queues')
                .upsert({
                    discord_id: discordId,
                    message: queueData.message || null,
                    link: queueData.link || null,
                    link_name: queueData.linkName || null,
                    status: queueData.status || 'open',
                    modes: queueData.modes || ['osu'],
                    updated_at: new Date(queueData.updatedAt || Date.now()).toISOString()
                }, { onConflict: 'discord_id' });
        }
    } catch (err) {
        console.error(`Error al guardar queue para ${discordId}:`, err);
        throw err;
    }
}

async function getAllQueues() {
    const supabase = getSupabaseClient();
    if (!supabase) return [];
    try {
        const { data, error } = await supabase
            .from('mapper_queues')
            .select('discord_id, message, link, link_name, status, modes, updated_at');

        if (error || !data) return [];

        return data.map(row => ({
            discordId: row.discord_id,
            queue: {
                message: row.message,
                link: row.link,
                linkName: row.link_name,
                status: row.status,
                modes: row.modes || ['osu'],
                updatedAt: row.updated_at ? new Date(row.updated_at).getTime() : Date.now()
            }
        }));
    } catch (err) {
        console.error('Error al obtener todas las queues:', err);
        return [];
    }
}

async function setSkin(discordId, skinUrl, skinName) {
    return setSkinByMode(discordId, 'osu', skinUrl, skinName);
}

async function getSkin(discordId) {
    const skins = await getSkins(discordId);
    const osuSkin = skins && skins.osu ? skins.osu : null;
    return osuSkin ? { skinUrl: osuSkin.url, skinName: osuSkin.name } : null;
}

async function setSkinUrl(discordId, skinUrl) {
    return setSkin(discordId, skinUrl, undefined);
}

async function getSkinUrl(discordId) {
    const data = await getSkin(discordId);
    return data ? data.skinUrl : null;
}

/**
 * Descarga el archivo de replay desde la API de osu! v2.
 * Intenta primero con la ruta de ruleset específica y cae a la ruta directa de score si falla.
 * @param {string|number} scoreId
 * @param {string} mode
 * @returns {Promise<Buffer>}
 */
async function downloadReplay(scoreId, mode = 'osu') {
    await NewloadToken();
    
    let token = null;
    try {
        const tokenData = JSON.parse(await fs.readFile('./osu_api_extended_token.json', 'utf8'));
        token = tokenData.access_token;
    } catch (err) {
        console.error("Error al leer token en downloadReplay:", err);
    }
    
    if (!token) {
        throw new Error("No token available");
    }
    
    // Probar primero ruta directa de solo_score (Lazer / v2 moderno)
    let downloadRes = await osuApiQueue.add(() => fetch(`https://osu.ppy.sh/api/v2/scores/${scoreId}/download`, {
        headers: {
            'Authorization': `Bearer ${token}`
        }
    }), 10);
    
    // Si falla, probar con ruta de ruleset clásico (legacy)
    if (!downloadRes.ok) {
        downloadRes = await osuApiQueue.add(() => fetch(`https://osu.ppy.sh/api/v2/scores/${mode}/${scoreId}/download`, {
            headers: {
                'Authorization': `Bearer ${token}`
            }
        }), 10);
    }
    
    if (!downloadRes.ok) {
        const err = new Error(`osu! API returned ${downloadRes.status}`);
        err.status = downloadRes.status;
        err.is404 = downloadRes.status === 404;
        throw err;
    }
    
    return Buffer.from(await downloadRes.arrayBuffer());
}

/**
 * Comprueba de forma ligera (HEAD) si el archivo de repetición ya está disponible en los servidores de osu!
 * @param {string|number} scoreId ID de la puntuación
 * @param {string} mode Modo de juego
 * @returns {Promise<boolean>}
 */
async function checkReplayAvailable(scoreId, mode = 'osu') {
    try {
        await NewloadToken();
        const tokenData = JSON.parse(await fs.readFile('./osu_api_extended_token.json', 'utf8'));
        const token = tokenData?.access_token;
        if (!token) return false;

        let res = await osuApiQueue.add(() => fetch(`https://osu.ppy.sh/api/v2/scores/${scoreId}/download`, {
            method: 'HEAD',
            headers: { 'Authorization': `Bearer ${token}` }
        }), 10);

        if (res.ok) return true;

        res = await osuApiQueue.add(() => fetch(`https://osu.ppy.sh/api/v2/scores/${mode}/${scoreId}/download`, {
            method: 'HEAD',
            headers: { 'Authorization': `Bearer ${token}` }
        }), 10);

        return res.ok;
    } catch {
        return false;
    }
}

const OsuUserModel = {
    loadToken,
    NewloadToken,
    getOsuUser,
    getLinkedUser,
    VALID_OSU_SERVERS,
    resolveDefaultServer,
    setPreferredServer,
    setPreferredScoreMode,
    setSkin,
    getSkin,
    setSkinUrl,
    getSkinUrl,
    getSkins,
    setSkinByMode,
    clearAllSkins,
    getQueue,
    setQueue,
    getAllQueues,
    downloadReplay,
    checkReplayAvailable,
    linkUser,
    unlinkUser,
    getLinkedUsers,
    getLinkedUsersMap,
    findDiscordIdByOsuId,
    getOAuthTokenRecord,
    getOAuthTokenRecordByUsernameOrId,
    getOAuthUsernamesMap,
    getFriendsList,
    fetchMeDetails,
    getValidTokenForUser,
    getValidClientToken,
    getSupporterTokenForCountry,
    saveOAuthToken,
    getAllOAuthUsers,
    updateSupporterStatusInBackground,
    syncAllSupporterStatuses,
    fetchRankingPage,
    fetchGlobalRankingPage,
    fetchGlobalTopPlaysPage,
    fetchGlobalTopPlaysBulk,
    fetchDiscordServerRanking,
    fetchRankingAcc,
    fetchRankingScore,
    fetchRankingTotalScore,
    fetchRegionalRankingPage,
    getOsuWorldUser,
    getMapperTop,
    getNationalMapperTop,
    getGlobalKudosuMapperTop,
    upsertMapperFromProfile,
    backgroundUpdateMappers,
    isCountryScraped,
    setCountryScraped,
    estimateGlobalRankByPP,
    estimateCountryRankByPP
};

module.exports = OsuUserModel;

