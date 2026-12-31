const { EmbedBuilder } = require("discord.js");
const { getEmbedColor, getFlagEmoji } = require("./osuViewHelpers.js");
const { buildProgressBar } = require("../models/OsuRankModel.js");
const { t, formatNumber, formatDecimal } = require("../utils/i18n.js");

const MODE_LABELS = {
    osu: "osu!standard",
    taiko: "osu!taiko",
    fruits: "osu!catch",
    mania: "osu!mania"
};

/**
 * Construye el embed para el comando s.rank / s.reach.
 * @param {object} message - Mensaje de Discord (o mock compatible).
 * @param {object} data - Datos calculados de la meta de rango.
 * @param {string} [locale='es'] - Idioma ('es' | 'en').
 * @returns {EmbedBuilder}
 */
function doOsuRankEmbed(message, data, locale = 'es') {
    const {
        user,
        gamemode = 'osu',
        server = 'bancho',
        targetRank,
        targetPP,
        currentPP,
        currentGlobalRank,
        currentCountryRank,
        countryCode,
        targetCountry = null,
        holderUsername = null,
        effortMatrix = [],
        alreadyReached = false
    } = data;

    const isDroid = server === 'droid';
    const username = user?.username || 'Player';
    const userId = user?.id || user?.uid || '';
    const avatarUrl = user?.avatar_url || null;
    const effectiveCountry = (countryCode && countryCode !== 'XX') ? countryCode.toUpperCase() : null;
    const userFlag = effectiveCountry ? getFlagEmoji(effectiveCountry) : '🌐';

    const profileUrl = isDroid
        ? `https://osudroid.moe/profile/${userId}`
        : `https://osu.ppy.sh/users/${userId}/${gamemode}`;

    const rankParts = [];
    if (currentGlobalRank) rankParts.push(`#${formatNumber(currentGlobalRank, locale)}`);
    if (currentCountryRank && effectiveCountry) rankParts.push(`${effectiveCountry}${formatNumber(currentCountryRank, locale)}`);
    const rankSuffix = rankParts.length > 0 ? ` (${rankParts.join(' ')})` : '';
    const authorName = `${username}: ${formatDecimal(currentPP, locale, 2)}pp${rankSuffix}`;

    const fmtTargetRank = `#${formatNumber(targetRank, locale)}`;
    const fmtTargetPP = formatDecimal(targetPP, locale, 2);
    const fmtCurrentPP = formatDecimal(currentPP, locale, 2);
    const diffPP = Math.max(0, targetPP - currentPP);
    const fmtDiffPP = formatDecimal(diffPP, locale, 2);

    const scopeLabel = targetCountry
        ? `${getFlagEmoji(targetCountry)} ${targetCountry}`
        : t(locale, 'rank.scope_global');

    const modeLabel = isDroid ? 'osu!droid' : (MODE_LABELS[gamemode] || `osu!${gamemode}`);

    const lines = [];

    if (holderUsername) {
        lines.push(t(locale, 'rank.current_holder', {
            rank: fmtTargetRank,
            scope: scopeLabel,
            holder: holderUsername,
            pp: fmtTargetPP
        }));
    }

    if (alreadyReached) {
        lines.push(t(locale, 'rank.already_reached', {
            username,
            rank: fmtTargetRank,
            scope: scopeLabel,
            currentPP: fmtCurrentPP,
            targetPP: fmtTargetPP
        }));
    } else {
        const { bar, pct } = buildProgressBar(currentPP, targetPP, 16);
        lines.push(t(locale, 'rank.progress_line', {
            rank: fmtTargetRank,
            bar,
            pct: formatDecimal(pct, locale, 1),
            diffPP: fmtDiffPP
        }));
        lines.push(t(locale, 'rank.pp_summary', {
            currentPP: fmtCurrentPP,
            targetPP: fmtTargetPP
        }));

        if (effortMatrix.length > 0) {
            lines.push('');
            lines.push(`**${t(locale, 'rank.effort_title')}**`);
            for (const entry of effortMatrix) {
                const playPPStr = formatDecimal(entry.playPP, locale, 2);
                const placementStr = entry.placement
                    ? t(locale, 'rank.effort_placement', { placement: formatNumber(entry.placement, locale) })
                    : t(locale, 'rank.effort_outside');

                const key = entry.count === 1
                    ? 'rank.effort_single'
                    : (entry.count === 2 ? 'rank.effort_double' : 'rank.effort_multi');

                lines.push(t(locale, key, {
                    count: entry.count,
                    pp: playPPStr,
                    placement: placementStr
                }));
            }
        }
    }

    const embed = new EmbedBuilder()
        .setColor(getEmbedColor(message))
        .setAuthor({
            name: `${userFlag} ${authorName}`,
            url: userId ? profileUrl : undefined
        })
        .setTitle(t(locale, 'rank.title', { rank: fmtTargetRank, scope: scopeLabel }))
        .setDescription(lines.join('\n'))
        .setFooter({
            text: t(locale, 'rank.footer', { mode: modeLabel })
        });

    if (avatarUrl) {
        embed.setThumbnail(avatarUrl);
    }

    return embed;
}

module.exports = {
    doOsuRankEmbed
};
