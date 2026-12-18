// utils/droidDifficultyEngine.js
// Motor aislado de dificultad y rendimiento oficial para osu!droid (dpp / touch reworks)
// Utiliza exclusivamente @rian8337/osu-difficulty-calculator y @rian8337/osu-base

let osuBase = null;
let osuDifficulty = null;

function loadDroidModules() {
    if (!osuBase) {
        osuBase = require('@rian8337/osu-base');
        osuDifficulty = require('@rian8337/osu-difficulty-calculator');
    }
    return { osuBase, osuDifficulty };
}

// Caché en memoria de Beatmaps decodificados para evitar re-parsear el mismo .osu
const decodedBeatmapCache = new Map();
const MAX_BEATMAP_CACHE = 150;

function getDecodedBeatmap(contentStr, cacheKey = null) {
    const { osuBase } = loadDroidModules();
    if (cacheKey && decodedBeatmapCache.has(cacheKey)) {
        return decodedBeatmapCache.get(cacheKey);
    }
    const beatmap = new osuBase.BeatmapDecoder().decode(contentStr).result;
    if (cacheKey) {
        if (decodedBeatmapCache.size >= MAX_BEATMAP_CACHE) {
            const firstKey = decodedBeatmapCache.keys().next().value;
            decodedBeatmapCache.delete(firstKey);
        }
        decodedBeatmapCache.set(cacheKey, beatmap);
    }
    return beatmap;
}

/**
 * Normaliza cualquier formato de mods de entrada a un ModMap de @rian8337/osu-base v4
 * preservando settings nativos de osu!droid (CS rateMultiplier, FL areaFollowDelay, PR, RV6, etc.)
 */
function parseMods(modsInput) {
    const { osuBase } = loadDroidModules();
    if (!modsInput) return new osuBase.ModMap();

    if (modsInput instanceof osuBase.ModMap) return modsInput;

    if (Array.isArray(modsInput)) {
        const serialized = modsInput
            .map(m => {
                if (typeof m === 'string') {
                    const acronym = m.toUpperCase();
                    return acronym && acronym !== 'CL' && acronym !== 'NM' ? { acronym } : null;
                }
                if (m && typeof m.acronym === 'string') {
                    const acronym = m.acronym.toUpperCase();
                    if (!acronym || acronym === 'CL' || acronym === 'NM') return null;
                    return m.settings ? { acronym, settings: m.settings } : { acronym };
                }
                return null;
            })
            .filter(Boolean);
        return osuBase.ModUtil.deserializeMods(serialized);
    }

    if (typeof modsInput === 'string') {
        const raw = modsInput.trim().toUpperCase();
        // Soportar Custom Speed en texto: CS(1.25x), CS1.25x, CS1.25
        let customSpeedRate = null;
        const csMatch = raw.match(/CS\(?(\d+(?:\.\d+)?)X?\)?/i);
        if (csMatch) {
            const parsedRate = parseFloat(csMatch[1]);
            if (Number.isFinite(parsedRate) && parsedRate >= 0.5 && parsedRate <= 2.0) {
                customSpeedRate = parsedRate;
            }
        }
        const withoutCs = csMatch ? raw.replace(csMatch[0], '') : raw;
        const clean = withoutCs.replace(/[^A-Z0-9]/g, '');
        const modMap = clean ? osuBase.ModUtil.pcStringToMods(clean) : new osuBase.ModMap();
        if (customSpeedRate !== null && osuBase.ModCustomSpeed) {
            modMap.set(new osuBase.ModCustomSpeed(customSpeedRate));
        }
        return modMap;
    }

    return new osuBase.ModMap();
}

/**
 * Calcula la dificultad y atributos de rendimiento de una jugada de osu!droid
 * @param {string|Buffer} osuContent Contenido del archivo .osu
 * @param {object} score Objeto de score normalizado de osu!droid
 * @param {string|null} cacheKey Clave opcional (MD5 o beatmapId) para caché de parseo
 * @returns {object} Atributos de dificultad y PP nativos de droid
 */
function calculateDroidScoreSkills(osuContent, score, cacheKey = null) {
    const { osuBase, osuDifficulty } = loadDroidModules();
    const contentStr = Buffer.isBuffer(osuContent) ? osuContent.toString('utf8') : String(osuContent);
    const beatmap = getDecodedBeatmap(contentStr, cacheKey);

    const mods = parseMods(score.droid_mods || score.mods);
    const diffAttrs = new osuDifficulty.DroidDifficultyCalculator().calculate(beatmap, mods);

    const maxCombo = diffAttrs.maxCombo || 1;
    const combo = typeof score.max_combo === 'number' ? score.max_combo : maxCombo;

    const stats = score.statistics || {};
    const n300 = Number(stats.count_300 ?? stats.great ?? stats.perfect ?? 0);
    const n100 = Number(stats.count_100 ?? stats.ok ?? stats.good ?? 0);
    const n50 = Number(stats.count_50 ?? stats.meh ?? stats.bad ?? 0);
    const nmiss = Number(stats.count_miss ?? stats.miss ?? 0);

    const totalHits = diffAttrs.hitCircleCount + diffAttrs.sliderCount + diffAttrs.spinnerCount;
    let accObj;

    if (n300 + n100 + n50 + nmiss > 0) {
        accObj = new osuBase.Accuracy({
            n300: n300 > 0 ? n300 : Math.max(0, totalHits - n100 - n50 - nmiss),
            n100,
            n50,
            nmiss
        });
    } else {
        const rawAcc = typeof score.accuracy === 'number'
            ? (score.accuracy <= 1 ? score.accuracy * 100 : score.accuracy)
            : 100;
        accObj = osuBase.Accuracy.fromPercent(rawAcc, totalHits, nmiss);
    }

    const perfCalc = new osuDifficulty.DroidPerformanceCalculator(diffAttrs).calculate({
        combo,
        accPercent: accObj
    });

    const aimPP = Number.isFinite(perfCalc.aim) ? perfCalc.aim : 0;
    const tapPP = Number.isFinite(perfCalc.tap) ? perfCalc.tap : 0;
    const accPP = Number.isFinite(perfCalc.accuracy) ? perfCalc.accuracy : 0;
    const rawReadingPP = Number.isFinite(perfCalc.reading) ? perfCalc.reading : 0;
    const flPP = Number.isFinite(perfCalc.flashlight) ? perfCalc.flashlight : 0;
    const readingPP = Math.max(rawReadingPP, flPP);
    const totalPP = Number.isFinite(perfCalc.total) ? perfCalc.total : 0;

    return {
        stars: Number((diffAttrs.starRating || 0).toFixed(2)),
        pp: Number(totalPP.toFixed(2)),
        aimPP: Number(aimPP.toFixed(2)),
        speedPP: Number(tapPP.toFixed(2)),   // Tap en droid equivale a Speed
        accPP: Number(accPP.toFixed(2)),
        readingPP: Number(readingPP.toFixed(2)),
        visualPP: Number(rawReadingPP.toFixed(2)),
        flashlightPP: Number(flPP.toFixed(2)),
        aimDifficulty: diffAttrs.aimDifficulty,
        tapDifficulty: diffAttrs.tapDifficulty,
        rhythmDifficulty: diffAttrs.rhythmDifficulty,
        visualDifficulty: diffAttrs.readingDifficulty
    };
}

/**
 * Calcula atributos de juego completos para una jugada de osu!droid:
 * - stars (estrellas nativas de droid con mods)
 * - beatmap_max_combo
 * - maxAttrs ({ pp: maxPP, stars, difficulty: { stars, maxCombo } })
 * - user_pp (PP oficial de rework)
 * - pp_fc (PP de FC simulado en el rework de droid si la jugada no fue FC)
 * @param {string|Buffer} osuContent Contenido del archivo .osu
 * @param {object} score Objeto de la jugada
 * @param {string|null} cacheKey Clave para la caché del Beatmap
 */
function calculateDroidPlayAttributes(osuContent, score, cacheKey = null) {
    const { osuBase, osuDifficulty } = loadDroidModules();
    const contentStr = Buffer.isBuffer(osuContent) ? osuContent.toString('utf8') : String(osuContent);
    const beatmap = getDecodedBeatmap(contentStr, cacheKey);

    const mods = parseMods(score.droid_mods || score.mods);
    const diffAttrs = new osuDifficulty.DroidDifficultyCalculator().calculate(beatmap, mods);

    const maxCombo = diffAttrs.maxCombo || 1;
    const combo = typeof score.max_combo === 'number' ? score.max_combo : maxCombo;

    const stats = score.statistics || {};
    const n300 = Number(stats.count_300 ?? stats.great ?? stats.perfect ?? 0);
    const n100 = Number(stats.count_100 ?? stats.ok ?? stats.good ?? 0);
    const n50 = Number(stats.count_50 ?? stats.meh ?? stats.bad ?? 0);
    const nmiss = Number(stats.count_miss ?? stats.miss ?? 0);
    const totalHits = diffAttrs.hitCircleCount + diffAttrs.sliderCount + diffAttrs.spinnerCount;

    // 1. Current Play
    let currentAccObj;
    if (n300 + n100 + n50 + nmiss > 0) {
        currentAccObj = new osuBase.Accuracy({
            n300: n300 > 0 ? n300 : Math.max(0, totalHits - n100 - n50 - nmiss),
            n100,
            n50,
            nmiss
        });
    } else {
        const rawAcc = typeof score.accuracy === 'number'
            ? (score.accuracy <= 1 ? score.accuracy * 100 : score.accuracy)
            : 100;
        currentAccObj = osuBase.Accuracy.fromPercent(rawAcc, totalHits, nmiss);
    }

    const currentPerf = new osuDifficulty.DroidPerformanceCalculator(diffAttrs).calculate({
        combo,
        accPercent: currentAccObj
    });

    // 2. FC Play (si no fue FC)
    const isFC = score.perfect || (nmiss === 0 && combo >= maxCombo - 2);
    let pp_fc = null;
    if (!isFC) {
        let fcAccObj;
        if (n300 + n100 + n50 + nmiss > 0) {
            fcAccObj = new osuBase.Accuracy({
                n300: (n300 > 0 ? n300 : Math.max(0, totalHits - n100 - n50 - nmiss)) + nmiss,
                n100,
                n50,
                nmiss: 0
            });
        } else {
            const rawAcc = typeof score.accuracy === 'number'
                ? (score.accuracy <= 1 ? score.accuracy * 100 : score.accuracy)
                : 100;
            fcAccObj = osuBase.Accuracy.fromPercent(rawAcc, totalHits, 0);
        }
        const fcPerf = new osuDifficulty.DroidPerformanceCalculator(diffAttrs).calculate({
            combo: maxCombo,
            accPercent: fcAccObj
        });
        pp_fc = Number(fcPerf.total.toFixed(2));
    }

    // 3. 100% SS Max PP
    const ssAccObj = osuBase.Accuracy.fromPercent(100, totalHits, 0);
    const ssPerf = new osuDifficulty.DroidPerformanceCalculator(diffAttrs).calculate({
        combo: maxCombo,
        accPercent: ssAccObj
    });

    const stars = Number((diffAttrs.starRating || 0).toFixed(2));
    const user_pp = Number(currentPerf.total.toFixed(2));
    const max_pp = Number(ssPerf.total.toFixed(2));

    const firstTiming = beatmap.controlPoints?.timing?.points?.[0];
    const bpm = firstTiming && firstTiming.msPerBeat > 0 ? Math.round(60000 / firstTiming.msPerBeat) : 0;

    return {
        stars,
        beatmap_max_combo: maxCombo,
        maxAttrs: {
            pp: max_pp,
            stars,
            difficulty: {
                stars,
                maxCombo
            }
        },
        user_pp,
        pp_fc,
        isFC,
        baseStats: {
            cs: beatmap.difficulty?.cs != null ? Number(beatmap.difficulty.cs) : undefined,
            ar: beatmap.difficulty?.ar != null ? Number(beatmap.difficulty.ar) : undefined,
            od: beatmap.difficulty?.od != null ? Number(beatmap.difficulty.od) : undefined,
            hp: beatmap.difficulty?.hp != null ? Number(beatmap.difficulty.hp) : undefined,
            bpm
        }
    };
}

/**
 * Calcula dificultad, desglose de skills y PP nativos de osu!droid para un mapa dado y sus mods.
 * Usado por `s.m -droid`, `s.sim -droid` y `s.puedo -droid`.
 */
function calculateDroidMapPerformance(osuContent, modsInput = null, options = {}, cacheKey = null) {
    const { osuBase, osuDifficulty } = loadDroidModules();
    const contentStr = Buffer.isBuffer(osuContent) ? osuContent.toString('utf8') : String(osuContent);
    const beatmap = getDecodedBeatmap(contentStr, cacheKey);

    const baseDiff = new osuDifficulty.DroidDifficultyCalculator().calculate(beatmap, new osuBase.ModMap());
    const mods = parseMods(modsInput);
    const diff = new osuDifficulty.DroidDifficultyCalculator().calculate(beatmap, mods);

    const maxCombo = diff.maxCombo || 1;
    const totalObjects = (diff.hitCircleCount || 0) + (diff.sliderCount || 0) + (diff.spinnerCount || 0) || 1;
    const accuracies = Array.isArray(options.accuracies) ? options.accuracies : [100, 99, 98, 95];

    const skillsByAcc = accuracies.map(acc => {
        const accObj = osuBase.Accuracy.fromPercent(acc, totalObjects, 0);
        const perf = new osuDifficulty.DroidPerformanceCalculator(diff).calculate({
            combo: maxCombo,
            accPercent: accObj
        });
        return {
            accuracy: acc,
            pp: Number(perf.total || 0),
            aimPP: Number(perf.aim || 0),
            speedPP: Number(perf.tap || 0),
            accPP: Number(perf.accuracy || 0),
            flPP: Number(perf.flashlight || 0),
            readingPP: Number(perf.reading || 0),
            diffPP: 0
        };
    });

    let simResult = null;
    if (options.sim) {
        const { combo = maxCombo, n300 = 0, n100 = 0, n50 = 0, misses = 0, accuracy = 100 } = options.sim;
        const accObj = (n300 + n100 + n50 + misses > 0)
            ? new osuBase.Accuracy({ n300, n100, n50, nmiss: misses })
            : osuBase.Accuracy.fromPercent(accuracy, totalObjects, misses);

        const perfSim = new osuDifficulty.DroidPerformanceCalculator(diff).calculate({
            combo,
            accPercent: accObj
        });

        let ppFC = null;
        if (misses > 0 || combo < maxCombo) {
            const fcAccObj = (n300 + n100 + n50 + misses > 0)
                ? new osuBase.Accuracy({ n300: n300 + misses, n100, n50, nmiss: 0 })
                : osuBase.Accuracy.fromPercent(accuracy, totalObjects, 0);
            const perfFC = new osuDifficulty.DroidPerformanceCalculator(diff).calculate({
                combo: maxCombo,
                accPercent: fcAccObj
            });
            ppFC = Number(perfFC.total || 0);
        }

        simResult = {
            pp: Number(perfSim.total || 0),
            ppFC
        };
    }

    return {
        baseStars: Number(baseDiff.starRating || 0),
        stars: Number(diff.starRating || 0),
        maxCombo,
        totalObjects,
        clockRate: Number(diff.clockRate || 1),
        circles: diff.hitCircleCount || 0,
        sliders: diff.sliderCount || 0,
        spinners: diff.spinnerCount || 0,
        aimStars: Number(diff.aimDifficulty || 0),
        speedStars: Number(diff.tapDifficulty || 0),
        rhythm: Number(diff.rhythmDifficulty || 0),
        readingStars: Number(diff.readingDifficulty || 0),
        flashlightStars: Number(diff.flashlightDifficulty || 0),
        skillsByAcc,
        sim: simResult
    };
}

/**
 * Calcula únicamente el Star Rating nativo de osu!droid con los mods aplicados (sin PP).
 * Útil para filtrar listas grandes por -sr sin recalcular performance completa.
 */
function calculateDroidStars(osuContent, score, cacheKey = null) {
    const { osuDifficulty } = loadDroidModules();
    const contentStr = Buffer.isBuffer(osuContent) ? osuContent.toString('utf8') : String(osuContent);
    const beatmap = getDecodedBeatmap(contentStr, cacheKey);
    const mods = parseMods(score.droid_mods || score.mods);
    const diffAttrs = new osuDifficulty.DroidDifficultyCalculator().calculate(beatmap, mods);
    return {
        stars: Number(diffAttrs.starRating || 0),
        maxCombo: diffAttrs.maxCombo || 0
    };
}

module.exports = {
    loadDroidModules,
    calculateDroidScoreSkills,
    calculateDroidPlayAttributes,
    calculateDroidMapPerformance,
    calculateDroidStars,
    parseMods
};
