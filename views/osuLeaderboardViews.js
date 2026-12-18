const { EmbedBuilder } = require("discord.js");
const {
    getEmbedColor,
    getFormattedScore,
    getGradeEmoji,
    formatMods,
    getPlainStatsString,
    getFlagEmoji,
    getDisplayGamemode,
    formatDecimal,
    isLazerScore
} = require("./osuViewHelpers.js");
const { t } = require("../utils/i18n.js");

/**
 * Renderiza el embed para el comando gap (usuarios vinculados en el beatmap)
 */
async function doOsuGapEmbed(message, user_scores, beatmap_metadata, startIndex = 0, total_plays = 0, locale = "es") {
    let embed_description = '';
    let position = startIndex + 1;

    for (let i = 0; i < user_scores.length; i++) {
        const score = user_scores[i];
        const countryCode = score.user?.country_code || score.country_code;
        const flag = getFlagEmoji(countryCode ? countryCode : "XX");
        const username = score.user?.username || score.username || `User ${score.user_id}`;

        const userId = score.user?.id || score.user_id;
        const isDroid = score.user?.server === 'droid' || score.server === 'droid' || score.droid_mods !== undefined;
        const userUrl = isDroid
            ? `https://osudroid.moe/profile.php?uid=${userId}`
            : `https://osu.ppy.sh/users/${userId}`;
        const username_link = userId ? `[${username}](${userUrl})` : `*${username}*`;

        const isLazer = isLazerScore(score);
        const mods_used = formatMods(score.mods, isLazer, isDroid);

        const total_score = getFormattedScore(score, 'classic', locale);
        let accuracy = formatDecimal(score.accuracy * 100, locale, 2);
    
        const max_combo = score.max_combo;
        const beatmap_max_combo = beatmap_metadata.max_combo;
 
        const activeGamemode = beatmap_metadata.mode || 'osu';
        const statistics = `\`${getPlainStatsString(score.statistics, activeGamemode)}\``;
        let ratio_str = "";
        if (activeGamemode === 'mania') {
            const stats = score.statistics || {};
            const perfect = stats.perfect !== undefined ? stats.perfect : (stats.count_geki || 0);
            const great = stats.great !== undefined ? stats.great : (stats.count_300 || 0);
            const ratio = great > 0 ? formatDecimal(perfect / great, locale, 2) : perfect;
            ratio_str = ` - ${ratio}:1`;
        }
        accuracy = `${accuracy}%${ratio_str}`;
    
        const pp = `${score.pp ? formatDecimal(score.pp, locale, 2) : formatDecimal(0, locale, 2)}`;
        const time_set = `<t:${Math.floor((new Date(score.ended_at || score.created_at)).getTime() / 1000)}:R>`;
    
        let grade_emoji = getGradeEmoji(score.rank, score.passed);
        if (!score.passed && score.map_completion !== undefined) {
            let compVal = Number(score.map_completion);
            if (compVal <= 1.0) compVal = compVal * 100;
            if (compVal > 99.9) compVal = 99.9;
            grade_emoji += ` (${formatDecimal(compVal, locale, 2)}%)`;
        }
 
        const isFirstGlobal = position === 1;
        embed_description = embed_description.concat(isFirstGlobal ?
            `#**${position++}** - ${flag} **${username_link}** - ${time_set} - ${grade_emoji}
            **${total_score}** - **${accuracy}** - **x${max_combo}/${beatmap_max_combo}** - ${statistics} - **${pp}PP** - ${mods_used}\n\n`
            :
            `#${position++} - ${flag} ${username_link} - ${time_set} - ${grade_emoji}
            ${total_score} - ${accuracy} - x${max_combo}/${beatmap_max_combo} - ${statistics} - ${pp}PP - ${mods_used}\n\n`
        );
    }
    
    const embedColor = getEmbedColor(message);

    const embed = new EmbedBuilder()
        .setDescription(embed_description)
        .setColor(embedColor)
        .setFooter({
            text: t(locale, 'gap.embed_footer', { start: startIndex + 1, end: startIndex + user_scores.length, total: total_plays }),
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp();

    return embed;
}

/**
 * Genera el string de contenido de encabezado para el comando gap
 */
function doOsuGapContent(beatmap_metadata, user_scores, sorted_user_scores, page = 1, max_pages = 1, locale = "es") {
    const { title } = beatmap_metadata.beatmapset;
    const { difficulty_rating, version, url} = beatmap_metadata;

    const isUnranked = beatmap_metadata.status === 'pending' || beatmap_metadata.status === 'graveyard';
    const unrankedLabel = isUnranked ? t(locale, 'gap.unranked_map') : '';
    const starsFormatted = formatDecimal(difficulty_rating || 0, locale, 2);
    const mapa = `[${title} [${version}] - ${starsFormatted + '★'} ](${url})${unrankedLabel}`;
    let content = t(locale, 'gap.content_title', { totalUsers: user_scores.length, scoreUsers: sorted_user_scores.length, mapa });

    if (sorted_user_scores.length > 5) {
        content = content.concat(t(locale, 'gap.content_page', { page, max_pages }));
    }

    return content;
}

/**
 * Renderiza el embed para el comando lb (tabla de clasificación de beatmap)
 */
function doOsuLbEmbed(message, scores_chunk, beatmap_metadata, startIndex = 0, total_plays = 0, page = 1, max_pages = 1, parsed_args = {}, usedSupporter = null, locale = "es") {
    let embed_description = '';

    const isFiltered = (parsed_args.modFilter !== null && parsed_args.modFilter !== undefined) || 
                       (parsed_args.modContainFilter !== null && parsed_args.modContainFilter !== undefined) ||
                       (parsed_args.friendsFilter !== null && parsed_args.friendsFilter !== undefined) ||
                       (parsed_args.country !== null && parsed_args.country !== undefined) ||
                       (usedSupporter && usedSupporter.fallback === false);

    scores_chunk.forEach((score, i) => {
        const globalIndex = startIndex + i + 1;
        const countryCode = score.user?.country_code || score.country_code || "";
        const flag = (countryCode && countryCode !== "XX") ? `${getFlagEmoji(countryCode)} ` : "";
        const username = score.user?.username || score.username || 'Usuario';
        const userId = score.user?.id || score.user_id;
        const userUrl = score.user?.server === 'droid'
            ? `https://osudroid.moe/profile.php?uid=${userId}`
            : (score.user?.server === 'gatari' ? `https://osu.gatari.pw/u/${userId}` : `https://osu.ppy.sh/users/${userId}`);
        const userLink = userId ? `[${username}](${userUrl})` : `**${username}**`;

        const isDroid = score.user?.server === 'droid' || score.server === 'droid' || score.droid_mods !== undefined || parsed_args?.server === 'droid';
        const isLazer = isLazerScore(score);
        const mods_used = formatMods(score.mods, isLazer, isDroid);

        const isLazerMode = parsed_args.lazerMode || parsed_args.isLazerMode;
        const legacy_score = getFormattedScore(score, isLazerMode ? 'lazer' : 'classic', locale);
        const accuracy = formatDecimal(score.accuracy * 100, locale, 2);
        const max_combo = score.max_combo;
        const beatmap_max_combo = beatmap_metadata.max_combo;

        const activeGamemode = parsed_args.gamemode || beatmap_metadata.mode || 'osu';
        const stats_str = score.statistics ? getPlainStatsString(score.statistics, activeGamemode) : null;
        let ratio_str = "";
        if (activeGamemode === 'mania' && score.statistics) {
            const stats = score.statistics || {};
            const perfect = stats.perfect !== undefined ? stats.perfect : (stats.count_geki || 0);
            const great = stats.great !== undefined ? stats.great : (stats.count_300 || 0);
            const ratio = great > 0 ? formatDecimal(perfect / great, locale, 2) : perfect;
            ratio_str = ` ▸ **${ratio}:1**`;
        }

        const pp = score.pp ? formatDecimal(score.pp, locale, 2) : formatDecimal(0, locale, 2);
        const rawDate = score.ended_at || score.created_at;
        const time_set = rawDate ? `<t:${Math.floor((new Date(rawDate)).getTime() / 1000)}:R>` : null;

        let grade_emoji = getGradeEmoji(score.rank, score.passed);

        const isFirst = globalIndex === 1;
        const rank_pos = isFirst ? `**#${globalIndex}**` : `#${globalIndex}`;
        const global_rank = (isFiltered && score.leaderboardRank) ? ` (🌐 #${score.leaderboardRank})` : "";

        const formatted_score = isFirst ? `**${legacy_score}**` : `${legacy_score}`;
        const formatted_accuracy = isFirst ? `**${accuracy}%**` : `${accuracy}%`;
        const formatted_pp = isFirst ? `__**${pp}pp**__` : `__${pp}pp__`;
        const formatted_combo = isFirst ? `**x${max_combo}**` : `x${max_combo}`;

        const sublineParts = [time_set, stats_str].filter(Boolean);
        const subline = sublineParts.length > 0 ? `\n ▸ ${sublineParts.join(' ▸ ')}` : "";
        const score_line = `${rank_pos}${global_rank} ▸ ${flag}${userLink} ▸ ${formatted_score} ▸ ${formatted_accuracy}${ratio_str} ▸ ${formatted_pp} ▸ ${formatted_combo}/${beatmap_max_combo} ▸ +${mods_used}${subline}\n\n`;

        embed_description = embed_description.concat(score_line);
    });

    const embedColor = getEmbedColor(message);

    const beatmap_cover = beatmap_metadata.beatmapset.covers["list@2x"] || beatmap_metadata.beatmapset.covers.cover;

    let footerText = t(locale, 'leaderboard.embed_footer', {
        start: startIndex + 1,
        end: startIndex + scores_chunk.length,
        total: total_plays,
        page,
        max_pages
    });
    if (usedSupporter) {
        const fallbackText = usedSupporter.fallback ? t(locale, 'leaderboard.pool_fallback') : '';
        footerText += t(locale, 'leaderboard.embed_footer_pool', {
            username: usedSupporter.username,
            fallbackText
        });
    }

    const embed = new EmbedBuilder()
        .setDescription(embed_description)
        .setColor(embedColor)
        .setThumbnail(beatmap_cover)
        .setFooter({
            text: footerText,
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp();

    return embed;
}

/**
 * Genera el string de contenido de encabezado para el comando lb
 */
function doOsuLbContent(beatmap_metadata, targetGamemode, countryCode = null, friendsUsername = null, isLazerMode = false, locale = "es", serverName = null) {
    const { title } = beatmap_metadata.beatmapset;
    const { difficulty_rating, version, url } = beatmap_metadata;
    const serverKey = serverName && serverName.toLowerCase().includes('droid') ? 'droid' : null;
    const displayMode = getDisplayGamemode(targetGamemode, serverKey);
    const suffix = serverKey === 'droid' ? "" : (isLazerMode ? " (lazer)" : " (stable)");

    const starsFormatted = formatDecimal(difficulty_rating || 0, locale, 2);
    const mapa = `[${title} [${version}] - ${starsFormatted + '★'} ](${url})`;
    let titleText = "";
    if (serverName && serverKey !== 'droid') {
        titleText = t(locale, 'leaderboard.content_server', {
            serverName,
            suffix,
            mode: displayMode
        });
    } else if (countryCode) {
        titleText = t(locale, 'leaderboard.content_country', {
            country: countryCode.toUpperCase(),
            suffix,
            mode: displayMode
        });
    } else if (friendsUsername) {
        titleText = t(locale, 'leaderboard.content_friends', {
            username: friendsUsername,
            suffix,
            mode: displayMode
        });
    } else {
        titleText = t(locale, 'leaderboard.content_standard', {
            suffix,
            mode: displayMode
        });
    }
    return `${titleText}\n${mapa}`;
}

module.exports = {
    doOsuGapEmbed,
    doOsuGapContent,
    doOsuLbEmbed,
    doOsuLbContent
};
