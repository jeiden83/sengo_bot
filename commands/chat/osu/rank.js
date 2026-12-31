const { getUserTopScores, getOsuUser, argsParser } = require("../../utils/osu.js");
const { getAvatarUrl: getDroidAvatarUrl } = require("../../../models/osuDroidModel.js");
const { calculateTargetRankPP, calculateEffortMatrix } = require("../../../models/OsuRankModel.js");
const { doOsuRankEmbed } = require("../../../views/osuRankViews.js");
const { t } = require("../../../utils/i18n.js");

const MAX_RANK_INPUT = 10000000;

/**
 * Extrae el rango objetivo (ej: 10000, #10,000, 10k, 1.5k) y opcionalmente un código de país (ej: VE, ES, CL)
 * dejando el resto limpio para argsParser.
 * @param {string[]|string} args
 */
function parseRankArgs(args) {
    const tokens = Array.isArray(args)
        ? args.map(a => String(a).trim()).filter(Boolean)
        : String(args || '').trim().split(/\s+/).filter(Boolean);

    const valueFlags = new Set(['-i', '-index', '-g', '-p', '-page', '-m', '-mods', '-mode', '-modo', '-o', '-user', '-usuario', '-pais', '-country', '-c']);

    let targetIdx = -1;
    let targetRank = null;
    let invalid = false;
    let targetCountry = null;

    // 1. Buscar flag explícito -pais / -country / -c
    for (let i = 0; i < tokens.length; i++) {
        const lower = tokens[i].toLowerCase();
        if ((lower === '-pais' || lower === '-country' || lower === '-c') && i + 1 < tokens.length) {
            const cc = tokens[i + 1].toUpperCase();
            if (/^[A-Z]{2}$/.test(cc)) {
                targetCountry = cc;
                tokens.splice(i, 2);
                break;
            }
        }
    }

    // 2. Buscar token de rango: #10000, #10,000, 10k, 1.5k, 500
    for (let i = 0; i < tokens.length; i++) {
        const prev = i > 0 ? tokens[i - 1].toLowerCase() : '';
        if (valueFlags.has(prev)) continue;

        const tok = tokens[i];
        const m = tok.match(/^#?(-?\d+(?:[.,]\d+)?)(k)?$/i);
        if (m) {
            targetIdx = i;
            let numStr = m[1];
            const isK = Boolean(m[2]);

            if (isK) {
                numStr = numStr.replace(',', '.');
                targetRank = Math.round(parseFloat(numStr) * 1000);
            } else {
                // Quitar separadores de miles (ej: 10,000 o 10.000)
                numStr = numStr.replace(/[.,]/g, '');
                targetRank = parseInt(numStr, 10);
            }

            if (!Number.isFinite(targetRank) || targetRank < 1 || targetRank > MAX_RANK_INPUT) {
                invalid = true;
                targetRank = null;
            }
            break;
        }
    }

    const remainingArgs = targetIdx >= 0 ? tokens.filter((_, idx) => idx !== targetIdx) : tokens;

    // 3. Si el usuario puso "s.rank #50 VE" sin flag, detectar código ISO de 2 letras justo después del rango
    if (!targetCountry && targetIdx >= 0 && tokens[targetIdx + 1]) {
        const nextTok = tokens[targetIdx + 1];
        if (/^[A-Z]{2}$/.test(nextTok)) {
            targetCountry = nextTok;
            const rmIdx = remainingArgs.indexOf(nextTok);
            if (rmIdx !== -1) remainingArgs.splice(rmIdx, 1);
        }
    }

    return { targetRank, invalid, targetCountry, remainingArgs };
}

async function run(messages, args) {
    const { message, res } = messages;
    const locale = message.locale || 'es';

    const { targetRank, invalid, targetCountry, remainingArgs } = parseRankArgs(args);
    if (invalid) {
        return t(locale, 'rank.err_invalid_rank');
    }
    if (targetRank === null) {
        return t(locale, 'rank.err_no_rank');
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
        return t(locale, 'rank.err_no_user');
    }

    const gamemode = parser_res.parsed_args.gamemode || osuUser?.playmode || 'osu';
    const server = osuUser?.server || parser_res.parsed_args.server || 'bancho';
    const isDroid = server === 'droid';

    const targetInfo = await calculateTargetRankPP({
        targetRank,
        gamemode,
        countryCode: targetCountry,
        server
    });

    if (!targetInfo || !Number.isFinite(targetInfo.targetPP)) {
        return t(locale, targetCountry ? 'rank.err_country_limit' : 'rank.err_rank_unavailable', {
            rank: targetRank
        });
    }

    const existingPPs = scores.map(s => s.pp || 0);
    const currentPP = (typeof osuUser?.statistics?.pp === 'number' && Number.isFinite(osuUser.statistics.pp))
        ? osuUser.statistics.pp
        : existingPPs.slice(0, isDroid ? 50 : 100).reduce((acc, pp, i) => acc + pp * Math.pow(0.95, i), 0);

    const currentGlobalRank = osuUser?.statistics?.global_rank || osuUser?.statistics?.rank?.global || null;
    const currentCountryRank = osuUser?.statistics?.rank?.country ?? osuUser?.statistics?.country_rank ?? null;
    const countryCode = osuUser?.country_code || osuUser?.country?.code || null;

    const alreadyReached = currentPP >= targetInfo.targetPP;
    const maxTopSize = isDroid ? 50 : 100;

    const effortMatrix = alreadyReached
        ? []
        : calculateEffortMatrix(existingPPs, currentPP, targetInfo.targetPP, maxTopSize);

    const userDisplay = osuUser || {
        id: scores[0]?.user_id || '',
        username: scores[0]?.user?.username || 'Player',
        avatar_url: isDroid ? getDroidAvatarUrl(scores[0]?.user_id) : null
    };
    if (isDroid && !userDisplay.avatar_url && userDisplay.id) {
        userDisplay.avatar_url = getDroidAvatarUrl(userDisplay.id);
    }

    const embed = doOsuRankEmbed(message, {
        user: userDisplay,
        gamemode,
        server,
        targetRank,
        targetPP: targetInfo.targetPP,
        currentPP,
        currentGlobalRank,
        currentCountryRank,
        countryCode,
        targetCountry,
        holderUsername: targetInfo.holderUsername || null,
        effortMatrix,
        alreadyReached
    }, locale);

    return { embeds: [embed] };
}

run.description = {
    header: "Calcula cuánto PP y qué jugadas necesitas para alcanzar un rango objetivo",
    body: "Consulta el PP necesario para llegar a un rango global o nacional (Bancho u osu!droid), muestra una barra de progreso y la Pirámide de Esfuerzo (1, 2 o 5 jugadas).",
    usage: "s.rank <rango> [PAÍS] [usuario] [-std|-taiko|-fruits|-mania] [-droid|-bancho]\nEjemplo: s.rank 10k\nEjemplo: s.rank #50 VE Milin\nEjemplo: s.rank 100 -droid"
};

run.alias = {
    reach: {},
    meta: {}
};

run.flags = ['-pais', '-country', '-std', '-taiko', '-fruits', '-mania', '-droid', '-bancho', '-o'];

module.exports = {
    run,
    parseRankArgs
};
