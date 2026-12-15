const { EmbedBuilder } = require("discord.js");
const country_codes = require("../src/country_codes.json");
const { getEmbedColor, formatMods, isLazerScore, getGradeEmoji, getPlainStatsString, formatNumber, formatDecimal, getActiveSortFilter, getSortAttributeBadge } = require("./osuViewHelpers.js");
const { t } = require("../utils/i18n.js");

/**
 * Genera el embed con la tabla del ranking nacional o regional comprimido.
 */
function doOsuRankingEmbed({ chunk, total, startIndex, countryFilter, gamemodeName, targetGamemode, server = 'bancho', isAccSort, isScoreSort, isTotalScoreSort, isRegional, regionName, message, isTopsSort }) {
    const locale = message.locale || 'es';
    const countryInfo = country_codes[countryFilter];
    const countryName = countryInfo ? countryInfo.country : (chunk[0]?.user?.country?.name || countryFilter);
    const embedColor = getEmbedColor(message);

    const lines = chunk.map((item, index) => {
        const flagCode = (item.user?.country_code || countryFilter).toLowerCase();
        const flag = `:flag_${flagCode}:`;
        const displayRank = startIndex + index + 1;
        const localRank = `**#${displayRank}**`;
        const userId = item.user_id || item.user?.id;
        const username = item.username || item.user?.username;
        
        let mainValueStr = "";
        let secondLine = "";
        const rankLabel = t(locale, 'nacional.rank_label');

        if (isTopsSort) {
            const topsCount = formatNumber(item.tops_count || 0, locale);
            const snipesCount = formatNumber(item.snipes_count || 0, locale);
            mainValueStr = `**${topsCount} ${t(locale, 'nacional.tops_label')}**`;
            secondLine = `  ↳ ${t(locale, 'nacional.snipes_label')}: **${snipesCount}**`;
        } else if (isScoreSort || isTotalScoreSort) {
            const scoreVal = isTotalScoreSort ? (item.total_score || 0) : (item.ranked_score || 0);
            const scoreSuffix = isTotalScoreSort ? t(locale, 'nacional.suffix_total_score') : t(locale, 'nacional.suffix_score');
            const scoreStr = `**${formatNumber(scoreVal, locale)} ${scoreSuffix}**`;
            const ppStr = `${formatNumber(Math.round(item.pp), locale)} pp`;
            
            let accStr = "";
            if (item.hit_accuracy !== undefined && item.hit_accuracy !== null) {
                accStr = ` | \`${formatDecimal(item.hit_accuracy, locale, 2)}%\` acc`;
            }

            mainValueStr = `${scoreStr}${accStr}`;

            if (isRegional) {
                secondLine = `  ↳ pp: **${ppStr}** • ${rankLabel}: **#${formatNumber(item.global_rank, locale)}** ${t(locale, 'nacional.global_rank_label')}`;
            } else {
                const natRank = item.country_rank ? `**#${formatNumber(item.country_rank, locale)}** ${t(locale, 'nacional.national_rank_label')} • ` : "";
                secondLine = `  ↳ pp: **${ppStr}** • ${natRank}**#${formatNumber(item.global_rank, locale)}** ${t(locale, 'nacional.global_rank_label')}`;
            }
        } else {
            const ppStr = `**${formatNumber(Math.round(item.pp), locale)} pp**`;
            
            let accStr = "";
            if (item.hit_accuracy !== undefined && item.hit_accuracy !== null) {
                accStr = ` | \`${formatDecimal(item.hit_accuracy, locale, 2)}%\` acc`;
            }

            mainValueStr = `${ppStr}${accStr}`;

            if (isRegional) {
                secondLine = `  ↳ ${rankLabel}: **#${formatNumber(item.global_rank, locale)}** ${t(locale, 'nacional.global_rank_label')}`;
            } else if (isAccSort) {
                secondLine = `  ↳ ${rankLabel}: **#${formatNumber(item.country_rank, locale)}** ${t(locale, 'nacional.national_rank_label')} • **#${formatNumber(item.global_rank, locale)}** ${t(locale, 'nacional.global_rank_label')}`;
            } else if (item.global_rank && item.global_rank > 0) {
                secondLine = `  ↳ ${rankLabel}: **#${formatNumber(item.global_rank, locale)}** ${t(locale, 'nacional.global_rank_label')}`;
            } else if (item.play_count != null && item.play_count > 0) {
                secondLine = `  ↳ Playcount: **${formatNumber(item.play_count, locale)}**`;
            }
        }

        const userUrl = server === 'droid'
            ? `https://osudroid.moe/profile.php?uid=${userId}`
            : `https://osu.ppy.sh/users/${userId}`;
        const firstLine = `${localRank} ${flag} [**${username}**](${userUrl}) - ${mainValueStr}`;
        return secondLine ? `${firstLine}\n${secondLine}` : firstLine;
    });

    const currentPage = Math.floor(startIndex / 10) + 1;
    const maxPages = Math.ceil(total / 10) || 1;
    const fromRank = startIndex + 1;
    const toRank = startIndex + chunk.length;

    let titlePrefix = t(locale, 'nacional.embed_title_national');
    if (isTopsSort) {
        titlePrefix = t(locale, 'nacional.embed_title_tops');
    } else if (isRegional) {
        titlePrefix = t(locale, 'nacional.embed_title_regional');
        if (isScoreSort) {
            titlePrefix = t(locale, 'nacional.embed_title_regional_score');
        } else if (isTotalScoreSort) {
            titlePrefix = t(locale, 'nacional.embed_title_regional_totalscore');
        }
    } else if (isAccSort) {
        titlePrefix = t(locale, 'nacional.embed_title_acc');
    } else if (isScoreSort) {
        titlePrefix = t(locale, 'nacional.embed_title_score');
    } else if (isTotalScoreSort) {
        titlePrefix = t(locale, 'nacional.embed_title_totalscore');
    }

    const locationStr = isRegional && regionName ? `${countryName} (${regionName})` : countryName;

    const embed = new EmbedBuilder()
        .setTitle(`${titlePrefix} (${gamemodeName}) - ${locationStr}`)
        .setDescription(lines.length > 0 ? lines.join('\n\n') : t(locale, 'nacional.no_players'))
        .setColor(embedColor)
        .setThumbnail(`https://flagcdn.com/w160/${countryFilter.toLowerCase()}.png`)
        .setFooter({
            text: t(locale, 'nacional.footer_page_info', {
                page: currentPage,
                pages: maxPages,
                from: fromRank,
                to: toRank,
                total: formatNumber(total, locale)
            })
        });

    return embed;
}

/**
 * Genera el embed con el listado de regiones/subdivisiones de un país.
 */
function doSubdivisionsEmbed({ subdivisions, countryFilter, page, total, message }) {
    const locale = message.locale || 'es';
    const embedColor = getEmbedColor(message);
    const pageSize = 20;
    const startIndex = (page - 1) * pageSize;
    const chunk = subdivisions.slice(startIndex, startIndex + pageSize);
    
    const lines = chunk.map((sub, index) => {
        const itemNumber = startIndex + index + 1;
        const subType = sub.type === 'State' ? t(locale, 'nacional.subdivision_type_state') : sub.type;
        return `${itemNumber}. **${sub.name}** (\`${sub.code}\`) - *${subType}*`;
    });
    
    const maxPages = Math.ceil(subdivisions.length / pageSize) || 1;
    const countryInfo = country_codes[countryFilter];
    const countryName = countryInfo ? countryInfo.country : countryFilter;
    
    const desc = t(locale, 'nacional.subdivisions_desc', {
        lines: lines.join('\n')
    });

    const embed = new EmbedBuilder()
        .setTitle(t(locale, 'nacional.subdivisions_title', { code: countryFilter.toLowerCase(), country: countryName }))
        .setDescription(desc)
        .setColor(embedColor)
        .setThumbnail(`https://flagcdn.com/w160/${countryFilter.toLowerCase()}.png`)
        .setFooter({
            text: t(locale, 'nacional.subdivisions_footer', {
                page,
                pages: maxPages,
                total: formatNumber(subdivisions.length, locale)
            })
        });
        
    return embed;
}

/**
 * Genera el embed con los detalles de Ranked Play de un único usuario.
 */
function doOsuRankedProfileEmbed(message, osuUser, matchmaking, locale = 'es') {
    const embedColor = getEmbedColor(message);
    const winRate = matchmaking.plays > 0 ? formatDecimal((matchmaking.first_placements / matchmaking.plays) * 100, locale, 1) : formatDecimal(0, locale, 1);
    const formattedRank = matchmaking.rank ? formatNumber(matchmaking.rank, locale) : t(locale, 'nacional.no_players'); // o similar
    const formattedRating = formatNumber(matchmaking.rating || 0, locale);
    const isProvisionalStr = matchmaking.is_rating_provisional ? ` *(${t(locale, 'ranked.profile_provisional')})*` : '';

    const descLines = [
        `🏆 **Ranked Play (lazer)**`,
        ` ▸ **${t(locale, 'ranked.profile_season')}:** \`${matchmaking.pool?.name || 'N/A'}\``,
        ` ▸ **${t(locale, 'ranked.profile_global_rank')}:** \`#${matchmaking.rank ? formattedRank : 'N/A'}\``,
        ` ▸ **${t(locale, 'ranked.profile_rating')}:** \`${formattedRating}\` rating${isProvisionalStr}`,
        ` ▸ **${t(locale, 'ranked.profile_played')}:** \`${formatNumber(matchmaking.plays || 0, locale)}\``,
        ` ▸ **${t(locale, 'ranked.profile_wins')}:** \`${formatNumber(matchmaking.first_placements || 0, locale)}\``,
        ` ▸ **${t(locale, 'ranked.profile_winrate')}:** \`${winRate}%\``
    ];
    
    const embed = new EmbedBuilder()
        .setAuthor({
            name: t(locale, 'ranked.profile_author', { username: osuUser.username }),
            url: `https://osu.ppy.sh/users/${osuUser.id}`,
            iconURL: osuUser.avatar_url
        })
        .setThumbnail(osuUser.avatar_url)
        .setImage(osuUser.cover_url)
        .setColor(embedColor)
        .setDescription(descLines.join('\n'))
        .setFooter({ text: "Sengo", iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd" })
        .setTimestamp();

    return embed;
}

/**
 * Genera el embed con la tabla de clasificación de Ranked Play (Global o Servidor).
 */
function doOsuRankedLeaderboardEmbed({ chunk, total, startIndex, isServer, serverName, isWinsSort, sortType, message, locale }) {
    const activeLocale = locale || message.locale || 'es';
    const embedColor = getEmbedColor(message);
    const effectiveSortType = sortType || (isWinsSort ? 'wins' : 'rating');
    
    const lines = chunk.map((player, index) => {
        const flag = player.countryCode ? `:flag_${player.countryCode.toLowerCase()}:` : "🏳️";
        const displayRank = startIndex + index + 1;
        const localRank = `**#${displayRank}**`;
        const ratingStr = `**${formatNumber(player.rating, activeLocale)}** rating${player.isProvisional ? '*' : ''}`;
        const winRate = player.plays > 0 ? formatDecimal((player.wins / player.plays) * 100, activeLocale, 1) : formatDecimal(0, activeLocale, 1);
        
        let statsStr = "";
        if (activeLocale === 'es') {
            statsStr = `**${formatNumber(player.wins, activeLocale)}** victorias / **${formatNumber(player.plays, activeLocale)}** partidas (${winRate}% WR)`;
        } else {
            statsStr = `**${formatNumber(player.wins, activeLocale)}** wins / **${formatNumber(player.plays, activeLocale)}** matches (${winRate}% WR)`;
        }
        
        let displayStr = "";
        if (effectiveSortType === 'wins' || effectiveSortType === 'winrate' || effectiveSortType === 'plays') {
            displayStr = `${statsStr} ▸ ${ratingStr}`;
        } else {
            displayStr = `${ratingStr} ▸ ${statsStr}`;
        }
        
        return `${localRank} ${flag} [**${player.username}**](https://osu.ppy.sh/users/${player.userId}) ▸ ${displayStr}`;
    });

    const titlePrefix = isServer 
        ? t(activeLocale, 'ranked.leaderboard_title_server', { serverName }) 
        : t(activeLocale, 'ranked.leaderboard_title_global');
    
    let sortKey = "sort_rating";
    if (effectiveSortType === 'wins') {
        sortKey = "sort_wins";
    } else if (effectiveSortType === 'winrate') {
        sortKey = "sort_winrate";
    } else if (effectiveSortType === 'plays') {
        sortKey = "sort_plays";
    }
    const sortPrefix = t(activeLocale, `ranked.${sortKey}`);
    
    const currentPage = Math.floor(startIndex / 10) + 1;
    const maxPages = Math.ceil(total / 10) || 1;
    
    const embed = new EmbedBuilder()
        .setTitle(`${titlePrefix} - Ranked Play ${sortPrefix}`)
        .setDescription(lines.length > 0 ? lines.join('\n') : t(activeLocale, 'ranked.leaderboard_no_players'))
        .setColor(embedColor)
        .setFooter({
            text: t(activeLocale, 'ranked.leaderboard_footer', {
                page: currentPage,
                pages: maxPages,
                from: startIndex + 1,
                to: startIndex + chunk.length,
                total: formatNumber(total, activeLocale)
            }),
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd"
        })
        .setTimestamp();
        
    return embed;
}

/**
 * Genera el embed de lista con las mejores jugadas por PP a nivel nacional (s.nacional -pp).
 */
async function doOsuNationalPlaysListEmbed({ chunk, startIndex, total, countryFilter, gamemodeName, message, parsed_args, starsMap = {} }) {
    const locale = message.locale || 'es';
    const countryInfo = country_codes[countryFilter];
    const countryName = countryInfo ? countryInfo.country : countryFilter;
    const embedColor = getEmbedColor(message);

    let active_filters = [];
    if (parsed_args.modFilter !== null && parsed_args.modFilter !== undefined) active_filters.push(t(locale, 'top.filter_exact_mods_short', { val: parsed_args.modFilter }));
    if (parsed_args.modContainFilter !== null && parsed_args.modContainFilter !== undefined) active_filters.push(t(locale, 'top.filter_contain_mods_short', { val: parsed_args.modContainFilter }));
    if (parsed_args.searchFilter !== null && parsed_args.searchFilter !== undefined) active_filters.push(t(locale, 'top.filter_search_short', { val: parsed_args.searchFilter }));
    const sortFilter = getActiveSortFilter(parsed_args, locale);
    if (sortFilter) active_filters.push(sortFilter);
    if (parsed_args.ppThreshold !== null && parsed_args.ppThreshold !== undefined) active_filters.push(`PP >= ${parsed_args.ppThreshold}`);
    if (parsed_args.srFilters && parsed_args.srFilters.length > 0) {
        const srTexts = parsed_args.srFilters.map(f => `SR${f.op}${f.valStr}`);
        active_filters.push(...srTexts);
    }

    let filterLine = active_filters.length > 0
        ? `🔍 *${t(locale, 'top.active_filters')}: ${active_filters.join(" | ")}*\n\n`
        : "";

    const lines = chunk.map((score, i) => {
        const globalIndex = score.originalRank || (startIndex + i + 1);
        const rankPrefix = `**#${globalIndex}**`;
        const userLink = `[**${score.user.username}**](https://osu.ppy.sh/users/${score.user.id})`;
        const mapLink = `[${score.beatmapset.title} [${score.beatmap.version}]](https://osu.ppy.sh/b/${score.beatmap.id})`;
        const isLazer = isLazerScore(score);
        const isDroid = score.user?.server === 'droid' || score.server === 'droid' || score.droid_mods !== undefined || parsed_args?.server === 'droid';
        const modsUsed = formatMods(score.mods, isLazer, isDroid);
        const gradeEmoji = getGradeEmoji(score.rank, score.passed);
        const ppStr = score.pp ? `${formatDecimal(score.pp, locale, 2)}pp` : `${formatDecimal(0, locale, 2)}pp`;
        const accStr = formatDecimal(score.accuracy * 100, locale, 2);
        const comboStr = score.max_combo !== null && score.max_combo !== undefined ? `x${score.max_combo}` : 'x?';
        const rulesetMap = { 0: 'osu', 1: 'taiko', 2: 'fruits', 3: 'mania' };
        const scoreMode = score.mode || (score.ruleset_id !== undefined ? rulesetMap[score.ruleset_id] : null) || score.beatmap?.mode || 'osu';
        const statsStr = `\`${getPlainStatsString(score.statistics, scoreMode)}\``;
        
        let starsVal = starsMap[score.beatmap.id] || score.beatmap.difficulty_rating || 0;
        let starsInner = starsVal ? `${formatDecimal(starsVal, locale, 2)}★` : "";
        const sortBadge = getSortAttributeBadge(score, parsed_args, scoreMode, locale);
        if (sortBadge) {
            starsInner = starsInner ? `${starsInner} • ${sortBadge}` : sortBadge;
        }
        const starsStr = starsInner ? `[${starsInner}]` : "";
        const timeSet = `<t:${Math.floor((new Date(score.ended_at || score.created_at)).getTime() / 1000)}:R>`;

        return `${rankPrefix} ${userLink} ▸ ${mapLink} +${modsUsed} ${starsStr}\n` +
               ` ▸ ${gradeEmoji} ▸ **${ppStr}** ▸ **${accStr}%** ▸ ${comboStr} ▸ ${statsStr}\n` +
               ` ▸ ${timeSet}`;
    });

    const currentPage = Math.floor(startIndex / 5) + 1;
    const maxPages = Math.ceil(total / 5) || 1;
    const fromRank = startIndex + 1;
    const toRank = startIndex + chunk.length;

    const title = `${t(locale, 'nacional.embed_title_pp_plays')} (${gamemodeName}) - :flag_${countryFilter.toLowerCase()}: ${countryName}`;

    const embed = new EmbedBuilder()
        .setTitle(title)
        .setDescription(filterLine + (lines.length > 0 ? lines.join('\n\n') : t(locale, 'nacional.err_no_pp_plays', { country: countryFilter })))
        .setColor(embedColor)
        .setThumbnail(`https://flagcdn.com/w160/${countryFilter.toLowerCase()}.png`)
        .setFooter({
            text: t(locale, 'nacional.footer_page_info_plays', {
                page: currentPage,
                pages: maxPages,
                from: fromRank,
                to: toRank,
                total: formatNumber(total, locale)
            }),
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd"
        })
        .setTimestamp();

    return embed;
}

/**
 * Devuelve la URL de perfil del jugador según el servidor de osu!.
 */
function getServerUserUrl(server, userId) {
    if (server === 'gatari') return `https://osu.gatari.pw/u/${userId}`;
    if (server === 'mameosu') return `https://web.mamesosu.net/u/${userId}`;
    if (server === 'droid') return `https://osudroid.moe/profile.php?uid=${userId}`;
    return `https://osu.ppy.sh/users/${userId}`;
}

/**
 * Genera el embed con la tabla del ranking global de osu! (Bancho, amigos, servidor Discord, Gatari, Mamesosu u osu!droid).
 */
function doOsuGlobalRankingEmbed({
    chunk,
    total,
    startIndex,
    gamemodeName,
    targetGamemode = 'osu',
    server = 'bancho',
    friendsUsername = null,
    isScoreSort = false,
    variant = null,
    isDiscordServer = false,
    guildName = null,
    highlightUserId = null,
    referenceUserPP = null,
    message
}) {
    const locale = message.locale || 'es';
    const embedColor = getEmbedColor(message);

    const banchoType = isScoreSort ? 'score' : 'global';
    const banchoParams = [];
    if (friendsUsername) banchoParams.push('filter=friends');
    if (variant && !isScoreSort) banchoParams.push(`variant=${variant}`);
    const banchoQuery = banchoParams.length > 0 ? `?${banchoParams.join('&')}` : '';

    const serverMeta = {
        bancho: { label: 'Bancho', url: `https://osu.ppy.sh/rankings/${targetGamemode}/${banchoType}${banchoQuery}` },
        gatari: { label: 'Gatari', url: 'https://osu.gatari.pw/rating' },
        mameosu: { label: 'Mamesosu', url: 'https://web.mamesosu.net/leaderboard' },
        droid: { label: 'osu!droid', url: 'https://osudroid.moe/leaderboard.php' }
    };
    const meta = serverMeta[server] || serverMeta.bancho;
    const rankLabel = t(locale, 'nacional.rank_label');
    const globalLabel = t(locale, 'nacional.global_rank_label');

    const lines = chunk.map((item, index) => {
        const rawCode = (item.user?.country_code || '').toLowerCase();
        const flag = /^[a-z]{2}$/.test(rawCode) && rawCode !== 'xx' ? `:flag_${rawCode}:` : '🌐';
        const displayRank = startIndex + index + 1;
        const userId = item.user_id || item.user?.id;
        const username = item.username || item.user?.username || 'Unknown';
        const isSelf = highlightUserId != null && String(userId) === String(highlightUserId);
        const localRank = isSelf ? `▸ **#${displayRank}**` : `**#${displayRank}**`;

        let accStr = "";
        if (item.hit_accuracy !== undefined && item.hit_accuracy !== null) {
            accStr = ` | \`${formatDecimal(item.hit_accuracy, locale, 2)}%\` acc`;
        }

        let mainValueStr = "";
        let secondLine = "";

        if (isScoreSort) {
            const scoreVal = item.ranked_score || 0;
            const scoreSuffix = t(locale, 'nacional.suffix_score');
            const ppVal = formatNumber(Math.round(item.pp || 0), locale);
            mainValueStr = `**${formatNumber(scoreVal, locale)} ${scoreSuffix}**${accStr}`;
            const parts = [];
            if (item.pp != null) parts.push(`pp: **${ppVal} pp**`);
            if ((friendsUsername || isDiscordServer) && item.global_rank && item.global_rank > 0) {
                parts.push(`${rankLabel}: **#${formatNumber(item.global_rank, locale)}** ${globalLabel}`);
            } else if (item.play_count != null && item.play_count > 0) {
                parts.push(`Playcount: **${formatNumber(item.play_count, locale)}**`);
            }
            if (parts.length > 0) secondLine = `  ↳ ${parts.join(' • ')}`;
        } else {
            const itemPP = Number(item.pp || 0);
            const ppStr = `**${formatNumber(Math.round(itemPP), locale)} pp**`;
            let deltaStr = "";
            if (friendsUsername && referenceUserPP != null) {
                if (isSelf) {
                    deltaStr = ` *(${t(locale, 'global.you_tag')})*`;
                } else {
                    const diff = Math.round(itemPP - referenceUserPP);
                    const sign = diff >= 0 ? '+' : '';
                    deltaStr = ` \`${sign}${formatNumber(diff, locale)} pp\``;
                }
            }
            mainValueStr = `${ppStr}${deltaStr}${accStr}`;

            if ((friendsUsername || isDiscordServer) && item.global_rank && item.global_rank > 0) {
                secondLine = `  ↳ ${rankLabel}: **#${formatNumber(item.global_rank, locale)}** ${globalLabel}`;
                if (item.play_count != null && item.play_count > 0) {
                    secondLine += ` • Playcount: **${formatNumber(item.play_count, locale)}**`;
                }
            } else if (item.play_count != null && item.play_count > 0) {
                secondLine = `  ↳ Playcount: **${formatNumber(item.play_count, locale)}**`;
            }
        }

        const userUrl = getServerUserUrl(server, userId);
        const firstLine = `${localRank} ${flag} [**${username}**](${userUrl}) - ${mainValueStr}`;
        return secondLine ? `${firstLine}\n${secondLine}` : firstLine;
    });

    const currentPage = Math.floor(startIndex / 10) + 1;
    const maxPages = Math.ceil(total / 10) || 1;
    const fromRank = total > 0 ? startIndex + 1 : 0;
    const toRank = startIndex + chunk.length;

    let title;
    if (isDiscordServer) {
        const key = isScoreSort ? 'global.embed_title_discord_server_score' : 'global.embed_title_discord_server';
        title = t(locale, key, { mode: gamemodeName, guild: guildName || 'Discord' });
    } else if (friendsUsername) {
        const key = isScoreSort ? 'global.embed_title_friends_score' : 'global.embed_title_friends';
        title = t(locale, key, { mode: gamemodeName, username: friendsUsername });
    } else if (server !== 'bancho') {
        const key = isScoreSort ? 'global.embed_title_server_score' : 'global.embed_title_server';
        title = t(locale, key, { mode: gamemodeName, server: meta.label });
    } else {
        const key = isScoreSort ? 'global.embed_title_score' : 'global.embed_title';
        title = t(locale, key, { mode: gamemodeName });
    }

    const embed = new EmbedBuilder()
        .setTitle(title)
        .setDescription(lines.length > 0 ? lines.join('\n\n') : t(locale, 'global.no_players'))
        .setColor(embedColor)
        .setFooter({
            text: t(locale, 'global.footer_page_info', {
                page: currentPage,
                pages: maxPages,
                from: fromRank,
                to: toRank,
                total: formatNumber(total, locale)
            }),
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd"
        })
        .setTimestamp();

    if (!isDiscordServer) {
        embed.setURL(meta.url);
    }

    return embed;
}

/**
 * Genera el embed de lista con las mejores jugadas globales por PP (osu.ppy.sh/rankings/top-plays).
 */
function doOsuGlobalPlaysListEmbed({ chunk, startIndex, total, gamemodeName, targetGamemode = 'osu', starsMap = {}, parsed_args = {}, countryFilter = null, message }) {
    const locale = message.locale || 'es';
    const embedColor = getEmbedColor(message);

    const active_filters = [];
    if (countryFilter) active_filters.push(`:flag_${countryFilter.toLowerCase()}: ${countryFilter}`);
    if (parsed_args.modFilter !== null && parsed_args.modFilter !== undefined) active_filters.push(t(locale, 'top.filter_exact_mods_short', { val: parsed_args.modFilter }));
    if (parsed_args.modContainFilter !== null && parsed_args.modContainFilter !== undefined) active_filters.push(t(locale, 'top.filter_contain_mods_short', { val: parsed_args.modContainFilter }));
    if (parsed_args.searchFilter !== null && parsed_args.searchFilter !== undefined) active_filters.push(t(locale, 'top.filter_search_short', { val: parsed_args.searchFilter }));
    const sortFilter = getActiveSortFilter(parsed_args, locale);
    if (sortFilter) active_filters.push(sortFilter);
    if (parsed_args.ppThreshold !== null && parsed_args.ppThreshold !== undefined) active_filters.push(`PP >= ${parsed_args.ppThreshold}`);
    if (parsed_args.srFilters && parsed_args.srFilters.length > 0) {
        active_filters.push(...parsed_args.srFilters.map(f => `SR${f.op}${f.valStr}`));
    }

    const filterLine = active_filters.length > 0
        ? `🔍 *${t(locale, 'top.active_filters')}: ${active_filters.join(" | ")}*\n\n`
        : "";

    const lines = chunk.map((score, i) => {
        const globalIndex = score.originalRank || (startIndex + i + 1);
        const rankPrefix = `**#${globalIndex}**`;
        const rawCode = (score.user?.country_code || '').toLowerCase();
        const flag = /^[a-z]{2}$/.test(rawCode) && rawCode !== 'xx' ? `:flag_${rawCode}: ` : '';
        const userLink = `${flag}[**${score.user?.username || 'Unknown'}**](https://osu.ppy.sh/users/${score.user?.id || score.user_id})`;
        const mapTitle = score.beatmapset?.title || 'Unknown';
        const mapVersion = score.beatmap?.version || '?';
        const mapId = score.beatmap?.id || score.beatmap_id;
        const mapLink = `[${mapTitle} [${mapVersion}]](https://osu.ppy.sh/b/${mapId})`;
        const isLazer = isLazerScore(score);
        const modsUsed = formatMods(score.mods, isLazer, false);
        const gradeEmoji = getGradeEmoji(score.rank, score.passed);
        const ppStr = score.pp ? `${formatDecimal(score.pp, locale, 2)}pp` : `${formatDecimal(0, locale, 2)}pp`;
        const accStr = formatDecimal((score.accuracy || 0) * 100, locale, 2);
        const comboStr = score.max_combo !== null && score.max_combo !== undefined ? `x${score.max_combo}` : 'x?';
        const rulesetMap = { 0: 'osu', 1: 'taiko', 2: 'fruits', 3: 'mania' };
        const scoreMode = score.mode || (score.ruleset_id !== undefined ? rulesetMap[score.ruleset_id] : null) || targetGamemode || 'osu';
        const statsStr = `\`${getPlainStatsString(score.statistics, scoreMode)}\``;

        const starsVal = starsMap[score.id] ?? starsMap[mapId] ?? score.beatmap?.difficulty_rating ?? 0;
        let starsInner = starsVal ? `${formatDecimal(starsVal, locale, 2)}★` : "";
        const sortBadge = getSortAttributeBadge(score, parsed_args, scoreMode, locale);
        if (sortBadge) {
            starsInner = starsInner ? `${starsInner} • ${sortBadge}` : sortBadge;
        }
        const starsStr = starsInner ? `[${starsInner}]` : "";
        const ts = score.ended_at || score.created_at;
        const timeSet = ts ? `<t:${Math.floor((new Date(ts)).getTime() / 1000)}:R>` : '';

        return `${rankPrefix} ${userLink} ▸ ${mapLink} +${modsUsed} ${starsStr}\n` +
               ` ▸ ${gradeEmoji} ▸ **${ppStr}** ▸ **${accStr}%** ▸ ${comboStr} ▸ ${statsStr}\n` +
               ` ▸ ${timeSet}`;
    });

    const currentPage = Math.floor(startIndex / 5) + 1;
    const maxPages = Math.ceil(total / 5) || 1;
    const fromRank = total > 0 ? startIndex + 1 : 0;
    const toRank = startIndex + chunk.length;

    return new EmbedBuilder()
        .setTitle(t(locale, 'global.embed_title_plays', { mode: gamemodeName }))
        .setURL(`https://osu.ppy.sh/rankings/top-plays/${targetGamemode}`)
        .setDescription(filterLine + (lines.length > 0 ? lines.join('\n\n') : t(locale, 'global.no_plays')))
        .setColor(embedColor)
        .setFooter({
            text: t(locale, 'global.footer_page_info_plays', {
                page: currentPage,
                pages: maxPages,
                from: fromRank,
                to: toRank,
                total: formatNumber(total, locale)
            }),
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd"
        })
        .setTimestamp();
}

module.exports = {
    doOsuRankingEmbed,
    doSubdivisionsEmbed,
    doOsuRankedProfileEmbed,
    doOsuRankedLeaderboardEmbed,
    doOsuNationalPlaysListEmbed,
    doOsuGlobalRankingEmbed,
    doOsuGlobalPlaysListEmbed
};
