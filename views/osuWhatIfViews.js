const { EmbedBuilder } = require("discord.js");
const { getEmbedColor, getFlagEmoji } = require("./osuViewHelpers.js");
const { t, formatNumber, formatDecimal } = require("../utils/i18n.js");

const MODE_LABELS = {
    osu: "osu!standard",
    taiko: "osu!taiko",
    fruits: "osu!catch",
    mania: "osu!mania"
};

/**
 * Construye el embed de proyección "What If" para un usuario y un valor de PP simulado.
 * @param {object} message - Mensaje de Discord (o mock compatible).
 * @param {object} data - Datos calculados de la simulación.
 * @param {string} [locale='es'] - Idioma de respuesta ('es' | 'en').
 * @returns {EmbedBuilder}
 */
function doOsuWhatIfEmbed(message, data, locale = 'es') {
    const {
        user,
        gamemode = 'osu',
        server = 'bancho',
        targetPP,
        placement,
        inTop100,
        topLimit = 100,
        currentPP,
        newTotalPP,
        diffPP,
        currentGlobalRank,
        newGlobalRank,
        diffGlobalRank,
        currentCountryRank,
        newCountryRank,
        diffCountryRank,
        countryCode
    } = data;

    const isDroid = server === 'droid';
    const username = user?.username || 'Player';
    const userId = user?.id || user?.uid || '';
    const avatarUrl = user?.avatar_url || null;
    const effectiveCountry = (countryCode && countryCode !== 'XX') ? countryCode.toUpperCase() : null;
    const flag = effectiveCountry ? getFlagEmoji(effectiveCountry) : '🌐';

    const profileUrl = isDroid
        ? `https://osudroid.moe/profile/${userId}`
        : `https://osu.ppy.sh/users/${userId}/${gamemode}`;

    const rankParts = [];
    if (currentGlobalRank) {
        rankParts.push(`#${formatNumber(currentGlobalRank, locale)}`);
    }
    if (currentCountryRank && effectiveCountry) {
        rankParts.push(`${effectiveCountry}${formatNumber(currentCountryRank, locale)}`);
    }
    const rankSuffix = rankParts.length > 0 ? ` (${rankParts.join(' ')})` : '';
    const authorName = `${username}: ${formatDecimal(currentPP, locale, 2)}pp${rankSuffix}`;

    const fmtTargetPP = Number.isInteger(targetPP)
        ? formatNumber(targetPP, locale)
        : formatDecimal(targetPP, locale, 2);

    const fmtDiffPP = formatDecimal(Math.max(0, diffPP), locale, 2);
    const fmtNewPP = formatDecimal(newTotalPP, locale, 2);

    const lines = [];
    if (inTop100 && placement) {
        lines.push(t(locale, 'whatif.placement_in_top', {
            pp: fmtTargetPP,
            username,
            placement: formatNumber(placement, locale)
        }));
    } else {
        lines.push(t(locale, 'whatif.placement_outside', {
            pp: fmtTargetPP,
            username,
            limit: topLimit
        }));
    }

    if (diffPP > 0.004) {
        if (newGlobalRank && diffGlobalRank !== null && diffGlobalRank >= 0) {
            lines.push(t(locale, 'whatif.change_with_rank', {
                diffPP: fmtDiffPP,
                newPP: fmtNewPP,
                newRank: formatNumber(newGlobalRank, locale),
                diffRank: formatNumber(diffGlobalRank, locale)
            }));
        } else {
            lines.push(t(locale, 'whatif.change_no_rank', {
                diffPP: fmtDiffPP,
                newPP: fmtNewPP
            }));
        }

        if (newCountryRank && diffCountryRank !== null && diffCountryRank >= 0 && effectiveCountry) {
            lines.push(t(locale, 'whatif.country_rank_line', {
                flag,
                country: effectiveCountry,
                newCountryRank: formatNumber(newCountryRank, locale),
                diffCountryRank: formatNumber(diffCountryRank, locale)
            }));
        }
    } else {
        lines.push(t(locale, 'whatif.no_change'));
    }

    const modeLabel = isDroid ? 'osu!droid' : (MODE_LABELS[gamemode] || `osu!${gamemode}`);

    const embed = new EmbedBuilder()
        .setColor(getEmbedColor(message))
        .setAuthor({
            name: `${flag} ${authorName}`,
            url: userId ? profileUrl : undefined
        })
        .setTitle(t(locale, 'whatif.title', { username, pp: fmtTargetPP }))
        .setDescription(lines.join('\n'))
        .setFooter({
            text: t(locale, 'whatif.footer', { mode: modeLabel })
        });

    if (avatarUrl) {
        embed.setThumbnail(avatarUrl);
    }

    return embed;
}

module.exports = {
    doOsuWhatIfEmbed
};
