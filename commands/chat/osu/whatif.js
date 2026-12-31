const { getUserTopScores, getOsuUser, argsParser, estimateGlobalRankByPP, estimateCountryRankByPP } = require("../../utils/osu.js");
const { estimateDroidRankByPP, getAvatarUrl: getDroidAvatarUrl } = require("../../../models/osuDroidModel.js");
const { doOsuWhatIfEmbed } = require("../../../views/osuWhatIfViews.js");
const { t } = require("../../../utils/i18n.js");

const MAX_PP_INPUT = 100000;
const TOP_SCORE_LIMIT = 100;
const WEIGHT_BASE = 0.95;

/**
 * Extrae el valor de PP simulado de los argumentos y devuelve el resto limpio para argsParser.
 * @param {string[]|string} args
 * @returns {{ targetPP: number|null, invalid: boolean, remainingArgs: string[] }}
 */
function parseWhatIfArgs(args) {
    const tokens = Array.isArray(args)
        ? args.map(a => String(a).trim()).filter(Boolean)
        : String(args || '').trim().split(/\s+/).filter(Boolean);

    // Primera pasada: priorizar token explícito con sufijo "pp" (ej: 400pp, 420.5pp, -10pp)
    let targetIdx = tokens.findIndex(tok => /^-?\d+(?:[.,]\d+)?pp$/i.test(tok));

    // Segunda pasada: primer número suelto que no sea argumento de un flag (-i, -g, -p, etc.)
    if (targetIdx === -1) {
        const valueFlags = new Set(['-i', '-index', '-g', '-p', '-page', '-m', '-mods', '-mode', '-modo', '-o', '-user', '-usuario']);
        for (let i = 0; i < tokens.length; i++) {
            const prev = i > 0 ? tokens[i - 1].toLowerCase() : '';
            if (valueFlags.has(prev)) continue;
            if (/^-?\d+(?:[.,]\d+)?$/.test(tokens[i])) {
                targetIdx = i;
                break;
            }
        }
    }

    if (targetIdx === -1) {
        return { targetPP: null, invalid: false, remainingArgs: tokens };
    }

    const raw = tokens[targetIdx].replace(/pp$/i, '').replace(',', '.');
    const targetPP = parseFloat(raw);
    const remainingArgs = tokens.filter((_, idx) => idx !== targetIdx);

    if (!Number.isFinite(targetPP) || targetPP <= 0 || targetPP > MAX_PP_INPUT) {
        return { targetPP: null, invalid: true, remainingArgs };
    }

    return { targetPP, invalid: false, remainingArgs };
}

/**
 * Calcula el impacto de insertar una jugada nueva de `targetPP` en un listado de top scores.
 * @param {number[]} existingPPs - Lista de valores de PP actuales del usuario.
 * @param {number} profilePP - PP total oficial reportado por el perfil.
 * @param {number} targetPP - PP de la jugada hipotética.
 */
function calculateWhatIfProjection(existingPPs, profilePP, targetPP, maxTopSize = TOP_SCORE_LIMIT) {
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

    // Determinar en qué posición entraría (1-indexed)
    let insertIdx = sorted.findIndex(pp => targetPP >= pp);
    if (insertIdx === -1) {
        insertIdx = sorted.length;
    }

    const inTop100 = insertIdx < maxTopSize;
    const placement = inTop100 ? insertIdx + 1 : null;

    let newTopPP = originalTopPP;
    if (inTop100) {
        const simulated = [...sorted];
        simulated.splice(insertIdx, 0, targetPP);
        newTopPP = 0;
        const limit = Math.min(simulated.length, maxTopSize);
        for (let i = 0; i < limit; i++) {
            newTopPP += simulated[i] * Math.pow(WEIGHT_BASE, i);
        }
    }

    const newTotalPP = inTop100 ? (newTopPP + bonusPP) : currentPP;
    const diffPP = Math.max(0, newTotalPP - currentPP);

    return {
        originalTopPP,
        bonusPP,
        currentPP,
        newTopPP,
        newTotalPP,
        diffPP,
        placement,
        inTop100,
        topLimit: maxTopSize
    };
}

async function run(messages, args) {
    const { message, res } = messages;
    const locale = message.locale || 'es';

    const { targetPP, invalid, remainingArgs } = parseWhatIfArgs(args);
    if (invalid) {
        return t(locale, 'whatif.err_invalid_pp');
    }
    if (targetPP === null) {
        return t(locale, 'whatif.err_no_pp');
    }

    const parser_res = await argsParser(remainingArgs, {
        message,
        res,
        command_function: getUserTopScores,
        ignoreBeatmap: true
    });

    if (typeof parser_res.fn_response === 'string') {
        return parser_res.fn_response;
    }

    const scores = Array.isArray(parser_res.fn_response) ? parser_res.fn_response : [];
    const osuUser = await getOsuUser(parser_res.parsed_args).catch(() => null);

    if (!osuUser && scores.length === 0) {
        return t(locale, 'whatif.err_no_user');
    }

    const gamemode = parser_res.parsed_args.gamemode || osuUser?.playmode || 'osu';
    const server = osuUser?.server || parser_res.parsed_args.server || 'bancho';
    const isDroid = server === 'droid';

    const existingPPs = scores.map(s => s.pp || 0);
    const profilePP = osuUser?.statistics?.pp;
    // La API de osu!droid solo expone las top 50 jugadas; usar 50 evita falsos "+X pp" en puesto #51.
    const maxTopSize = isDroid ? 50 : TOP_SCORE_LIMIT;
    const projection = calculateWhatIfProjection(existingPPs, profilePP, targetPP, maxTopSize);

    const currentGlobalRank = osuUser?.statistics?.global_rank || osuUser?.statistics?.rank?.global || null;
    const currentCountryRank = osuUser?.statistics?.rank?.country ?? osuUser?.statistics?.country_rank ?? null;
    const countryCode = osuUser?.country_code || osuUser?.country?.code || null;
    const hasCountry = Boolean(countryCode && countryCode !== 'XX');

    let newGlobalRank = null;
    let newCountryRank = null;

    if (server === 'bancho' || isDroid) {
        if (projection.diffPP <= 0.004) {
            newGlobalRank = currentGlobalRank;
            newCountryRank = currentCountryRank;
        } else {
            const [globalRes, countryRes] = await Promise.allSettled([
                isDroid
                    ? estimateDroidRankByPP(projection.newTotalPP, 'all', currentGlobalRank)
                    : estimateGlobalRankByPP(projection.newTotalPP, gamemode),
                hasCountry
                    ? (isDroid
                        ? estimateDroidRankByPP(projection.newTotalPP, countryCode, currentCountryRank)
                        : estimateCountryRankByPP(countryCode, projection.newTotalPP, gamemode, currentCountryRank))
                    : Promise.resolve(null)
            ]);

            if (globalRes.status === 'fulfilled' && globalRes.value) {
                newGlobalRank = globalRes.value;
                if (currentGlobalRank && newGlobalRank > currentGlobalRank) {
                    newGlobalRank = currentGlobalRank;
                }
            }

            if (countryRes.status === 'fulfilled' && countryRes.value) {
                newCountryRank = countryRes.value;
                if (currentCountryRank && newCountryRank > currentCountryRank) {
                    newCountryRank = currentCountryRank;
                }
            }
        }
    }

    const diffGlobalRank = (currentGlobalRank && newGlobalRank) ? (currentGlobalRank - newGlobalRank) : null;
    const diffCountryRank = (currentCountryRank && newCountryRank) ? (currentCountryRank - newCountryRank) : null;

    const userDisplay = osuUser || {
        id: scores[0]?.user_id || '',
        username: scores[0]?.user?.username || 'Player',
        avatar_url: isDroid ? getDroidAvatarUrl(scores[0]?.user_id) : null
    };
    if (isDroid && !userDisplay.avatar_url && userDisplay.id) {
        userDisplay.avatar_url = getDroidAvatarUrl(userDisplay.id);
    }

    const embed = doOsuWhatIfEmbed(message, {
        user: userDisplay,
        gamemode,
        server,
        targetPP,
        placement: projection.placement,
        inTop100: projection.inTop100,
        topLimit: projection.topLimit,
        currentPP: projection.currentPP,
        newTotalPP: projection.newTotalPP,
        diffPP: projection.diffPP,
        currentGlobalRank,
        newGlobalRank,
        diffGlobalRank,
        currentCountryRank,
        newCountryRank,
        diffCountryRank,
        countryCode
    }, locale);

    return { embeds: [embed] };
}

run.description = {
    header: "Simula cuánto PP y rango aproximado ganarías con una nueva jugada de X pp",
    body: "Inserta una puntuación hipotética en tu top 100 (Bancho o osu!droid) y proyecta tu nuevo PP total, posición en tu top y rango global/nacional aproximado.",
    usage: "s.whatif <pp> [usuario] [-std|-taiko|-fruits|-mania] [-droid|-bancho] [-stable|-lazer]\nEjemplo: s.whatif 400\nEjemplo: s.whatif 500pp Milin -droid"
};

run.alias = {
    wi: {},
    what_if: {}
};

run.flags = ['-std', '-taiko', '-fruits', '-mania', '-droid', '-bancho', '-stable', '-lazer', '-o'];

module.exports = {
    run,
    parseWhatIfArgs,
    calculateWhatIfProjection
};
