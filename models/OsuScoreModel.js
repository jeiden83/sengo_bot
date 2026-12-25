const { v2 } = require('osu-api-extended');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const ppEngine = require("../utils/ppEngine.js");
const { getSupabaseClient } = require("../db/database.js");
const OsuUserModel = require('./OsuUserModel.js');
const BeatmapModel = require('./BeatmapModel.js');
const { Collection } = require('discord.js');
const { osuApiQueue } = require('../utils/OsuApiQueue.js');


const userScoresCache = new Map();
const userTopScoresCache = new Map();
const activeTopScoresPromises = new Map();
const scoreRoomSummaryCache = new Map();
const TOP_SCORES_CACHE_TTL = 300000; // 5 minutos

const activeGapPromises = new Map();
const gapDiskCacheInMemory = new Map();
const GAP_DISK_CACHE_TTL = 300000; // 5 minutos de vigencia en RAM antes de leer de disco

const userPreloadRegistry = new Map();
const PRELOAD_REGISTRY_TTL = 10 * 60 * 1000; // 10 minutos de expiración de sesión

// Cache en memoria para la pool de tokens OAuth y mapeo de países
let cachedTokenPool = [];
let cachedTokenCountryCodes = {};
let lastTokenPoolRefresh = 0;
let isRefreshingTokenPool = false;
const TOKEN_POOL_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000; // Cada 6 horas

/**
 * Refresca la pool de tokens OAuth en memoria. Si ya está fresca, retorna de inmediato.
 * @param {boolean} force - Si es true, ignora el intervalo y refresca de Supabase.
 */
async function refreshTokenPool(force = false) {
    const now = Date.now();
    if (!force && cachedTokenPool.length > 0 && (now - lastTokenPoolRefresh < TOKEN_POOL_REFRESH_INTERVAL_MS)) {
        return { tokenPool: cachedTokenPool, tokenCountryCodes: cachedTokenCountryCodes };
    }
    if (isRefreshingTokenPool) {
        return { tokenPool: cachedTokenPool, tokenCountryCodes: cachedTokenCountryCodes };
    }

    isRefreshingTokenPool = true;
    try {
        const supabase = getSupabaseClient();
        if (!supabase) return { tokenPool: cachedTokenPool, tokenCountryCodes: cachedTokenCountryCodes };

        const { data: dbTokens, error } = await supabase
            .from('oauth_tokens')
            .select('discord_id, osu_id, username, access_token, refresh_token, expires_at, country_code');

        if (error || !dbTokens) {
            return { tokenPool: cachedTokenPool, tokenCountryCodes: cachedTokenCountryCodes };
        }

        const newCountryCodes = {};
        for (const row of dbTokens) {
            if (row.osu_id && row.country_code) {
                newCountryCodes[row.osu_id.toString()] = row.country_code;
            }
        }

        const OsuUserModel = require("./OsuUserModel.js");
        const refreshed = [];
        const BATCH_SIZE = 5;
        for (let i = 0; i < dbTokens.length; i += BATCH_SIZE) {
            const batch = dbTokens.slice(i, i + BATCH_SIZE);
            const batchResults = await Promise.all(batch.map(async (row) => {
                try {
                    const token = await OsuUserModel.getValidTokenForUser(row.discord_id, 2, row);
                    if (token) {
                        return {
                            token,
                            username: row.username || row.discord_id
                        };
                    }
                } catch {
                    // Silenciar error individual de usuario
                }
                return null;
            }));
            refreshed.push(...batchResults);
            if (i + BATCH_SIZE < dbTokens.length) {
                await new Promise(r => setTimeout(r, 150));
            }
        }

        cachedTokenPool = refreshed.filter(Boolean);
        cachedTokenCountryCodes = newCountryCodes;
        lastTokenPoolRefresh = Date.now();
        const Logger = require("../utils/logger.js");
        Logger.system(`[OAuth Pool] Pool de tokens actualizada en segundo plano: ${cachedTokenPool.length} activos.`);
    } catch (err) {
        console.error("[OAuth Pool] Error al actualizar la pool de tokens en segundo plano:", err);
    } finally {
        isRefreshingTokenPool = false;
    }

    return { tokenPool: cachedTokenPool, tokenCountryCodes: cachedTokenCountryCodes };
}

/**
 * Inicializa el planificador en segundo plano para mantener la pool de tokens OAuth actualizada.
 */
function initTokenPoolScheduler() {
    // 1. Carga inicial asíncrona a los 75 segundos de arrancar (no saturar el inicio)
    setTimeout(() => {
        refreshTokenPool(true).catch(() => {});
    }, 75000);

    // 2. Programar actualización periódica cada 6 horas (4 veces al día)
    setInterval(() => {
        refreshTokenPool(true).catch(() => {});
    }, TOKEN_POOL_REFRESH_INTERVAL_MS);
}

function setWithLimit(map, key, value, limit = 100) {
    if (map.size >= limit) {
        const firstKey = map.keys().next().value;
        map.delete(firstKey);
    }
    map.set(key, value);
}

function clearUserScoresCache(userId) {
    if (!userId) return;
    for (const key of userScoresCache.keys()) {
        if (key.startsWith(`${userId}:`)) {
            userScoresCache.delete(key);
        }
    }
}

function isValidDate(dateStr) {
    if (!dateStr || dateStr === "null" || dateStr === "undefined" || dateStr === "NaN") return false;
    const d = new Date(dateStr);
    return !isNaN(d.getTime());
}

function normalizeStatistics(stats) {
    stats = stats || {};
    return {
        great: stats.great != null ? stats.great : (stats.count_300 != null ? stats.count_300 : 0),
        ok: stats.ok != null ? stats.ok : (stats.count_100 != null ? stats.count_100 : 0),
        meh: stats.meh != null ? stats.meh : (stats.count_50 != null ? stats.count_50 : 0),
        miss: stats.miss != null ? stats.miss : (stats.count_miss != null ? stats.count_miss : 0),
        perfect: stats.perfect != null ? stats.perfect : (stats.count_geki != null ? stats.count_geki : 0),
        good: stats.good != null ? stats.good : (stats.count_katu != null ? stats.count_katu : 0),
        large_tick_hit: stats.large_tick_hit != null ? stats.large_tick_hit : 0,
        slider_tail_hit: stats.slider_tail_hit != null ? stats.slider_tail_hit : 0,
        ignore_hit: stats.ignore_hit != null ? stats.ignore_hit : 0,
        small_tick_miss: stats.small_tick_miss != null ? stats.small_tick_miss : 0
    };
}

function normalizeScore(score) {
    if (!score) return null;
    
    score.statistics = normalizeStatistics(score.statistics);
    
    let resolvedEndedAt = null;
    if (isValidDate(score.ended_at)) {
        resolvedEndedAt = new Date(score.ended_at).toISOString();
    } else if (isValidDate(score.created_at)) {
        resolvedEndedAt = new Date(score.created_at).toISOString();
    } else {
        resolvedEndedAt = new Date().toISOString();
    }
    score.ended_at = resolvedEndedAt;

    if (score.started_at && isValidDate(score.started_at)) {
        score.started_at = new Date(score.started_at).toISOString();
    } else {
        score.started_at = null;
    }
    
    const rawLegacy = score.legacy_total_score !== undefined && score.legacy_total_score !== null ? Number(score.legacy_total_score) : null;
    const rawClassic = score.classic_total_score !== undefined && score.classic_total_score !== null ? Number(score.classic_total_score) : null;
    const rawTotal = score.total_score !== undefined && score.total_score !== null ? Number(score.total_score) : null;
    const rawScore = score.score !== undefined && score.score !== null ? Number(score.score) : null;

    const resolvedLegacy = (rawLegacy !== null && rawLegacy > 0) ? rawLegacy : (rawClassic !== null && rawClassic > 0 ? rawClassic : (rawScore !== null ? rawScore : 0));
    const resolvedTotal = rawTotal !== null ? rawTotal : (rawScore !== null ? rawScore : 0);
    const resolvedClassic = (rawClassic !== null && rawClassic > 0) ? rawClassic : (rawLegacy !== null && rawLegacy > 0 ? rawLegacy : (rawScore !== null ? rawScore : 0));
    const resolvedScore = (rawScore !== null && rawScore > 0) ? rawScore : (rawClassic !== null && rawClassic > 0 ? rawClassic : (rawLegacy !== null && rawLegacy > 0 ? rawLegacy : (rawTotal !== null && rawTotal > 0 ? rawTotal : 0)));

    score.legacy_total_score = resolvedLegacy;
    score.total_score = resolvedTotal;
    score.classic_total_score = resolvedClassic;
    score.score = resolvedScore;

    // Asegurar que el objeto score.user existe y tiene country_code si están disponibles a nivel raíz (p.ej. de filas de la BD)
    if (!score.user) {
        score.user = {};
    }
    if (!score.user.id && score.user_id) {
        score.user.id = Number(score.user_id);
    }
    if (!score.user.username && score.username) {
        score.user.username = score.username;
    }
    // Fallback: Si la API de osu! devolvió accuracy = 0 o nulo pero hay notas registradas (común en mapas Graveyard/Unranked de stable)
    if (score.accuracy === undefined || score.accuracy === null || Number(score.accuracy) === 0) {
        const calculatedAcc = calculateScoreAccuracy(score);
        if (calculatedAcc > 0) {
            score.accuracy = calculatedAcc;
            if (score.passed !== false && score.rank === 'D' && calculatedAcc >= 0.70) {
                score.rank = calculateScoreRank(score, calculatedAcc);
            }
        }
    }

    return score;
}

function calculateScoreAccuracy(score) {
    if (!score) return 0;
    const stats = score.statistics || {};
    const mode = score.beatmap?.mode || score.mode || (score.ruleset_id === 1 ? 'taiko' : score.ruleset_id === 2 ? 'fruits' : score.ruleset_id === 3 ? 'mania' : 'osu');
    
    const great = stats.great != null ? stats.great : 0;
    const ok = stats.ok != null ? stats.ok : 0;
    const meh = stats.meh != null ? stats.meh : 0;
    const miss = stats.miss != null ? stats.miss : 0;

    if (mode === 'mania' || score.ruleset_id === 3) {
        const perfect = stats.perfect != null ? stats.perfect : 0;
        const good = stats.good != null ? stats.good : 0;
        const totalHits = perfect + great + good + ok + meh + miss;
        if (totalHits === 0) return 0;
        return ((300 * (perfect + great)) + (200 * good) + (100 * ok) + (50 * meh)) / (300 * totalHits);
    } else if (mode === 'taiko' || score.ruleset_id === 1) {
        const totalHits = great + ok + miss;
        if (totalHits === 0) return 0;
        return (great + 0.5 * ok) / totalHits;
    } else if (mode === 'fruits' || score.ruleset_id === 2) {
        const smallTickMiss = stats.small_tick_miss || 0;
        const totalHits = great + ok + meh + miss + smallTickMiss;
        if (totalHits === 0) return 0;
        return (great + ok + meh) / totalHits;
    } else {
        const totalHits = great + ok + meh + miss;
        if (totalHits === 0) return 0;
        return (300 * great + 100 * ok + 50 * meh) / (300 * totalHits);
    }
}

function calculateScoreRank(score, acc) {
    const mode = score.beatmap?.mode || score.mode || (score.ruleset_id === 1 ? 'taiko' : score.ruleset_id === 2 ? 'fruits' : score.ruleset_id === 3 ? 'mania' : 'osu');
    const mods = Array.isArray(score.mods) ? score.mods.map(m => (typeof m === 'string' ? m : m.acronym || '')) : [];
    const hasSilver = mods.some(m => m === 'HD' || m === 'FL');

    if (mode === 'mania' || score.ruleset_id === 3) {
        if (acc >= 1.0) return hasSilver ? 'XH' : 'X';
        if (acc > 0.95) return hasSilver ? 'SH' : 'S';
        if (acc > 0.90) return 'A';
        if (acc > 0.80) return 'B';
        if (acc > 0.70) return 'C';
        return 'D';
    }
    const stats = score.statistics || {};
    const miss = stats.miss != null ? stats.miss : 0;
    if (acc >= 1.0) return hasSilver ? 'XH' : 'X';
    if (acc > 0.95 && miss === 0) return hasSilver ? 'SH' : 'S';
    if (acc > 0.90) return 'A';
    if (acc > 0.80) return 'B';
    if (acc > 0.70) return 'C';
    return 'D';
}

function convertGatariMods(modsBitmask) {
    const ModList = [
        { bit: 1, acronym: 'NF' },
        { bit: 2, acronym: 'EZ' },
        { bit: 8, acronym: 'HD' },
        { bit: 16, acronym: 'HR' },
        { bit: 32, acronym: 'SD' },
        { bit: 64, acronym: 'DT' },
        { bit: 128, acronym: 'RX' },
        { bit: 256, acronym: 'HT' },
        { bit: 512, acronym: 'NC' },
        { bit: 1024, acronym: 'FL' },
        { bit: 4096, acronym: 'SO' },
        { bit: 16384, acronym: 'PF' }
    ];
    let mods = [];
    for (let mod of ModList) {
        if ((modsBitmask & mod.bit) === mod.bit) {
            if (mod.acronym === 'NC') mods = mods.filter(m => m.acronym !== 'DT');
            if (mod.acronym === 'PF') mods = mods.filter(m => m.acronym !== 'SD');
            mods.push({ acronym: mod.acronym });
        }
    }
    return mods;
}

const UNRANKED_PP_MODS = new Set([
    'RX', 'RELAX',
    'AP', 'AUTOPILOT',
    'AT', 'AUTO',
    'CN', 'CINEMA',
    'TP', 'TARGETPRACTICE', 'TARGET PRACTICE',
    'SV2', 'SCOREV2', 'V2',
    'DA', 'DIFFICULTYADJUST',
    'RD', 'RANDOM',
    'MR', 'MIRROR',
    'AC', 'ACCURACYCHALLENGE',
    'BL', 'BLINDS',
    'TR', 'TRACEABLE',
    'ST', 'STRICTTRACKING',
    'AS', 'ADAPTIVESPEED',
    'WU', 'WINDUP',
    'WD', 'WINDDOWN',
    'NS', 'NOSCOPE',
    'MG', 'MAGNETISED',
    'RP', 'REPULSION',
    'FR', 'FREEZEFRAME',
    'BU', 'BUBBLES',
    'SYN', 'SYNESTHESIA'
]);

function hasUnrankedPPMods(score) {
    if (!score) return false;

    const rawMods = score.mods;
    if (!rawMods) return false;

    if (Array.isArray(rawMods)) {
        for (const m of rawMods) {
            const acronym = (typeof m === 'string' ? m : m.acronym || m.name || '').toUpperCase();
            if (UNRANKED_PP_MODS.has(acronym)) {
                return true;
            }
            // ponytail: Detectar Rate Adjust en osu!lazer (DT/NC distinto de 1.5x, o HT/DC distinto de 0.75x)
            if (typeof m === 'object' && m?.settings?.speed_change !== undefined) {
                const sc = Number(m.settings.speed_change);
                if (['DT', 'NC'].includes(acronym) && Math.abs(sc - 1.5) > 0.001) return true;
                if (['HT', 'DC'].includes(acronym) && Math.abs(sc - 0.75) > 0.001) return true;
            }
        }
    } else if (typeof rawMods === 'string') {
        const upper = rawMods.toUpperCase();
        for (const unrankedMod of ['RX', 'AP', 'AT', 'CN', 'TP', 'SV2', 'DA', 'RD', 'MR', 'BL', 'TR']) {
            if (upper.includes(unrankedMod)) return true;
        }
    }
    return false;
}

const ZERO_PP_MODS = new Set([
    'AP', 'AUTOPILOT',
    'AT', 'AUTO',
    'CN', 'CINEMA',
    'TP', 'TARGETPRACTICE', 'TARGET PRACTICE'
]);

function hasZeroPPMods(score) {
    if (!score) return false;

    const rawMods = score.mods;
    if (!rawMods) return false;

    if (Array.isArray(rawMods)) {
        for (const m of rawMods) {
            const acronym = (typeof m === 'string' ? m : m.acronym || m.name || '').toUpperCase();
            if (ZERO_PP_MODS.has(acronym)) {
                return true;
            }
        }
    } else if (typeof rawMods === 'string') {
        const upper = rawMods.toUpperCase();
        for (const zeroMod of ['AP', 'AT', 'CN', 'TP']) {
            if (upper.includes(zeroMod)) return true;
        }
    }
    return false;
}

function hasRelaxMod(score) {
    if (!score) return false;

    const rawMods = score.mods;
    if (!rawMods) return false;

    if (Array.isArray(rawMods)) {
        for (const m of rawMods) {
            const acronym = (typeof m === 'string' ? m : m.acronym || m.name || '').toUpperCase();
            if (acronym === 'RX' || acronym === 'RELAX') {
                return true;
            }
        }
    } else if (typeof rawMods === 'string') {
        const upper = rawMods.toUpperCase();
        if (upper.includes('RX') || upper.includes('RELAX')) return true;
    }
    return false;
}

/**
 * Calcula el PP teórico para jugadas con el mod Relax (RX).
 * En osu! standard, Relax automatiza completamente el tecleo (speed y accuracy son 0),
 * evaluando únicamente la puntería (Aim), lectura (Reading) y linterna (Flashlight).
 */
function calculateRelaxTheoreticalPP(perf) {
    if (!perf) return 0;
    const aim = perf.ppAim || 0;
    const reading = perf.ppReading || 0;
    const fl = perf.ppFlashlight || 0;
    const spd = perf.ppSpeed || 0;
    const acc = perf.ppAcc || 0;

    // Si no cuenta con atributos de puntería (otros modos de juego), respetar el valor base si existe
    if (perf.ppAim === undefined) {
        return typeof perf.pp === 'number' && !isNaN(perf.pp) ? perf.pp : 0;
    }

    const allNorm = Math.pow(
        Math.pow(aim, 1.1) +
        Math.pow(spd, 1.1) +
        Math.pow(acc, 1.1) +
        Math.pow(fl, 1.1) +
        Math.pow(reading, 1.1),
        1 / 1.1
    );

    const multiplier = (allNorm > 0 && typeof perf.pp === 'number' && perf.pp > 0)
        ? (perf.pp / allNorm)
        : 1.12;

    const rxNorm = Math.pow(
        Math.pow(aim, 1.1) +
        Math.pow(fl, 1.1) +
        Math.pow(reading, 1.1),
        1 / 1.1
    );

    const totalRxPP = rxNorm * multiplier;
    return typeof totalRxPP === 'number' && !isNaN(totalRxPP) ? totalRxPP : 0;
}

/**
 * ponytail: Cálculo unificado de porcentaje de avance (0.0 a 1.0) para jugadas fallidas.
 * En Catch the Beat (fruits), el combo máximo representa el total de frutas/droplets,
 * a diferencia de nObjects que sólo cuenta los hitobjects base del .osu.
 */
function calculateMapCompletion(score, mapInstance, beatmapMaxCombo = 0, mode = 'osu') {
    if (!score) return 0;
    if (score.passed) return 1.0;

    const stats = score.statistics || {};
    const great = stats.great !== undefined ? stats.great : (stats.count_300 || 0);
    const ok = stats.ok !== undefined ? stats.ok : (stats.count_100 || 0);
    const meh = stats.meh !== undefined ? stats.meh : (stats.count_50 || 0);
    const miss = stats.miss !== undefined ? stats.miss : (stats.count_miss || 0);

    const normMode = (typeof mode === 'number') 
        ? { 0: 'osu', 1: 'taiko', 2: 'fruits', 3: 'mania' }[mode] 
        : (mode || 'osu').toLowerCase();

    let totalHits = great + ok + meh + miss;
    let totalObjects = mapInstance ? (mapInstance.nObjects || 0) : 0;

    if (normMode === 'fruits' || normMode === 'catch') {
        const comboHits = great + ok + miss;
        if (beatmapMaxCombo > 0) {
            totalObjects = beatmapMaxCombo;
            totalHits = comboHits;
        } else if (totalObjects > 0 && totalHits > totalObjects) {
            totalHits = Math.min(totalHits, totalObjects);
        }
    }

    if (totalObjects <= 0) return 0;
    const ratio = totalHits / totalObjects;
    return Math.min(0.999, Math.max(0, ratio));
}

/**
 * Calcula el rendimiento (PP) y el PP teórico en caso de Full Combo.
 */
function calculatePP(recent_scores, map, maximo_pp, Attrs, engineChoice = null) {
    normalizeScore(recent_scores);
    const { great = 0, ok = 0, meh = 0, miss = 0, perfect = 0, good = 0, small_tick_miss = 0 } = recent_scores.statistics;

    // ponytail: Mods puramente automatizados sin interacción humana (Auto, Cinema) anulan el PP a 0.
    // Relax calcula su PP teórico (Aim + Reading + Flashlight) sin alterar el repositorio nativo sengo-pp.
    const isZeroPP = hasZeroPPMods(recent_scores);
    const isRelax = hasRelaxMod(recent_scores);
    const engine = ppEngine.getEngine(engineChoice || recent_scores?.ppEngine);

    let mode = recent_scores.mode;
    if (mode === undefined) {
        const rulesetMap = { 0: 'osu', 1: 'taiko', 2: 'fruits', 3: 'mania' };
        if (recent_scores.ruleset_id !== undefined) {
            mode = rulesetMap[recent_scores.ruleset_id];
        } else if (recent_scores.mode_int !== undefined) {
            mode = rulesetMap[recent_scores.mode_int];
        }
    }
    if (typeof mode === 'number') {
        const rulesetMap = { 0: 'osu', 1: 'taiko', 2: 'fruits', 3: 'mania' };
        mode = rulesetMap[mode] || 'osu';
    }
    mode = mode || 'osu';

    const gameModeMap = {
        'osu': engine.GameMode.Osu,
        'taiko': engine.GameMode.Taiko,
        'fruits': engine.GameMode.Catch,
        'mania': engine.GameMode.Mania,
        0: engine.GameMode.Osu,
        1: engine.GameMode.Taiko,
        2: engine.GameMode.Catch,
        3: engine.GameMode.Mania
    };
    const activeMode = gameModeMap[mode] !== undefined ? gameModeMap[mode] : engine.GameMode.Osu;

    if (map.mode !== activeMode) {
        try {
            map.convert(activeMode);
        } catch (err) {
            console.error("[calculatePP] Error al convertir el mapa:", err);
        }
    }

    // ponytail: se asume que si no hay started_at en la jugada, entonces proviene de osu!stable y se le inyecta el mod CL para calcularlo correctamente con las reglas unificadas de lazer (lazer: true).
    const isLazerPlay = recent_scores.started_at ? true : false;
    let finalMods = recent_scores.mods;
    if (!isLazerPlay) {
        if (!finalMods) {
            finalMods = ['CL'];
        } else if (typeof finalMods === 'string') {
            if (finalMods === 'NM') {
                finalMods = 'CL';
            } else if (!finalMods.includes('CL')) {
                finalMods = finalMods + 'CL';
            }
        } else if (Array.isArray(finalMods)) {
            const hasCL = finalMods.some(m => (m.acronym || m) === 'CL');
            if (!hasCL) {
                const isObjectMod = finalMods.length > 0 && typeof finalMods[0] === 'object';
                const modsCopy = [...finalMods];
                if (isObjectMod) {
                    modsCopy.push({ acronym: 'CL' });
                } else {
                    modsCopy.push('CL');
                }
                finalMods = modsCopy;
            }
        }
    }

    const max_perfomance_constructor = { 
        mods: finalMods, 
        lazer: true, // Siempre calculamos con el calculador unificado de lazer
    };

    const difficulty_constructor = {
        ...max_perfomance_constructor,
        maxCombo: (recent_scores.max_combo != null) ? recent_scores.max_combo : undefined,
        misses: miss,
        n300: great,
        n100: ok,
        n50: meh,
        nGeki: perfect,
        nKatu: (mode === 'fruits' || mode === 'catch') ? small_tick_miss : good
    };

    if (recent_scores.statistics.large_tick_hit !== undefined) {
        difficulty_constructor.largeTickHits = recent_scores.statistics.large_tick_hit;
        difficulty_constructor.osuLargeTickHits = recent_scores.statistics.large_tick_hit;
    }
    if (recent_scores.statistics.slider_tail_hit !== undefined) {
        difficulty_constructor.sliderEndHits = recent_scores.statistics.slider_tail_hit;
    }
    if (recent_scores.statistics.ignore_hit !== undefined) {
        difficulty_constructor.smallTickHits = recent_scores.statistics.ignore_hit;
        difficulty_constructor.osuSmallTickHits = recent_scores.statistics.ignore_hit;
    }

    if (maximo_pp) {
        const targetDiffAttrs = (Attrs && Attrs.constructor?.name === 'DifficultyAttributes') 
            ? Attrs 
            : new engine.Difficulty(max_perfomance_constructor).calculate(map);
        const maxAttrs = new engine.Performance(max_perfomance_constructor).calculate(targetDiffAttrs);
        const effectiveStars = (typeof targetDiffAttrs?.stars === 'number')
            ? targetDiffAttrs.stars
            : (maxAttrs.difficulty && typeof maxAttrs.difficulty.stars === 'number' ? maxAttrs.difficulty.stars : 0);
        if (typeof effectiveStars === 'number') {
            maxAttrs.stars = effectiveStars;
            if (maxAttrs.difficulty) {
                maxAttrs.difficulty.stars = effectiveStars;
            }
        }
        if (isZeroPP) {
            Object.defineProperty(maxAttrs, 'pp', { value: 0, writable: true, configurable: true });
        } else if (isRelax) {
            const rxPP = calculateRelaxTheoreticalPP(maxAttrs);
            Object.defineProperty(maxAttrs, 'pp', { value: rxPP, writable: true, configurable: true });
            maxAttrs.isRelaxTheoretical = true;
        } else if (typeof maxAttrs.pp !== 'number' || isNaN(maxAttrs.pp)) {
            Object.defineProperty(maxAttrs, 'pp', { value: 0, writable: true, configurable: true });
        }
        maxAttrs.rawDiffAttrs = targetDiffAttrs;
        return maxAttrs;
    }

    let total_hits = great + ok + meh + miss;
    if (mode === 'mania') {
        total_hits = perfect + great + good + ok + meh + miss;
    } else if (mode === 'fruits') {
        total_hits = great + ok + meh + miss + small_tick_miss;
    }

    // Para jugadas completadas (Full Plays e IF FC), calculamos con el motor completo de Performance (con Reading)
    if (recent_scores.passed !== false && !recent_scores.isFailed) {
        const perfConstructor = recent_scores._useAccuracyOnly
            ? {
                ...max_perfomance_constructor,
                maxCombo: (recent_scores.max_combo != null) ? recent_scores.max_combo : undefined,
                misses: miss
            }
            : { ...difficulty_constructor };
        if (recent_scores.accuracy !== undefined) {
            perfConstructor.accuracy = typeof recent_scores.accuracy === 'number' && recent_scores.accuracy <= 1 
                ? recent_scores.accuracy * 100 
                : recent_scores.accuracy;
        } else if (total_hits > 0) {
            const weighted = (great * 300) + (ok * 100) + (meh * 50);
            perfConstructor.accuracy = (weighted / (total_hits * 300)) * 100;
        }
        const targetDiffAttrs = (Attrs && Attrs.constructor?.name === 'DifficultyAttributes') 
            ? Attrs 
            : (Attrs?.rawDiffAttrs || new engine.Difficulty(max_perfomance_constructor).calculate(map));
        const perfResult = new engine.Performance(perfConstructor).calculate(targetDiffAttrs);
        const effectiveStars = (typeof targetDiffAttrs?.stars === 'number')
            ? targetDiffAttrs.stars
            : (perfResult.difficulty && typeof perfResult.difficulty.stars === 'number' ? perfResult.difficulty.stars : 0);
        if (typeof effectiveStars === 'number') {
            perfResult.stars = effectiveStars;
            if (perfResult.difficulty) {
                perfResult.difficulty.stars = effectiveStars;
            }
        }
        if (isZeroPP) {
            Object.defineProperty(perfResult, 'pp', { value: 0, writable: true, configurable: true });
        } else if (isRelax) {
            const rxPP = calculateRelaxTheoreticalPP(perfResult);
            Object.defineProperty(perfResult, 'pp', { value: rxPP, writable: true, configurable: true });
            perfResult.isRelaxTheoretical = true;
        } else if (typeof perfResult.pp !== 'number' || isNaN(perfResult.pp)) {
            Object.defineProperty(perfResult, 'pp', { value: 0, writable: true, configurable: true });
        }
        perfResult.rawDiffAttrs = targetDiffAttrs;
        return perfResult;
    }

    // Para jugadas fallidas a mitad del mapa, calculamos progresivamente con gradualPerformance
    const difficulty = new engine.Difficulty(max_perfomance_constructor);
    const gradResult = difficulty.gradualPerformance(map).nth(difficulty_constructor, total_hits);
    if (gradResult) {
        if (isZeroPP) {
            Object.defineProperty(gradResult, 'pp', { value: 0, writable: true, configurable: true });
        } else if (isRelax) {
            const rxPP = calculateRelaxTheoreticalPP(gradResult);
            Object.defineProperty(gradResult, 'pp', { value: rxPP, writable: true, configurable: true });
            if (typeof gradResult.difficulty?.stars === 'number') {
                gradResult.stars = gradResult.difficulty.stars;
            }
            gradResult.isRelaxTheoretical = true;
        } else if (typeof gradResult.pp !== 'number' || isNaN(gradResult.pp)) {
            Object.defineProperty(gradResult, 'pp', { value: 0, writable: true, configurable: true });
        }
    }
    return gradResult;
}

/**
 * Calcula el PP hipotético si la jugada hubiera sido Full Combo (mapa completo, sin misses).
 */
function calculateIfFcPP(score, map, maxAttrs, engineChoice = null) {
    if (!score || !map) return null;
    normalizeScore(score);
    const stats = score.statistics || {};
    const miss = stats.miss || 0;
    const isFailed = score.passed === false || Boolean(score.isFailed);

    const fc_statistics = {
        ...stats,
        great: (stats.great || 0) + miss,
        miss: 0
    };

    // En jugadas fallidas, los conteos de ticks/sliderends de lazer son parciales; limpiarlos para no penalizar el FC completo.
    if (isFailed) {
        delete fc_statistics.large_tick_hit;
        delete fc_statistics.slider_tail_hit;
        delete fc_statistics.ignore_hit;
    }

    const beatmapMaxCombo = (maxAttrs && maxAttrs.difficulty ? maxAttrs.difficulty.maxCombo : maxAttrs?.maxCombo)
        || score.beatmap?.max_combo
        || score.max_combo
        || 0;

    const fc_score = {
        ...score,
        passed: true,
        isFailed: false,
        _useAccuracyOnly: isFailed,
        max_combo: beatmapMaxCombo,
        statistics: fc_statistics
    };

    const computedFcAcc = calculateScoreAccuracy(fc_score);
    if (computedFcAcc > 0) {
        fc_score.accuracy = computedFcAcc;
    }

    return calculatePP(fc_score, map, null, maxAttrs, engineChoice).pp;
}

/**
 * Obtiene puntuaciones locales (unranked) guardadas en la base de datos de Supabase.
 */
async function getUnrankedBeatmapUserAllScores(parsed_args) {
    if (parsed_args.server === 'droid') {
        return getBeatmapUserAllScores(parsed_args);
    }
    const beatmapId = parsed_args.beatmap_url;
    const userId = parsed_args.username[0].toString();
    const supabase = getSupabaseClient();

    if (!supabase) {
        console.warn("⚠️ Supabase no está conectado.");
        return [];
    }

    try {
        const { data, error } = await supabase
            .from('local_scores')
            .select('*')
            .eq('beatmap_id', beatmapId.toString())
            .eq('user_id', userId.toString())
            .order('pp', { ascending: false });

        if (error) {
            console.error('❌ Error obteniendo las puntuaciones de Supabase:', error.message);
            return [];
        }

        return data || [];
    } catch (error) {
        console.error('Error obteniendo las puntuaciones unranked:', error);
        return [];
    }
}

/**
 * Obtiene jugadas recientes del usuario.
 */
async function getUserRecentScores(parsed_args) {
    if (!parsed_args || !parsed_args.username || !parsed_args.username[0]) {
        return [];
    }
    clearUserScoresCache(parsed_args.username[0]);
    const server = parsed_args.server || 'bancho';
    let result = [];

    if (server === 'mameosu') {
        try {
            let userObj;
            try {
                userObj = await OsuUserModel.getOsuUser(parsed_args);
            } catch (e) {
                console.error("Error al obtener perfil de usuario para mameosu scores:", e);
                return [];
            }
            if (typeof userObj === 'string') {
                return [];
            }

            const modeMap = { 'osu': 0, 'taiko': 1, 'fruits': 2, 'mania': 3 };
            const m = modeMap[parsed_args.gamemode || 'osu'];
            
            const reqUrl = `https://api.mamesosu.net/v1/get_player_scores?id=${userObj.id}&scope=recent&mode=${m}&limit=100`;
            const response = await fetch(reqUrl, {
                headers: { 'User-Agent': 'osu!' }
            });
            const data = await response.json();
            
            if (data.scores && data.scores.length > 0) {
                result = data.scores.map(s => {
                    const passed = s.grade !== "F";
                    return {
                        accuracy: s.acc / 100,
                        passed: passed,
                        rank: s.grade,
                        mods: convertGatariMods(s.mods),
                        max_combo: s.max_combo,
                        statistics: {
                            perfect: s.ngeki,
                            great: s.n300,
                            good: s.nkatu,
                            ok: s.n100,
                            meh: s.n50,
                            miss: s.nmiss
                        },
                        pp: s.pp,
                        total_score: s.score,
                        legacy_total_score: s.score,
                        ended_at: new Date(s.play_time + 'Z').toISOString(),
                        beatmap: {
                            id: s.beatmap.id,
                            version: s.beatmap.version,
                            difficulty_rating: s.beatmap.diff,
                            mode: parsed_args.gamemode || 'osu',
                            beatmapset_id: s.beatmap.set_id
                        },
                        beatmapset: {
                            title: s.beatmap.title,
                            artist: s.beatmap.artist,
                            creator: s.beatmap.creator,
                            covers: { "cover@2x": `https://assets.ppy.sh/beatmaps/${s.beatmap.set_id}/covers/cover@2x.jpg` }
                        },
                        user: userObj
                    };
                });
            }
        } catch (e) {
            console.error("Error fetching mameosu recent scores:", e);
        }
    } else if (server === 'gatari') {
        try {
            const modeMap = { 'osu': 0, 'taiko': 1, 'fruits': 2, 'mania': 3 };
            const m = modeMap[parsed_args.gamemode || 'osu'];
            
            const reqUrl = `https://api.gatari.pw/user/scores/recent?id=${parsed_args.username[0]}&mode=${m}&l=100`;
            const response = await fetch(reqUrl);
            const data = await response.json();
            
            if (data.scores && data.scores.length > 0) {
                const userResponse = await fetch(`https://api.gatari.pw/users/get?u=${parsed_args.username[0]}`);
                const userData = await userResponse.json();
                const u = userData.users && userData.users[0] ? userData.users[0] : { username: "Unknown", id: parsed_args.username[0], country: "XX" };

                result = data.scores.map(s => {
                    const passed = s.ranking !== "F";
                    return {
                        accuracy: s.accuracy / 100,
                        passed: passed,
                        rank: s.ranking,
                        mods: convertGatariMods(s.mods),
                        max_combo: s.max_combo,
                        statistics: {
                            perfect: s.count_gekis,
                            great: s.count_300,
                            good: s.count_katu,
                            ok: s.count_100,
                            meh: s.count_50,
                            miss: s.count_miss
                        },
                        pp: s.pp,
                        total_score: s.score,
                        legacy_total_score: s.score,
                        ended_at: new Date(s.time * 1000).toISOString(),
                        beatmap: {
                            id: s.beatmap.beatmap_id,
                            version: s.beatmap.version,
                            difficulty_rating: s.beatmap.difficulty,
                            mode: parsed_args.gamemode || 'osu',
                            beatmapset_id: s.beatmap.beatmapset_id
                        },
                        beatmapset: {
                            title: s.beatmap.title,
                            covers: { "cover@2x": `https://assets.ppy.sh/beatmaps/${s.beatmap.beatmapset_id}/covers/cover@2x.jpg` }
                        },
                        user: {
                            username: u.username,
                            id: u.id,
                            country_code: u.country,
                            avatar_url: `https://a.gatari.pw/${u.id}`,
                            server: 'gatari'
                        }
                    };
                });
            }
        } catch (e) {
            console.error("Error fetching gatari recent scores:", e);
        }
    } else if (server === 'droid') {
        try {
            const osuDroidModel = require("./osuDroidModel.js");
            const targetUsername = parsed_args.username[0];
            const droidUser = await osuDroidModel.resolveDroidUser(targetUsername);

            if (droidUser && droidUser.Last50Scores && droidUser.Last50Scores.length > 0) {
                const u = {
                    username: droidUser.Username,
                    id: droidUser.UserId,
                    country_code: (droidUser.Region || "XX").toUpperCase(),
                    avatar_url: osuDroidModel.getAvatarUrl(droidUser.UserId),
                    server: 'droid'
                };

                let recentBeatmap = null;
                if (droidUser.Last50Scores[0]?.MapHash) {
                    try {
                        const BeatmapModel = require("./BeatmapModel.js");
                        recentBeatmap = await BeatmapModel.lookupBeatmapByMD5(droidUser.Last50Scores[0].MapHash);
                    } catch (_) {}
                }

                result = droidUser.Last50Scores.map((s, idx) => {
                    const passed = s.MapRank !== "F";
                    const modsFormatted = Array.isArray(s.Mods)
                        ? s.Mods.map(m => (typeof m === 'string' ? { acronym: m } : m)).filter(m => m && m.acronym)
                        : [];
                    const bInfo = idx === 0 && recentBeatmap ? recentBeatmap : null;
                    const coverUrl = bInfo?.beatmapset?.covers?.['cover@2x'] || bInfo?.beatmapset?.covers?.cover || u.avatar_url;
                    const bId = bInfo?.id || null;
                    const bSetId = bInfo?.beatmapset_id || null;

                    const rawFilename = s.Filename || '';
                    const diffMatch = rawFilename.match(/\[(.*?)\](?:\.osu)?$/i);
                    const parsedVersion = diffMatch ? diffMatch[1] : 'Normal';
                    const baseName = rawFilename.replace(/\[.*?\](?:\.osu)?$/i, '').trim();
                    let parsedArtist = '';
                    let parsedTitle = baseName;
                    if (baseName.includes(' - ')) {
                        const splitParts = baseName.split(/\s+-\s+/);
                        parsedArtist = splitParts[0].trim();
                        parsedTitle = splitParts.slice(1).join(' - ').trim();
                    }

                    const bTitle = bInfo?.beatmapset?.title || parsedTitle || 'Beatmap';
                    const bArtist = bInfo?.beatmapset?.artist || parsedArtist || '';
                    const bVersion = bInfo?.version || parsedVersion || 'Normal';
                    const bDiffRating = bInfo?.difficulty_rating != null ? Number(bInfo.difficulty_rating) : null;

                    const n300 = s.MapPerfect || 0;
                    const n100 = s.MapGood || 0;
                    const n50 = s.MapBad || 0;
                    const nMiss = s.MapMiss || 0;
                    const totalHits = n300 + n100 + n50 + nMiss;

                    return {
                        id: s.ScoreId,
                        accuracy: s.MapAccuracy || 0,
                        passed: passed,
                        rank: s.MapRank || 'A',
                        mods: modsFormatted,
                        droid_mods: s.Mods,
                        max_combo: s.MapCombo || 0,
                        statistics: {
                            perfect: s.MapGeki || 0,
                            great: n300,
                            good: s.MapKatu || 0,
                            ok: n100,
                            meh: n50,
                            miss: nMiss,
                            count_geki: s.MapGeki || 0,
                            count_300: n300,
                            count_katu: s.MapKatu || 0,
                            count_100: n100,
                            count_50: n50,
                            count_miss: nMiss
                        },
                        pp: s.MapPP || 0,
                        total_score: s.MapScore || 0,
                        legacy_total_score: s.MapScore || 0,
                        ended_at: s.PlayedDate || new Date().toISOString(),
                        beatmap: {
                            id: bId,
                            version: bVersion,
                            checksum: s.MapHash,
                            mode: 'osu',
                            beatmapset_id: bSetId,
                            difficulty_rating: bDiffRating,
                            count_circles: bInfo?.count_circles || Math.round(totalHits * 0.75),
                            count_sliders: bInfo?.count_sliders || Math.round(totalHits * 0.25),
                            bpm: bInfo?.bpm,
                            ar: bInfo?.ar,
                            accuracy: bInfo?.accuracy,
                            cs: bInfo?.cs,
                            hit_length: bInfo?.hit_length
                        },
                        beatmapset: {
                            id: bSetId,
                            title: bTitle,
                            artist: bArtist,
                            covers: { "cover@2x": coverUrl, "cover": coverUrl }
                        },
                        user: u,
                        _droid_raw_score: s
                    };
                });
            }
        } catch (e) {
            console.error("Error fetching osu!droid recent scores:", e);
        }
    } else {
        await OsuUserModel.NewloadToken();
        try {
            let globalToken = null;
            try {
                const tokenData = JSON.parse(fs.readFileSync('./osu_api_extended_token.json', 'utf8'));
                globalToken = tokenData.access_token;
            } catch (err) {
                console.error("Error al leer osu_api_extended_token.json:", err);
            }

            if (!globalToken) {
                throw new Error("No global token available");
            }

            const urlObj = new URL(`https://osu.ppy.sh/api/v2/users/${parsed_args.username[0]}/scores/recent`);
            urlObj.searchParams.append('mode', parsed_args.gamemode || "osu");
            urlObj.searchParams.append('include_fails', '1');
            urlObj.searchParams.append('limit', '100');

            result = await osuApiQueue.add(async () => {
                const apiRes = await fetch(urlObj.toString(), {
                    headers: {
                        'Authorization': `Bearer ${globalToken}`,
                        'Content-Type': 'application/json',
                        'x-api-version': '20240728'
                    }
                });

                if (apiRes.ok) {
                    return await apiRes.json();
                } else {
                    throw new Error(`Status ${apiRes.status}`);
                }
            }, 10);
        } catch (e) {
            console.error("Error fetching recent scores via fetch:", e);
            try {
                result = await osuApiQueue.add(() => v2.scores.list({
                    type: 'user_recent',
                    user_id: parsed_args.username[0],
                    mode: parsed_args.gamemode || "osu",
                    include_fails: true,
                    limit: 100,
                }), 10);
            } catch (err) {
                console.error("Error in v2.scores.list user_recent fallback:", err);
                throw err;
            }
        }
    }

    if (Array.isArray(result)) {
        result.forEach(normalizeScore);
    }
    return result;
}

/**
 * Obtiene las mejores jugadas de un usuario (top plays), con caché de 5 minutos y deduplicador.
 */
async function getUserTopScores(parsed_args) {
    if (!parsed_args || !parsed_args.username || !parsed_args.username[0]) {
        return [];
    }
    const server = parsed_args.server || 'bancho';
    const mode = parsed_args.gamemode || 'osu';
    const username = parsed_args.username[0];
    const key = `${username}:${mode}:${server}`;

    if (activeTopScoresPromises.has(key)) {
        try {
            await activeTopScoresPromises.get(key);
        } catch (e) {
            console.error(`[TOPSCORES-DEDUPLICATOR] La consulta de mejores puntuaciones en progreso para ${username} falló:`, e);
        }
        return getUserTopScores(parsed_args);
    }

    let resolveActivePromise;
    const p = new Promise(resolve => { resolveActivePromise = resolve; });
    activeTopScoresPromises.set(key, p);

    try {
        const result = await _getUserTopScores(parsed_args);
        return result;
    } finally {
        resolveActivePromise();
        activeTopScoresPromises.delete(key);
    }
}

async function _getUserTopScores(parsed_args) {
    const server = parsed_args.server || 'bancho';
    const mode = parsed_args.gamemode || 'osu';
    const username = parsed_args.username[0];
    const cacheKey = `${username}:${mode}:${server}`;
    const now = Date.now();
    const cached = userTopScoresCache.get(cacheKey);

    if (!parsed_args.force && !parsed_args.forceUpdate && cached && (now - cached.timestamp) < TOP_SCORES_CACHE_TTL) {
        return typeof globalThis.structuredClone === 'function' ? globalThis.structuredClone(cached.scores) : JSON.parse(JSON.stringify(cached.scores));
    }

    const returnAndCache = (scores) => {
        if (scores && Array.isArray(scores) && scores.length > 0) {
            const copy = typeof globalThis.structuredClone === 'function' ? globalThis.structuredClone(scores) : JSON.parse(JSON.stringify(scores));
            setWithLimit(userTopScoresCache, cacheKey, { scores: copy, timestamp: now });
            return typeof globalThis.structuredClone === 'function' ? globalThis.structuredClone(copy) : JSON.parse(JSON.stringify(copy));
        }
        return scores;
    };

    if (server === 'mameosu') {
        try {
            let userObj;
            try {
                userObj = await OsuUserModel.getOsuUser(parsed_args);
            } catch (e) {
                console.error("Error al obtener perfil de usuario para mameosu tops:", e);
                return [];
            }
            if (typeof userObj === 'string') {
                return [];
            }

            const modeMap = { 'osu': 0, 'taiko': 1, 'fruits': 2, 'mania': 3 };
            const m = modeMap[parsed_args.gamemode || 'osu'];
            
            const reqUrl = `https://api.mamesosu.net/v1/get_player_scores?id=${userObj.id}&scope=best&mode=${m}&limit=100`;
            const response = await fetch(reqUrl, {
                headers: { 'User-Agent': 'osu!' }
            });
            const data = await response.json();
            
            if (!data.scores || data.scores.length === 0) return [];
            
            return returnAndCache(data.scores.map(s => {
                const passed = s.grade !== "F";
                return {
                    accuracy: s.acc / 100,
                    passed: passed,
                    rank: s.grade,
                    mods: convertGatariMods(s.mods),
                    max_combo: s.max_combo,
                    statistics: {
                        perfect: s.ngeki,
                        great: s.n300,
                        good: s.nkatu,
                        ok: s.n100,
                        meh: s.n50,
                        miss: s.nmiss
                    },
                    pp: s.pp,
                    total_score: s.score,
                    legacy_total_score: s.score,
                    ended_at: new Date(s.play_time + 'Z').toISOString(),
                    beatmap: {
                        id: s.beatmap.id,
                        version: s.beatmap.version,
                        difficulty_rating: s.beatmap.diff,
                        mode: parsed_args.gamemode || 'osu',
                        beatmapset_id: s.beatmap.set_id
                    },
                    beatmapset: {
                        title: s.beatmap.title,
                        artist: s.beatmap.artist,
                        creator: s.beatmap.creator,
                        covers: { "cover@2x": `https://assets.ppy.sh/beatmaps/${s.beatmap.set_id}/covers/cover@2x.jpg` }
                    },
                    user: userObj
                };
            }));
        } catch (e) {
            console.error("Error fetching mameosu top scores:", e);
            return [];
        }
    } else if (server === 'gatari') {
        try {
            const modeMap = { 'osu': 0, 'taiko': 1, 'fruits': 2, 'mania': 3 };
            const m = modeMap[parsed_args.gamemode || 'osu'];
            
            const reqUrl = `https://api.gatari.pw/user/scores/best?id=${parsed_args.username[0]}&mode=${m}&l=200`;
            const response = await fetch(reqUrl);
            const data = await response.json();
            
            if (!data.scores || data.scores.length === 0) return [];
            
            const userResponse = await fetch(`https://api.gatari.pw/users/get?u=${parsed_args.username[0]}`);
            const userData = await userResponse.json();
            const u = userData.users && userData.users[0] ? userData.users[0] : { username: "Unknown", id: parsed_args.username[0], country: "XX" };

            return returnAndCache(data.scores.map(s => {
                const passed = s.ranking !== "F";
                return {
                    accuracy: s.accuracy / 100,
                    passed: passed,
                    rank: s.ranking,
                    mods: convertGatariMods(s.mods),
                    max_combo: s.max_combo,
                    statistics: {
                        perfect: s.count_gekis,
                        great: s.count_300,
                        good: s.count_katu,
                        ok: s.count_100,
                        meh: s.count_50,
                        miss: s.count_miss
                    },
                    pp: s.pp,
                    total_score: s.score,
                    legacy_total_score: s.score,
                    ended_at: new Date(s.time * 1000).toISOString(),
                    beatmap: {
                        id: s.beatmap.beatmap_id,
                        version: s.beatmap.version,
                        difficulty_rating: s.beatmap.difficulty,
                        mode: parsed_args.gamemode || 'osu',
                        beatmapset_id: s.beatmap.beatmapset_id
                    },
                    beatmapset: {
                        title: s.beatmap.title,
                        covers: { "cover@2x": `https://assets.ppy.sh/beatmaps/${s.beatmap.beatmapset_id}/covers/cover@2x.jpg` }
                    },
                    user: {
                        username: u.username,
                        id: u.id,
                        country_code: u.country,
                        avatar_url: `https://a.gatari.pw/${u.id}`,
                        server: 'gatari'
                    }
                };
            }));
        } catch (e) {
            return [];
        }
    } else if (server === 'droid') {
        try {
            const osuDroidModel = require("./osuDroidModel.js");
            const targetUsername = parsed_args.username[0];
            const droidUser = await osuDroidModel.resolveDroidUser(targetUsername);

            if (!droidUser || !droidUser.Top50Plays || droidUser.Top50Plays.length === 0) return [];

            const u = {
                username: droidUser.Username,
                id: droidUser.UserId,
                country_code: (droidUser.Region || "XX").toUpperCase(),
                avatar_url: osuDroidModel.getAvatarUrl(droidUser.UserId),
                server: 'droid'
            };

            let top1Beatmap = null;
            if (droidUser.Top50Plays[0]?.MapHash) {
                try {
                    const BeatmapModel = require("./BeatmapModel.js");
                    top1Beatmap = await BeatmapModel.lookupBeatmapByMD5(droidUser.Top50Plays[0].MapHash);
                } catch (_) {}
            }

            return returnAndCache(droidUser.Top50Plays.map((s, idx) => {
                const passed = s.MapRank !== "F";
                const modsFormatted = Array.isArray(s.Mods)
                    ? s.Mods.map(m => (typeof m === 'string' ? { acronym: m } : m)).filter(m => m && m.acronym)
                    : [];
                const bInfo = idx === 0 && top1Beatmap ? top1Beatmap : null;
                const coverUrl = bInfo?.beatmapset?.covers?.['cover@2x'] || bInfo?.beatmapset?.covers?.cover || u.avatar_url;
                const bId = bInfo?.id || null;
                const bSetId = bInfo?.beatmapset_id || null;

                const rawFilename = s.Filename || '';
                const diffMatch = rawFilename.match(/\[(.*?)\](?:\.osu)?$/i);
                const parsedVersion = diffMatch ? diffMatch[1] : 'Normal';
                const baseName = rawFilename.replace(/\[.*?\](?:\.osu)?$/i, '').trim();
                let parsedArtist = '';
                let parsedTitle = baseName;
                if (baseName.includes(' - ')) {
                    const splitParts = baseName.split(/\s+-\s+/);
                    parsedArtist = splitParts[0].trim();
                    parsedTitle = splitParts.slice(1).join(' - ').trim();
                }

                const bTitle = bInfo?.beatmapset?.title || parsedTitle || 'Beatmap';
                const bArtist = bInfo?.beatmapset?.artist || parsedArtist || '';
                const bVersion = bInfo?.version || parsedVersion || 'Normal';
                const bDiffRating = bInfo?.difficulty_rating != null ? Number(bInfo.difficulty_rating) : null;

                const n300 = s.MapPerfect || 0;
                const n100 = s.MapGood || 0;
                const n50 = s.MapBad || 0;
                const nMiss = s.MapMiss || 0;
                const totalHits = n300 + n100 + n50 + nMiss;

                return {
                    id: s.ScoreId,
                    accuracy: s.MapAccuracy || 0,
                    passed: passed,
                    rank: s.MapRank || 'A',
                    mods: modsFormatted,
                    droid_mods: s.Mods,
                    max_combo: s.MapCombo || 0,
                    statistics: {
                        perfect: s.MapGeki || 0,
                        great: n300,
                        good: s.MapKatu || 0,
                        ok: n100,
                        meh: n50,
                        miss: nMiss,
                        count_geki: s.MapGeki || 0,
                        count_300: n300,
                        count_katu: s.MapKatu || 0,
                        count_100: n100,
                        count_50: n50,
                        count_miss: nMiss
                    },
                    pp: s.MapPP || 0,
                    total_score: s.MapScore || 0,
                    legacy_total_score: s.MapScore || 0,
                    ended_at: s.PlayedDate || new Date().toISOString(),
                    beatmap: {
                        id: bId,
                        version: bVersion,
                        checksum: s.MapHash,
                        mode: 'osu',
                        beatmapset_id: bSetId,
                        difficulty_rating: bDiffRating,
                        count_circles: bInfo?.count_circles || Math.round(totalHits * 0.75),
                        count_sliders: bInfo?.count_sliders || Math.round(totalHits * 0.25),
                        bpm: bInfo?.bpm,
                        ar: bInfo?.ar,
                        accuracy: bInfo?.accuracy,
                        cs: bInfo?.cs,
                        drain: bInfo?.drain,
                        hp: bInfo?.drain,
                        hit_length: bInfo?.hit_length,
                        total_length: bInfo?.total_length
                    },
                    beatmapset: {
                        id: bSetId,
                        title: bTitle,
                        artist: bArtist,
                        covers: { "cover@2x": coverUrl, "cover": coverUrl }
                    },
                    user: u,
                    _droid_raw_score: s
                };
            }));
        } catch (e) {
            console.error("Error fetching osu!droid top scores:", e);
            return [];
        }
    }

    await OsuUserModel.NewloadToken();

    try {
        let globalToken = null;
        try {
            const tokenData = JSON.parse(fs.readFileSync('./osu_api_extended_token.json', 'utf8'));
            globalToken = tokenData.access_token;
        } catch (err) {
            console.error("Error al leer osu_api_extended_token.json:", err);
        }

        if (!globalToken) {
            throw new Error("No global token available");
        }

        const fetchBest = async (offset) => {
            const urlObj = new URL(`https://osu.ppy.sh/api/v2/users/${parsed_args.username[0]}/scores/best`);
            urlObj.searchParams.append('mode', parsed_args.gamemode || "osu");
            urlObj.searchParams.append('limit', '100');
            urlObj.searchParams.append('offset', offset.toString());

            return osuApiQueue.add(async () => {
                const apiRes = await fetch(urlObj.toString(), {
                    headers: {
                        'Authorization': `Bearer ${globalToken}`,
                        'Content-Type': 'application/json',
                        'x-api-version': '20240728'
                    }
                });

                if (apiRes.ok) {
                    return await apiRes.json();
                } else {
                    throw new Error(`Status ${apiRes.status}`);
                }
            }, 10);
        };

        let result = [];
        const result1 = await fetchBest(0);
        if (!result1 || result1.length < 100) {
            result = result1 || [];
        } else {
            const result2 = await fetchBest(100);
            result = result1.concat(result2 || []);
        }

        if (Array.isArray(result)) {
            result.forEach(normalizeScore);
        }
        return returnAndCache(result);
    } catch (e) {
        console.error("Error fetching top scores via fetch:", e);
        try {
            const result1 = await osuApiQueue.add(() => v2.scores.list({
                type: 'user_best',
                user_id: parsed_args.username[0],
                mode: parsed_args.gamemode || "osu",
                limit: 100,
                offset: 0
            }), 10);

            if (!result1 || result1.length < 100) {
                const res = result1 || [];
                if (Array.isArray(res)) res.forEach(normalizeScore);
                return returnAndCache(res);
            }

            const result2 = await osuApiQueue.add(() => v2.scores.list({
                type: 'user_best',
                user_id: parsed_args.username[0],
                mode: parsed_args.gamemode || "osu",
                limit: 100,
                offset: 100
            }), 10);

            const res = result1.concat(result2 || []);
            if (Array.isArray(res)) res.forEach(normalizeScore);
            return returnAndCache(res);
        } catch (err) {
            console.error("Error al obtener mejores jugadas de Bancho en fallback:", err);
            throw err;
        }
    }
}

/**
 * Obtiene los detalles de una score dada su ID online.
 */
async function getScoreDetails(score_id) {
    await OsuUserModel.NewloadToken();
    try {
        const result = await osuApiQueue.add(() => v2.scores.details({ id: score_id }), 10);
        if (result) normalizeScore(result);
        return result;
    } catch (e) {
        return null;
    }
}

/**
 * Obtiene el resumen de sala/playlist (room_summary) de una score de osu!lazer.
 * Cachea en memoria para evitar consultas repetidas al navegar o alternar modo en .rs.
 */
async function getScoreRoomSummary(scoreId) {
    if (!scoreId) return null;
    const key = String(scoreId);
    if (scoreRoomSummaryCache.has(key)) return scoreRoomSummaryCache.get(key);

    try {
        const osu_token = await OsuUserModel.loadToken();
        if (!osu_token?.access_token) return null;

        const response = await osuApiQueue.add(() => axios.get(`https://osu.ppy.sh/api/v2/scores/${key}`, {
            headers: {
                'Authorization': `Bearer ${osu_token.access_token}`,
                'Accept': 'application/json',
                'x-api-version': '20240728'
            },
            timeout: 5000
        }), 10);

        const summary = response.data?.room_summary || null;
        setWithLimit(scoreRoomSummaryCache, key, summary, 200);
        return summary;
    } catch {
        return null;
    }
}

/**
 * Obtiene la score de un usuario específico en un beatmap específico.
 */
async function getBeatmapUserScore(parsed_args) {
    const osu_token = await OsuUserModel.loadToken();
    const gamemode = parsed_args.gamemode || 'osu';
    const mods = parsed_args.mods || '';
    const beatmapId = parsed_args.beatmap_url;
    const userId = parsed_args.username[0];

    const url = `https://osu.ppy.sh/api/v2/beatmaps/${beatmapId}/scores/users/${userId}`;

    try {
        const response = await osuApiQueue.add(() => axios.get(url, {
            headers: {
                'Authorization': `Bearer ${osu_token.access_token}`,
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'x-api-version': '20240728'
            },
            params: {
                legacy_only: 0,
                mode: gamemode,
                mods: mods
            }
        }), 10);

        if (response.data) normalizeScore(response.data);
        return response.data;
    } catch (error) {
        return null;
    }
}

/**
 * Obtiene la mejor puntuación de un usuario en un beatmap específico pasando por la cola oficial.
 */
async function getUserBeatmapBest(beatmapId, userId, mode = 'osu') {
    await OsuUserModel.NewloadToken();
    try {
        const result = await osuApiQueue.add(() => v2.scores.list({
            type: 'user_beatmap_best',
            beatmap_id: beatmapId,
            user_id: userId,
            mode: mode
        }), 10);
        if (result && result.score) {
            normalizeScore(result.score);
        }
        return result;
    } catch (e) {
        return null;
    }
}

/**
 * Obtiene la jugada pineada de un usuario pasando por la cola oficial de peticiones.
 */
async function fetchPinnedScore(userId, topScores, mode = 'osu', server = 'bancho') {
    if (server !== 'bancho') {
        return topScores && topScores.length > 0 ? topScores[0] : null;
    }

    try {
        const tokenData = await OsuUserModel.loadToken().catch(() => null);
        const token = tokenData?.access_token;

        if (token) {
            const validMode = (mode === 'fruits' || mode === 'catch' || mode === 'ctb') ? 'fruits' : mode;
            const res = await osuApiQueue.add(() => axios.get(`https://osu.ppy.sh/api/v2/users/${userId}/scores/pinned?mode=${validMode}&limit=1`, {
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'x-api-version': '20240728'
                },
                timeout: 5000
            }), 10).catch(() => null);

            if (res && res.data && res.data.length > 0) {
                const rulesetIds = { osu: 0, taiko: 1, fruits: 2, mania: 3 };
                const expectedRuleset = rulesetIds[validMode];
                const matchingPinned = res.data.find(s => {
                    const scoreMode = s?.mode || (s?.ruleset_id !== undefined ? Object.keys(rulesetIds).find(k => rulesetIds[k] === s.ruleset_id) : null);
                    return expectedRuleset === undefined || !scoreMode || scoreMode === validMode;
                });
                if (matchingPinned) {
                    return matchingPinned;
                }
            }
        }
    } catch (err) {
        // Silenciar error y caer a topScores
    }

    return topScores && topScores.length > 0 ? topScores[0] : null;
}

/**
 * Obtiene todas las puntuaciones de un usuario en un beatmap específico (con caché de 30 segundos).
 */
async function getBeatmapUserAllScores(parsed_args) {
    const userId = parsed_args.username[0];
    const beatmapId = parsed_args.beatmap_url;
    const mode = parsed_args.gamemode || 'osu';
    const cacheKey = `${userId}:${beatmapId}:${mode}:${parsed_args.server || 'bancho'}`;

    const cached = userScoresCache.get(cacheKey);
    const now = Date.now();
    if (cached && (now - cached.timestamp) < 30000) {
        return cached.scores;
    }

    if (parsed_args.server === 'droid') {
        const osuDroidModel = require("./osuDroidModel.js");
        const BeatmapModel = require("./BeatmapModel.js");
        let hash = parsed_args.hash;
        let bData = null;
        if (!hash && beatmapId) {
            bData = await BeatmapModel.getBeatmap(beatmapId).catch(() => null);
            hash = bData?.checksum || await BeatmapModel.ensureBeatmapChecksum(bData).catch(() => null);
        }
        if (!hash) return [];

        let targetUid = userId;
        if (!/^\d+$/.test(targetUid)) {
            const resolved = await osuDroidModel.resolveDroidUser(targetUid).catch(() => null);
            if (resolved) targetUid = resolved.UserId;
        }

        const droidScores = await osuDroidModel.searchScore(targetUid, hash).catch(() => []);
        if (!Array.isArray(droidScores) || droidScores.length === 0) return [];

        const normalizedScores = droidScores.map(targetScore => {
            const modsFormatted = Array.isArray(targetScore.mods)
                ? targetScore.mods.map(m => (typeof m === 'string' ? { acronym: m } : m)).filter(m => m && m.acronym)
                : [];
            const coverUrl = bData?.beatmapset?.covers?.['cover@2x'] || bData?.beatmapset?.covers?.cover || null;
            return {
                id: targetScore.id,
                accuracy: targetScore.accuracy || 0,
                passed: targetScore.mark !== 'F',
                rank: targetScore.mark || 'A',
                mods: modsFormatted,
                droid_mods: targetScore.mods,
                max_combo: targetScore.combo || 0,
                statistics: {
                    perfect: targetScore.perfect || 0,
                    great: targetScore.perfect || 0,
                    good: targetScore.good || 0,
                    ok: targetScore.good || 0,
                    meh: targetScore.bad || 0,
                    miss: targetScore.miss || 0,
                    count_300: targetScore.perfect || 0,
                    count_100: targetScore.good || 0,
                    count_50: targetScore.bad || 0,
                    count_miss: targetScore.miss || 0
                },
                pp: targetScore.pp || 0,
                total_score: targetScore.score || 0,
                legacy_total_score: targetScore.score || 0,
                ended_at: targetScore.date ? new Date(targetScore.date * 1000).toISOString() : new Date().toISOString(),
                beatmap: {
                    id: bData?.id || beatmapId,
                    version: bData?.version || 'Normal',
                    checksum: hash,
                    mode: 'osu',
                    beatmapset_id: bData?.beatmapset_id,
                    difficulty_rating: bData?.difficulty_rating != null ? Number(bData.difficulty_rating) : null
                },
                beatmapset: {
                    id: bData?.beatmapset_id,
                    title: bData?.beatmapset?.title || 'Beatmap',
                    artist: bData?.beatmapset?.artist || '',
                    covers: { "cover@2x": coverUrl, "cover": coverUrl }
                },
                _droid_raw_score: targetScore
            };
        });

        userScoresCache.set(cacheKey, { scores: normalizedScores, timestamp: now });
        return normalizedScores;
    }

    await OsuUserModel.NewloadToken();

    let result = [];
    try {
        result = await osuApiQueue.add(() => v2.scores.list({
            type: 'user_beatmap_all',
            user_id: userId,
            beatmap_id: beatmapId,
            mode: mode,
        }), 10);
    } catch (e) {
        const errorStr = e.message || String(e);
        if (errorStr.includes("difficulty couldn't be found") || errorStr.includes("404")) {
            console.log(`[API] Nota: El mapa ${beatmapId} no tiene leaderboard o dificultad oficial en Bancho.`);
        } else {
            console.error("Error al obtener puntuaciones en v2.scores.list:", e);
        }
    }

    // Buscamos también las locales (unranked), por si hay fallidas
    const local_scores = await getUnrankedBeatmapUserAllScores(parsed_args);  

    const allScores = [];
    const seenEndedAt = new Set();

    if (Array.isArray(result)) {
        result.forEach(score => {
            normalizeScore(score);
            allScores.push(score);
            if (score.ended_at) {
                seenEndedAt.add(new Date(score.ended_at).getTime());
            }
        });
    }

    if (Array.isArray(local_scores)) {
        local_scores.forEach(score => {
            normalizeScore(score);
            const time = score.ended_at ? new Date(score.ended_at).getTime() : 0;
            let isDuplicate = false;

            if (time > 0) {
                for (const seenTime of seenEndedAt) {
                    if (Math.abs(seenTime - time) <= 1000) {
                        isDuplicate = true;
                        break;
                    }
                }
            }

            if (!isDuplicate) {
                const match = allScores.find(us => 
                    Number(us.legacy_total_score) === Number(score.legacy_total_score) &&
                    us.max_combo === score.max_combo &&
                    Math.abs((us.accuracy || 0) - (score.accuracy || 0)) < 0.0001
                );
                if (match) {
                    isDuplicate = true;
                }
            }

            if (!isDuplicate) {
                allScores.push(score);
                if (time > 0) {
                    seenEndedAt.add(time);
                }
            }
        });
    }

    setWithLimit(userScoresCache, cacheKey, { scores: allScores, timestamp: now });

    return allScores;
}

/**
 * Obtiene las jugadas recientes usando osu-web.js (usado en comandos antiguos).
 */
async function getRecentScores(parsed_args, limit = 5, page = 0, include_fails = true) {
    const osu_token = await OsuUserModel.loadToken();
    const gamemode = parsed_args.gamemode || 'osu';
    const { Client } = require('osu-web.js');

    try {
        const res = await new Client(osu_token.access_token).users.getUserScores(parsed_args.username[0], 'recent', {
            query: {
                limit: limit,
                mode: gamemode,
                offset: page,
                include_fails: include_fails
            }
        });

        const scoreObj = res[0];
        if (scoreObj) {
            if (Array.isArray(scoreObj)) {
                scoreObj.forEach(normalizeScore);
            } else {
                normalizeScore(scoreObj);
            }
        }
        return scoreObj;
    } catch (e) {
        console.error("Error en getUserScores heredado:", e);
        return null;
    }
}

/**
 * Guarda la puntuación de un usuario en la base de datos (local_scores) si cumple ciertas condiciones.
 */
async function saveUserscore(recent_scores, pre_calculated, force_save = false) {
    normalizeScore(recent_scores);
    const unranked_statuses = new Set(['pending', 'graveyard', 'qualified']);

    const score = {
        "accuracy": recent_scores.accuracy,
        "ended_at": recent_scores.ended_at,
        "legacy_total_score": recent_scores.legacy_total_score,
        "max_combo": recent_scores.max_combo,
        "statistics": recent_scores.statistics,
        "mods": recent_scores.mods || [],
        "passed": recent_scores.passed !== undefined ? recent_scores.passed : true,
        "pp": pre_calculated.pp,
        "rank": recent_scores.rank,
        "started_at": recent_scores.started_at,
        "total_score": recent_scores.total_score,
        "username": recent_scores.user?.username || `User ${recent_scores.user_id}`,
        "map_completion": pre_calculated.map_completion,
        "beatmap_max_combo": pre_calculated.beatmap_max_combo,
        "beatmap_status": recent_scores.beatmap.status,
        "beatmap_id": recent_scores.beatmap.id.toString(),
        "user_id": (recent_scores.user_id || recent_scores.user?.id || '').toString(),
        "country_code": recent_scores.user?.country_code || null,
        "multi_failed": false,
        // Incluir classic_total_score temporalmente para que normalizeScore resuelva legacy_total_score correctamente en jugadores Lazer
        "classic_total_score": recent_scores.classic_total_score || null
    };

    normalizeScore(score);
    // Eliminar campos que no existen en la tabla de Supabase
    delete score.classic_total_score;
    delete score.score;
    delete score.user;

    // Play fallida en multi
    if(!score["passed"] && score["map_completion"] == 1) score.multi_failed = true;

    // Si es una play en un mapa unranked o es una play fallida, o si está forzado a guardar
    if (unranked_statuses.has(recent_scores.beatmap.status) || !score.passed || force_save) {
        const supabase = getSupabaseClient();

        if (!supabase) {
            console.warn("⚠️ Supabase no está conectado.");
            return;
        }

        try {
            // Si es una play fallida
            if (!score.passed) {
                // Buscar si ya existe una score fallida del mismo tipo (solo o multi)
                const { data: existingFails, error: selectError } = await supabase
                    .from('local_scores')
                    .select('*')
                    .eq('beatmap_id', score.beatmap_id)
                    .eq('user_id', score.user_id)
                    .eq('passed', false)
                    .eq('multi_failed', score.multi_failed);

                if (selectError) throw selectError;

                const existingScore = existingFails && existingFails[0];

                if (existingScore) {
                    // Reemplazar si es la misma play (mismo timestamp o misma puntuación) o si es mejor
                    const samePlay = existingScore.ended_at === score.ended_at || 
                                     Number(existingScore.legacy_total_score) === Number(score.legacy_total_score);
                    
                    const isBetter = score.multi_failed ? 
                        (score.pp > existingScore.pp) : 
                        (score.map_completion > existingScore.map_completion);

                    if (samePlay || isBetter) {
                        const { error: updateError } = await supabase
                            .from('local_scores')
                            .update(score)
                            .eq('id', existingScore.id);
                        
                        if (updateError) throw updateError;
                    }
                } else {
                    const { error: insertError } = await supabase
                        .from('local_scores')
                        .insert(score);
                    
                    if (insertError) throw insertError;
                }
            } else {
                // Obtener todas las puntuaciones pasadas existentes
                const { data: existingPassed, error: selectError } = await supabase
                    .from('local_scores')
                    .select('*')
                    .eq('beatmap_id', score.beatmap_id)
                    .eq('user_id', score.user_id)
                    .eq('passed', true);

                if (selectError) throw selectError;

                let exactDuplicate = null;
                if (existingPassed && existingPassed.length > 0) {
                    const time = score.ended_at ? new Date(score.ended_at).getTime() : 0;
                    exactDuplicate = existingPassed.find(existing => {
                        const exTime = existing.ended_at ? new Date(existing.ended_at).getTime() : 0;
                        const isSameTime = time > 0 && exTime > 0 && Math.abs(exTime - time) <= 1000;
                        
                        const isSameStats = Number(existing.legacy_total_score) === Number(score.legacy_total_score) &&
                                            existing.max_combo === score.max_combo &&
                                            Math.abs((existing.accuracy || 0) - (score.accuracy || 0)) < 0.0001;
                        
                        // Si tienen tiempos válidos y difieren por más de 5 segundos, son jugadas distintas
                        if (time > 0 && exTime > 0 && Math.abs(exTime - time) > 5000) {
                            return false;
                        }
                        
                        return isSameTime || isSameStats;
                    });
                }

                if (exactDuplicate) {
                    // Si es la misma play exacta, actualizamos sus campos (por si hay mejores cálculos de PP, etc.)
                    const { error: updateError } = await supabase
                        .from('local_scores')
                        .update(score)
                        .eq('id', exactDuplicate.id);
                    
                    if (updateError) throw updateError;
                } else {
                    // Si no es la misma play exacta, la insertamos como una nueva play
                    const { error: insertError } = await supabase
                        .from('local_scores')
                        .insert(score);
                    
                    if (insertError) throw insertError;
                }
            }
        } catch (err) {
            console.error('❌ Error al guardar score en Supabase:', err.message);
        }
    }
}

async function getNewBeatmapUserScores(beatmapId, usersArray, gamemode = 'osu', forceUpdate = false, logger = null, beatmapMetadata = null, isLazerMode = false, isBackground = false) {
    const key = `${beatmapId}_${gamemode}`;
    if (!forceUpdate && activeGapPromises.has(key)) {
        if (logger) logger.process(`Deduplicador: Ya existe una consulta de gap en curso para el mapa ${beatmapId}. Esperando resolución...`);
        try {
            await activeGapPromises.get(key);
        } catch (e) {
            console.error(`[GAP-DEDUPLICATOR] La consulta en progreso para ${beatmapId} falló:`, e);
        }
        if (logger) logger.process(`Deduplicador: Consulta en curso finalizada. Cargando datos desde caché.`);
        return getNewBeatmapUserScores(beatmapId, usersArray, gamemode, false, logger, beatmapMetadata, isLazerMode, isBackground);
    }

    let resolveActivePromise;
    if (!forceUpdate) {
        const p = new Promise(resolve => { resolveActivePromise = resolve; });
        activeGapPromises.set(key, p);
    }

    try {
        const result = await _getNewBeatmapUserScores(beatmapId, usersArray, gamemode, forceUpdate, logger, beatmapMetadata, isLazerMode, isBackground);
        return result;
    } finally {
        if (resolveActivePromise) resolveActivePromise();
        if (!forceUpdate) activeGapPromises.delete(key);
    }
}

async function _getNewBeatmapUserScores(beatmapId, usersArray, gamemode = 'osu', forceUpdate = false, logger = null, beatmapMetadata = null, isLazerMode = false, isBackground = false) {
    await OsuUserModel.NewloadToken();
    const scores = new Collection();
    const reqPriority = isBackground ? 0 : 5;

    const cacheDir = path.join(process.cwd(), 'db/local/gap_cache');
    const cacheFile = path.join(cacheDir, `${beatmapId}_${gamemode}.json`);

    const key = `${beatmapId}_${gamemode}`;
    const nowTime = Date.now();
    let cachedData = { updated_at: 0, scores: {} };

    const inMemoryEntry = gapDiskCacheInMemory.get(key);
    if (inMemoryEntry && (nowTime - inMemoryEntry.timestamp) < GAP_DISK_CACHE_TTL && !forceUpdate) {
        cachedData = inMemoryEntry.data;
    } else if (fs.existsSync(cacheFile) && !forceUpdate) {
        try {
            cachedData = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
            setWithLimit(gapDiskCacheInMemory, key, { data: cachedData, timestamp: nowTime });
        } catch (e) {
            console.error("Error al leer cache de gap:", e);
        }
    }

    const metadata = beatmapMetadata || await BeatmapModel.getBeatmap(beatmapId);
    const needsPP = metadata && (metadata.status === 'loved' || metadata.status === 'qualified');

    const supabase = getSupabaseClient();

    // Obtener la pool de tokens desde la caché en memoria (0 ms si ya cargó en segundo plano)
    let poolData = cachedTokenPool.length > 0
        ? { tokenPool: cachedTokenPool, tokenCountryCodes: cachedTokenCountryCodes }
        : await refreshTokenPool(false);

    const tokenCountryCodes = poolData.tokenCountryCodes || {};
    let tokenPool = poolData.tokenPool || [];
    let dbScores = null;

    if (supabase && !forceUpdate) {
        try {
            const { data: scoresData, error: scoresError } = await supabase
                .from('local_scores')
                .select('*')
                .eq('beatmap_id', beatmapId.toString());

            if (!scoresError && scoresData) {
                dbScores = scoresData;
            }
        } catch (e) {
            console.error("[GAP] Error al consultar local_scores en Supabase:", e);
        }
    }

    if (dbScores && !forceUpdate) {
        try {
            // Agrupar por usuario y elegir la mejor play pasada (o la más reciente si no hay pasadas)
            const dbByUser = {};
            const knownCountryCodes = {};
            for (const row of dbScores) {
                const uId = row.user_id.toString();
                if (!dbByUser[uId]) dbByUser[uId] = [];
                dbByUser[uId].push(row);
                if (row.country_code) {
                    knownCountryCodes[uId] = row.country_code;
                }
            }

            for (const uId in dbByUser) {
                const rows = dbByUser[uId];
                // Priorizar plays pasadas sobre fallidas
                const passedRows = rows.filter(r => r.passed !== false);
                const bestRow = passedRows.length > 0
                    ? passedRows.reduce((a, b) => (Number(a.pp || 0) > Number(b.pp || 0) ? a : b))
                    : rows.reduce((a, b) => (new Date(a.ended_at).getTime() > new Date(b.ended_at).getTime() ? a : b));

                const row = bestRow;

                // Intentar recuperar el country_code faltante
                if (!row.country_code && knownCountryCodes[uId]) {
                    row.country_code = knownCountryCodes[uId];
                }
                if (!row.country_code && tokenCountryCodes[uId]) {
                    row.country_code = tokenCountryCodes[uId];
                }

                // Saltar scores claramente inválidas (legacy y total son 0, no tiene datos útiles de score)
                const hasValidScore = Number(row.legacy_total_score || 0) > 0 || Number(row.total_score || 0) > 0;
                if (!hasValidScore && row.passed !== false) {
                    // Score inválida (Lazer guardada sin classic_total_score), no usarla como caché
                    continue;
                }
                const rowEndedAtTime = new Date(row.ended_at).getTime();
                const existing = cachedData.scores[uId];
                const cachedEndedAtTime = existing ? new Date(existing.ended_at || 0).getTime() : 0;
                
                let shouldReplace = false;
                if (!existing || existing.noScore === true) {
                    shouldReplace = true;
                } else {
                    const rowPassed = row.passed !== false;
                    const existingPassed = existing.passed !== false;

                    if (rowPassed && !existingPassed) {
                        shouldReplace = true;
                    } else if (!rowPassed && existingPassed) {
                        shouldReplace = false;
                    } else {
                        // Ambos pasaron o ambos fallaron
                        if (rowPassed) {
                            // Ambos pasaron: comparar por pp o score según el estado del mapa
                            const isLoved = metadata && metadata.status === 'loved';
                            if (isLoved) {
                                const rowScore = Number(row.legacy_total_score || row.total_score || 0);
                                const existingScore = Number(existing.legacy_total_score || existing.total_score || 0);
                                shouldReplace = rowScore > existingScore;
                            } else {
                                const rowPP = Number(row.pp || 0);
                                const existingPP = Number(existing.pp || 0);
                                shouldReplace = rowPP > existingPP;
                            }
                        } else {
                            // Ambos fallaron: comparar por map_completion o combo
                            const rowCompletion = Number(row.map_completion || 0);
                            const existingCompletion = Number(existing.map_completion || 0);
                            if (rowCompletion !== existingCompletion) {
                                shouldReplace = rowCompletion > existingCompletion;
                            } else {
                                shouldReplace = rowEndedAtTime > cachedEndedAtTime;
                            }
                        }
                    }
                }
                
                if (shouldReplace) {
                    const isLazer = (Number(row.total_score) > 0 && Number(row.legacy_total_score) > 0 && Number(row.total_score) !== Number(row.legacy_total_score));
                    const mappedScore = {
                        id: Number(row.id),
                        accuracy: row.accuracy,
                        ended_at: row.ended_at,
                        started_at: row.started_at,
                        legacy_total_score: Number(row.legacy_total_score),
                        total_score: Number(row.total_score),
                        max_combo: row.max_combo,
                        statistics: row.statistics || {},
                        mods: row.mods || [],
                        passed: row.passed,
                        pp: row.pp,
                        rank: row.rank,
                        map_completion: row.map_completion,
                        build_id: row.build_id || (isLazer ? 1 : null),
                        is_lazer: isLazer,
                        beatmap: {
                            id: Number(row.beatmap_id),
                            status: row.beatmap_status
                        },
                        user: {
                            id: Number(row.user_id),
                            username: row.username,
                            country_code: row.country_code
                        },
                        user_id: Number(row.user_id),
                        // Si le falta country_code, marcar como expirado para que la API lo refresque
                        fetched_at: row.country_code ? new Date(row.created_at).getTime() : 0
                    };
                    normalizeScore(mappedScore);
                    cachedData.scores[uId] = mappedScore;
                }
            }
        } catch (err) {
            console.error("[GAP] Error al mezclar cache de Supabase en getNewBeatmapUserScores:", err);
        }
    }

    let tokenIndex = 0;

    if (tokenPool.length > 0 && logger) {
        logger.process(`Pool de tokens OAuth cargada con ${tokenPool.length} tokens activos.`);
    }

    let mapInstance = null;
    let cacheModified = false;
    let processedCount = 0;
    let errorCount = 0;
    let rateLimitCount = 0;

    try {
        if (needsPP) {
            try {
                mapInstance = await BeatmapModel.getBeatmap_osu(metadata.beatmapset_id, metadata.id, metadata);
            } catch (e) {
                console.error("[GAP] Error al cargar el beatmap para el cálculo de PP:", e);
            }
        }

        const usersToFetch = [];
        const now = Date.now();
        const CACHE_TTL = 24 * 60 * 60 * 1000; // 24 horas

        // Poblamos con los scores cacheados válidos
        for (const user of usersArray) {
            const cachedScore = cachedData.scores[user.osu_id];
            if (cachedScore) {
                if (!cachedScore.country_code && tokenCountryCodes[user.osu_id.toString()]) {
                    cachedScore.country_code = tokenCountryCodes[user.osu_id.toString()];
                    cacheModified = true;
                }
                if (!cachedScore.user) {
                    cachedScore.user = {};
                }
                if (!cachedScore.user.country_code && tokenCountryCodes[user.osu_id.toString()]) {
                    cachedScore.user.country_code = tokenCountryCodes[user.osu_id.toString()];
                    cacheModified = true;
                }
                normalizeScore(cachedScore);
            }
            let isFresh = false;
            if (cachedScore) {
                const fetchedAt = cachedScore.fetched_at || cachedData.updated_at || 0;
                isFresh = (now - fetchedAt < CACHE_TTL) && !forceUpdate;
            }
            if (cachedScore && isFresh) {
                if (cachedScore.noScore !== true) {
                    // Si necesita PP y no lo tiene, lo calculamos
                    if (mapInstance && (cachedScore.pp === undefined || cachedScore.pp === null || cachedScore.pp === 0)) {
                        try {
                            const ppResult = calculatePP(cachedScore, mapInstance);
                            cachedScore.pp = ppResult.pp;
                            cachedData.scores[user.osu_id] = cachedScore;
                            cacheModified = true;
                        } catch (err) {
                            console.error(`[GAP] Error al calcular el PP para el usuario en caché ${user.osu_id}:`, err);
                        }
                    }
                    scores.set(user.osu_id.toString(), cachedScore);
                }
            } else {
                usersToFetch.push(user);
            }
        }

        if (logger) {
            const cachedCount = usersArray.length - usersToFetch.length;
            if (cachedCount > 0) {
                logger.process(`Caché: Usando puntuaciones de ${cachedCount} usuarios (recientes)`);
            }
            if (usersToFetch.length > 0) {
                logger.process(`Consultando osu! API para ${usersToFetch.length} usuarios (faltantes o expirados)`);
            }
        }

        if (usersToFetch.length > 0) {
            let supporterToken = null;
            let supporterUsername = null;

            if (!forceUpdate) {
                if (process.env.OWNER_ID) {
                    try {
                        const tokenRecord = await OsuUserModel.getOAuthTokenRecord(process.env.OWNER_ID);
                        if (tokenRecord) {
                            const validToken = await OsuUserModel.getValidTokenForUser(process.env.OWNER_ID);
                            if (validToken) {
                                supporterToken = validToken;
                                supporterUsername = tokenRecord.username;
                            }
                        }
                    } catch (e) {
                        console.error("[GAP] Error al buscar token del owner:", e);
                    }
                }
            }

            let apiFriendScores = [];
            let useOptimization = false;

            if (supporterToken) {
                if (logger) logger.process(`[GAP] Intentando optimización usando el token de supporter de ${supporterUsername}`);
                try {
                    const legacyOnlyVal = isLazerMode ? 0 : 1;
                    const url = `https://osu.ppy.sh/api/v2/beatmaps/${beatmapId}/scores?mode=${gamemode}&type=friend&legacy_only=${legacyOnlyVal}`;
                    const response = await osuApiQueue.add(() => axios.get(url, {
                        headers: {
                            'Authorization': `Bearer ${supporterToken}`,
                            'Content-Type': 'application/json',
                            'x-api-version': '20240728'
                        }
                    }), 0);
                    apiFriendScores = response.data?.scores || response.data || [];
                    useOptimization = true;
                } catch (e) {
                    console.error("[GAP] Error al obtener amigos de la API (es posible que el token no tenga supporter o esté inactivo):", e.message || e);
                }
            }

            if (useOptimization) {
                if (logger) logger.process(`[GAP] Optimizando consulta con éxito usando la lista de amigos del supporter`);
                for (const user of usersToFetch) {
                    const uId = user.osu_id.toString();
                    const apiScore = apiFriendScores.find(s => s.user_id?.toString() === uId || (s.user && s.user.id?.toString() === uId));
                    if (apiScore) {
                        normalizeScore(apiScore);
                        delete apiScore.beatmap;
                        delete apiScore.beatmapset;

                        if (mapInstance && (apiScore.pp === undefined || apiScore.pp === null || apiScore.pp === 0)) {
                            try {
                                const ppResult = calculatePP(apiScore, mapInstance);
                                apiScore.pp = ppResult.pp;
                            } catch (err) {
                                console.error(`[GAP] Error al calcular el PP para el usuario en listado de amigos ${user.osu_id}:`, err);
                            }
                        }

                        apiScore.fetched_at = Date.now();
                        scores.set(uId, apiScore);
                        cachedData.scores[user.osu_id] = apiScore;
                        cacheModified = true;
                        processedCount++;

                        const beatmap_max_combo = mapInstance ? (mapInstance.maxCombo || 0) : 0;
                        const map_completion = calculateMapCompletion(apiScore, mapInstance, beatmap_max_combo, apiScore.mode);

                        const pre_calculated = {
                            pp: apiScore.pp,
                            beatmap_max_combo,
                            map_completion
                        };

                        const scoreToSave = {
                            ...apiScore,
                            beatmap: {
                                id: beatmapId,
                                status: metadata?.status || 'ranked'
                            },
                            user: {
                                username: apiScore.user?.username || user.username || `User ${user.osu_id}`,
                                country_code: apiScore.user?.country_code || null
                            },
                            user_id: user.osu_id
                        };

                        saveUserscore(scoreToSave, pre_calculated, true).catch(err => {
                            console.error(`[GAP] Error al guardar score de user ${user.osu_id} en Supabase:`, err);
                        });
                    } else {
                        // Si no está en el listado de amigos de la API:
                        // Conservamos el score de la base de datos local (cargado en cachedData.scores), si existe.
                        const existingScore = cachedData.scores[user.osu_id];
                        if (existingScore && existingScore.noScore !== true) {
                            if (mapInstance && (existingScore.pp === undefined || existingScore.pp === null || existingScore.pp === 0)) {
                                try {
                                    const ppResult = calculatePP(existingScore, mapInstance);
                                    existingScore.pp = ppResult.pp;
                                } catch (err) {
                                    console.error(`[GAP] Error al calcular el PP para el usuario en caché ${user.osu_id}:`, err);
                                }
                            }
                            existingScore.fetched_at = Date.now();
                            cachedData.scores[user.osu_id] = existingScore;
                            cacheModified = true;
                            scores.set(uId, existingScore);
                        } else {
                            // Si tampoco tiene score en la BD local ni en amigos de la API, marcar como noScore
                            cachedData.scores[user.osu_id] = { noScore: true, fetched_at: Date.now() };
                            cacheModified = true;
                        }
                        processedCount++;
                    }
                }
            } else {
                const concurrencyLimit = Math.max(25, tokenPool.length);
                const chunkTokensUsed = [];
                let nextIndex = 0;
                let lastLogTime = 0;
                let lastRequestTime = 0;
                const delayBetweenRequests = 90; // Espaciado mínimo de 90ms entre inicios de peticiones para evitar 429 por IP (burst limit)

                const executeWorker = async () => {
                    while (nextIndex < usersToFetch.length) {
                        const user = usersToFetch[nextIndex++];
                        if (!user) break;

                        const nowLaunch = Date.now();
                        const timeToWait = Math.max(0, lastRequestTime + delayBetweenRequests - nowLaunch);
                        lastRequestTime = nowLaunch + timeToWait;
                        if (timeToWait > 0) {
                            await new Promise(resolve => setTimeout(resolve, timeToWait));
                        }

                        try {
                            let result = null;
                            let success = false;
                            let useBotToken = false;
                            let tokenName = 'Bot';

                            if (tokenPool.length > 0) {
                                const tokenObj = tokenPool[tokenIndex % tokenPool.length];
                                tokenIndex++;
                                const token = tokenObj.token;
                                tokenName = tokenObj.username;
                                chunkTokensUsed.push(tokenName);

                                try {
                                    const url = `https://osu.ppy.sh/api/v2/beatmaps/${beatmapId}/scores/users/${user.osu_id}?mode=${gamemode}`;
                                    const response = await osuApiQueue.add(() => axios.get(url, {
                                        headers: {
                                            'Authorization': `Bearer ${token}`,
                                            'Content-Type': 'application/json',
                                            'Accept': 'application/json',
                                            'x-api-version': '20240728'
                                        }
                                    }), reqPriority);
                                    result = response.data;
                                    success = true;
                                } catch (error) {
                                    const status = error.response?.status;
                                    if (status === 404) {
                                        result = null;
                                        success = true;
                                    } else {
                                        const errorMsg = error.response?.data ? ` | Detalles: ${JSON.stringify(error.response.data)}` : '';
                                        console.warn(`[GAP] Petición fallida para user_id ${user.osu_id} con token de la pool (${tokenName}) (estado ${status})${errorMsg}. Reintentando con token del bot...`);
                                        useBotToken = true;
                                    }
                                }
                            } else {
                                useBotToken = true;
                            }

                            if (useBotToken && !success) {
                                try {
                                    result = await osuApiQueue.add(() => v2.scores.list({
                                        type: 'user_beatmap_best',
                                        beatmap_id: beatmapId,
                                        user_id: user.osu_id,
                                        mode: gamemode
                                    }), reqPriority);
                                    success = true;
                                } catch (error) {
                                    throw error;
                                }
                            }

                            if (success) {
                                processedCount++;
                                if (result && result.score) {
                                    normalizeScore(result.score);
                                    delete result.score.beatmap;
                                    delete result.score.beatmapset;

                                    if (mapInstance && (result.score.pp === undefined || result.score.pp === null || result.score.pp === 0)) {
                                        try {
                                            const ppResult = calculatePP(result.score, mapInstance);
                                            result.score.pp = ppResult.pp;
                                        } catch (err) {
                                            console.error(`[GAP] Error al calcular el PP para el usuario ${user.osu_id}:`, err);
                                        }
                                    }

                                    result.score.fetched_at = Date.now();
                                    scores.set(user.osu_id.toString(), result.score);
                                    cachedData.scores[user.osu_id] = result.score;
                                    cacheModified = true;

                                    const scoreObj = result.score;
                                    const beatmap_max_combo = mapInstance ? (mapInstance.maxCombo || 0) : 0;
                                    const map_completion = calculateMapCompletion(scoreObj, mapInstance, beatmap_max_combo, scoreObj.mode);

                                    const pre_calculated = {
                                        pp: scoreObj.pp,
                                        beatmap_max_combo: beatmap_max_combo,
                                        map_completion: map_completion
                                    };

                                    const scoreToSave = {
                                        ...scoreObj,
                                        beatmap: {
                                            id: beatmapId,
                                            status: metadata?.status || 'ranked'
                                        },
                                        user: {
                                            username: scoreObj.user?.username || user.username || `User ${user.osu_id}`,
                                            country_code: scoreObj.user?.country_code || null
                                        },
                                        user_id: user.osu_id
                                    };

                                    saveUserscore(scoreToSave, pre_calculated, true).catch(err => {
                                        console.error(`[GAP] Error al guardar score de user ${user.osu_id} en Supabase:`, err);
                                    });
                                } else {
                                    cachedData.scores[user.osu_id] = { noScore: true, fetched_at: Date.now() };
                                    cacheModified = true;
                                }
                            }
                        } catch (error) {
                            processedCount++;
                            errorCount++;
                            const status = error.status || error.response?.status;
                            const errorMsg = error.message || error;
                            const isNoScoreError = (typeof errorMsg === 'string' && (errorMsg.includes('empty error') || errorMsg.includes('404') || errorMsg.toLowerCase().includes('not found'))) || status === 404;

                            if (status === 429) {
                                rateLimitCount++;
                            } else if (isNoScoreError) {
                                cachedData.scores[user.osu_id] = { noScore: true, fetched_at: Date.now() };
                                cacheModified = true;
                            } else {
                                if (status !== 429) {
                                    console.error(`[GAP] Error de conexión/servidor al obtener score de osu_id ${user.osu_id}:`, errorMsg);
                                }
                            }
                        }

                        const now = Date.now();
                        if (logger && (processedCount % 10 === 0 || processedCount === usersToFetch.length || now - lastLogTime > 1500)) {
                            lastLogTime = now;
                            let errorDetails = errorCount > 0 ? ` | Errores: ${errorCount}` : "";
                            if (rateLimitCount > 0) {
                                errorDetails += ` (429 RateLimit: ${rateLimitCount})`;
                            }
                            logger.process(`Progreso API: ${processedCount}/${usersToFetch.length} procesados${errorDetails}`);
                        }
                    }
                };

                const workers = [];
                const activeWorkers = Math.min(concurrencyLimit, usersToFetch.length);
                for (let w = 0; w < activeWorkers; w++) {
                    workers.push(executeWorker());
                }
                await Promise.all(workers);
            }
        }

        if (errorCount > 0) {
            const noScoreCount = errorCount - rateLimitCount;
            const limitStr = rateLimitCount > 0 ? `, ${rateLimitCount} rate limit (429)` : "";
            console.log(`[GAP] Sincronización finalizada: ${usersToFetch.length} consultados. ${noScoreCount} no tienen score registrada${limitStr}.`);
        }

        // Guardar la caché actualizada si hubo cambios
        if (cacheModified) {
            try {
                if (!fs.existsSync(cacheDir)) {
                    fs.mkdirSync(cacheDir, { recursive: true });
                }
                cachedData.updated_at = Date.now();
                fs.writeFileSync(cacheFile, JSON.stringify(cachedData, null, 2), 'utf8');
                setWithLimit(gapDiskCacheInMemory, key, { data: cachedData, timestamp: Date.now() });
            } catch (e) {
                console.error("Error al guardar cache de gap:", e);
            }
        }

    } finally {
        if (mapInstance) {
            try {
                mapInstance.free();
            } catch (e) {
                console.error("[GAP] Error freeing mapInstance:", e);
            }
        }
    }

    const unrankedScores = await getUnrankedUserScores(beatmapId, gamemode, usersArray);

    for (const [userId, score] of unrankedScores.entries()) {
        if (!scores.has(userId)) {
            scores.set(userId, score);
        }
    }

    if (logger) {
        let completionMsg = `Sincronización de scores completada. Total: ${scores.size} jugadas.`;
        if (errorCount > 0) {
            completionMsg += ` (Hubo ${errorCount} errores de conexión/rate limit)`;
        }
        logger.process(completionMsg);
    }

    return scores;
}

async function getUnrankedUserScores(beatmapId, gamemode = 'osu', usersArray = null) {
    const userScores = new Collection();
    const tokenCountryCodes = {};

    // 1. Intentar consultar Supabase si está disponible
    try {
        const supabase = getSupabaseClient();

        if (supabase) {
            const [scoresRes, tokensRes] = await Promise.all([
                supabase
                    .from('local_scores')
                    .select('*')
                    .eq('beatmap_id', beatmapId.toString()),
                supabase
                    .from('oauth_tokens')
                    .select('osu_id, country_code')
            ]);

            if (tokensRes && !tokensRes.error && tokensRes.data) {
                for (const row of tokensRes.data) {
                    if (row.osu_id && row.country_code) {
                        tokenCountryCodes[row.osu_id.toString()] = row.country_code;
                    }
                }
            }

            if (scoresRes.error) {
                console.error('❌ Error obteniendo scores locales de Supabase:', scoresRes.error.message);
            } else if (scoresRes.data && scoresRes.data.length > 0) {
                const data = scoresRes.data;
                // Agrupar todas las jugadas por user_id y recolectar códigos de país conocidos
                const tempUserScores = {};
                const knownCountryCodes = {};
                for (const row of data) {
                    const uId = row.user_id.toString();
                    if (!tempUserScores[uId]) tempUserScores[uId] = [];
                    tempUserScores[uId].push(normalizeScore(row));
                    if (row.country_code) {
                        knownCountryCodes[uId] = row.country_code;
                    }
                }

                const allowedOsuIds = usersArray ? new Set(usersArray.map(u => u.osu_id.toString())) : null;

                // Elegir la mejor play de cada usuario
                for (const uId in tempUserScores) {
                    if (allowedOsuIds && !allowedOsuIds.has(uId)) {
                        continue;
                    }
                    const scoresList = tempUserScores[uId];
                    const best = scoresList.reduce((a, b) => (Number(a.total_score || a.legacy_total_score || 0) > Number(b.total_score || b.legacy_total_score || 0) ? a : b));
                    
                    // Rellenar country_code si le falta
                    if (!best.country_code) {
                        best.country_code = knownCountryCodes[uId] || tokenCountryCodes[uId] || null;
                    }
                    if (!best.user) {
                        best.user = {};
                    }
                    if (!best.user.country_code) {
                        best.user.country_code = best.country_code;
                    }

                    userScores.set(uId, best);
                }
            }
        }
    } catch (error) {
        console.error('Error obteniendo scores locales de Supabase en getUnrankedUserScores:', error);
    }

    // 2. Mezclar/complementar con las scores locales físicas si existen
    const scoresPath = path.join(process.cwd(), 'db/local/scores', `${beatmapId}`);
    if (fs.existsSync(scoresPath)) {
        try {
            const userFolders = fs.readdirSync(scoresPath).filter(f => fs.statSync(path.join(scoresPath, f)).isDirectory());

            for (const userId of userFolders) {
                const folderPath = path.join(scoresPath, userId);
                const files = fs.readdirSync(folderPath).filter(f => f.endsWith('.json'));
                const localList = [];

                for (const file of files) {
                    const filePath = path.join(folderPath, file);
                    try {
                        const data = JSON.parse(fs.readFileSync(filePath));
                        localList.push(data);
                    } catch (e) {
                        console.error(`Error leyendo ${filePath}:`, e);
                    }
                }

                if (localList.length > 0) {
                    const bestLocal = localList.reduce((a, b) => (Number(a.total_score || a.legacy_total_score || a.score || 0) > Number(b.total_score || b.legacy_total_score || b.score || 0) ? a : b));
                    const uId = userId.toString();
                    const normalizedLocal = normalizeScore(bestLocal);
                    
                    if (!normalizedLocal.country_code) {
                        normalizedLocal.country_code = tokenCountryCodes[uId] || null;
                    }
                    if (!normalizedLocal.user) {
                        normalizedLocal.user = {};
                    }
                    if (!normalizedLocal.user.country_code) {
                        normalizedLocal.user.country_code = normalizedLocal.country_code;
                    }

                    // Si ya existe de Supabase, quedarnos con la de mayor total_score
                    if (userScores.has(uId)) {
                        const existing = userScores.get(uId);
                        if (Number(normalizedLocal.total_score) > Number(existing.total_score)) {
                            userScores.set(uId, normalizedLocal);
                        }
                    } else {
                        userScores.set(uId, normalizedLocal);
                    }
                }
            }
        } catch (e) {
            console.error("Error al leer scores locales físicas:", e);
        }
    }

    return userScores;
}

async function triggerBackgroundGapCache(message, beatmapId, gamemode = 'osu') {
    try {
        const supabase = getSupabaseClient();
        if (!supabase) return;

        const guildId = message.guild ? message.guild.id : null;
        if (!guildId) return;

        const linkedUsers = await OsuUserModel.getLinkedUsers({ guildId, guild: message.guild });
        if (!linkedUsers || linkedUsers.length === 0) return;

        const targetMode = gamemode || 'osu';
        const filteredUsers = linkedUsers.filter(user => {
            if (targetMode !== 'osu' && linkedUsers.length <= 30) {
                return true;
            }
            const userMode = user.main_gamemode || 'osu';
            return userMode === targetMode;
        });

        const usersArray = filteredUsers.map(user => ({
            id: user.discord_id,
            osu_id: user.osu_id,
            main_gamemode: user.main_gamemode
        }));

        if (usersArray.length === 0) return;

        getNewBeatmapUserScores(beatmapId, usersArray, gamemode, false, null, null, false, true)
            .then(() => {
                console.log(`[BG-GAP] Caché de gap completado para el mapa ${beatmapId} (${usersArray.length} usuarios).`);
            })
            .catch(err => {
                console.error(`[BG-GAP] Error en la ejecución de cache de gap:`, err);
            });

    } catch (err) {
        console.error(`[BG-GAP] Error al inicializar el proceso en segundo plano:`, err);
    }
}

async function handlePredictivePreload(discordId, beatmapId, gamemode = 'osu', message = null) {
    if (!discordId) return;

    let cleanBeatmapId = beatmapId;
    if (beatmapId && typeof beatmapId === 'string' && (beatmapId.includes('osu.ppy.sh') || beatmapId.includes('#'))) {
        const match = /#(?:osu|taiko|fruits|mania)\/(\d+)|osu\.ppy\.sh\/b(?:eatmaps)?\/(\d+)/i.exec(beatmapId);
        if (match) {
            cleanBeatmapId = match[1] || match[2];
        }
    }

    const now = Date.now();
    let userState = userPreloadRegistry.get(discordId);

    // Si no existe, expiró o cambió de mapa, inicializamos el estado
    if (!userState || (now - userState.timestamp) > PRELOAD_REGISTRY_TTL || (cleanBeatmapId && userState.beatmapId !== cleanBeatmapId)) {
        userState = {
            beatmapId: cleanBeatmapId || null,
            stages: new Set(),
            timestamp: now
        };
        setWithLimit(userPreloadRegistry, discordId, userState, 150);
    } else {
        userState.timestamp = now; // Refrescar vigencia
        if (cleanBeatmapId && !userState.beatmapId) {
            userState.beatmapId = cleanBeatmapId;
        }
    }

    // FASE 1: Precarga de Beatmap (.osu) y Caché de Gap
    if (userState.beatmapId && !userState.stages.has('beatmap_and_gap')) {
        userState.stages.add('beatmap_and_gap');
        triggerBackgroundOsuPreload(null, userState.beatmapId, gamemode, message);
    }

    // FASE 2: Precarga de Perfil de Usuario y Top Scores
    if (!userState.stages.has('profile_and_top')) {
        userState.stages.add('profile_and_top');
        triggerBackgroundOsuPreload(discordId, null, gamemode, message);
    }
}

async function triggerBackgroundOsuPreload(discordId, beatmapId, gamemode = 'osu', message = null) {
    try {
        Promise.resolve().then(async () => {
            // 1. Precarga del Beatmap y del archivo .osu
            if (beatmapId) {
                try {
                    const mapMeta = await BeatmapModel.getBeatmap(beatmapId);
                    if (mapMeta && mapMeta.beatmapset_id) {
                        await BeatmapModel.downloadBeatmapOsuFile(mapMeta.beatmapset_id, beatmapId, mapMeta);
                        console.log(`[BG-PRELOAD] Mapa precargado: ${beatmapId}`);

                        // Precargar únicamente el mapa y metadata, evitando saturar cuota con gap en cada link/comando
                    }
                } catch (err) {
                    console.error(`[BG-PRELOAD] Error al precargar beatmap ${beatmapId}:`, err);
                }
            }

            // 2. Precarga del Perfil de Usuario y mejores puntuaciones (Top 100)
            if (discordId) {
                try {
                    const supabase = getSupabaseClient();
                    if (supabase) {
                        const { data: userRecord, error } = await supabase
                            .from('users')
                            .select('osu_id, username, main_gamemode')
                            .eq('discord_id', discordId)
                            .maybeSingle();

                        if (!error && userRecord && userRecord.username) {
                            const osuUsername = userRecord.username;
                            const targetMode = gamemode || userRecord.main_gamemode || 'osu';
                            const targetServer = 'bancho';

                            const dummyArgs = {
                                username: [osuUsername],
                                gamemode: targetMode,
                                server: targetServer
                            };

                            await Promise.all([
                                OsuUserModel.getOsuUser(dummyArgs).catch(e => console.error(`[BG-PRELOAD] Error al precargar perfil de ${osuUsername}:`, e)),
                                getUserTopScores(dummyArgs).catch(e => console.error(`[BG-PRELOAD] Error al precargar top scores de ${osuUsername}:`, e))
                            ]);
                            console.log(`[BG-PRELOAD] Perfil/top precargado: ${osuUsername}`);
                        }
                    }
                } catch (err) {
                    console.error(`[BG-PRELOAD] Error al precargar perfil del usuario discord ${discordId}:`, err);
                }
            }
        });
    } catch (err) {
        console.error(`[BG-PRELOAD] Error general en triggerBackgroundOsuPreload:`, err);
    }
}

// ponytail: Precarga de .c y .gap desactivada para evitar llamadas a la API y sobrecarga en segundo plano al lanzar .rs
async function triggerBackgroundRecentPreload(message, recentScore, parsed_args) {
    return;
}

function calculateNoChokeRank(stats, mods, mode = 'osu') {
    const hasHDorFL = mods && mods.some(m => {
        const acronym = typeof m === 'object' ? m.acronym : m;
        return acronym === 'HD' || acronym === 'FL';
    });

    const great = stats.great || 0;
    const ok = stats.ok || 0;
    const meh = stats.meh || 0;
    const miss = stats.miss || 0;
    const perfect = stats.perfect || 0;
    const good = stats.good || 0;

    if (mode === 'osu' || mode === 0) {
        const total = great + ok + meh + miss;
        if (total === 0) return "S";
        
        const ratio300 = great / total;
        const ratio50 = meh / total;

        if (ratio300 === 1.0) {
            return hasHDorFL ? "XH" : "X";
        }
        if (ratio300 > 0.90 && ratio50 <= 0.01 && miss === 0) {
            return hasHDorFL ? "SH" : "S";
        }
        if (ratio300 > 0.80) return "A";
        if (ratio300 > 0.70) return "B";
        if (ratio300 > 0.60) return "C";
        return "D";
    }

    if (mode === 'taiko' || mode === 1) {
        const total = great + ok + miss;
        if (total === 0) return "S";

        const ratioGreat = great / total;
        if (ratioGreat === 1.0) {
            return hasHDorFL ? "XH" : "X";
        }
        if (ratioGreat > 0.95 && miss === 0) {
            return hasHDorFL ? "SH" : "S";
        }
        if (ratioGreat > 0.90) return "A";
        if (ratioGreat > 0.80) return "B";
        return "C";
    }

    if (mode === 'fruits' || mode === 2) {
        return hasHDorFL ? "SH" : "S"; 
    }

    if (mode === 'mania' || mode === 3) {
        const total = perfect + great + good + ok + meh + miss;
        if (total === 0) return "S";

        const scoreVal = (perfect * 305 + great * 300 + good * 200 + ok * 100 + meh * 50) / (total * 305);
        if (scoreVal >= 1.0) {
            return hasHDorFL ? "XH" : "X";
        }
        if (scoreVal > 0.95) {
            return hasHDorFL ? "SH" : "S";
        }
        if (scoreVal > 0.90) return "A";
        if (scoreVal > 0.80) return "B";
        if (scoreVal > 0.70) return "C";
        return "D";
    }

    return "S";
}

async function ensureNoChokeScores(scores, gamemode, engineChoice = null, onProgress = null) {
    if (!Array.isArray(scores) || scores.length === 0) return;

    // Precargar todos los mapas de las puntuaciones en lote desde la base de datos
    const beatmapIds = scores
        .map(s => s.beatmap?.id || s.beatmap_id)
        .filter(Boolean);
        
    if (beatmapIds.length > 0) {
        try {
            await BeatmapModel.batchGetBeatmaps(beatmapIds);
        } catch (err) {
            // Silencioso, getBeatmap individual se encargará
        }
    }

    let processedCount = 0;
    const totalScores = scores.length;

    const processSingleScore = async (score) => {
        try {
            if (score.noChoke) return;

            const stats = score.statistics || {};
            const great = stats.great !== undefined ? stats.great : (stats.count_300 || 0);
            const ok = stats.ok !== undefined ? stats.ok : (stats.count_100 || 0);
            const meh = stats.meh !== undefined ? stats.meh : (stats.count_50 || 0);
            const miss = stats.miss !== undefined ? stats.miss : (stats.count_miss || 0);
            const perfect = stats.perfect !== undefined ? stats.perfect : (stats.count_geki || 0);
            const good = stats.good !== undefined ? stats.good : (stats.count_katu || 0);

            // Fast-path: Si la jugada no tuvo misses y no requiere rework, usamos sus datos de inmediato
            if (miss === 0 && !score.values && typeof score.pp === 'number' && score.pp > 0) {
                score.noChoke = {
                    accuracy: score.accuracy * 100,
                    pp: score.pp,
                    live_pp: score.pp,
                    rank: score.rank,
                    max_combo: score.max_combo,
                    statistics: score.statistics
                };
                return;
            }

            let beatmap_id = score.beatmap?.id;
            if (!beatmap_id && score.beatmap?.checksum) {
                const resolved = await BeatmapModel.lookupBeatmapByMD5(score.beatmap.checksum).catch(() => null);
                if (resolved?.id) {
                    beatmap_id = resolved.id;
                    score.beatmap.id = resolved.id;
                    if (!score.beatmap.beatmapset_id && resolved.beatmapset_id) {
                        score.beatmap.beatmapset_id = resolved.beatmapset_id;
                    }
                    if (score.beatmapset && !score.beatmapset.id && resolved.beatmapset_id) {
                        score.beatmapset.id = resolved.beatmapset_id;
                    }
                }
            }
            if (!beatmap_id) return;

            const ncStats = {
                perfect: perfect,
                great: great + miss,
                good: good,
                ok: ok,
                meh: meh,
                miss: 0
            };

            let ncAcc = score.accuracy;
            const mode = score.beatmap?.mode || gamemode || 'osu';
            const totalHits = great + ok + meh + miss;

            if (mode === 'osu' || mode === 0) {
                if (totalHits > 0) {
                    ncAcc = (300 * (great + miss) + 100 * ok + 50 * meh) / (300 * totalHits);
                }
            } else if (mode === 'taiko' || mode === 1) {
                const totalObjects = great + ok + miss;
                if (totalObjects > 0) {
                    ncAcc = (great + miss + 0.5 * ok) / totalObjects;
                }
            } else if (mode === 'fruits' || mode === 2) {
                ncAcc = 1.0;
            } else if (mode === 'mania' || mode === 3) {
                if (totalHits > 0) {
                    ncAcc = (305 * perfect + 300 * (great + miss) + 200 * good + 100 * ok + 50 * meh) / (305 * totalHits);
                }
            }

            const ncRank = calculateNoChokeRank(ncStats, score.mods, mode);
            const beatmapset_id = score.beatmap?.beatmapset_id || score.beatmap?.set_id || score.beatmapset?.id;
            const beatmapMeta = score.beatmapset ? { ...score.beatmap, beatmapset: score.beatmapset } : score.beatmap;

            if (score.user?.server === 'droid') {
                const droidEngine = require("../utils/droidDifficultyEngine.js");
                const filePath = await BeatmapModel.downloadBeatmapOsuFile(beatmapset_id, beatmap_id, beatmapMeta);
                if (filePath && fs.existsSync(filePath)) {
                    const osuContent = fs.readFileSync(filePath, 'utf8');
                    const droidAttrs = droidEngine.calculateDroidPlayAttributes(osuContent, score, String(beatmap_id));
                    if (droidAttrs) {
                        const maxCombo = droidAttrs.beatmap_max_combo || score.max_combo;
                        const ncPP = droidAttrs.pp_fc > 0
                            ? Math.max(droidAttrs.pp_fc, score.pp || 0)
                            : (score.pp || 0);
                        score.beatmap_max_combo = maxCombo;
                        if (score.beatmap) {
                            score.beatmap.max_combo = maxCombo;
                            score.beatmap.difficulty_rating = droidAttrs.stars;
                        }
                        score.noChoke = {
                            accuracy: ncAcc * 100,
                            pp: ncPP,
                            live_pp: ncPP,
                            rank: ncRank,
                            max_combo: maxCombo,
                            statistics: ncStats
                        };
                        return;
                    }
                }
                return;
            }

            const map = await BeatmapModel.getBeatmap_osu(beatmapset_id, beatmap_id, beatmapMeta, engineChoice);
            const maxAttrs = calculatePP(score, map, "maximo_pp", null, engineChoice);
            const maxCombo = (maxAttrs && maxAttrs.difficulty ? maxAttrs.difficulty.maxCombo : maxAttrs?.maxCombo) || score.beatmap?.max_combo || score.max_combo;

            const nc_score = {
                ...score,
                passed: true,
                isFailed: false,
                max_combo: maxCombo,
                accuracy: ncAcc,
                statistics: ncStats,
                mods: score.mods
            };
            const live_nc_pp = calculatePP(nc_score, map, null, maxAttrs, engineChoice).pp;
            map.free();

            let rework_nc_pp = live_nc_pp;
            if (score.values && typeof score.values.local_pp === 'number' && typeof score.values.live_pp === 'number' && score.values.live_pp > 0) {
                rework_nc_pp = live_nc_pp * (score.values.local_pp / score.values.live_pp);
            }

            score.noChoke = {
                accuracy: ncAcc * 100,
                pp: score.values ? rework_nc_pp : live_nc_pp,
                live_pp: live_nc_pp,
                rank: ncRank,
                max_combo: maxCombo,
                statistics: ncStats
            };
        } catch (err) {
            console.error(`Error calculating no-choke for score ${score.score_id || score.id}:`, err.message);
            score.noChoke = {
                accuracy: score.accuracy * 100,
                pp: score.values ? score.values.local_pp : (score.pp || 0),
                live_pp: score.values ? score.values.live_pp : (score.pp || 0),
                rank: score.rank,
                max_combo: score.max_combo,
                statistics: score.statistics
            };
        } finally {
            processedCount++;
            if (onProgress && (processedCount % 20 === 0 || processedCount === totalScores)) {
                try {
                    await onProgress(processedCount, totalScores);
                } catch (e) {}
            }
        }
    };

    // Procesamiento concurrente controlado (5 workers en paralelo) para no saturar memoria ni red
    const queue = [...scores];
    const concurrency = Math.min(5, queue.length);
    const workers = Array.from({ length: concurrency }, async () => {
        while (queue.length > 0) {
            const item = queue.shift();
            if (item) {
                await processSingleScore(item);
            }
        }
    });

    await Promise.all(workers);
}

/**
 * Obtiene el total de mapas rankeados en un modo específico.
 */
async function getRankedBeatmapsCount(mode) {
    const supabase = getSupabaseClient();
    const { count, error } = await supabase
        .from('ranked_beatmaps')
        .select('beatmap_id', { count: 'exact', head: true })
        .eq('mode', mode);
    if (error) throw error;
    return count || 0;
}

/**
 * Obtiene el total de mapas procesados/guardados para snipes en un modo específico y país.
 */
async function getProcessedSnipesCount(mode, country_code = 'VE') {
    const supabase = getSupabaseClient();
    const { count, error } = await supabase
        .from('top_scores')
        .select('beatmap_id, ranked_beatmaps!inner(mode)', { count: 'exact', head: true })
        .eq('ranked_beatmaps.mode', mode)
        .eq('country_code', country_code);
    if (error) throw error;
    return count || 0;
}

/**
 * Obtiene las puntuaciones nacionales (#1) de un usuario en un modo específico y país desde Turso.
 * ponytail: top_scores vive exclusivamente en Turso (Supabase está vacío y sin FK a ranked_beatmaps).
 */
async function getUserNationalTops(userId, mode, country_code = 'VE', detailed = false, onPageLoad = null) {
    const TursoDB = require('../db/turso.js');
    if (!TursoDB.isTursoAvailable()) {
        throw new Error("Turso no está disponible para consultar tops nacionales.");
    }
    try {
        return await TursoDB.getUserNationalTops(userId, mode, country_code, detailed, onPageLoad);
    } catch (tursoErr) {
        console.error(`[OsuScoreModel] Error en Turso al obtener tops de ${userId}:`, tursoErr.message);
        throw tursoErr;
    }
}

async function getUserNationalTopsCount(userId, mode, country_code = 'VE') {
    const TursoDB = require('../db/turso.js');
    if (!TursoDB.isTursoAvailable()) return 0;
    try {
        return await TursoDB.getUserNationalTopsCount(userId, mode, country_code);
    } catch (tursoErr) {
        console.error(`[OsuScoreModel] Error en Turso al contar tops de ${userId}:`, tursoErr.message);
        return 0;
    }
}

function benchmarkPP(score, mapInstance) {
    return ppEngine.benchmarkEngines(score, mapInstance, calculatePP);
}

/**
 * Ordena un array de scores según los flags de parsed_args (-r, -c, -acc, -bpm, -cs, -ar, -od, -hp).
 * Si no se especifica ningún ordenamiento alternativo, mantiene el orden existente (por defecto PP).
 * 
 * @param {Array} scores - Array de scores a ordenar.
 * @param {Object} parsed_args - Argumentos parseados con flags de ordenamiento.
 * @param {string|number} mode - Modo de juego para ajustar atributos con mods.
 * @returns {Array} El array de scores ordenado.
 */
function sortScores(scores, parsed_args = {}, mode = 'osu') {
    if (!Array.isArray(scores) || scores.length <= 1) return scores;

    if (parsed_args.recentSort) {
        scores.sort((a, b) => new Date(b.ended_at || b.created_at).getTime() - new Date(a.ended_at || a.created_at).getTime());
    } else if (parsed_args.comboSort) {
        scores.sort((a, b) => (b.max_combo || 0) - (a.max_combo || 0));
    } else if (parsed_args.accSort) {
        scores.sort((a, b) => (b.accuracy || 0) - (a.accuracy || 0));
    } else if (parsed_args.bpmSort) {
        const getBpm = s => (s._adjustedStats || (s._adjustedStats = BeatmapModel.getBeatmapAdjustedStats(s.beatmap, s.mods, mode))).bpm;
        scores.sort((a, b) => getBpm(b) - getBpm(a) || (b.pp || 0) - (a.pp || 0));
    } else if (parsed_args.csSort) {
        const getCs = s => (s._adjustedStats || (s._adjustedStats = BeatmapModel.getBeatmapAdjustedStats(s.beatmap, s.mods, mode))).cs;
        scores.sort((a, b) => getCs(b) - getCs(a) || (b.pp || 0) - (a.pp || 0));
    } else if (parsed_args.arSort) {
        const getAr = s => (s._adjustedStats || (s._adjustedStats = BeatmapModel.getBeatmapAdjustedStats(s.beatmap, s.mods, mode))).ar;
        scores.sort((a, b) => getAr(b) - getAr(a) || (b.pp || 0) - (a.pp || 0));
    } else if (parsed_args.odSort) {
        const getOd = s => (s._adjustedStats || (s._adjustedStats = BeatmapModel.getBeatmapAdjustedStats(s.beatmap, s.mods, mode))).od;
        scores.sort((a, b) => getOd(b) - getOd(a) || (b.pp || 0) - (a.pp || 0));
    } else if (parsed_args.hpSort) {
        const getHp = s => (s._adjustedStats || (s._adjustedStats = BeatmapModel.getBeatmapAdjustedStats(s.beatmap, s.mods, mode))).hp;
        scores.sort((a, b) => getHp(b) - getHp(a) || (b.pp || 0) - (a.pp || 0));
    } else if (parsed_args.durationSort) {
        const getDuration = s => {
            const beatmap = s.beatmap || {};
            const totalLength = Number(beatmap.total_length || beatmap.hit_length || 0);
            const stats = s._adjustedStats || (s._adjustedStats = BeatmapModel.getBeatmapAdjustedStats(s.beatmap, s.mods, mode));
            const clockRate = stats.clockRate || 1.0;
            return totalLength / clockRate;
        };
        scores.sort((a, b) => getDuration(b) - getDuration(a) || (b.pp || 0) - (a.pp || 0));
    }

    if (parsed_args.reverseSort) {
        scores.reverse();
    }

    return scores;
}

/**
 * Retorna true si hay algún ordenamiento personalizado activo en parsed_args.
 * @param {Object} parsed_args 
 * @returns {boolean}
 */
function hasCustomSort(parsed_args = {}) {
    return Boolean(
        parsed_args.recentSort ||
        parsed_args.comboSort ||
        parsed_args.accSort ||
        parsed_args.bpmSort ||
        parsed_args.csSort ||
        parsed_args.arSort ||
        parsed_args.odSort ||
        parsed_args.hpSort ||
        parsed_args.durationSort
    );
}

/**
 * Evalúa una condición de Star Rating (ej. >6, <=7.5, =5) sobre el valor de estrellas de un mapa.
 */
function matchStarCondition(stars, cond) {
    const { op, val, hasDecimal } = cond;
    if (hasDecimal) {
        switch (op) {
            case '>': return stars > val;
            case '<': return stars < val;
            case '>=': return stars >= val;
            case '<=': return stars <= val;
            case '=':
            case '==':
                return Math.abs(stars - val) < 0.005;
        }
    } else {
        switch (op) {
            case '>': return stars >= (val + 1);
            case '<': return stars < val;
            case '>=': return stars >= val;
            case '<=': return stars < (val + 1);
            case '=':
            case '==':
                return stars >= val && stars < (val + 1);
        }
    }
    return false;
}

/**
 * Extrae acrónimos de mods normalizados en mayúsculas (oculta CL y RV\d+ salvo petición explícita).
 */
function extractScoreModAcronyms(mods, filterStr = '') {
    const hasExplicitCL = filterStr.includes('CL');
    const hasExplicitRV = /RV\d*/.test(filterStr);
    return (Array.isArray(mods) ? mods : [])
        .map(m => (typeof m === 'string' ? m : m?.acronym))
        .filter(Boolean)
        .map(a => a.toUpperCase())
        .filter(mod => (hasExplicitCL || mod !== 'CL') && (hasExplicitRV || !/^RV\d+$/.test(mod)));
}

/**
 * Aplica los filtros de búsqueda y consulta (-p, -m, -mx, -?, -g, -sr/-diff) sobre una lista de scores.
 * @param {Array} scores
 * @param {Object} parsed_args
 * @returns {Array}
 */
function filterScores(scores, parsed_args = {}) {
    if (!Array.isArray(scores) || scores.length === 0) return [];
    let filtered = scores;

    // 0. Solo jugadas pasadas (-p / -pass)
    if (parsed_args.filterPass) {
        filtered = filtered.filter(score => Boolean(score.passed));
    }

    // 1. Mods exactos (-m)
    if (parsed_args.modFilter !== null && parsed_args.modFilter !== undefined) {
        const filterStr = String(parsed_args.modFilter).toUpperCase();
        const getModChunks = (str) => {
            const chunks = [];
            for (let j = 0; j < str.length; j += 2) {
                chunks.push(str.slice(j, j + 2));
            }
            return chunks.sort().join('').toUpperCase();
        };
        const filterNormalized = getModChunks(filterStr);

        filtered = filtered.filter(score => {
            const acronyms = extractScoreModAcronyms(score.mods, filterStr);
            if (filterStr === 'NM' || filterStr === 'NONE') {
                return acronyms.length === 0;
            }
            return acronyms.sort().join('').toUpperCase() === filterNormalized;
        });
    }

    // 2. Mods contenidos (-mx)
    if (parsed_args.modContainFilter !== null && parsed_args.modContainFilter !== undefined) {
        const filterStr = String(parsed_args.modContainFilter).toUpperCase();
        const filterChunks = [];
        for (let j = 0; j < filterStr.length; j += 2) {
            filterChunks.push(filterStr.slice(j, j + 2));
        }

        filtered = filtered.filter(score => {
            const acronyms = extractScoreModAcronyms(score.mods, filterStr);
            if (filterStr === 'NM' || filterStr === 'NONE') {
                return acronyms.length === 0;
            }
            return filterChunks.every(mod => acronyms.includes(mod));
        });
    }

    // 3. Búsqueda de texto por título, artista, dificultad o mapper (-?)
    if (parsed_args.searchFilter !== null && parsed_args.searchFilter !== undefined) {
        const query = String(parsed_args.searchFilter).toLowerCase();
        filtered = filtered.filter(score => {
            const bset = score.beatmapset || {};
            const bmap = score.beatmap || {};
            const haystack = [
                bset.title,
                bset.title_unicode,
                bset.artist,
                bset.artist_unicode,
                bset.creator,
                bmap.version
            ].filter(Boolean).join(' ').toLowerCase();
            return haystack.includes(query);
        });
    }

    // 4. Umbral mínimo de PP (-g)
    if (parsed_args.ppThreshold !== null && parsed_args.ppThreshold !== undefined) {
        const threshold = Number(parsed_args.ppThreshold);
        filtered = filtered.filter(score => (score.pp || 0) >= threshold);
    }

    // 5. Star Rating / Dificultad (-sr / -diff)
    if (Array.isArray(parsed_args.srFilters) && parsed_args.srFilters.length > 0) {
        filtered = filtered.filter(score => {
            const stars = score._droidStars != null
                ? score._droidStars
                : (score.beatmap?.difficulty_rating ? parseFloat(score.beatmap.difficulty_rating) : 0);
            return parsed_args.srFilters.every(cond => matchStarCondition(stars, cond));
        });
    }

    return filtered;
}

/**
 * Hidrata en lote los metadatos de beatmaps (SR, BPM, AR, CS, OD, HP, duración)
 * para puntuaciones de osu!droid que solo traen el hash MD5.
 * @param {Array} scores
 * @returns {Promise<Array>}
 */
async function hydrateDroidBeatmaps(scores) {
    if (!Array.isArray(scores) || scores.length === 0) return scores;
    const droidMissing = scores.filter(
        s => s?.user?.server === 'droid' && s.beatmap?.checksum && (s.beatmap?.difficulty_rating == null || s.beatmap?.drain == null)
    );
    if (droidMissing.length === 0) return scores;

    try {
        const { lookupBeatmapsByMD5Batch } = require("./BeatmapModel.js");
        const uniqueHashes = Array.from(new Set(droidMissing.map(s => String(s.beatmap.checksum).trim().toLowerCase())));
        const mapByHash = await lookupBeatmapsByMD5Batch(uniqueHashes);
        for (const s of droidMissing) {
            const bm = mapByHash.get(String(s.beatmap.checksum).trim().toLowerCase());
            if (!bm) continue;
            s.beatmap.id = bm.id ?? s.beatmap.id;
            s.beatmap.beatmapset_id = bm.beatmapset_id ?? s.beatmap.beatmapset_id;
            if (bm.difficulty_rating != null) s.beatmap.difficulty_rating = Number(bm.difficulty_rating);
            if (bm.bpm != null) s.beatmap.bpm = bm.bpm;
            if (bm.ar != null) s.beatmap.ar = bm.ar;
            if (bm.accuracy != null) s.beatmap.accuracy = bm.accuracy;
            if (bm.cs != null) s.beatmap.cs = bm.cs;
            if (bm.drain != null) {
                s.beatmap.drain = bm.drain;
                s.beatmap.hp = bm.drain;
            }
            if (bm.hit_length != null) s.beatmap.hit_length = bm.hit_length;
            if (bm.total_length != null) s.beatmap.total_length = bm.total_length;
            if (bm.max_combo != null) s.beatmap.max_combo = bm.max_combo;
            if (bm.version) s.beatmap.version = bm.version;
            if (bm.beatmapset && s.beatmapset) {
                s.beatmapset.id = bm.beatmapset_id ?? s.beatmapset.id;
                if (bm.beatmapset.title) s.beatmapset.title = bm.beatmapset.title;
                if (bm.beatmapset.artist) s.beatmapset.artist = bm.beatmapset.artist;
                if (bm.beatmapset.covers) s.beatmapset.covers = bm.beatmapset.covers;
            }
        }
    } catch (e) {
        console.warn("[OsuScoreModel] Error hidratando metadatos de osu!droid por MD5:", e.message);
    }
    return scores;
}

const OsuScoreModel = {
    normalizeScore,
    hydrateDroidBeatmaps,
    normalizeStatistics,
    calculateScoreAccuracy,
    calculateScoreRank,
    calculateMapCompletion,
    calculatePP,
    calculateIfFcPP,
    hasUnrankedPPMods,
    hasZeroPPMods,
    hasRelaxMod,
    calculateRelaxTheoreticalPP,
    benchmarkPP,
    getUnrankedBeatmapUserAllScores,
    getUserRecentScores,
    getUserTopScores,
    getScoreDetails,
    getScoreRoomSummary,
    getBeatmapUserScore,
    getBeatmapUserAllScores,
    getRecentScores,
    saveUserscore,
    getNewBeatmapUserScores,
    getUnrankedUserScores,
    triggerBackgroundGapCache,
    handlePredictivePreload,
    triggerBackgroundOsuPreload,
    triggerBackgroundRecentPreload,
    ensureNoChokeScores,
    getRankedBeatmapsCount,
    getProcessedSnipesCount,
    getUserNationalTops,
    getUserNationalTopsCount,
    getUserSnipesHistory,
    getCountryTopsLeaderboard,
    getCountryTopPlays,
    checkAndRecordRealtimeSnipe,
    refreshTokenPool,
    initTokenPoolScheduler,
    sortScores,
    hasCustomSort,
    filterScores,
    matchStarCondition,
    getUserBeatmapBest,
    fetchPinnedScore
};

async function getCountryTopPlays(countryCode = 'VE', mode = 0, limit = 1000) {
    const TursoDB = require('../db/turso.js');
    if (TursoDB.isTursoAvailable()) {
        try {
            return await TursoDB.getCountryTopPlays(countryCode, mode, limit);
        } catch (tursoErr) {
            console.error(`[OsuScoreModel] Error en Turso getCountryTopPlays para ${countryCode}:`, tursoErr.message);
        }
    }
    return [];
}

async function getCountryTopsLeaderboard(countryCode = 'VE') {
    const TursoDB = require('../db/turso.js');
    if (TursoDB.isTursoAvailable()) {
        try {
            return await TursoDB.getCountryTopsLeaderboard(countryCode);
        } catch (tursoErr) {
            console.error(`[OsuScoreModel] Error en Turso getCountryTopsLeaderboard para ${countryCode}:`, tursoErr.message);
        }
    }
    return [];
}

async function getUserSnipesHistory(userId) {
    const TursoDB = require('../db/turso.js');
    if (!TursoDB.isTursoAvailable()) {
        throw new Error("Turso no está disponible para consultar el historial de snipes.");
    }
    try {
        return await TursoDB.getUserSnipesHistory(userId);
    } catch (tursoErr) {
        console.error(`[OsuScoreModel] Error en Turso al obtener historial de snipes de ${userId}:`, tursoErr.message);
        throw tursoErr;
    }
}

/**
 * Comprueba si una jugada reciente de un usuario es un nuevo #1 nacional.
 * Si es así, actualiza top_scores y registra un snipe en snipes_history si corresponde.
 * ponytail: tracking de snipes en tiempo real con comparación de score numérico.
 */
async function checkAndRecordRealtimeSnipe(score, osuUsername) {
    if (!score || !score.beatmap) return;
    normalizeScore(score);
    
    // Solo soportamos standard (mode === 0 / 'osu') por ahora en snipes
    const isStd = score.beatmap.mode === 'osu' || score.beatmap.mode === 0 || score.beatmap.mode_int === 0;
    if (!isStd) return;

    // No procesar plays fallidas
    const isPassed = score.passed !== false && score.rank !== 'F' && score.rank !== 'failed';
    if (!isPassed) return;

    // ponytail: Ignorar mapas sin leaderboard (graveyard, wip, pending)
    const mapStatus = score.beatmap?.status ?? score.beatmapset?.status ?? score.beatmap?.ranked ?? score.beatmapset?.ranked;
    if (mapStatus !== undefined && mapStatus !== null) {
        if (typeof mapStatus === 'string') {
            const validStatuses = ['ranked', 'approved', 'qualified', 'loved'];
            if (!validStatuses.includes(mapStatus.toLowerCase())) return;
        } else if (typeof mapStatus === 'number') {
            if (mapStatus <= 0) return;
        }
    }
    
    let countryCode = score.user?.country_code || (score.user?.country?.code);
    const supabase = getSupabaseClient();
    if (!countryCode) {
        // ponytail: fallback to DB check for non-tracked users' country
        const userIdStr = (score.user_id || score.user?.id || '').toString();
        if (userIdStr) {
            try {
                const { data: dbUser } = await supabase.from('user_ranked_stats').select('country_code').eq('osu_id', userIdStr).maybeSingle();
                countryCode = dbUser?.country_code;
            } catch (dbErr) {
                console.error("[REALTIME-SNIPE] Error al consultar país en BD:", dbErr);
            }
        }
    }
    if (!countryCode) return;
    countryCode = countryCode.toUpperCase();
    const OsuUserModel = require("./OsuUserModel.js");
    const isScraped = await OsuUserModel.isCountryScraped(countryCode);
    if (!isScraped) return;

    const beatmapId = score.beatmap.id.toString();

    try {
        const TursoDB = require('../db/turso.js');
        // Verificar si el beatmap existe en Turso para evitar violación de FK y verificar estado
        let mapExists = null;
        if (TursoDB.isTursoAvailable()) {
            mapExists = await TursoDB.getBeatmapFromTurso(beatmapId);
        } else {
            const { data } = await supabase.from('ranked_beatmaps').select('beatmap_id, ranked_status').eq('beatmap_id', beatmapId).maybeSingle();
            mapExists = data;
        }

        if (mapExists && mapExists.ranked_status !== undefined && mapExists.ranked_status !== null && mapExists.ranked_status <= 0) {
            return;
        }

        if (!mapExists) {
            try {
                const BeatmapModel = require('./BeatmapModel.js');
                const fullMap = await BeatmapModel.getBeatmap(beatmapId);
                if (fullMap) {
                    const fullStatus = fullMap.status ?? fullMap.beatmapset?.status ?? fullMap.beatmapset?.ranked ?? fullMap.ranked;
                    if (fullStatus !== undefined && fullStatus !== null) {
                        if (typeof fullStatus === 'string' && !['ranked', 'approved', 'qualified', 'loved'].includes(fullStatus.toLowerCase())) {
                            return;
                        }
                        if (typeof fullStatus === 'number' && fullStatus <= 0) {
                            return;
                        }
                    }
                    await BeatmapModel.saveBeatmapToDB(fullMap, supabase);
                } else {
                    return;
                }
            } catch (fetchErr) {
                console.error(`[REALTIME-SNIPE] Error al intentar obtener e insertar mapa ${beatmapId}:`, fetchErr);
                return;
            }
        }

        // Consultar el top score actual en Turso
        let currentTop = null;
        if (TursoDB.isTursoAvailable()) {
            currentTop = await TursoDB.getTopScoreForBeatmap(beatmapId, countryCode);
        } else {
            const { data } = await supabase.from('top_scores').select('*').eq('beatmap_id', beatmapId).eq('country_code', countryCode).maybeSingle();
            currentTop = data;
        }

        const sniperId = score.user_id ? score.user_id.toString() : (score.user?.id ? score.user.id.toString() : '0');

        const newScoreVal = Number(score.score || score.total_score || score.legacy_total_score || score.classic_total_score || 0);
        const oldScoreVal = currentTop ? Number(currentTop.score || currentTop.total_score || currentTop.legacy_total_score || currentTop.classic_total_score || 0) : 0;
        // ponytail: Solo verificar contra la API cuando puede superar el puntaje actual o existe diferencia de escala Lazer vs Stable
        const isNewLazer = Boolean(score.build_id);
        const isTopLazer = Boolean(currentTop && currentTop.build_id);
        const hasScoreScaleMismatch = Boolean(currentTop) && (isNewLazer !== isTopLazer);

        if (!currentTop || newScoreVal > oldScoreVal || hasScoreScaleMismatch) {
            // --- VERIFICACIÓN CON LA API EN TIEMPO REAL ---
            let confirmedScore = null;
            let verifiedSniperId = null;
            let verifiedUsername = null;
            let secondPlaceUser = null;
            let apiVerified = false;

            try {
                // Obtener token supporter del país usando el helper estandarizado
                const OsuUserModel = require("./OsuUserModel.js");
                const supporterRes = await OsuUserModel.getSupporterTokenForCountry(countryCode);

                if (supporterRes && supporterRes.token) {
                    const isLazerMode = score.legacy_only === 0 || score.legacy_only === false || Boolean(score.build_id);
                    const legacyOnlyVal = isLazerMode ? 0 : ((score.legacy_only !== undefined && score.legacy_only !== null) ? (score.legacy_only ? 1 : 0) : 0);
                    const modeParam = score.beatmap?.mode || 'osu';
                    const url = `https://osu.ppy.sh/api/v2/beatmaps/${beatmapId}/scores?mode=${modeParam}&type=country&legacy_only=${legacyOnlyVal}`;
                    const axios = require('axios');

                    const apiRes = await osuApiQueue.add(() => axios.get(url, {
                        headers: {
                            'Authorization': `Bearer ${supporterRes.token}`,
                            'Accept': 'application/json',
                            'x-api-version': '20240728'
                        }
                    }));

                    const countryScores = apiRes.data?.scores;
                    if (Array.isArray(countryScores) && countryScores.length > 0) {
                        const topApiScore = countryScores[0];
                        const topApiUserId = topApiScore.user_id.toString();

                        if (countryScores.length > 1 && countryScores[1].user) {
                            secondPlaceUser = {
                                user_id: countryScores[1].user_id.toString(),
                                username: countryScores[1].user.username
                            };
                        }

                        confirmedScore = topApiScore;
                        normalizeScore(confirmedScore);
                        verifiedSniperId = topApiUserId;
                        verifiedUsername = topApiScore.user?.username || (topApiUserId === sniperId ? (osuUsername || score.user?.username) : 'Desconocido');
                        apiVerified = true;
                    }
                }
            } catch (apiErr) {
                const status = apiErr.response?.status;
                const errorMsg = status ? `HTTP ${status}` : (apiErr.message || 'Error desconocido');
                console.error(`[REALTIME-SNIPE] Error durante la verificación de la API en el mapa ${beatmapId}: ${errorMsg}`);
            }

            // CRÍTICO: Si la API oficial no confirmó el leaderboard nacional, NO registrar snipe ni actualizar top_scores
            if (!apiVerified || !confirmedScore || !verifiedSniperId) {
                return;
            }

            let modsString = 'NM';
            if (confirmedScore.mods && confirmedScore.mods.length > 0) {
                const mappedMods = confirmedScore.mods.map(m => {
                    if (typeof m === 'string') return m;
                    if (m && typeof m === 'object' && m.acronym) return m.acronym;
                    return '';
                }).filter(Boolean);
                modsString = mappedMods.join('');
            }

            const buildIdVal = (confirmedScore.build_id !== undefined && confirmedScore.build_id !== null) ? confirmedScore.build_id : null;
            const modSettingsVal = (confirmedScore.mods && Array.isArray(confirmedScore.mods))
                ? (confirmedScore.mods.some(m => typeof m === 'object' && m.settings) ? JSON.stringify(confirmedScore.mods) : null)
                : null;

            // --- VALIDACIÓN DE REALTIME SNIPE ---
            // 1. El jugador que acaba de jugar (sniperId) DEBE ser el puesto #1 verificado en la API (verifiedSniperId)
            if (verifiedSniperId !== sniperId) {
                // Si el jugador que jugó no obtuvo el #1, no hubo snipe (el #1 actual era un score antiguo de otro usuario)
                // Solo actualizamos top_scores si el #1 real difiere de lo que ya tenemos en Turso
                const finalScoreVal = Number(confirmedScore.score || confirmedScore.total_score || confirmedScore.legacy_total_score || confirmedScore.classic_total_score || 0);
                const topChangedInTurso = !currentTop
                    || String(currentTop.user_id) !== String(verifiedSniperId)
                    || Number(currentTop.score || 0) !== finalScoreVal;
                if (TursoDB.isTursoAvailable() && confirmedScore && topChangedInTurso) {
                    try {
                        await TursoDB.saveTopScore({
                            beatmap_id: beatmapId,
                            country_code: countryCode,
                            user_id: verifiedSniperId,
                            username: verifiedUsername,
                            score: finalScoreVal,
                            pp: confirmedScore.pp || 0,
                            accuracy: confirmedScore.accuracy || 0,
                            mods: modsString,
                            ended_at: confirmedScore.created_at || confirmedScore.ended_at || new Date().toISOString(),
                            max_combo: confirmedScore.max_combo,
                            perfect: confirmedScore.perfect || false,
                            statistics: confirmedScore.statistics,
                            rank: confirmedScore.rank,
                            build_id: buildIdVal,
                            mod_settings: modSettingsVal
                        });
                    } catch (e) {}
                }
                return;
            }

            // 2. Si el jugador ya era #1 previamente en la BD (currentTop.user_id === sniperId), es solo una mejora de score propio
            const previousTopUserId = currentTop ? currentTop.user_id.toString() : null;
            if (previousTopUserId && previousTopUserId === sniperId) {
                // Actualizar top_score con el nuevo puntaje mejorado
                const finalScoreVal = Number(confirmedScore.score || confirmedScore.total_score || confirmedScore.legacy_total_score || confirmedScore.classic_total_score || 0);
                if (TursoDB.isTursoAvailable()) {
                    try {
                        await TursoDB.saveTopScore({
                            beatmap_id: beatmapId,
                            country_code: countryCode,
                            user_id: verifiedSniperId,
                            username: verifiedUsername,
                            score: finalScoreVal,
                            pp: confirmedScore.pp || 0,
                            accuracy: confirmedScore.accuracy || 0,
                            mods: modsString,
                            ended_at: confirmedScore.created_at || confirmedScore.ended_at || new Date().toISOString(),
                            max_combo: confirmedScore.max_combo,
                            perfect: confirmedScore.perfect || false,
                            statistics: confirmedScore.statistics,
                            rank: confirmedScore.rank,
                            build_id: buildIdVal,
                            mod_settings: modSettingsVal
                        });
                    } catch (e) {}
                }
                return;
            }

            // 3. Verificación adicional de Fecha/Hora de la jugada #1 (timestamp)
            const scoreDate = new Date(confirmedScore.created_at || confirmedScore.ended_at || Date.now()).getTime();
            const currentTopDate = currentTop && currentTop.ended_at ? new Date(currentTop.ended_at).getTime() : 0;
            const isNewerThanPrevious = !currentTopDate || scoreDate >= currentTopDate;
            const isRecentPlay = (Date.now() - scoreDate) <= (24 * 60 * 60 * 1000); // Hecha en las últimas 24h

            if (!isNewerThanPrevious && !isRecentPlay) {
                // La play del #1 en la API es más antigua que la que ya teníamos registrada o es muy antigua (escaneo histórico)
                // Se actualiza top_scores si es necesario pero NO se anuncia como un snipe en tiempo real
                const finalScoreVal = Number(confirmedScore.score || confirmedScore.total_score || confirmedScore.legacy_total_score || confirmedScore.classic_total_score || 0);
                if (TursoDB.isTursoAvailable()) {
                    try {
                        await TursoDB.saveTopScore({
                            beatmap_id: beatmapId,
                            country_code: countryCode,
                            user_id: verifiedSniperId,
                            username: verifiedUsername,
                            score: finalScoreVal,
                            pp: confirmedScore.pp || 0,
                            accuracy: confirmedScore.accuracy || 0,
                            mods: modsString,
                            ended_at: confirmedScore.created_at || confirmedScore.ended_at || new Date().toISOString(),
                            max_combo: confirmedScore.max_combo,
                            perfect: confirmedScore.perfect || false,
                            statistics: confirmedScore.statistics,
                            rank: confirmedScore.rank,
                            build_id: buildIdVal,
                            mod_settings: modSettingsVal
                        });
                    } catch (e) {}
                }
                return;
            }

            // 4. Determinar a quién desbancó del #1 (no registrar snipes contra usuarios dummy como SYSTEM_NO_SCORE)
            const snipedUser = secondPlaceUser || (currentTop ? { user_id: currentTop.user_id, username: currentTop.username } : null);
            const isDummyUser = !snipedUser || 
                                !snipedUser.user_id || 
                                snipedUser.user_id.toString() === '0' || 
                                snipedUser.username === 'SYSTEM_NO_SCORE' || 
                                !snipedUser.username;

            if (!isDummyUser && snipedUser.user_id.toString() !== verifiedSniperId) {
                console.log(`[REALTIME-SNIPE] ¡${verifiedUsername} snipeó a ${snipedUser.username} en el mapa ${beatmapId}!`);

                // Registrar en Turso snipes_history
                if (TursoDB.isTursoAvailable()) {
                    try {
                        await TursoDB.recordSnipe({
                            beatmap_id: beatmapId,
                            sniper_id: verifiedSniperId,
                            sniper_name: verifiedUsername,
                            sniped_id: snipedUser.user_id,
                            sniped_name: snipedUser.username,
                            pp: confirmedScore.pp || 0,
                            ended_at: confirmedScore.created_at || confirmedScore.ended_at || new Date().toISOString(),
                            country_code: countryCode
                        });
                    } catch (tursoSnipeErr) {
                        console.error("[REALTIME-SNIPE] Error al registrar snipe en Turso:", tursoSnipeErr.message);
                    }
                }
            }

            // Actualizar top_scores en Turso con el nuevo #1
            const finalScoreVal = Number(confirmedScore.score || confirmedScore.total_score || confirmedScore.legacy_total_score || confirmedScore.classic_total_score || 0);
            if (TursoDB.isTursoAvailable()) {
                try {
                    await TursoDB.saveTopScore({
                        beatmap_id: beatmapId,
                        country_code: countryCode,
                        user_id: verifiedSniperId,
                        username: verifiedUsername,
                        score: finalScoreVal,
                        pp: confirmedScore.pp || 0,
                        accuracy: confirmedScore.accuracy || 0,
                        mods: modsString,
                        ended_at: confirmedScore.created_at || confirmedScore.ended_at || new Date().toISOString(),
                        max_combo: confirmedScore.max_combo,
                        perfect: confirmedScore.perfect || false,
                        statistics: confirmedScore.statistics,
                        rank: confirmedScore.rank,
                        build_id: buildIdVal,
                        mod_settings: modSettingsVal
                    });
                    console.log(`[REALTIME-SNIPE] Top score actualizado en Turso para el mapa ${beatmapId}.`);
                } catch (tursoTopErr) {
                    console.error("[REALTIME-SNIPE] Error al guardar top_score en Turso:", tursoTopErr.message);
                }
            }
        }
    } catch (err) {
        console.error("[REALTIME-SNIPE] Error crítico en checkAndRecordRealtimeSnipe:", err);
    }
}

module.exports = OsuScoreModel;
