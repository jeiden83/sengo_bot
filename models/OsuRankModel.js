const axios = require("axios");
const OsuUserModel = require("./OsuUserModel.js");
const { fetchPlayerLeaderboard } = require("./osuDroidModel.js");

const TOP_SCORE_LIMIT = 100;
const WEIGHT_BASE = 0.95;
const MODE_MAP = { osu: 0, taiko: 1, fruits: 2, catch: 2, ctb: 2, mania: 3 };

const targetRankPPCache = new Map();
const CACHE_TTL_MS = 30 * 60 * 1000;

function setCache(key, value) {
    if (targetRankPPCache.size >= 300) {
        targetRankPPCache.delete(targetRankPPCache.keys().next().value);
    }
    targetRankPPCache.set(key, { value, timestamp: Date.now() });
}

/**
 * Calcula el impacto de insertar una o más jugadas hipotéticas en el top scores del usuario.
 * @param {number[]} existingPPs - Lista de PP de las mejores jugadas actuales.
 * @param {number} profilePP - PP total oficial reportado por el perfil.
 * @param {number|number[]} newPPInput - Valor o lista de valores de PP hipotéticos.
 * @param {number} [maxTopSize=100] - Límite de top scores (100 en Bancho, 50 en osu!droid).
 */
function calculateWhatIf(existingPPs, profilePP, newPPInput, maxTopSize = TOP_SCORE_LIMIT) {
    const newPPs = (Array.isArray(newPPInput) ? newPPInput : [newPPInput])
        .map(v => Number(v))
        .filter(v => Number.isFinite(v) && v > 0);

    const sorted = existingPPs
        .map(v => (typeof v === 'number' && Number.isFinite(v) ? v : 0))
        .sort((a, b) => b - a);

    const topSlice = sorted.slice(0, maxTopSize);
    let originalTopPP = 0;
    for (let i = 0; i < topSlice.length; i++) {
        originalTopPP += topSlice[i] * Math.pow(WEIGHT_BASE, i);
    }

    const currentPP = (typeof profilePP === 'number' && Number.isFinite(profilePP) && profilePP > 0)
        ? profilePP
        : originalTopPP;
    const bonusPP = Math.max(0, currentPP - originalTopPP);

    const combined = [...sorted, ...newPPs].sort((a, b) => b - a);
    const simSlice = combined.slice(0, maxTopSize);

    let newTopPP = 0;
    for (let i = 0; i < simSlice.length; i++) {
        newTopPP += simSlice[i] * Math.pow(WEIGHT_BASE, i);
    }

    // Posición de la mejor play nueva (1-indexed) si entra en el top
    let placement = null;
    let inTop = false;
    if (newPPs.length > 0) {
        const bestNew = Math.max(...newPPs);
        let idx = sorted.findIndex(pp => bestNew >= pp);
        if (idx === -1) idx = sorted.length;
        if (idx < maxTopSize) {
            placement = idx + 1;
            inTop = true;
        }
    }

    const newTotalPP = inTop ? (newTopPP + bonusPP) : currentPP;
    const diffPP = Math.max(0, newTotalPP - currentPP);

    return {
        originalTopPP,
        bonusPP,
        currentPP,
        newTopPP,
        newTotalPP,
        diffPP,
        placement,
        inTop,
        topLimit: maxTopSize
    };
}

/**
 * Resuelve mediante búsqueda binaria qué valor de PP (repetido `count` veces)
 * se necesita para alcanzar `targetTotalPP`.
 * @param {number[]} existingPPs
 * @param {number} profilePP
 * @param {number} targetTotalPP
 * @param {number} [count=1]
 * @param {number} [maxTopSize=100]
 * @returns {{ playPP: number, placement: number|null, resultingPP: number }|null}
 */
function calculateRequiredPlayPP(existingPPs, profilePP, targetTotalPP, count = 1, maxTopSize = TOP_SCORE_LIMIT) {
    const base = calculateWhatIf(existingPPs, profilePP, [], maxTopSize);
    const needed = targetTotalPP - base.currentPP;
    if (needed <= 0) {
        return { playPP: 0, placement: null, resultingPP: base.currentPP };
    }

    const sorted = existingPPs
        .map(v => (typeof v === 'number' && Number.isFinite(v) ? v : 0))
        .sort((a, b) => b - a);

    // Límite superior dinámico: siempre suficiente para cubrir `needed` incluso con 1 play
    const currentTop1 = sorted[0] || 0;
    let low = 1;
    let high = Math.max(currentTop1 + needed + 200, needed * 1.5, 500);

    // Asegurar que `high` realmente alcanza `targetTotalPP`
    let safety = 0;
    while (safety < 10) {
        const testPlays = Array(count).fill(high);
        if (calculateWhatIf(sorted, profilePP, testPlays, maxTopSize).newTotalPP >= targetTotalPP) break;
        high *= 2;
        safety++;
    }

    // 40 iteraciones dan precisión < 0.001pp
    for (let i = 0; i < 40; i++) {
        const mid = (low + high) / 2;
        const testPlays = Array(count).fill(mid);
        const proj = calculateWhatIf(sorted, profilePP, testPlays, maxTopSize);
        if (proj.newTotalPP >= targetTotalPP) {
            high = mid;
        } else {
            low = mid;
        }
    }

    const finalPlays = Array(count).fill(high);
    const finalProj = calculateWhatIf(sorted, profilePP, finalPlays, maxTopSize);
    return {
        playPP: high,
        placement: finalProj.placement,
        resultingPP: finalProj.newTotalPP
    };
}

/**
 * Calcula la Pirámide de Esfuerzo: 1 jugada (peak), 2 jugadas (balanceada) y 5 jugadas (consistencia).
 */
function calculateEffortMatrix(existingPPs, profilePP, targetTotalPP, maxTopSize = TOP_SCORE_LIMIT) {
    const counts = [1, 2, 5];
    return counts.map(count => {
        const res = calculateRequiredPlayPP(existingPPs, profilePP, targetTotalPP, count, maxTopSize);
        return {
            count,
            playPP: res ? res.playPP : null,
            placement: res ? res.placement : null
        };
    }).filter(entry => entry.playPP !== null && Number.isFinite(entry.playPP) && entry.playPP > 0);
}

/**
 * Obtiene o estima el PP total necesario para alcanzar un rango específico.
 * @param {object} params
 * @param {number} params.targetRank - Posición objetivo (>= 1).
 * @param {string} [params.gamemode='osu'] - Modo de juego.
 * @param {string|null} [params.countryCode=null] - Código ISO para ranking nacional.
 * @param {string} [params.server='bancho'] - 'bancho' | 'droid'.
 * @returns {Promise<{ targetPP: number, source: string, holderUsername?: string }|null>}
 */
async function calculateTargetRankPP({ targetRank, gamemode = 'osu', countryCode = null, server = 'bancho' }) {
    const rank = Math.floor(Number(targetRank));
    if (!Number.isFinite(rank) || rank < 1) return null;

    const mode = (gamemode || 'osu').toLowerCase();
    const isDroid = server === 'droid';
    const cc = countryCode ? countryCode.toUpperCase() : null;
    const cacheKey = `${server}_${mode}_${cc || 'global'}_${rank}`;

    const cached = targetRankPPCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < CACHE_TTL_MS)) {
        return cached.value;
    }

    // 1. osu!droid (global o país): leaderboard API v2 (top 10,000)
    if (isDroid) {
        if (rank > 10000) return null;
        const page = Math.ceil(rank / 50);
        const idx = (rank - 1) % 50;
        const region = cc ? cc.toLowerCase() : 'all';
        try {
            const data = await fetchPlayerLeaderboard(region, page, 50);
            const row = data?.Results?.[idx];
            if (row && typeof row.OverallPP === 'number') {
                const result = {
                    targetPP: row.OverallPP,
                    source: 'droid_api',
                    holderUsername: row.Username || null
                };
                setCache(cacheKey, result);
                return result;
            }
            return null;
        } catch {
            return null;
        }
    }

    // 2. Bancho Nacional: osu! API v2 (top 10,000 por país)
    if (cc) {
        if (rank > 10000) return null;
        try {
            const { chunk } = await OsuUserModel.fetchRankingPage(cc, mode, rank - 1);
            const row = chunk?.[0];
            if (row && typeof row.pp === 'number') {
                const result = {
                    targetPP: row.pp,
                    source: 'bancho_country',
                    holderUsername: row.user?.username || null
                };
                setCache(cacheKey, result);
                return result;
            }
            return null;
        } catch {
            return null;
        }
    }

    // 3. Bancho Global: osudaily (cualquier rango) con fallback a API v2 (<= 10,000)
    const m = MODE_MAP[mode] ?? 0;
    try {
        const res = await axios.get(`https://osudaily.net/data/getPPRank.php?t=rank&v=${rank}&m=${m}`, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
            timeout: 4500
        });
        const pp = parseFloat(String(res.data).trim().replace(/\s+/g, ''));
        if (Number.isFinite(pp) && pp > 0) {
            const result = { targetPP: pp, source: 'osudaily' };
            setCache(cacheKey, result);
            return result;
        }
    } catch {
        // Fallback silencioso a API v2 si el rango está en el top 10k
    }

    if (rank <= 10000) {
        try {
            const { chunk } = await OsuUserModel.fetchGlobalRankingPage({
                gamemode: mode,
                startIndex: rank - 1,
                server: 'bancho'
            });
            const row = chunk?.[0];
            if (row && typeof row.pp === 'number') {
                const result = {
                    targetPP: row.pp,
                    source: 'bancho_global',
                    holderUsername: row.user?.username || null
                };
                setCache(cacheKey, result);
                return result;
            }
        } catch {
            // ignorar
        }
    }

    return null;
}

/**
 * Construye una barra de progreso Unicode para mostrar el avance hacia el PP objetivo.
 * @param {number} currentPP
 * @param {number} targetPP
 * @param {number} [width=16]
 */
function buildProgressBar(currentPP, targetPP, width = 16) {
    if (!targetPP || targetPP <= 0) return { bar: '░'.repeat(width), pct: 0 };
    const ratio = Math.max(0, Math.min(1, currentPP / targetPP));
    const filled = Math.round(ratio * width);
    const bar = '█'.repeat(filled) + '░'.repeat(width - filled);
    return { bar, pct: ratio * 100 };
}

module.exports = {
    calculateWhatIf,
    calculateRequiredPlayPP,
    calculateEffortMatrix,
    calculateTargetRankPP,
    buildProgressBar
};
