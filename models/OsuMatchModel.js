const axios = require('axios');
const OsuUserModel = require('./OsuUserModel.js');
const { osuApiQueue } = require('../utils/OsuApiQueue.js');

const OSU_API_V2_BASE = 'https://osu.ppy.sh/api/v2';

// Constantes exactas de la fórmula de matchcost de Bathbot (MaxOhn/Bathbot)
const FLAT_BONUS = 0.5;
const BASE_PARTICIPATION_BONUS = 1.5;
const EXP_PARTICIPATION_BONUS = 0.6;
const MOD_BONUS = 0.02;
const TIEBREAKER_FACTOR = 0.25;
const MAX_TIEBREAKER_BONUS = 0.5;
const MAX_PREVIOUS_PAGES = 5;

/**
 * Extrae el ID numérico de una sala multijugador a partir de una URL o ID directo.
 * Acepta:
 * - "122289295"
 * - "https://osu.ppy.sh/community/matches/122289295"
 * - "https://osu.ppy.sh/mp/122289295"
 * @param {string} input
 * @returns {number|null}
 */
function parseMatchId(input) {
    if (input === null || input === undefined) return null;
    const raw = String(input).trim();
    if (!raw) return null;

    if (/^\d+$/.test(raw)) {
        const id = Number(raw);
        return Number.isSafeInteger(id) && id > 0 ? id : null;
    }

    const urlMatch = raw.match(/(?:https?:\/\/)?(?:osu|old)\.ppy\.sh\/(?:community\/matches|mp)\/(\d+)/i);
    if (urlMatch) {
        const id = Number(urlMatch[1]);
        return Number.isSafeInteger(id) && id > 0 ? id : null;
    }

    return null;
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
        users: usersMap
    };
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

    if (validGames.length === 0) {
        return {
            type: 'NoGames',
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
    parseMatchId,
    fetchMatch,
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
