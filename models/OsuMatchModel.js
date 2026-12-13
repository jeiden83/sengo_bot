const axios = require('axios');
const OsuUserModel = require('./OsuUserModel.js');
const osuDroidModel = require('./osuDroidModel.js');
const { osuApiQueue } = require('../utils/OsuApiQueue.js');

const OSU_API_V2_BASE = 'https://osu.ppy.sh/api/v2';
const OSU_LAZER_WEB_ROOMS_BASE = 'https://osu.ppy.sh/multiplayer/rooms';
const DROID_MATCH_API_BASE = 'https://osudroid.kansenindex.dev/api/tournament/getrooms_history';
const DROID_MATCH_WEB_BASE = 'https://osudroid.kansenindex.dev/spectator/match_history';
const DROID_PROFILE_WEB_BASE = 'https://osudroid.moe/profile.php?uid=';

// Caché ligera en memoria (username lowercase -> { uid, avatarUrl, profileUrl } | null)
// ponytail: Map acotado a 300 entradas para evitar consultas repetidas a osudroid.moe
const droidProfileCache = new Map();
const DROID_CACHE_LIMIT = 300;

// Constantes exactas de la fórmula de matchcost de Bathbot (MaxOhn/Bathbot)
const FLAT_BONUS = 0.5;
const BASE_PARTICIPATION_BONUS = 1.5;
const EXP_PARTICIPATION_BONUS = 0.6;
const MOD_BONUS = 0.02;
const TIEBREAKER_FACTOR = 0.25;
const MAX_TIEBREAKER_BONUS = 0.5;
const MAX_PREVIOUS_PAGES = 5;

/**
 * Extrae el ID numérico y origen ('bancho' | 'lazer' | 'droid') de una sala multijugador
 * a partir de una URL de Bancho, una URL de osu! Lazer, una URL de osu!droid o un ID directo.
 * @param {string} input
 * @param {'bancho'|'lazer'|'droid'|null} [forceServer=null]
 * @returns {{ id: number, source: 'bancho'|'lazer'|'droid' }|null}
 */
function parseMatchTarget(input, forceServer = null) {
    if (input === null || input === undefined) return null;
    const raw = String(input).trim();
    if (!raw) return null;

    // 1. URL de osu!droid (spectator/match_history?id=280 o api/tournament/getrooms_history?id=280)
    const droidMatch = raw.match(/(?:https?:\/\/)?osudroid\.kansenindex\.dev\/(?:spectator\/match_history|api\/tournament\/getrooms_history)\?[^\s]*\bid=(\d+)/i);
    if (droidMatch) {
        const id = Number(droidMatch[1]);
        return Number.isSafeInteger(id) && id > 0 ? { id, source: 'droid' } : null;
    }

    // 2. URL de sala multijugador de osu! Lazer (multiplayer/rooms/{id} o multiplayer/rooms/{id}/events)
    const lazerMatch = raw.match(/(?:https?:\/\/)?(?:osu|lazer)\.ppy\.sh\/multiplayer\/rooms\/(\d+)/i);
    if (lazerMatch) {
        const id = Number(lazerMatch[1]);
        return Number.isSafeInteger(id) && id > 0 ? { id, source: 'lazer' } : null;
    }

    // 3. URL de osu! Bancho
    const banchoMatch = raw.match(/(?:https?:\/\/)?(?:osu|old)\.ppy\.sh\/(?:community\/matches|mp)\/(\d+)/i);
    if (banchoMatch) {
        const id = Number(banchoMatch[1]);
        return Number.isSafeInteger(id) && id > 0 ? { id, source: 'bancho' } : null;
    }

    // 4. ID numérico directo
    if (/^\d+$/.test(raw)) {
        const id = Number(raw);
        if (Number.isSafeInteger(id) && id > 0) {
            const source = forceServer === 'droid'
                ? 'droid'
                : forceServer === 'lazer'
                    ? 'lazer'
                    : 'bancho';
            return { id, source };
        }
    }

    return null;
}

/**
 * Extrae únicamente el ID numérico de una sala multijugador (compatible con Bancho y osu!droid).
 * @param {string} input
 * @returns {number|null}
 */
function parseMatchId(input) {
    return parseMatchTarget(input)?.id ?? null;
}

/**
 * Normaliza los mods de un score a una clave canónica ignorando NoFail (NF),
 * replicando `UsersMods` de Bathbot.
 * @param {Array<string|{acronym: string}>} mods
 * @returns {string}
 */
function normalizeModsKey(mods) {
    if (!Array.isArray(mods) || mods.length === 0) return '';

    const normalized = [];
    for (const mod of mods) {
        const acronym = typeof mod === 'string'
            ? mod.toUpperCase()
            : String(mod?.acronym || '').toUpperCase();
        if (acronym && acronym !== 'NF') {
            normalized.push(acronym);
        }
    }

    normalized.sort();
    return normalized.join(',');
}

/**
 * Comprueba si el arreglo de mods incluye Easy (EZ).
 * @param {Array<string|{acronym: string}>} mods
 * @returns {boolean}
 */
function hasEasyMod(mods) {
    if (!Array.isArray(mods)) return false;
    return mods.some(mod => {
        const acronym = typeof mod === 'string' ? mod : mod?.acronym;
        return String(acronym || '').toUpperCase() === 'EZ';
    });
}

/**
 * Realiza una petición GET a `/api/v2/matches/{matchId}` con soporte de paginación `before`.
 */
async function fetchMatchPage(matchId, token, beforeEventId = null) {
    const params = beforeEventId ? { before: beforeEventId } : undefined;
    const response = await osuApiQueue.add(async () => {
        return axios.get(`${OSU_API_V2_BASE}/matches/${matchId}`, {
            params,
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: 'application/json'
            },
            timeout: 15000
        });
    }, 10, `match:${matchId}${beforeEventId ? `:before:${beforeEventId}` : ''}`);

    return response.data;
}

/**
 * Obtiene una sala multijugador completa de osu! incluyendo hasta 5 páginas previas
 * de eventos (~500 eventos adicionales), igual que `retrieve_previous` en Bathbot.
 * @param {number} matchId
 */
async function fetchMatch(matchId) {
    let token = await OsuUserModel.getValidClientToken();
    if (!token) {
        const err = new Error('No se pudo obtener un token válido de la API de osu!');
        err.code = 'OSU_API_ERROR';
        throw err;
    }

    let data;
    try {
        data = await fetchMatchPage(matchId, token);
    } catch (error) {
        const status = error?.response?.status;
        if (status === 404) {
            const err = new Error(`No se encontró ninguna sala con ID ${matchId}.`);
            err.code = 'MATCH_NOT_FOUND';
            throw err;
        }
        if (status === 401) {
            // Verificar si el 401 es por token vencido o por sala privada
            const authHeader = error?.response?.data?.authentication;
            if (authHeader === 'basic') {
                token = await OsuUserModel.getValidClientToken(true);
                if (token) {
                    try {
                        data = await fetchMatchPage(matchId, token);
                    } catch (retryErr) {
                        if (retryErr?.response?.status === 401) {
                            const privErr = new Error('La sala es privada.');
                            privErr.code = 'MATCH_PRIVATE';
                            throw privErr;
                        }
                        throw retryErr;
                    }
                }
            } else {
                const privErr = new Error('La sala es privada.');
                privErr.code = 'MATCH_PRIVATE';
                throw privErr;
            }
        }
        if (!data) {
            error.code = error.code || 'OSU_API_ERROR';
            throw error;
        }
    }

    const usersMap = new Map();
    for (const user of data.users || []) {
        usersMap.set(user.id, user);
    }

    let events = Array.isArray(data.events) ? [...data.events] : [];
    const firstEventId = data.first_event_id;

    // Recuperar eventos anteriores (máximo 5 páginas, ~500 eventos, igual que Bathbot)
    for (let i = 0; i < MAX_PREVIOUS_PAGES; i++) {
        if (events.length === 0 || !firstEventId || events[0].id <= firstEventId) {
            break;
        }

        const prevData = await fetchMatchPage(matchId, token, events[0].id);
        const prevEvents = Array.isArray(prevData?.events) ? prevData.events : [];
        if (prevEvents.length === 0) break;

        for (const user of prevData.users || []) {
            if (!usersMap.has(user.id)) {
                usersMap.set(user.id, user);
            }
        }

        events = prevEvents.concat(events);
    }

    return {
        match: data.match,
        events,
        users: usersMap,
        source: 'bancho',
        matchUrl: `https://osu.ppy.sh/community/matches/${data.match?.id ?? matchId}`
    };
}

/**
 * Realiza una petición GET a `/api/v2/rooms/{roomId}/events` o al endpoint web público
 * `https://osu.ppy.sh/multiplayer/rooms/{roomId}/events` como respaldo (fallback).
 */
async function fetchLazerRoomPage(roomId, token, beforeEventId = null, useWebFallback = false) {
    const params = beforeEventId ? { before: beforeEventId } : undefined;
    const url = useWebFallback
        ? `${OSU_LAZER_WEB_ROOMS_BASE}/${roomId}/events`
        : `${OSU_API_V2_BASE}/rooms/${roomId}/events`;
    const headers = useWebFallback
        ? { Accept: 'application/json' }
        : { Authorization: `Bearer ${token}`, Accept: 'application/json' };

    const response = await osuApiQueue.add(async () => {
        return axios.get(url, { params, headers, timeout: 15000 });
    }, 10, `lazer_room:${roomId}${beforeEventId ? `:before:${beforeEventId}` : ''}`);

    return response.data;
}

/**
 * Normaliza el equipo de un jugador en una sala multijugador de osu! Lazer.
 */
function normalizeLazerTeam(value) {
    const str = String(value ?? '').toLowerCase();
    if (str === 'red' || str === '0') return 'red';
    if (str === 'blue' || str === '1') return 'blue';
    return 'none';
}

/**
 * Obtiene el historial completo de una sala multijugador de osu! Lazer
 * (`/api/v2/rooms/{roomId}/events` con respaldo al endpoint web público)
 * y lo normaliza al formato estándar de `calculateMatchCosts`.
 * @param {number} roomId
 */
async function fetchLazerRoom(roomId) {
    let token = null;
    try {
        token = await OsuUserModel.getValidClientToken();
    } catch {
        token = null;
    }

    let useWebFallback = !token;
    let data;

    try {
        data = await fetchLazerRoomPage(roomId, token, null, useWebFallback);
    } catch (error) {
        const status = error?.response?.status;
        if (status === 404) {
            const err = new Error(`No se encontró ninguna sala de Lazer con ID ${roomId}.`);
            err.code = 'MATCH_NOT_FOUND';
            throw err;
        }

        // Si falló con API v2 (token vencido o 401/403), intentar respaldo web público
        if (!useWebFallback) {
            if (status === 401 && error?.response?.data?.authentication === 'basic') {
                token = await OsuUserModel.getValidClientToken(true);
                if (token) {
                    try {
                        data = await fetchLazerRoomPage(roomId, token, null, false);
                    } catch {
                        // Continuar hacia el respaldo web público
                    }
                }
            }

            if (!data) {
                try {
                    useWebFallback = true;
                    data = await fetchLazerRoomPage(roomId, null, null, true);
                } catch (fallbackErr) {
                    const fbStatus = fallbackErr?.response?.status;
                    if (fbStatus === 404) {
                        const err = new Error(`No se encontró ninguna sala de Lazer con ID ${roomId}.`);
                        err.code = 'MATCH_NOT_FOUND';
                        throw err;
                    }
                    if (fbStatus === 401 || fbStatus === 403) {
                        const privErr = new Error('La sala es privada.');
                        privErr.code = 'MATCH_PRIVATE';
                        throw privErr;
                    }
                    fallbackErr.code = fallbackErr.code || 'OSU_API_ERROR';
                    throw fallbackErr;
                }
            }
        } else if (status === 401 || status === 403) {
            const privErr = new Error('La sala es privada.');
            privErr.code = 'MATCH_PRIVATE';
            throw privErr;
        } else {
            error.code = error.code || 'OSU_API_ERROR';
            throw error;
        }
    }

    if (!data || !data.room) {
        const err = new Error(`No se encontró ninguna sala de Lazer con ID ${roomId}.`);
        err.code = 'MATCH_NOT_FOUND';
        throw err;
    }

    const usersMap = new Map();
    const itemsMap = new Map();
    const absorbPage = (pageData) => {
        for (const user of pageData.users || []) {
            if (!usersMap.has(user.id)) usersMap.set(user.id, user);
        }
        for (const item of pageData.playlist_items || []) {
            if (!itemsMap.has(item.id)) itemsMap.set(item.id, item);
        }
    };

    absorbPage(data);
    let rawEvents = Array.isArray(data.events) ? [...data.events] : [];
    const firstEventId = data.first_event_id;

    // Recuperar páginas anteriores de eventos (máximo 5 páginas, igual que Bancho)
    for (let i = 0; i < MAX_PREVIOUS_PAGES; i++) {
        if (rawEvents.length === 0 || !firstEventId || rawEvents[0].id <= firstEventId) {
            break;
        }

        const prevData = await fetchLazerRoomPage(roomId, token, rawEvents[0].id, useWebFallback);
        const prevEvents = Array.isArray(prevData?.events) ? prevData.events : [];
        if (prevEvents.length === 0) break;

        absorbPage(prevData);
        rawEvents = prevEvents.concat(rawEvents);
    }

    // Ordenar las partidas completadas cronológicamente (más antiguas primero) para que warmups/skipLast/tiebreaker coincidan
    const orderedItems = [];
    const seenItemIds = new Set();

    for (const ev of rawEvents) {
        if (ev?.event_type === 'game_completed' && ev.playlist_item_id && !seenItemIds.has(ev.playlist_item_id)) {
            const item = itemsMap.get(ev.playlist_item_id);
            if (item) {
                seenItemIds.add(item.id);
                orderedItems.push({ item, completedAt: item.played_at || ev.created_at });
            }
        }
    }

    // Incluir también cualquier playlist_item jugado que no haya tenido evento game_completed en la ventana
    const extraItems = Array.from(itemsMap.values())
        .filter(item => !seenItemIds.has(item.id) && item.played_at && Array.isArray(item.scores) && item.scores.length > 0)
        .sort((a, b) => new Date(a.played_at).getTime() - new Date(b.played_at).getTime());

    for (const item of extraItems) {
        orderedItems.push({ item, completedAt: item.played_at });
    }

    const normalizedEvents = orderedItems.map(({ item, completedAt }) => {
        const teamsByUser = item.details?.teams && typeof item.details.teams === 'object'
            ? item.details.teams
            : null;
        const roomType = item.details?.room_type || data.room.type;
        const isTeamVs = roomType === 'team_versus' || Boolean(teamsByUser);

        const scores = (item.scores || []).map(s => {
            const uid = s.user_id;
            if (!usersMap.has(uid) && s.user) {
                usersMap.set(uid, s.user);
            }
            const rawTeam = teamsByUser ? teamsByUser[String(uid)] : null;
            return {
                user_id: uid,
                score: Number(s.total_score ?? s.score ?? 0) || 0,
                mods: Array.isArray(s.mods) ? s.mods : [],
                match: {
                    team: normalizeLazerTeam(rawTeam)
                }
            };
        });

        return {
            game: {
                id: item.id,
                end_time: completedAt || null,
                team_type: isTeamVs ? 'team-vs' : 'head-to-head',
                scores
            }
        };
    });

    const resolvedRoomId = data.room.id ?? roomId;
    const lastCompletedAt = orderedItems.length > 0
        ? orderedItems[orderedItems.length - 1].completedAt
        : null;
    const isEnded = data.room.active === false;

    return {
        match: {
            id: resolvedRoomId,
            name: data.room.name || `Room #${resolvedRoomId}`,
            end_time: isEnded ? (data.room.ends_at || lastCompletedAt || '1970-01-01T00:00:00Z') : null
        },
        events: normalizedEvents,
        users: usersMap,
        source: 'lazer',
        matchUrl: `${OSU_LAZER_WEB_ROOMS_BASE}/${resolvedRoomId}`
    };
}

/**
 * Normaliza los enums de osu!droid (`TeamMode` y `Team`), soportando tanto strings
 * como valores numéricos heredados de migraciones antiguas.
 */
function normalizeDroidTeamMode(value) {
    const str = String(value ?? '').toLowerCase();
    return (str === 'teamvs' || str === '1') ? 'team-vs' : 'head-to-head';
}

function normalizeDroidTeam(value) {
    if (value === null || value === undefined) return 'none';
    const str = String(value).toLowerCase();
    if (str === 'red' || str === '0') return 'red';
    if (str === 'blue' || str === '1') return 'blue';
    return 'none';
}

/**
 * Obtiene el historial de una sala multijugador de osu!droid (osudroid.kansenindex.dev)
 * y lo normaliza al formato estándar de `calculateMatchCosts`.
 * @param {number} matchId
 */
async function fetchDroidMatch(matchId) {
    let data;
    try {
        const response = await axios.get(DROID_MATCH_API_BASE, {
            params: { id: matchId },
            headers: {
                'User-Agent': 'SengoBot/2.9 (+https://github.com/jeiden83/sengo_bot)',
                Accept: 'application/json'
            },
            timeout: 15000
        });
        data = response.data;
    } catch (error) {
        if (error?.response?.status === 404) {
            const err = new Error(`No se encontró ninguna sala de osu!droid con ID ${matchId}.`);
            err.code = 'MATCH_NOT_FOUND';
            throw err;
        }
        error.code = error.code || 'OSU_API_ERROR';
        throw error;
    }

    if (!data || Array.isArray(data) || !Array.isArray(data.sessions)) {
        const err = new Error(`No se encontró ninguna sala de osu!droid con ID ${matchId}.`);
        err.code = 'MATCH_NOT_FOUND';
        throw err;
    }

    const usersMap = new Map();
    const events = data.sessions.map(session => {
        const scores = (session.scores || []).map(s => {
            const uid = s.userId;
            if (!usersMap.has(uid)) {
                usersMap.set(uid, {
                    id: uid,
                    username: s.userName || `<user ${uid}>`,
                    avatar_url: ''
                });
            }

            return {
                user_id: uid,
                score: Number(s.score) || 0,
                mods: Array.isArray(s.playMod) ? s.playMod : [],
                match: {
                    team: normalizeDroidTeam(s.team)
                }
            };
        });

        return {
            game: {
                id: session.id,
                end_time: session.startTime || '1970-01-01T00:00:00Z',
                team_type: normalizeDroidTeamMode(session.teamMode),
                scores
            }
        };
    });

    const lastSession = data.sessions[data.sessions.length - 1];
    const roomId = data.id ?? matchId;

    return {
        match: {
            id: roomId,
            name: data.name || `Room #${roomId}`,
            end_time: lastSession?.startTime || null
        },
        events,
        users: usersMap,
        source: 'droid',
        matchUrl: `${DROID_MATCH_WEB_BASE}?id=${roomId}`
    };
}

/**
 * Resuelve en paralelo los perfiles reales de osudroid.moe (UID, enlace de perfil y avatar)
 * para los jugadores de una sala de osu!droid y asigna el avatar del MVP.
 */
async function resolveDroidProfiles(result) {
    if (!result || result.source !== 'droid' || result.type === 'NoGames') return result;

    const entries = result.type === 'TeamVS'
        ? [...result.blue.players, ...result.red.players]
        : result.players;

    const uniqueUserIds = [...new Set(entries.map(e => e.userId))];

    const lookupOne = async (userId) => {
        const userObj = result.users?.get(userId);
        const username = userObj?.username;
        if (!username) return;

        const cacheKey = username.toLowerCase();
        if (droidProfileCache.has(cacheKey)) {
            const cached = droidProfileCache.get(cacheKey);
            if (cached) {
                userObj.droid_uid = cached.uid;
                userObj.profile_url = cached.profileUrl;
                userObj.avatar_url = cached.avatarUrl;
            }
            return;
        }

        try {
            const profile = await osuDroidModel.fetchProfileByUsername(username);
            if (profile?.UserId) {
                const resolved = {
                    uid: profile.UserId,
                    profileUrl: `${DROID_PROFILE_WEB_BASE}${profile.UserId}`,
                    avatarUrl: osuDroidModel.getAvatarUrl(profile.UserId)
                };
                if (droidProfileCache.size >= DROID_CACHE_LIMIT) {
                    droidProfileCache.delete(droidProfileCache.keys().next().value);
                }
                droidProfileCache.set(cacheKey, resolved);
                userObj.droid_uid = resolved.uid;
                userObj.profile_url = resolved.profileUrl;
                userObj.avatar_url = resolved.avatarUrl;
            } else {
                droidProfileCache.set(cacheKey, null);
            }
        } catch {
            // Fallback silencioso si falla la consulta individual
        }
    };

    // Resolver en lotes de 6 para no saturar la API de osudroid.moe
    const BATCH_SIZE = 6;
    for (let i = 0; i < uniqueUserIds.length; i += BATCH_SIZE) {
        await Promise.all(uniqueUserIds.slice(i, i + BATCH_SIZE).map(lookupOne));
    }

    // Asignar avatar del MVP ya resuelto
    let topPlayer = null;
    if (result.type === 'TeamVS') {
        const candidates = [result.red.players[0], result.blue.players[0]].filter(Boolean);
        candidates.sort((a, b) => b.matchCost - a.matchCost);
        topPlayer = candidates[0] || null;
    } else if (result.type === 'HeadToHead') {
        topPlayer = result.players[0] || null;
    }

    if (topPlayer) {
        const mvpUser = result.users?.get(topPlayer.userId);
        if (mvpUser?.avatar_url) {
            result.mvpAvatarUrl = mvpUser.avatar_url;
        }
    }

    return result;
}

/**
 * Calcula los matchcosts exactos de una sala multijugador usando la fórmula de Bathbot.
 * @param {object} matchData Resultado de `fetchMatch`
 * @param {object} options
 * @param {number} [options.warmups=0] Cantidad de mapas iniciales a ignorar
 * @param {number} [options.skipLast=0] Cantidad de mapas finales a ignorar
 * @param {number} [options.ezMult=1.0] Multiplicador para puntuaciones con mod EZ
 */
function calculateMatchCosts(matchData, { warmups = 0, skipLast = 0, ezMult = 1.0 } = {}) {
    const safeWarmups = Math.max(0, Math.floor(Number(warmups) || 0));
    const safeSkipLast = Math.max(0, Math.floor(Number(skipLast) || 0));
    const safeEzMult = Number.isFinite(Number(ezMult)) && Number(ezMult) > 0 ? Number(ezMult) : 1.0;

    // 1. Extraer juegos finalizados, aplicar warmups, filtrar scores > 0 y aplicar ezMult
    let games = [];
    for (const ev of matchData.events || []) {
        if (ev?.game && ev.game.end_time) {
            games.push(ev.game);
        }
    }

    games = games.slice(safeWarmups).map(game => {
        const filteredScores = (game.scores || [])
            .filter(s => (s.score || 0) > 0)
            .map(s => {
                const rawScore = Number(s.score) || 0;
                const adjustedScore = (safeEzMult !== 1.0 && hasEasyMod(s.mods))
                    ? Math.trunc(rawScore * safeEzMult)
                    : rawScore;
                return {
                    ...s,
                    score: adjustedScore
                };
            });

        return {
            ...game,
            scores: filteredScores
        };
    });

    if (safeSkipLast > 0) {
        games = games.slice(0, Math.max(0, games.length - safeSkipLast));
    }

    // Descartar mapas que quedaron sin puntuaciones válidas para evitar divisiones por cero
    const validGames = games.filter(g => g.scores.length > 0);
    const finished = Boolean(matchData.match?.end_time);

    const source = matchData.source || 'bancho';
    const matchUrl = matchData.matchUrl || `https://osu.ppy.sh/community/matches/${matchData.match?.id}`;

    if (validGames.length === 0) {
        return {
            type: 'NoGames',
            source,
            matchUrl,
            warmups: safeWarmups,
            skipLast: safeSkipLast,
            ezMult: safeEzMult,
            finished,
            gamesCount: 0,
            match: matchData.match,
            users: matchData.users
        };
    }

    // 2. Acumular performance costs, mods únicos, equipo y victorias por mapa
    const usersMods = new Map();       // userId -> Set<string>
    const usersPerf = new Map();       // userId -> Array<{ score, performanceCost }>
    const usersTeam = new Map();       // userId -> 'red' | 'blue' | 'none'
    const teamsWinCount = { red: 0, blue: 0, none: 0 };

    for (const game of validGames) {
        let scoreSum = 0;
        for (const s of game.scores) {
            scoreSum += s.score;
        }
        const scoreAvg = scoreSum / game.scores.length;

        const teamsScore = { red: 0, blue: 0, none: 0 };

        for (const s of game.scores) {
            const userId = s.user_id;
            const team = s.match?.team || 'none';

            if (!usersMods.has(userId)) usersMods.set(userId, new Set());
            usersMods.get(userId).add(normalizeModsKey(s.mods));

            if (!usersPerf.has(userId)) usersPerf.set(userId, []);
            usersPerf.get(userId).push({
                score: s.score,
                performanceCost: s.score / scoreAvg
            });

            // Si un jugador jugó en más de un equipo, se conserva el primero (igual que Bathbot)
            if (!usersTeam.has(userId)) {
                usersTeam.set(userId, team);
            }

            if (teamsScore[team] !== undefined) {
                teamsScore[team] += s.score;
            }
        }

        // Determinar equipo ganador del mapa
        let winner = 'none';
        let maxTeamScore = -1;
        for (const [teamName, total] of Object.entries(teamsScore)) {
            if (total > maxTeamScore) {
                maxTeamScore = total;
                winner = teamName;
            }
        }
        if (teamsWinCount[winner] !== undefined) {
            teamsWinCount[winner] += 1;
        }
    }

    // 3. Detectar Tiebreaker (partida finalizada, >4 mapas y diferencia de 1 punto entre rojo y azul)
    const gamesCount = validGames.length;
    const winDiff = Math.abs(teamsWinCount.red - teamsWinCount.blue);
    const tiebreakerGame = (finished && gamesCount > 4 && winDiff === 1)
        ? validGames[gamesCount - 1]
        : null;

    // 4. Calcular matchcost final por jugador
    const matchCosts = new Map();
    for (const [userId, entries] of usersPerf.entries()) {
        let perfCostSum = 0;
        let scoreSum = 0;
        for (const e of entries) {
            perfCostSum += e.performanceCost;
            scoreSum += e.score;
        }

        const scoresLen = entries.length;
        const avgScore = Math.trunc(scoreSum / scoresLen);
        const performanceCost = (perfCostSum / scoresLen) + FLAT_BONUS;

        let tiebreakerBonus = 0;
        if (tiebreakerGame && tiebreakerGame.scores.some(s => s.user_id === userId)) {
            const lastEntry = entries[entries.length - 1];
            if (lastEntry) {
                tiebreakerBonus = Math.min(MAX_TIEBREAKER_BONUS, TIEBREAKER_FACTOR * lastEntry.performanceCost);
            }
        }

        const exp = gamesCount <= 1 ? 0 : (scoresLen - 1) / (gamesCount - 1);
        const participationBonusFactor = Math.pow(
            BASE_PARTICIPATION_BONUS,
            Math.pow(exp, EXP_PARTICIPATION_BONUS)
        );

        const modsUsed = usersMods.get(userId)?.size || 0;
        const modsBonusFactor = modsUsed > 2
            ? 1.0 + MOD_BONUS * (modsUsed - 2)
            : 1.0;

        const matchCost = (performanceCost * participationBonusFactor * modsBonusFactor) + tiebreakerBonus;

        matchCosts.set(userId, {
            userId,
            performanceCost,
            participationBonusFactor,
            modsBonusFactor,
            tiebreakerBonus,
            matchCost,
            avgScore,
            played: scoresLen
        });
    }

    // 5. Determinar avatar del MVP (mayor matchcost global)
    let mvpEntry = null;
    for (const entry of matchCosts.values()) {
        if (!mvpEntry || entry.matchCost > mvpEntry.matchCost) {
            mvpEntry = entry;
        }
    }
    const mvpAvatarUrl = mvpEntry
        ? (matchData.users.get(mvpEntry.userId)?.avatar_url || '')
        : '';

    const sortDesc = (a, b) => b.matchCost - a.matchCost;
    const isTeamVs = validGames[0].team_type === 'team-vs';

    if (isTeamVs) {
        const redPlayers = [];
        const bluePlayers = [];

        for (const [userId, entry] of matchCosts.entries()) {
            const team = usersTeam.get(userId);
            if (team === 'red') redPlayers.push(entry);
            else if (team === 'blue') bluePlayers.push(entry);
        }

        redPlayers.sort(sortDesc);
        bluePlayers.sort(sortDesc);

        return {
            type: 'TeamVS',
            source,
            matchUrl,
            red: { players: redPlayers, winCount: teamsWinCount.red },
            blue: { players: bluePlayers, winCount: teamsWinCount.blue },
            mvpAvatarUrl,
            warmups: safeWarmups,
            skipLast: safeSkipLast,
            ezMult: safeEzMult,
            finished,
            gamesCount,
            match: matchData.match,
            users: matchData.users
        };
    }

    const players = Array.from(matchCosts.values());

    // Si es un 1v1 en HeadToHead, asignar equipos artificialmente (igual que Bathbot)
    if (players.length === 2) {
        const [redPlayer, bluePlayer] = players;
        let redWins = 0;
        let blueWins = 0;

        for (const game of validGames) {
            let redScore = 0;
            let blueScore = 0;
            for (const s of game.scores) {
                if (s.user_id === redPlayer.userId) redScore += s.score;
                else blueScore += s.score;
            }
            if (redScore > blueScore) redWins += 1;
            else if (blueScore > redScore) blueWins += 1;
        }

        return {
            type: 'TeamVS',
            source,
            matchUrl,
            red: { players: [redPlayer], winCount: redWins },
            blue: { players: [bluePlayer], winCount: blueWins },
            mvpAvatarUrl,
            warmups: safeWarmups,
            skipLast: safeSkipLast,
            ezMult: safeEzMult,
            finished,
            gamesCount,
            match: matchData.match,
            users: matchData.users
        };
    }

    players.sort(sortDesc);

    return {
        type: 'HeadToHead',
        source,
        matchUrl,
        players,
        mvpAvatarUrl,
        warmups: safeWarmups,
        skipLast: safeSkipLast,
        ezMult: safeEzMult,
        finished,
        gamesCount,
        match: matchData.match,
        users: matchData.users
    };
}

module.exports = {
    parseMatchTarget,
    parseMatchId,
    fetchMatch,
    fetchLazerRoom,
    fetchDroidMatch,
    resolveDroidProfiles,
    calculateMatchCosts,
    CONSTANTS: {
        FLAT_BONUS,
        BASE_PARTICIPATION_BONUS,
        EXP_PARTICIPATION_BONUS,
        MOD_BONUS,
        TIEBREAKER_FACTOR,
        MAX_TIEBREAKER_BONUS
    }
};
