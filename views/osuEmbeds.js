const { EmbedBuilder, AttachmentBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");
const { createCanvas } = require('canvas');
const { t } = require("../utils/i18n.js");
const {
    getEmbedColor,
    getFormattedScore,
    getGradeEmoji,
    formatMods,
    getStatsString,
    getPlainStatsString,
    buildAnsiBlock,
    hexToAnsiColor,
    getDifficultyEmoji,
    isLovedScore,
    getDisplayGamemode,
    getBeatmapStatsLine,
    hasLazerCustomMods,
    formatNumber,
    formatDecimal,
    getActiveSortFilter,
    getSortAttributeBadge,
    isLazerScore,
    getFlagEmoji
} = require("./osuViewHelpers.js");
const { colorear } = require("../commands/utils/admin.js");
const emoji_mods = require("../src/emoji_mods.json");

function getUserUrl(user, fallbackId) {
    if (!user) return fallbackId ? `https://osu.ppy.sh/users/${fallbackId}` : `https://osu.ppy.sh/users/`;
    let id = user.id || fallbackId;
    if (id && /^\d{17,20}$/.test(String(id))) {
        id = null;
    }
    if (!id) {
        id = user.username ? encodeURIComponent(user.username) : '';
    }
    if (user.server === 'gatari') return `https://osu.gatari.pw/u/${id}`;
    if (user.server === 'mameosu') return `https://web.mamesosu.net/u/${id}`;
    if (user.server === 'droid') return `https://osudroid.moe/profile.php?uid=${id}`;
    return `https://osu.ppy.sh/users/${id}`;
}

/**
 * ponytail: Formatea el porcentaje de avance de una jugada fallida de forma consistente.
 */
function formatPassCompletion(compVal, passed, locale, decimals = 2) {
    if (passed || compVal == null || isNaN(compVal)) return '';
    let val = Number(compVal);
    if (val <= 1.0) val = val * 100;
    if (val > 99.9) val = 99.9;
    return `(${formatDecimal(val, locale, decimals)}%)`;
}

/**
 * Renderiza el embed para una única jugada reciente de osu!
 * @param {object} message Mensaje de Discord de origen (para extraer colores/roles)
 * @param {object} recent_scores Objeto de la jugada devuelto por la API de osu!/Gatari
 * @param {object} pre_calculated Atributos calculados previamente (PP, combo, estrellas)
 * @returns {Promise<EmbedBuilder>} EmbedBuilder configurado para Discord
 */
async function doOsuEmbed(message, recent_scores, pre_calculated, locale = 'es', scoreMode = 'classic') {
    const username = recent_scores.user.username;
    const user_url = getUserUrl(recent_scores.user);
    const avatar_url = recent_scores.user.avatar_url;

    const song_title = recent_scores.beatmapset?.title || recent_scores.beatmap?.title || 'Beatmap';
    const beatmap_difficulty = recent_scores.beatmap?.version || 'Normal';
    const beatmap_url = recent_scores.beatmap?.id ? `https://osu.ppy.sh/b/${recent_scores.beatmap.id}` : getUserUrl(recent_scores.user);
    const beatmap_cover = recent_scores.beatmapset?.covers?.["cover@2x"] || recent_scores.beatmapset?.covers?.cover || avatar_url;

    const isLazer = isLazerScore(recent_scores);
    const score = getFormattedScore(recent_scores, scoreMode, locale);
    const accuracy = formatDecimal(recent_scores.accuracy * 100, locale, 2);
    const user_max_combo = recent_scores.max_combo;
    const beatmap_max_combo = pre_calculated.beatmap_max_combo;
    const user_pp = pre_calculated.pp;
    const difficultyStars = pre_calculated.reworkStars || pre_calculated.maxAttrs?.stars || (pre_calculated.maxAttrs?.difficulty ? pre_calculated.maxAttrs.difficulty.stars : (recent_scores.beatmap?.difficulty_rating || 0));
    const difficulty = formatDecimal(difficultyStars || 0, locale, 2);
    const embedColor = getEmbedColor(message);

    const stats = recent_scores.statistics || {};
    const great = stats.great !== undefined ? stats.great : (stats.count_300 || 0);
    const perfect = stats.perfect !== undefined ? stats.perfect : (stats.count_geki || 0);

    const isDroid = recent_scores.user?.server === 'droid' || recent_scores.server === 'droid' || recent_scores.droid_mods !== undefined;
    const grade_emoji = getGradeEmoji(recent_scores.rank, recent_scores.passed);
    const mods_used = formatMods(recent_scores.mods, isLazer, isDroid);
    const map_completion = formatPassCompletion(pre_calculated?.map_completion, recent_scores.passed, locale, 2);

    const rulesetMap = { 0: 'osu', 1: 'taiko', 2: 'fruits', 3: 'mania' };
    const activeGamemode = recent_scores.mode || (recent_scores.ruleset_id !== undefined ? rulesetMap[recent_scores.ruleset_id] : null) || recent_scores.beatmap?.mode || 'osu';
    const stats_str = getStatsString(stats, activeGamemode);
    let ratio_str = "";
    if (activeGamemode === 'mania') {
        const ratio = great > 0 ? formatDecimal(perfect / great, locale, 2) : perfect;
        ratio_str = ` ▸ ${ratio}:1`;
    }

    let leaderboard_pos = null;
    let user_top_pos = null;
    let isUnrankedTop = false;

    const isBanchoServer = recent_scores.user?.server === 'bancho' || !recent_scores.user?.server;
    const roomSummaryPromise = recent_scores.room_summary !== undefined
        ? Promise.resolve(recent_scores.room_summary)
        : (isLazer && isBanchoServer && !recent_scores.isSimulated && recent_scores.id
            ? require('../models/OsuScoreModel.js').getScoreRoomSummary(recent_scores.id).catch(() => null)
            : Promise.resolve(null));

    if (recent_scores.passed && !recent_scores.isSimulated) {
        const OsuScoreModel = require('../models/OsuScoreModel.js');
        if (recent_scores.user.server === 'bancho' || !recent_scores.user.server) {
            try {
                const unrankedWithoutLeaderboard = new Set(['pending', 'wip', 'graveyard']);
                const hasLeaderboard = recent_scores.beatmap?.status && !unrankedWithoutLeaderboard.has(recent_scores.beatmap.status);
                const isRankedPlay = !OsuScoreModel.hasUnrankedPPMods(recent_scores) && recent_scores.ranked !== false && hasLeaderboard && recent_scores.beatmap?.status !== 'loved';

                let best = null;
                let topScores = null;
                const hasUserTopPos = pre_calculated && pre_calculated.user_top_pos !== undefined && pre_calculated.user_top_pos !== null;
                const numericPP = Number(pre_calculated?.pp || 0);

                if (hasUserTopPos) {
                    user_top_pos = pre_calculated.user_top_pos;
                    if (hasLeaderboard) {
                        best = await OsuScoreModel.getUserBeatmapBest(recent_scores.beatmap.id, recent_scores.user.id, activeGamemode);
                    }
                } else if (isRankedPlay || numericPP > 0) {
                    const [fetchedBest, fetchedTopScores] = await Promise.all([
                        hasLeaderboard ? OsuScoreModel.getUserBeatmapBest(recent_scores.beatmap.id, recent_scores.user.id, activeGamemode) : null,
                        OsuScoreModel.getUserTopScores({
                            username: [String(recent_scores.user.id)],
                            gamemode: activeGamemode,
                            server: recent_scores.user?.server || 'bancho'
                        }).catch(() => null)
                    ]);
                    best = fetchedBest;
                    topScores = fetchedTopScores;
                } else if (hasLeaderboard) {
                    best = await OsuScoreModel.getUserBeatmapBest(recent_scores.beatmap.id, recent_scores.user.id, activeGamemode);
                }

                if (best && best.score) {
                    const isRecentPlayBest = (
                        new Date(best.score.ended_at || best.score.created_at).getTime() === new Date(recent_scores.ended_at || recent_scores.created_at).getTime() ||
                        best.score.total_score === recent_scores.total_score ||
                        best.score.legacy_total_score === recent_scores.legacy_total_score ||
                        (recent_scores.id && best.score.id === recent_scores.id)
                    );
                    if (isRecentPlayBest) {
                        leaderboard_pos = best.position;
                    }
                }

                if (isRankedPlay && !hasUserTopPos && topScores && Array.isArray(topScores)) {
                    let topIndex = topScores.findIndex(s => {
                        return (recent_scores.id && s.id === recent_scores.id) ||
                            (new Date(s.ended_at || s.created_at).getTime() === new Date(recent_scores.ended_at || recent_scores.created_at).getTime() &&
                                (s.legacy_total_score === recent_scores.legacy_total_score || s.total_score === recent_scores.total_score));
                    });
                    if (topIndex !== -1) {
                        user_top_pos = topIndex + 1;
                    }

                    // ponytail: fallback predictivo ante desfase de propagación en la API de osu! Bancho
                    if (!user_top_pos && numericPP > 0 && topScores.length > 0) {
                        const minTopPP = topScores[topScores.length - 1]?.pp || 0;
                        if (numericPP >= minTopPP || topScores.length < 100) {
                            const higherPlays = topScores.filter(s => (s.pp || 0) > numericPP).length;
                            if (higherPlays < 100) {
                                user_top_pos = higherPlays + 1;
                            }
                        }
                    }
                } else if (!isRankedPlay && !hasUserTopPos && numericPP > 0 && topScores && Array.isArray(topScores) && topScores.length > 0) {
                    // ponytail: posición hipotética en top para jugadas que no dan PP (RX, graveyard, loved, etc.)
                    const minTopPP = topScores[topScores.length - 1]?.pp || 0;
                    if (numericPP >= minTopPP || topScores.length < 100) {
                        const higherPlays = topScores.filter(s => (s.pp || 0) > numericPP).length;
                        if (higherPlays < 100) {
                            user_top_pos = higherPlays + 1;
                            isUnrankedTop = true;
                        }
                    }
                }
            } catch (e) {
                console.error("Error fetching beatmap best score position / top scores:", e);
            }
        } else if (recent_scores.user.server === 'gatari' || recent_scores.user.server === 'mameosu') {
            try {
                const targetServer = recent_scores.user.server;
                const topScores = await OsuScoreModel.getUserTopScores({
                    username: [recent_scores.user.id || recent_scores.user.username],
                    gamemode: activeGamemode
                }, targetServer);
                if (topScores && Array.isArray(topScores)) {
                    const recentTime = Math.floor(new Date(recent_scores.ended_at || recent_scores.created_at).getTime() / 1000);
                    const scoreVal = recent_scores.legacy_total_score || recent_scores.total_score || 0;
                    const topIndex = topScores.findIndex(s => {
                        const sTime = Math.floor(new Date(s.ended_at || s.created_at || (s.play_time ? s.play_time + 'Z' : 0)).getTime() / 1000);
                        const sVal = s.legacy_total_score || s.total_score || s.score || 0;
                        const beatmapMatch = (s.beatmap?.id === recent_scores.beatmap.id) || (s.beatmap?.beatmap_id === recent_scores.beatmap.id);
                        return beatmapMatch &&
                            Math.abs(sVal - scoreVal) < 100 &&
                            Math.abs(sTime - recentTime) < 5;
                    });
                    if (topIndex !== -1) {
                        user_top_pos = topIndex + 1;
                    }
                }
            } catch (e) {
                console.error(`Error fetching ${recent_scores.user.server} best scores:`, e);
            }
        }
    }

    let authorName = t(locale, 'recent.embed_author', { username, mode: activeGamemode });
    let footerText = t(locale, 'recent.embed_footer_default');

    const isLazerCustomRework = pre_calculated.isRework && hasLazerCustomMods(recent_scores.mods);

    if (recent_scores.isSimulated) {
        authorName = t(locale, 'sim.embed_author', { username });
        footerText = t(locale, 'sim.embed_footer');
    } else if (pre_calculated.isRework) {
        authorName = `👑 Jugada Reciente (Rework) para ${username}`;
        footerText = `Sengo • Rework PP (${pre_calculated.reworkCode || 'master'})`;
        if (isLazerCustomRework) {
            footerText += ` • ⚠️ ${t(locale, 'rework.lazer_custom_mods_footer_tag')}`;
        }
    } else if (isUnrankedTop) {
        footerText = t(locale, 'recent.embed_footer_unranked_top');
    } else if (require('../models/OsuScoreModel.js').hasRelaxMod(recent_scores)) {
        footerText = t(locale, 'recent.embed_footer_relax');
    } else if (activeGamemode === 'mania') {
        const ratioVal = great > 0 ? (perfect / great) : null;
        if (ratioVal !== null) {
            if (ratioVal < 1) {
                footerText = t(locale, 'recent.embed_footer_negativo');
            } else if (ratioVal < 10) {
                footerText = t(locale, 'recent.embed_footer_virgo');
            }
        }
    }

    const roomSummary = await roomSummaryPromise;
    const hasLobby = Boolean(roomSummary && roomSummary.room_id && roomSummary.room_name);

    const map = recent_scores.beatmap || {};
    const playDate = recent_scores.ended_at || recent_scores.created_at || new Date();
    const time_relative = `<t:${Math.floor(new Date(playDate).getTime() / 1000)}:R>`;
    const line1 = hasLobby
        ? `${grade_emoji}${map_completion ? ' ' + map_completion : ''}\u00A0\u00A0\u00A0${mods_used}\u00A0\u00A0\u00A0${accuracy}%${ratio_str}`
        : `${grade_emoji}${map_completion ? ' ' + map_completion : ''}\u00A0\u00A0\u00A0${mods_used}\u00A0\u00A0\u00A0${accuracy}%${ratio_str}\u00A0\u00A0\u00A0${time_relative}`;
    const topTag = user_top_pos
        ? (isUnrankedTop ? ` ▸ *🥈 #${user_top_pos}*` : ` ▸ 🏆 #${user_top_pos}`)
        : '';
    const line2 = `${score} ▸ ${user_max_combo || 0}x/${beatmap_max_combo ? beatmap_max_combo + 'x' : '?'}${leaderboard_pos ? ` ▸ 🌐 #${leaderboard_pos}` : ''}${topTag}`;
    const safeRoomName = hasLobby
        ? String(roomSummary.room_name).replace(/[\r\n]+/g, ' ').replace(/\[/g, '\\[').replace(/\]/g, '\\]').trim()
        : '';
    const lobbyLine = hasLobby
        ? `\n${time_relative} ▸ [${safeRoomName}](https://osu.ppy.sh/multiplayer/rooms/${roomSummary.room_id})`
        : '';
    const line3 = getBeatmapStatsLine(map, recent_scores.mods, activeGamemode, locale);
    const maxPpVal = pre_calculated.maxAttrs ? pre_calculated.maxAttrs.pp : null;
    const ansiBlock = buildAnsiBlock(stats_str, user_pp, maxPpVal, pre_calculated.pp_fc, locale);
    const reworkDisclaimer = isLazerCustomRework ? `\n${t(locale, 'rework.lazer_custom_mods_warning')}` : '';

    const embed = new EmbedBuilder()
        .setAuthor({
            name: authorName,
            url: user_url,
            iconURL: avatar_url || undefined,
        })
        .setTitle(`${song_title} [${beatmap_difficulty}] - ${difficulty + '★'} `)
        .setURL(beatmap_url)
        .setDescription(`${line1}\n${line2}${lobbyLine}\n${line3}\n${ansiBlock}${reworkDisclaimer}`)
        .setImage(beatmap_cover)
        .setColor(embedColor)
        .setFooter({
            text: footerText,
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp(new Date(recent_scores.ended_at || recent_scores.created_at));

    return embed;
}

/**
 * Renderiza el embed para la lista de jugadas recientes de osu! (-l)
 * @param {object} message Mensaje de Discord de origen
 * @param {object} parsed_args Argumentos analizados
 * @param {Array} recent_scores_chunk Subconjunto de jugadas
 * @param {number} startIndex Índice inicial
 * @param {number} total_plays Total de jugadas disponibles
 * @param {number|null} loadingIndex Índice de la jugada que se está calculando
 * @returns {Promise<EmbedBuilder>} EmbedBuilder configurado para Discord
 */
async function doOsuListEmbed(message, parsed_args, recent_scores_chunk, startIndex, total_plays, loadingIndex = null, locale = 'es') {
    let embed_description = '';

    for (let i = 0; i < recent_scores_chunk.length; i++) {
        const score = recent_scores_chunk[i];
        const globalIndex = startIndex + i + 1;

        const grade_emoji = getGradeEmoji(score.rank, score.passed);
        const isDroid = score.user?.server === 'droid' || score.server === 'droid' || score.droid_mods !== undefined || parsed_args?.server === 'droid';
        const isLazer = isLazerScore(score);
        const mods_used = formatMods(score.mods, isLazer, isDroid);
        const accuracy = formatDecimal(score.accuracy * 100, locale, 2);
        const max_combo = score.max_combo;

        let map_completion = "";
        if (!score.passed) {
            let pct = null;
            if (score.calculatedPassPercent !== undefined && score.calculatedPassPercent > 0) {
                pct = score.calculatedPassPercent;
            } else if (score.beatmap) {
                const rulesetMap = { 0: 'osu', 1: 'taiko', 2: 'fruits', 3: 'mania' };
                const gm = score.mode || (score.ruleset_id !== undefined ? rulesetMap[score.ruleset_id] : null) || 'osu';
                const beatmapMaxCombo = score.beatmap.max_combo || 0;
                const count_circles = score.beatmap.count_circles || 0;
                const count_sliders = score.beatmap.count_sliders || 0;
                const count_spinners = score.beatmap.count_spinners || 0;
                let total_objects = count_circles + count_sliders + count_spinners;
                const stats = score.statistics || {};
                const great = stats.great !== undefined ? stats.great : (stats.count_300 || 0);
                const ok = stats.ok !== undefined ? stats.ok : (stats.count_100 || 0);
                const meh = stats.meh !== undefined ? stats.meh : (stats.count_50 || 0);
                const miss = stats.miss !== undefined ? stats.miss : (stats.count_miss || 0);
                let hits = great + ok + meh + miss;
                if ((gm === 'fruits' || gm === 'catch') && beatmapMaxCombo > 0) {
                    total_objects = beatmapMaxCombo;
                    hits = great + ok + miss;
                }
                if (total_objects > 0) pct = (hits / total_objects) * 100;
            }
            if (pct != null) {
                let num = Number(pct);
                if (num <= 1.0) num = num * 100;
                if (num > 99.9) num = 99.9;
                map_completion = `*(${formatDecimal(num, locale, 1)}% pass)*`;
            }
        }

        const rulesetMap = { 0: 'osu', 1: 'taiko', 2: 'fruits', 3: 'mania' };
        const gamemode = parsed_args.gamemode || score.mode || (score.ruleset_id !== undefined ? rulesetMap[score.ruleset_id] : null) || score.beatmap?.mode || 'osu';
        const stats_str = `\`${getPlainStatsString(score.statistics, gamemode)}\``;
        let ratio_str = "";
        if (gamemode === 'mania') {
            const stats = score.statistics || {};
            const perfect = stats.perfect !== undefined ? stats.perfect : (stats.count_geki || 0);
            const great = stats.great !== undefined ? stats.great : (stats.count_300 || 0);
            const ratio = great > 0 ? formatDecimal(perfect / great, locale, 2) : perfect;
            ratio_str = ` ▸ **${ratio}:1**`;
        }

        let ppVal = score.calculatedPP !== undefined ? score.calculatedPP : score.pp;
        const isLoved = isLovedScore(score);
        let pp = (isLoved && (!ppVal || ppVal === 0)) ? "💖" : `${ppVal ? formatDecimal(ppVal, locale, 2) + "pp" : "⏳ pp"}`;

        let starsVal = score.calculatedStars !== undefined ? score.calculatedStars : score.beatmap.difficulty_rating;
        const stars = starsVal ? `${formatDecimal(starsVal, locale, 2)}★` : "";

        let time_set = `<t:${Math.floor((new Date(score.ended_at || score.created_at)).getTime() / 1000)}:R>`;
        const map_link = `[${score.beatmapset.title} [${score.beatmap.version}]](https://osu.ppy.sh/b/${score.beatmap.id})`;

        const score_line = `**#${globalIndex}** ▸ ${map_link} +${mods_used} [${stars}]\n` +
            ` ▸ ${grade_emoji} ▸ **${pp}** ▸ **${accuracy}%**${ratio_str} ▸ x${max_combo} ▸ ${stats_str} ▸ ${time_set} ${map_completion != "" ? `▸ ${map_completion}` : ""}\n\n`;

        embed_description = embed_description.concat(score_line);
    }

    const username = recent_scores_chunk[0].user.username;
    const user_url = getUserUrl(recent_scores_chunk[0].user);
    const avatar_url = recent_scores_chunk[0].user.avatar_url;
    const embedColor = getEmbedColor(message);

    let footerText = t(locale, 'recent.list_footer', {
        start: startIndex + 1,
        end: startIndex + recent_scores_chunk.length,
        total: total_plays
    });
    if (loadingIndex !== null) {
        footerText = t(locale, 'recent.list_footer_loading', {
            index: loadingIndex,
            total: total_plays
        });
    }

    const embed = new EmbedBuilder()
        .setAuthor({
            name: t(locale, 'recent.list_author', {
                username,
                mode: getDisplayGamemode(parsed_args.gamemode, parsed_args.server)
            }),
            url: user_url,
            iconURL: avatar_url
        })
        .setDescription(embed_description)
        .setColor(embedColor)
        .setFooter({
            text: footerText,
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp();

    return embed;
}

/**
 * Renderiza el embed para una única jugada del Top de PP de osu!
 */
async function doOsuTopSingleEmbed(message, score, pre_calculated, index, total_plays, parsed_args, ppThresholdCount, locale = message.locale || 'es', scoreMode = 'classic') {
    const username = score.user.username;
    const user_url = getUserUrl(score.user);
    const avatar_url = score.user.avatar_url;

    const song_title = score.beatmapset?.title || score.beatmap?.title || 'Beatmap';
    const beatmap_difficulty = score.beatmap?.version || 'Normal';
    const beatmap_url = score.beatmap?.id ? `https://osu.ppy.sh/b/${score.beatmap.id}` : getUserUrl(score.user);
    const beatmap_cover = score.beatmapset?.covers?.["cover@2x"] || score.beatmapset?.covers?.cover || avatar_url;

    const isLazer = isLazerScore(score);
    const score_val = getFormattedScore(score, scoreMode, locale);
    const accuracy = formatDecimal(score.accuracy * 100, locale, 2);
    const user_max_combo = score.max_combo;
    const beatmap_max_combo = pre_calculated.beatmap_max_combo;
    const user_pp = pre_calculated.pp;
    const difficultyStars = pre_calculated.maxAttrs ? (pre_calculated.maxAttrs.stars !== undefined ? pre_calculated.maxAttrs.stars : (pre_calculated.maxAttrs.difficulty ? pre_calculated.maxAttrs.difficulty.stars : 0)) : (score.beatmap?.difficulty_rating || 0);
    const difficulty = formatDecimal(difficultyStars || 0, locale, 2);
    const embedColor = getEmbedColor(message);

    const grade_emoji = getGradeEmoji(score.rank, score.passed);
    const isDroid = score.user?.server === 'droid' || score.server === 'droid' || score.droid_mods !== undefined || parsed_args?.server === 'droid';
    const mods_used = formatMods(score.mods, isLazer, isDroid);
    const map_completion = formatPassCompletion(pre_calculated?.map_completion, score.passed, locale, 2);

    const stats = score.statistics || {};
    const rulesetMap = { 0: 'osu', 1: 'taiko', 2: 'fruits', 3: 'mania' };
    const activeGamemode = score.mode || (score.ruleset_id !== undefined ? rulesetMap[score.ruleset_id] : null) || parsed_args.gamemode || score.beatmap?.mode || 'osu';
    const stats_str = getStatsString(stats, activeGamemode);

    let ratio_str = "";
    if (activeGamemode === 'mania') {
        const perfect = stats.perfect !== undefined ? stats.perfect : (stats.count_geki || 0);
        const great = stats.great !== undefined ? stats.great : (stats.count_300 || 0);
        const ratio = great > 0 ? formatDecimal(perfect / great, locale, 2) : perfect;
        ratio_str = ` ▸ ${ratio}:1`;
    }

    let prefix_desc = '';
    if (parsed_args.ppThreshold !== null && parsed_args.ppThreshold !== undefined) {
        let filterText = '';
        if (parsed_args.modFilter) filterText += t(locale, 'top.pp_threshold_filter_exact', { mod: parsed_args.modFilter });
        if (parsed_args.modContainFilter) filterText += t(locale, 'top.pp_threshold_filter_contain', { mod: parsed_args.modContainFilter });
        if (parsed_args.searchFilter) filterText += t(locale, 'top.pp_threshold_filter_search', { search: parsed_args.searchFilter });
        const playsText = ppThresholdCount === 1 ? t(locale, 'top.plays_singular') : t(locale, 'top.plays_plural');
        prefix_desc += t(locale, 'top.pp_threshold_desc', { username, count: ppThresholdCount, threshold: parsed_args.ppThreshold, filterText, playsText });
    }

    let active_filters = [];
    if (parsed_args.modFilter !== null && parsed_args.modFilter !== undefined) active_filters.push(t(locale, 'top.filter_exact_mods_short', { val: parsed_args.modFilter }));
    if (parsed_args.modContainFilter !== null && parsed_args.modContainFilter !== undefined) active_filters.push(t(locale, 'top.filter_contain_mods_short', { val: parsed_args.modContainFilter }));
    if (parsed_args.searchFilter !== null && parsed_args.searchFilter !== undefined) active_filters.push(t(locale, 'top.filter_search_short', { val: parsed_args.searchFilter }));
    const sortFilter = getActiveSortFilter(parsed_args, locale);
    if (sortFilter) active_filters.push(sortFilter);
    if (parsed_args.targetVictimFilter) active_filters.push(t(locale, 'top.filter_sniped_from_short', { val: parsed_args.targetVictimFilter }));
    if (parsed_args.skillInfo) {
        const skillName = parsed_args.skillInfo.key.toUpperCase();
        active_filters.push(`Skill: ${skillName} (${formatDecimal(parsed_args.skillInfo.avgPoints, locale, 2)} pts)`);
    }

    if (active_filters.length > 0) {
        prefix_desc += `🔍 *${t(locale, 'top.active_filters')}: ${active_filters.join(" | ")}*\n\n`;
    }

    if (parsed_args.noChokePPSummary) {
        const {
            originalPP, simulatedPP, diffPP,
            originalGlobalRank, simulatedGlobalRank, diffGlobalRank,
            originalCountryRank, simulatedCountryRank, diffCountryRank,
            countryCode
        } = parsed_args.noChokePPSummary;
        const origStr = formatDecimal(originalPP, locale, 2);
        const simStr = formatDecimal(simulatedPP, locale, 2);
        const sign = diffPP >= 0 ? '+' : '';
        const diffStr = sign + formatDecimal(diffPP, locale, 2);
        prefix_desc += `📊 **${t(locale, 'top.nochoke_total_pp')}:** \`${origStr}pp\` ➔ **\`${simStr}pp\`** (\`${diffStr}pp\`)\n`;

        if (simulatedGlobalRank) {
            const origGlobStr = originalGlobalRank ? `#${formatNumber(originalGlobalRank, locale)}` : '-';
            const simGlobStr = `#${formatNumber(simulatedGlobalRank, locale)}`;
            const diffGlobStr = diffGlobalRank !== null && diffGlobalRank !== undefined
                ? ` (\`${diffGlobalRank >= 0 ? '+' : ''}${formatNumber(diffGlobalRank, locale)}\`)`
                : '';
            prefix_desc += `🌐 **${t(locale, 'top.nochoke_global_rank')}:** \`${origGlobStr}\` ➔ **\`${simGlobStr}\`**${diffGlobStr}\n`;
        }

        if (simulatedCountryRank) {
            const flag = getFlagEmoji(countryCode);
            const origCountryStr = originalCountryRank ? `#${formatNumber(originalCountryRank, locale)}` : '-';
            const simCountryStr = `#${formatNumber(simulatedCountryRank, locale)}`;
            const diffCountryStr = diffCountryRank !== null && diffCountryRank !== undefined
                ? ` (\`${diffCountryRank >= 0 ? '+' : ''}${formatNumber(diffCountryRank, locale)}\`)`
                : '';
            prefix_desc += `${flag} **${t(locale, 'top.nochoke_country_rank')}:** \`${origCountryStr}\` ➔ **\`${simCountryStr}\`**${diffCountryStr}\n`;
        }

        if (score.originalPP !== undefined && Math.abs(score.pp - score.originalPP) > 0.05) {
            const playOrigStr = formatDecimal(score.originalPP, locale, 2);
            const playSimStr = formatDecimal(score.pp, locale, 2);
            const playDiff = score.pp - score.originalPP;
            const playSign = playDiff >= 0 ? '+' : '';
            const playDiffStr = playSign + formatDecimal(playDiff, locale, 2);
            prefix_desc += `🎯 **${t(locale, 'top.nochoke_play_pp')}:** \`${playOrigStr}pp\` ➔ **\`${playSimStr}pp\`** (\`${playDiffStr}pp\`)\n`;
        }
        prefix_desc += '\n';
    }

    const map = score.beatmap || {};
    const playDate = score.ended_at || score.created_at || new Date();
    const time_relative_val = `<t:${Math.floor(new Date(playDate).getTime() / 1000)}:R>`;
    const snipedPrefixSingle = score.sniped_name
        ? t(locale, 'top.sniped_from_prefix', { user: score.sniped_name })
        : '';
    const time_relative = `${snipedPrefixSingle}${time_relative_val}`;
    const line1 = `${grade_emoji}${map_completion ? ' ' + map_completion : ''}\u00A0\u00A0\u00A0${mods_used}\u00A0\u00A0\u00A0**${accuracy}%**${ratio_str}\u00A0\u00A0\u00A0${time_relative}`;
    const skillLine = (score.skillPoints !== undefined && score.selectedSkill)
        ? `⭐ **Skill (${score.selectedSkill.toUpperCase()}):** \`${formatDecimal(score.skillPoints, locale, 2)} pts\`\n`
        : "";
    const line2 = `${prefix_desc}${skillLine}**${score_val}** **▸** **\`${user_max_combo || 0}x\`**/*\`${beatmap_max_combo ? beatmap_max_combo + 'x' : '?'}\`*`;
    const line3 = getBeatmapStatsLine(map, score.mods, activeGamemode, locale);
    const maxPpVal = pre_calculated.maxAttrs ? pre_calculated.maxAttrs.pp : null;
    const ansiBlock = buildAnsiBlock(stats_str, user_pp, maxPpVal, pre_calculated.pp_fc, locale);

    let authorName = parsed_args.nochoke
        ? t(locale, 'top.single_embed_author_nc', { index, originalRank: score.originalRank, username })
        : t(locale, 'top.single_embed_author', { rank: score.originalRank || index, username });
    if (parsed_args.skillInfo) {
        authorName += ` (Skill: ${parsed_args.skillInfo.key.toUpperCase()})`;
    }

    const footerText = parsed_args.nochoke
        ? t(locale, 'top.single_embed_footer_nc', { index, total: total_plays })
        : t(locale, 'top.single_embed_footer', { index, total: total_plays });

    const embed = new EmbedBuilder()
        .setAuthor({
            name: authorName,
            url: user_url,
            iconURL: `${avatar_url}`,
        })
        .setTitle(`${song_title} [${beatmap_difficulty}] - ${difficulty + '★'} `)
        .setURL(beatmap_url)
        .setDescription(`${line1}\n${line2}\n${line3}\n${ansiBlock}`)
        .setImage(beatmap_cover)
        .setColor(embedColor)
        .setFooter({
            text: footerText,
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp();

    return embed;
}

/**
 * Renderiza el embed para la lista de jugadas del Top de PP de osu!
 */
async function doOsuTopListEmbed(message, parsed_args, top_scores_chunk, startIndex, total_plays, ppThresholdCount, calculated_stars, locale = message.locale || 'es') {
    let embed_description = '';
    const username = top_scores_chunk[0].user.username;

    if (parsed_args.ppThreshold !== null) {
        let filterText = '';
        if (parsed_args.modFilter) filterText += t(locale, 'top.pp_threshold_filter_exact', { mod: parsed_args.modFilter });
        if (parsed_args.modContainFilter) filterText += t(locale, 'top.pp_threshold_filter_contain', { mod: parsed_args.modContainFilter });
        if (parsed_args.searchFilter) filterText += t(locale, 'top.pp_threshold_filter_search', { search: parsed_args.searchFilter });
        const playsText = ppThresholdCount === 1 ? t(locale, 'top.plays_singular') : t(locale, 'top.plays_plural');
        embed_description += t(locale, 'top.pp_threshold_desc', { username, count: ppThresholdCount, threshold: parsed_args.ppThreshold, filterText, playsText });
    }

    let active_filters = [];
    if (parsed_args.modFilter !== null) active_filters.push(t(locale, 'top.filter_exact_mods_short', { val: parsed_args.modFilter }));
    if (parsed_args.modContainFilter !== null) active_filters.push(t(locale, 'top.filter_contain_mods_short', { val: parsed_args.modContainFilter }));
    if (parsed_args.searchFilter !== null) active_filters.push(t(locale, 'top.filter_search_short', { val: parsed_args.searchFilter }));
    const sortFilter = getActiveSortFilter(parsed_args, locale);
    if (sortFilter) active_filters.push(sortFilter);
    if (parsed_args.nochoke) active_filters.push(t(locale, 'top.filter_nochoke_short'));
    if (parsed_args.targetVictimFilter) active_filters.push(t(locale, 'top.filter_sniped_from_short', { val: parsed_args.targetVictimFilter }));
    if (parsed_args.srFilters && parsed_args.srFilters.length > 0) {
        const srTexts = parsed_args.srFilters.map(f => `SR${f.op}${f.valStr}`);
        active_filters.push(...srTexts);
    }
    if (parsed_args.skillInfo) {
        const skillName = parsed_args.skillInfo.key.toUpperCase();
        active_filters.push(`Skill: ${skillName} (${formatDecimal(parsed_args.skillInfo.avgPoints, locale, 2)} pts)`);
    }

    if (active_filters.length > 0) {
        embed_description += `🔍 *${t(locale, 'top.active_filters')}: ${active_filters.join(" | ")}*\n\n`;
    }

    if (parsed_args.noChokePPSummary) {
        const {
            originalPP, simulatedPP, diffPP,
            originalGlobalRank, simulatedGlobalRank, diffGlobalRank,
            originalCountryRank, simulatedCountryRank, diffCountryRank,
            countryCode
        } = parsed_args.noChokePPSummary;
        const origStr = formatDecimal(originalPP, locale, 2);
        const simStr = formatDecimal(simulatedPP, locale, 2);
        const sign = diffPP >= 0 ? '+' : '';
        const diffStr = sign + formatDecimal(diffPP, locale, 2);
        embed_description += `📊 **${t(locale, 'top.nochoke_total_pp')}:** \`${origStr}pp\` ➔ **\`${simStr}pp\`** (\`${diffStr}pp\`)\n`;

        if (simulatedGlobalRank) {
            const origGlobStr = originalGlobalRank ? `#${formatNumber(originalGlobalRank, locale)}` : '-';
            const simGlobStr = `#${formatNumber(simulatedGlobalRank, locale)}`;
            const diffGlobStr = diffGlobalRank !== null && diffGlobalRank !== undefined
                ? ` (\`${diffGlobalRank >= 0 ? '+' : ''}${formatNumber(diffGlobalRank, locale)}\`)`
                : '';
            embed_description += `🌐 **${t(locale, 'top.nochoke_global_rank')}:** \`${origGlobStr}\` ➔ **\`${simGlobStr}\`**${diffGlobStr}\n`;
        }

        if (simulatedCountryRank) {
            const flag = getFlagEmoji(countryCode);
            const origCountryStr = originalCountryRank ? `#${formatNumber(originalCountryRank, locale)}` : '-';
            const simCountryStr = `#${formatNumber(simulatedCountryRank, locale)}`;
            const diffCountryStr = diffCountryRank !== null && diffCountryRank !== undefined
                ? ` (\`${diffCountryRank >= 0 ? '+' : ''}${formatNumber(diffCountryRank, locale)}\`)`
                : '';
            embed_description += `${flag} **${t(locale, 'top.nochoke_country_rank')}:** \`${origCountryStr}\` ➔ **\`${simCountryStr}\`**${diffCountryStr}\n`;
        }

        embed_description += '\n';
    }

    for (let i = 0; i < top_scores_chunk.length; i++) {
        const score = top_scores_chunk[i];
        const globalIndex = startIndex + i + 1;

        const grade_emoji = getGradeEmoji(score.rank, score.passed);
        const isDroid = score.user?.server === 'droid' || score.server === 'droid' || score.droid_mods !== undefined || parsed_args?.server === 'droid';
        const isLazer = isLazerScore(score);
        const mods_used = formatMods(score.mods, isLazer, isDroid);
        const accuracy = formatDecimal(score.accuracy * 100, locale, 2);
        const max_combo = score.max_combo;
        const map_max_combo = score.beatmap?.max_combo || score.beatmap_max_combo || null;
        const combo_val_str = max_combo !== null && max_combo !== undefined
            ? (map_max_combo ? `x${max_combo}/${map_max_combo}` : `x${max_combo}`)
            : 'x?';
        const maxComboStr = max_combo !== null && max_combo !== undefined ? max_combo : '?';

        const rulesetMap = { 0: 'osu', 1: 'taiko', 2: 'fruits', 3: 'mania' };
        const gamemode = parsed_args.gamemode || score.mode || (score.ruleset_id !== undefined ? rulesetMap[score.ruleset_id] : null) || score.beatmap?.mode || 'osu';
        const stats_str = `\`${getPlainStatsString(score.statistics, gamemode)}\``;
        let ratio_str = "";
        if (gamemode === 'mania') {
            const stats = score.statistics || {};
            const perfect = stats.perfect !== undefined ? stats.perfect : (stats.count_geki || 0);
            const great = stats.great !== undefined ? stats.great : (stats.count_300 || 0);
            const ratio = great > 0 ? formatDecimal(perfect / great, locale, 2) : perfect;
            ratio_str = ` ▸ **${ratio}:1**`;
        }

        const isLoved = isLovedScore(score) || (!score.pp || score.pp === 0);
        let pp = isLoved ? "💖" : `${score.pp ? formatDecimal(score.pp, locale, 2) + "pp" : formatDecimal(0, locale, 2) + "pp"}`;
        let starsVal = calculated_stars[i];
        let stars = starsVal ? `${formatDecimal(starsVal, locale, 2)}★` : "";
        const sortBadge = getSortAttributeBadge(score, parsed_args, gamemode, locale);
        if (sortBadge) {
            stars = stars ? `${stars} • ${sortBadge}` : sortBadge;
        }
        const snipedPrefixList = score.sniped_name
            ? t(locale, 'top.sniped_from_prefix', { user: score.sniped_name })
            : '';
        let time_set = `${snipedPrefixList}<t:${Math.floor((new Date(score.ended_at || score.created_at)).getTime() / 1000)}:R>`;
        const map_title = `${score.beatmapset?.title || score.beatmap?.title || 'Beatmap'} [${score.beatmap?.version || 'Normal'}]`;
        const map_link = score.beatmap?.id
            ? `[${map_title}](https://osu.ppy.sh/b/${score.beatmap.id})`
            : `**${map_title}**`;

        const rankPrefix = score.skillRank
            ? `**#${score.skillRank} [PP #${score.originalRank || globalIndex}]**`
            : `**#${score.originalRank || globalIndex}**`;
        const skillPrefix = score.skillPoints !== undefined
            ? `\`${formatDecimal(score.skillPoints, locale, 2)} pts\` ▸ `
            : "";

        let score_line = "";
        if (parsed_args.nochoke) {
            score_line += `${rankPrefix} ▸ ${map_link} +${mods_used} [${stars}]\n`;
            if (score.originalPP !== undefined && Math.abs(score.pp - score.originalPP) > 0.05) {
                const old_grade = getGradeEmoji(score.originalRankGrade, score.passed);
                const old_pp = `${formatDecimal(score.originalPP, locale, 2)}pp`;
                const old_acc = `${formatDecimal(score.originalAccuracy * 100, locale, 2)}%`;
                const old_stats = `\`${getPlainStatsString(score.originalStats, score.beatmap.mode)}\``;
                
                score_line += ` ▸ ${skillPrefix}${old_grade} ➔ ${grade_emoji} ▸ \`${old_pp}\` ➔ **\`${pp}\`** ▸ \`${old_acc}\` ➔ **\`${accuracy}%\`**\n` +
                    ` ▸ x${score.originalCombo} ➔ **x${maxComboStr}/${maxComboStr}** ▸ ${old_stats} ➔ ${stats_str}\n`;
            } else {
                score_line += ` ▸ ${skillPrefix}${grade_emoji} ▸ **${pp}** ▸ **${accuracy}%**${ratio_str} ▸ ${combo_val_str} ▸ ${stats_str}\n`;
            }
            score_line += ` ▸ ${time_set}\n\n`;
        } else {
            score_line = `${rankPrefix} ▸ ${map_link} +${mods_used} [${stars}]\n` +
                ` ▸ ${skillPrefix}${grade_emoji} ▸ **${pp}** ▸ **${accuracy}%**${ratio_str} ▸ ${combo_val_str} ▸ ${stats_str}\n ▸ ${time_set}\n\n`;
        }

        embed_description = embed_description.concat(score_line);
    }

    const user_url = getUserUrl(top_scores_chunk[0].user, top_scores_chunk[0].user_id || top_scores_chunk[0].user?.id);
    const avatar_url = top_scores_chunk[0].user.avatar_url;
    const embedColor = getEmbedColor(message);

    let authorSuffix = parsed_args.nochoke ? " (No Choke)" : "";
    if (parsed_args.skillInfo) {
        authorSuffix += ` (Skill: ${parsed_args.skillInfo.key.toUpperCase()})`;
    }
    const footerSuffix = parsed_args.nochoke ? " (No Choke)" : "";

    const embed = new EmbedBuilder()
        .setAuthor({
            name: t(locale, 'top.list_embed_author', { username, mode: getDisplayGamemode(parsed_args.gamemode, parsed_args.server), suffix: authorSuffix }),
            url: user_url,
            iconURL: avatar_url
        })
        .setThumbnail(avatar_url)
        .setDescription(embed_description)
        .setColor(embedColor)
        .setFooter({
            text: t(locale, 'top.list_embed_footer', { start: startIndex + 1, end: startIndex + top_scores_chunk.length, total: total_plays, suffix: footerSuffix }),
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp();

    return embed;
}

/**
 * Renderiza el embed para comparar una única score en un mapa específico (c.js)
 */
async function doOsuCompareSingleEmbed(message, score, pre_calculated, index, total_plays, parsed_args, beatmap_metadata, scoreMode = 'classic') {
    const locale = message.locale || 'es';
    const username = score.user?.username || parsed_args.username[0] || 'Usuario';
    const user_url = getUserUrl(score.user, score.user_id);
    const avatar_url = score.user?.avatar_url || `https://a.ppy.sh/${score.user_id || score.user?.id}`;

    const song_title = beatmap_metadata.beatmapset?.title || beatmap_metadata.title || 'Beatmap';
    const beatmap_difficulty = beatmap_metadata.version;
    const beatmap_url = beatmap_metadata.id ? `https://osu.ppy.sh/b/${beatmap_metadata.id}` : null;
    const beatmap_cover = beatmap_metadata.beatmapset?.covers?.["cover@2x"] || beatmap_metadata.beatmapset?.covers?.cover || "";

    const isLazer = isLazerScore(score);
    const score_val = getFormattedScore(score, scoreMode, locale);
    const accuracy = formatDecimal(score.accuracy * 100, locale, 2);
    const user_max_combo = score.max_combo;

    const beatmap_max_combo = pre_calculated.beatmap_max_combo;
    const user_pp = pre_calculated.pp;
    const difficulty = formatDecimal(((pre_calculated.maxAttrs?.stars !== undefined ? pre_calculated.maxAttrs.stars : (pre_calculated.maxAttrs?.difficulty ? pre_calculated.maxAttrs.difficulty.stars : 0)) || 0), locale, 2);
    const embedColor = getEmbedColor(message);

    const grade_emoji = getGradeEmoji(score.rank, score.passed);
    const isDroid = score.user?.server === 'droid' || score.server === 'droid' || score.droid_mods !== undefined || parsed_args?.server === 'droid';
    const mods_used = formatMods(score.mods, isLazer, isDroid);
    const map_completion = formatPassCompletion(pre_calculated?.map_completion, score.passed, locale, 2);

    const stats = score.statistics || {};
    const rulesetMap = { 0: 'osu', 1: 'taiko', 2: 'fruits', 3: 'mania' };
    const activeGamemode = parsed_args.gamemode || score.mode || (score.ruleset_id !== undefined ? rulesetMap[score.ruleset_id] : null) || beatmap_metadata?.mode || 'osu';
    const stats_str = getStatsString(stats, activeGamemode);

    let ratio_str = "";
    if (activeGamemode === 'mania') {
        const perfect = stats.perfect !== undefined ? stats.perfect : (stats.count_geki || 0);
        const great = stats.great !== undefined ? stats.great : (stats.count_300 || 0);
        const ratio = great > 0 ? formatDecimal(perfect / great, locale, 2) : perfect;
        ratio_str = ` ▸ ${ratio}:1`;
    }

    const OsuUserModel = require("../models/OsuUserModel.js");
    
    let isOffline = false;
    let resolvedOsuId = null;
    let uploaderName = '';
    let isDifferentUser = false;

    if (!isDroid) {
        // Primero verificamos si el jugador de la score existe online (por username o fallback por user_id si cambió de nick)
        let playerOsuUser = await OsuUserModel.getOsuUser({ username: [username], gamemode: 'osu' }).catch(() => null);
        const scoreUserId = String(score.user_id || score.user?.id || '');
        if ((!playerOsuUser || typeof playerOsuUser === 'string') && scoreUserId) {
            playerOsuUser = await OsuUserModel.getOsuUser({ username: [scoreUserId], gamemode: 'osu' }).catch(() => null);
        }
        const mapStatus = String(beatmap_metadata?.status || score.beatmap_status || '').toLowerCase();
        const isRankedMap = mapStatus === 'ranked' || mapStatus === 'approved' || beatmap_metadata?.ranked_status === 1 || beatmap_metadata?.ranked_status === 2;
        const isRankedPass = isRankedMap && score.passed !== false;

        if (!playerOsuUser || typeof playerOsuUser === 'string') {
            if (!isRankedPass) {
                isOffline = true;
                isDifferentUser = true;
            }
        } else {
            resolvedOsuId = playerOsuUser.id;
            if (scoreUserId && String(resolvedOsuId) !== scoreUserId) {
                isDifferentUser = true;
            }
        }
    }

    let disclaimer = '';
    let authorText = '';
    let authorUrl = '';

    if (isDifferentUser) {
        const uploaderOsuUser = await OsuUserModel.getOsuUser({ username: [score.user_id || score.user?.id], gamemode: 'osu' }).catch(() => null);
        uploaderName = (uploaderOsuUser && typeof uploaderOsuUser !== 'string') ? uploaderOsuUser.username : 'Usuario';

        if (isOffline) {
            disclaimer = t(locale, 'compare.disclaimer_offline', { player: `*${username}*`, uploader: uploaderName }) + '\n';
            authorText = t(locale, 'compare.single_embed_author_other_offline', { rank: score.originalRank || index, player: username, uploader: uploaderName });
            authorUrl = undefined;
        } else {
            disclaimer = t(locale, 'compare.disclaimer_online', { player: `[${username}](https://osu.ppy.sh/users/${resolvedOsuId})`, uploader: uploaderName }) + '\n';
            authorText = t(locale, 'compare.single_embed_author_other', { rank: score.originalRank || index, player: username, uploader: uploaderName });
            authorUrl = `https://osu.ppy.sh/users/${resolvedOsuId}`;
        }
    } else {
        authorText = t(locale, 'compare.single_embed_author', { rank: score.originalRank || index, username });
        authorUrl = user_url;
    }

    let active_filters = [];
    if (parsed_args.modFilter !== null) active_filters.push(`${t(locale, 'compare.filter_exact_mods')}: ${parsed_args.modFilter}`);
    if (parsed_args.modContainFilter !== null) active_filters.push(`${t(locale, 'compare.filter_contain_mods')}: ${parsed_args.modContainFilter}`);
    if (parsed_args.ppThreshold !== null) active_filters.push(`PP >= ${parsed_args.ppThreshold}`);

    let prefix_desc = '';
    if (active_filters.length > 0) {
        prefix_desc += `🔍 *${t(locale, 'compare.active_filters')}: ${active_filters.join(" | ")}*\n\n`;
    }

    const map = score.beatmap || beatmap_metadata || {};
    const playDate = score.ended_at || score.created_at || new Date();
    const time_relative = `<t:${Math.floor(new Date(playDate).getTime() / 1000)}:R>`;
    const line1 = `${grade_emoji}${map_completion ? ' ' + map_completion : ''}\u00A0\u00A0\u00A0${mods_used}\u00A0\u00A0\u00A0**${accuracy}%**${ratio_str}\u00A0\u00A0\u00A0${time_relative}`;
    const line2 = `${disclaimer}${prefix_desc}**${score_val}** **▸** **\`${user_max_combo || 0}x\`**/*\`${beatmap_max_combo ? beatmap_max_combo + 'x' : '?'}\`*`;
    const line3 = getBeatmapStatsLine(map, score.mods, activeGamemode, locale);
    const maxPpVal = pre_calculated.maxAttrs ? pre_calculated.maxAttrs.pp : null;
    const ansiBlock = buildAnsiBlock(stats_str, user_pp, maxPpVal, pre_calculated.pp_fc, locale);

    const embed = new EmbedBuilder()
        .setAuthor({
            name: authorText,
            url: authorUrl,
            iconURL: `${avatar_url}`,
        })
        .setTitle(`${song_title} [${beatmap_difficulty}] - ${difficulty + '★'} `)
        .setURL(beatmap_url)
        .setDescription(`${line1}\n${line2}\n${line3}\n${ansiBlock}`)
        .setImage(beatmap_cover)
        .setColor(embedColor)
        .setFooter({
            text: t(locale, 'compare.single_embed_footer', { index, total: total_plays }),
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp(new Date(score.ended_at || score.created_at));

    return embed;
}

/**
 * Renderiza el embed para la lista de puntuaciones comparadas (c.js)
 */
async function doOsuCompareListEmbed(message, parsed_args, user_scores_chunk, startIndex, total_plays, beatmap_metadata, scoreMode = 'classic', calculated_stars = []) {
    const locale = message.locale || 'es';
    let embed_description = '';

    let active_filters = [];
    if (parsed_args.modFilter !== null) active_filters.push(`${t(locale, 'compare.filter_exact_mods')}: ${parsed_args.modFilter}`);
    if (parsed_args.modContainFilter !== null) active_filters.push(`${t(locale, 'compare.filter_contain_mods')}: ${parsed_args.modContainFilter}`);
    if (parsed_args.ppThreshold !== null) active_filters.push(`PP >= ${parsed_args.ppThreshold}`);

    if (active_filters.length > 0) {
        embed_description += `🔍 *${t(locale, 'compare.active_filters')}: ${active_filters.join(" | ")}*\n\n`;
    }

    for (let i = 0; i < user_scores_chunk.length; i++) {
        const score = user_scores_chunk[i];
        const globalIndex = startIndex + i + 1;

        const grade_emoji = getGradeEmoji(score.rank, score.passed);
        const isDroid = score.user?.server === 'droid' || score.server === 'droid' || score.droid_mods !== undefined || parsed_args?.server === 'droid';
        const isLazer = isLazerScore(score);
        const mods_used = formatMods(score.mods, isLazer, isDroid);
        const legacy_score = getFormattedScore(score, scoreMode, locale);
        const accuracy = formatDecimal(score.accuracy * 100, locale, 2);
        const max_combo = score.max_combo;

        let map_completion = "";
        if (score.map_completion !== undefined && !score.passed) {
            let compVal = Number(score.map_completion);
            if (compVal <= 1.0) compVal = compVal * 100;
            if (compVal > 99.9) compVal = 99.9;
            map_completion = `*(${formatDecimal(compVal, locale, 1)}% pass)*`;
        }

        const rulesetMap = { 0: 'osu', 1: 'taiko', 2: 'fruits', 3: 'mania' };
        const gamemode = parsed_args.gamemode || score.mode || (score.ruleset_id !== undefined ? rulesetMap[score.ruleset_id] : null) || beatmap_metadata?.mode || 'osu';
        const stats_str = `\`${getPlainStatsString(score.statistics, gamemode)}\``;
        let ratio_str = "";
        if (gamemode === 'mania') {
            const stats = score.statistics || {};
            const perfect = stats.perfect !== undefined ? stats.perfect : (stats.count_geki || 0);
            const great = stats.great !== undefined ? stats.great : (stats.count_300 || 0);
            const ratio = great > 0 ? formatDecimal(perfect / great, locale, 2) : perfect;
            ratio_str = ` ▸ **${ratio}:1**`;
        }

        const isLoved = isLovedScore(score) || (beatmap_metadata?.status === 'loved' || beatmap_metadata?.status === 4 || beatmap_metadata?.ranked_status === 4);
        let pp = (isLoved && (!score.pp || score.pp === 0)) ? "💖" : `${score.pp ? formatDecimal(score.pp, locale, 2) + "pp" : `${formatDecimal(0, locale, 2)}pp`}`;
        let time_set = `<t:${Math.floor((new Date(score.ended_at || score.created_at)).getTime() / 1000)}:R>`;

        const OsuUserModel = require("../models/OsuUserModel.js");
        const mainUsername = user_scores_chunk[0]?.user?.username || parsed_args.username[0] || 'Usuario';
        const mainUserId = String(user_scores_chunk[0]?.user?.id || user_scores_chunk[0]?.user_id || '');
        const scoreUsername = score.user?.username || score.username || '';
        const scoreUserId = String(score.user_id || score.user?.id || '');
        const isSameUserId = Boolean(mainUserId && scoreUserId && mainUserId === scoreUserId);
        const isDifferentUser = !isSameUserId && scoreUsername && scoreUsername.toLowerCase() !== mainUsername.toLowerCase();
        const mapStatus = String(beatmap_metadata?.status || score.beatmap_status || '').toLowerCase();
        const isRankedMap = mapStatus === 'ranked' || mapStatus === 'approved' || beatmap_metadata?.ranked_status === 1 || beatmap_metadata?.ranked_status === 2;
        const isRankedPass = isRankedMap && score.passed !== false;
        
        let playerTag = '';
        if (isDifferentUser) {
            const osuUser = await OsuUserModel.getOsuUser({ username: [scoreUsername], gamemode: 'osu' }).catch(() => null);
            if (!osuUser || typeof osuUser === 'string') {
                if (!isRankedPass) {
                    playerTag = `*${scoreUsername}* ▸ `;
                }
            } else if (!mainUserId || String(osuUser.id) !== mainUserId) {
                playerTag = isRankedPass
                    ? `[${scoreUsername}](https://osu.ppy.sh/users/${osuUser.id}) ▸ `
                    : `*offline ▸ [${scoreUsername}](https://osu.ppy.sh/users/${osuUser.id})* ▸ `;
            }
        }

        const isFirst = globalIndex === 1;
        const rank_pos = isFirst ? `**#${score.originalRank || globalIndex}**` : `#${score.originalRank || globalIndex}`;

        const formatted_score = isFirst ? `**${legacy_score}**` : `${legacy_score}`;
        const formatted_accuracy = isFirst ? `**${accuracy}%**` : `${accuracy}%`;
        const formatted_pp = isFirst ? `__**${pp}**__` : `__${pp}__`;
        const combo_str = max_combo !== null && max_combo !== undefined ? `x${max_combo}` : 'x?';
        const formatted_combo = isFirst ? `**${combo_str}**` : combo_str;

        const starsVal = (calculated_stars && calculated_stars[i] !== undefined) ? calculated_stars[i] : (score.calculatedStars || score.beatmap?.difficulty_rating);
        const starsStr = starsVal ? ` [${formatDecimal(starsVal, locale, 2)}★]` : "";

        const score_line = `${rank_pos} ▸ ${playerTag}${grade_emoji} ▸ ${formatted_score} ▸ ${formatted_accuracy}${ratio_str} ▸ ${formatted_pp} ▸ ${formatted_combo} ▸ +${mods_used}${starsStr} ${map_completion}\n ▸ ${time_set} ▸ ${stats_str}\n\n`;

        embed_description = embed_description.concat(score_line);
    }

    const avatar_url = user_scores_chunk[0]?.user?.avatar_url || `https://a.ppy.sh/${parsed_args.username[0]}`;
    const embedColor = getEmbedColor(message);
    const userId = user_scores_chunk[0]?.user?.id || parsed_args.username[0];
    const username = user_scores_chunk[0]?.user?.username || parsed_args.username[0] || 'Usuario';
    const displayMode = getDisplayGamemode(parsed_args.gamemode, parsed_args.server);
    const user_url = getUserUrl(user_scores_chunk[0]?.user, userId);
    const beatmap_url = `https://osu.ppy.sh/b/${beatmap_metadata.id}`;

    const embed = new EmbedBuilder()
        .setAuthor({
            name: t(locale, 'compare.list_embed_author', { username, mode: displayMode }),
            url: user_url,
            iconURL: avatar_url
        })
        .setURL(beatmap_url)
        .setDescription(embed_description)
        .setColor(embedColor)
        .setThumbnail(avatar_url)
        .setFooter({
            text: t(locale, 'compare.list_embed_footer', { start: startIndex + 1, end: startIndex + user_scores_chunk.length, total: total_plays }),
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp();
    return embed;
}

/**
 * Renderiza el embed para la confirmación de subida manual de score
 */
function doOsuSubirEmbed(message, recent_scores, pre_calculated, parsedData, user_id, beatmap_id, locale = 'es', uploadMetadata = null) {
    const embedColor = getEmbedColor(message);
    const isDroid = recent_scores.user?.server === 'droid' || recent_scores.server === 'droid' || recent_scores.droid_mods !== undefined;
    const grade_emoji = getGradeEmoji(recent_scores.rank, recent_scores.passed);
    const isLazer = isLazerScore(recent_scores);
    const mods_used = formatMods(recent_scores.mods, isLazer, isDroid);
    const map_completion = formatPassCompletion(pre_calculated?.map_completion, recent_scores.passed, locale, 2);

    const stats = recent_scores.statistics || {};
    const rulesetMap = { 0: 'osu', 1: 'taiko', 2: 'fruits', 3: 'mania' };
    const activeGamemode = recent_scores.mode || (recent_scores.ruleset_id !== undefined ? rulesetMap[recent_scores.ruleset_id] : null) || recent_scores.beatmap?.mode || 'osu';
    let stats_str = getStatsString(stats, activeGamemode);
    if (activeGamemode === 'fruits') {
        const { small_tick_miss = 0 } = stats;
        const great = stats.great !== undefined ? stats.great : (stats.count_300 || 0);
        const ok = stats.ok !== undefined ? stats.ok : (stats.count_100 || 0);
        const meh = stats.meh !== undefined ? stats.meh : (stats.count_50 || 0);
        const miss = stats.miss !== undefined ? stats.miss : (stats.count_miss || 0);
        stats_str = `[${colorear(great, "azul")}/${colorear(ok, "verde")}/${colorear(meh, "amarillo")}/${colorear(miss, "rojo")}/${colorear(small_tick_miss, "magenta")}]`;
    }

    const formatted_score_val = getFormattedScore(recent_scores, 'classic', locale);
    const accuracy = formatDecimal(recent_scores.accuracy * 100, locale, 2);
    const great = stats.great !== undefined ? stats.great : (stats.count_300 || 0);
    const perfect = stats.perfect !== undefined ? stats.perfect : (stats.count_geki || 0);

    let ratio_str = "";
    if (activeGamemode === 'mania') {
        const ratio = great > 0 ? formatDecimal(perfect / great, locale, 2) : perfect;
        ratio_str = ` ▸ ${ratio}:1`;
    }

    const map = recent_scores.beatmap || {};
    const playDate = recent_scores.ended_at || recent_scores.created_at || new Date();
    const time_relative = `<t:${Math.floor(new Date(playDate).getTime() / 1000)}:R>`;
    const line1 = `${grade_emoji}${map_completion ? ' ' + map_completion : ''}\u00A0\u00A0\u00A0${mods_used}\u00A0\u00A0\u00A0**${accuracy}%**${ratio_str}\u00A0\u00A0\u00A0${time_relative}`;
    const line2 = `**${formatted_score_val}** **▸** **\`${recent_scores.max_combo || 0}x\`**/*\`${pre_calculated.beatmap_max_combo ? pre_calculated.beatmap_max_combo + 'x' : '?'}\`*`;
    const line3 = getBeatmapStatsLine(map, recent_scores.mods, activeGamemode, locale);
    const maxPpVal = pre_calculated.maxAttrs ? pre_calculated.maxAttrs.pp : null;
    const ansiBlock = buildAnsiBlock(stats_str, pre_calculated.pp, maxPpVal, pre_calculated.pp_fc, locale);

    let authorName = t(locale, 'subir.embed_author', { username: parsedData.player_name });
    let authorUrl = `https://osu.ppy.sh/users/${user_id}`;

    if (uploadMetadata) {
        const { player_name, uploader_name, isOffline, resolvedOsuId, uploaderOsuId } = uploadMetadata;
        const pName = player_name || '';
        const uName = uploader_name || '';
        const isSelf = pName.toLowerCase() === uName.toLowerCase();

        if (isSelf) {
            authorName = t(locale, 'subir.embed_author_self', { username: uName });
            authorUrl = `https://osu.ppy.sh/users/${uploaderOsuId}`;
        } else {
            if (isOffline) {
                authorName = t(locale, 'subir.embed_author_other_offline', { player: pName, uploader: uName });
                authorUrl = undefined;
            } else {
                authorName = t(locale, 'subir.embed_author_other', { player: pName, uploader: uName });
                authorUrl = `https://osu.ppy.sh/users/${resolvedOsuId}`;
            }
        }
    }

    const mapStars = formatDecimal(((pre_calculated.maxAttrs.stars !== undefined ? pre_calculated.maxAttrs.stars : (pre_calculated.maxAttrs.difficulty ? pre_calculated.maxAttrs.difficulty.stars : 0)) || 0), locale, 2);

    const embed = new EmbedBuilder()
        .setAuthor({
            name: authorName,
            url: authorUrl,
            iconURL: recent_scores.user.avatar_url
        })
        .setTitle(`${recent_scores.beatmapset.title} [${recent_scores.beatmap.version}] - ${mapStars + '★'} `)
        .setURL(`https://osu.ppy.sh/b/${beatmap_id}`)
        .setDescription(`${line1}\n${line2}\n${line3}\n${ansiBlock}`)
        .setImage(recent_scores.beatmapset.covers["cover@2x"])
        .setColor(embedColor)
        .setFooter({ text: "Sengo", iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd" })
        .setTimestamp(new Date(recent_scores.ended_at));

    return embed;
}

/**
 * Renderiza el embed para el comando s.m (detalles de mapa)
 */
function doOsuMapEmbed({
    beatmap,
    activeMode,
    isConverted,
    stars,
    baseStars,
    statusName,
    embedColor,
    ppValues,
    attributes,
    objectsValue,
    userTags,
    isDroid = false,
    locale = 'es'
}) {
    const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");

    // Emojis de mods para título
    let modsStr = attributes.modsStr || "";
    const mods_emoji_str = modsStr ? (modsStr.replace(/[^A-Za-z0-9]/g, '').toUpperCase().match(/.{1,2}/g) || []).reduce((acc, mod) => {
        const emojiId = emoji_mods[mod];
        return emojiId ? `${acc}<:${mod}:${emojiId}>` : `${acc}\`${mod}\``;
    }, ' +') : '';

    const mode_names = {
        'osu': 'osu!std',
        'taiko': 'osu!taiko',
        'fruits': 'osu!catch',
        'mania': 'osu!mania'
    };

    const formatLength = (seconds) => {
        const m = Math.floor(seconds / 60);
        const s = Math.floor(seconds % 60).toString().padStart(2, '0');
        return `${m}:${s}`;
    };

    let tagsToDisplay = userTags;
    if (!tagsToDisplay || tagsToDisplay.length === 0) {
        if (beatmap.beatmapset.tags) {
            tagsToDisplay = beatmap.beatmapset.tags.split(/\s+/).filter(t => t.length > 0);
        }
    }

    const ppUnit = isDroid ? 'dpp' : 'pp';
    const modeDisplay = isDroid ? 'osu!droid' : (mode_names[activeMode] || activeMode);

    const ppSSColor = `\u001b[1;32m${ppValues.ppSS}${ppUnit}\u001b[0m`;
    const pp99Color = `\u001b[1;33m${ppValues.pp99}${ppUnit}\u001b[0m`;
    const pp98Color = `\u001b[1;36m${ppValues.pp98}${ppUnit}\u001b[0m`;
    const pp95Color = ppValues.pp95 ? `\u001b[1;35m${ppValues.pp95}${ppUnit}\u001b[0m` : null;

    const ppEntries = [
        `${ppSSColor} / 100%`,
        `${pp99Color} / 99%`,
        `${pp98Color} / 98%`
    ];
    if (pp95Color) {
        ppEntries.push(`${pp95Color} / 95%`);
    }
    const ppAnsiBlock = `\`\`\`ansi\n${ppEntries.join('  •  ')}\n\`\`\``;

    const submittedUnix = beatmap.beatmapset.submitted_date ? Math.floor(new Date(beatmap.beatmapset.submitted_date).getTime() / 1000) : null;
    const updatedUnix = beatmap.beatmapset.last_updated ? Math.floor(new Date(beatmap.beatmapset.last_updated).getTime() / 1000) : null;

    const dateParts = [];
    if (submittedUnix) {
        dateParts.push(`${t(locale, 'map.submitted')}: <t:${submittedUnix}:d>`);
    }
    if (updatedUnix) {
        dateParts.push(`${t(locale, 'map.updated')}: <t:${updatedUnix}:d>`);
    }

    const descLines = [
        `▸ **${t(locale, 'map.status')}:** \`${statusName}\`  •  **${t(locale, 'map.mode')}:** \`${modeDisplay}\`${isConverted ? t(locale, 'map.converted') : ''}  •  **${t(locale, 'map.difficulty')}:** \`${formatDecimal(stars, locale, 2)}★\`${Math.abs(stars - baseStars) > 0.01 ? ` *(${formatDecimal(baseStars, locale, 2)}★)*` : ''}`,
        `▸ **BPM:** \`${attributes.bpm}\`${attributes.speedMultiplier !== 1.0 ? ` *(${attributes.baseBpm})*` : ''}  •  **${t(locale, 'map.length')}:** \`${formatLength(attributes.totalLength)}\`${attributes.totalLength !== attributes.hitLength ? ` *(Drain: ${formatLength(attributes.hitLength)})*` : ''}  •  **${t(locale, 'map.combo')}:** \`x${attributes.maxCombo}\``,
        `▸ ${attributes.csLabel}: \`${activeMode === 'mania' ? formatDecimal(attributes.cs, locale, 0) : formatDecimal(attributes.cs, locale, 1)}\`${Math.abs(attributes.cs - attributes.baseCs) > 0.01 ? ` *(${activeMode === 'mania' ? formatDecimal(attributes.baseCs, locale, 0) : formatDecimal(attributes.baseCs, locale, 1)})*` : ''}  •  AR: \`${formatDecimal(attributes.ar, locale, 1)}\`${Math.abs(attributes.ar - attributes.baseAr) > 0.01 ? ` *(${formatDecimal(attributes.baseAr, locale, 1)})*` : ''}  •  OD: \`${formatDecimal(attributes.od, locale, 1)}\`${Math.abs(attributes.od - attributes.baseOd) > 0.01 ? ` *(${formatDecimal(attributes.baseOd, locale, 1)})*` : ''}  •  HP: \`${formatDecimal(attributes.hp, locale, 1)}\`${Math.abs(attributes.hp - attributes.baseHp) > 0.01 ? ` *(${formatDecimal(attributes.baseHp, locale, 1)})*` : ''}`,
        `\n▸ **${t(locale, 'map.objects')}:** ${objectsValue}`
    ];

    if (dateParts.length > 0) {
        descLines.push(`▸ ${dateParts.join('  •  ')}`);
    }

    if (tagsToDisplay && tagsToDisplay.length > 0) {
        descLines.push(`▸ **${t(locale, 'map.tags')}:** ${tagsToDisplay.slice(0, 5).map(t => `\`${t}\``).join(' ')}`);
    }

    descLines.push(`\n${ppAnsiBlock}`);

    const embed = new EmbedBuilder()
        .setAuthor({
            name: t(locale, 'map.author_created_by', { creator: beatmap.beatmapset.creator }),
            iconURL: `https://a.ppy.sh/${beatmap.beatmapset.user_id}`,
            url: `https://osu.ppy.sh/users/${beatmap.beatmapset.user_id}`
        })
        .setTitle(`${beatmap.beatmapset.artist} - ${beatmap.beatmapset.title} [${beatmap.version}]${mods_emoji_str}`)
        .setURL(`https://osu.ppy.sh/b/${beatmap.id}`)
        .setDescription(descLines.join('\n'))
        .setImage(beatmap.beatmapset.covers["cover@2x"])
        .setColor(embedColor)
        .setFooter({
            text: t(locale, 'map.footer_map', { id: beatmap.id }),
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp();

    return { embed, components: buildMapButtonsRows({ beatmap, locale, activeView: 'overview', isDroid }) };
}

/**
 * Renderiza el embed que muestra el gráfico de strains de dificultad
 */
function doOsuStrainEmbed({ embedColor }) {
    const embed = new EmbedBuilder()
        .setImage('attachment://strains.png')
        .setColor(embedColor);
    return embed;
}

/**
 * Construye las dos filas de componentes para el comando .m:
 * Fila 1: Botones para alternar entre la vista de Información y la de Skills (PP).
 * Fila 2: Enlaces de descarga directos (Launch, osu.direct, Nerinyan, Sayobot).
 */
function buildMapButtonsRows({ beatmap, locale = 'es', activeView = 'overview', disabled = false, isDroid = false }) {
    const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");

    const baseSkillsLabel = t(locale, 'map.btn_skills') || '⚡ Skills (PP)';
    const skillsLabel = isDroid ? baseSkillsLabel.replace(/PP/g, 'dpp') : baseSkillsLabel;

    const rowViews = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('map_view_overview')
            .setLabel(t(locale, 'map.btn_overview') || '🗺️ Información')
            .setStyle(activeView === 'overview' ? ButtonStyle.Primary : ButtonStyle.Secondary)
            .setDisabled(disabled),
        new ButtonBuilder()
            .setCustomId('map_view_skills')
            .setLabel(skillsLabel)
            .setStyle(activeView === 'skills' ? ButtonStyle.Primary : ButtonStyle.Secondary)
            .setDisabled(disabled)
    );

    const redirectBase = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || 'https://stoppable-passcode-riot.ngrok-free.dev';
    const osuDirectPCUrl = `${redirectBase}/osu/${beatmap.beatmapset_id}`;

    const downloadButtons = [];
    if (!isDroid) {
        downloadButtons.push(
            new ButtonBuilder()
                .setLabel(t(locale, 'map.btn_launch'))
                .setStyle(ButtonStyle.Link)
                .setURL(osuDirectPCUrl)
        );
    }
    downloadButtons.push(
        new ButtonBuilder()
            .setLabel('osu.direct (Web)')
            .setStyle(ButtonStyle.Link)
            .setURL(`https://osu.direct/d/${beatmap.beatmapset_id}`),
        new ButtonBuilder()
            .setLabel('Nerinyan')
            .setStyle(ButtonStyle.Link)
            .setURL(`https://api.nerinyan.moe/d/${beatmap.beatmapset_id}?novideo=1`),
        new ButtonBuilder()
            .setLabel('Sayobot')
            .setStyle(ButtonStyle.Link)
            .setURL(`https://txy1.sayobot.cn/beatmaps/download/novideo/${beatmap.beatmapset_id}`)
    );

    const rowDownloads = new ActionRowBuilder().addComponents(...downloadButtons);

    return [rowViews, rowDownloads];
}

/**
 * Renderiza el embed para la vista de desglose de skills por PP del beatmap.
 */
function doOsuMapSkillsEmbed({
    beatmap,
    activeMode,
    isConverted,
    stars,
    baseStars,
    statusName,
    embedColor,
    attributes,
    skillsData,
    isDroid = false,
    locale = 'es'
}) {
    let modsStr = attributes.modsStr || "";
    const mods_emoji_str = modsStr ? (modsStr.replace(/[^A-Za-z0-9]/g, '').toUpperCase().match(/.{1,2}/g) || []).reduce((acc, mod) => {
        const emojiId = emoji_mods[mod];
        return emojiId ? `${acc}<:${mod}:${emojiId}>` : `${acc}\`${mod}\``;
    }, ' +') : '';

    const mode_names = {
        'osu': 'osu!std',
        'taiko': 'osu!taiko',
        'fruits': 'osu!catch',
        'mania': 'osu!mania'
    };
    const modeDisplay = isDroid ? 'osu!droid' : (mode_names[activeMode] || activeMode);

    const descLines = [
        `▸ **${t(locale, 'map.status')}:** \`${statusName}\`  •  **${t(locale, 'map.mode')}:** \`${modeDisplay}\`${isConverted ? t(locale, 'map.converted') : ''}  •  **${t(locale, 'map.difficulty')}:** \`${formatDecimal(stars, locale, 2)}★\`${Math.abs(stars - baseStars) > 0.01 ? ` *(${formatDecimal(baseStars, locale, 2)}★)*` : ''}`,
        `▸ **BPM:** \`${attributes.bpm}\`  •  **AR:** \`${formatDecimal(attributes.ar, locale, 1)}\`  •  **OD:** \`${formatDecimal(attributes.od, locale, 1)}\`  •  **${attributes.csLabel || 'CS'}:** \`${formatDecimal(attributes.cs, locale, 1)}\`  •  **Max Combo:** \`x${attributes.maxCombo}\``
    ];

    if (activeMode === 'osu') {
        const aimStarsStr = formatDecimal(skillsData.aimStars || 0, locale, 2);
        const speedStarsStr = formatDecimal(skillsData.speedStars || 0, locale, 2);
        const speedLabel = isDroid ? 'Tap' : 'Speed';
        let starBreakdown = `▸ 🎯 **Aim:** \`${aimStarsStr}★\`  •  ⚡ **${speedLabel}:** \`${speedStarsStr}★\``;
        if (skillsData.readingStars && skillsData.readingStars > 0.05) {
            starBreakdown += `  •  📖 **Reading:** \`${formatDecimal(skillsData.readingStars, locale, 2)}★\``;
        }
        if (skillsData.flashlightStars && skillsData.flashlightStars > 0.05) {
            starBreakdown += `  •  🔦 **FL:** \`${formatDecimal(skillsData.flashlightStars, locale, 2)}★\``;
        }
        descLines.push(starBreakdown);
    }

    const embed = new EmbedBuilder()
        .setAuthor({
            name: t(locale, 'map.author_created_by', { creator: beatmap.beatmapset.creator }),
            iconURL: `https://a.ppy.sh/${beatmap.beatmapset.user_id}`,
            url: `https://osu.ppy.sh/users/${beatmap.beatmapset.user_id}`
        })
        .setTitle(`${beatmap.beatmapset.artist} - ${beatmap.beatmapset.title} [${beatmap.version}]${mods_emoji_str}`)
        .setURL(`https://osu.ppy.sh/b/${beatmap.id}`)
        .setDescription(descLines.join('\n'))
        .setThumbnail(beatmap.beatmapset.covers["list@2x"] || beatmap.beatmapset.covers.cover)
        .setImage('attachment://skills.png')
        .setColor(embedColor)
        .setFooter({
            text: `${t(locale, 'map.footer_map', { id: beatmap.id })} • Skills & ${isDroid ? 'dpp' : 'PP'}`,
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp();

    return embed;
}

/**
 * Renderiza el embed para la lista de dificultades de un beatmapset (-mapset)
 */
function doOsuMapsetEmbed({
    beatmapset,
    statusName,
    embedColor,
    locale = 'es'
}) {
    const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");

    const formatLength = (seconds) => {
        const m = Math.floor(seconds / 60);
        const s = Math.floor(seconds % 60).toString().padStart(2, '0');
        return `${m}:${s}`;
    };

    const sortedBeatmaps = [...beatmapset.beatmaps].sort((a, b) => a.difficulty_rating - b.difficulty_rating);

    const submittedUnix = beatmapset.submitted_date ? Math.floor(new Date(beatmapset.submitted_date).getTime() / 1000) : null;
    const updatedUnix = beatmapset.last_updated ? Math.floor(new Date(beatmapset.last_updated).getTime() / 1000) : null;

    let datesLine = '';
    const dateParts = [];
    if (submittedUnix) {
        dateParts.push(`**${t(locale, 'map.submitted')}:** <t:${submittedUnix}:d>`);
    }
    if (updatedUnix) {
        dateParts.push(`**${t(locale, 'map.updated')}:** <t:${updatedUnix}:d>`);
    }
    if (dateParts.length > 0) {
        datesLine = `▸ ${dateParts.join(' ▸ ')}\n`;
    }

    let description = `▸ **${t(locale, 'map.creator')}:** [${beatmapset.creator}](https://osu.ppy.sh/users/${beatmapset.user_id}) ▸ **${t(locale, 'map.status')}:** \`${statusName}\` ▸ **BPM:** \`${beatmapset.bpm}\`\n${datesLine}\n`;

    const modeEmojis = {
        'osu': '⚪',
        'taiko': '🥁',
        'fruits': '🍎',
        'mania': '🎹'
    };

    for (const map of sortedBeatmaps) {
        const starsVal = map.difficulty_rating || 0;
        const diffEmoji = getDifficultyEmoji(starsVal, map.mode);
        const displayEmoji = diffEmoji;

        const stars = formatDecimal(starsVal, locale, 2);
        const maxCombo = map.max_combo ? `x${map.max_combo}` : '-';
        description += `${displayEmoji} **[${map.version}](https://osu.ppy.sh/b/${map.id})** ▸ \`${stars}★\` ▸ Max Combo: \`${maxCombo}\` ▸ ${t(locale, 'map.duration')}: \`${formatLength(map.total_length)}\`\n`;
    }

    const embed = new EmbedBuilder()
        .setAuthor({
            name: t(locale, 'map.author_mapset', { creator: beatmapset.creator }),
            iconURL: `https://a.ppy.sh/${beatmapset.user_id}`,
            url: `https://osu.ppy.sh/users/${beatmapset.user_id}`
        })
        .setTitle(`${beatmapset.artist} - ${beatmapset.title}`)
        .setURL(`https://osu.ppy.sh/beatmapsets/${beatmapset.id}`)
        .setDescription(description)
        .setImage(beatmapset.covers["cover@2x"])
        .setColor(embedColor)
        .setFooter({
            text: t(locale, 'map.footer_mapset', { id: beatmapset.id, count: beatmapset.beatmaps.length }),
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp();

    const redirectBase = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || 'https://stoppable-passcode-riot.ngrok-free.dev';
    const osuDirectPCUrl = `${redirectBase}/osu/${beatmapset.id}`;

    // Construir la fila de botones de descarga
    const row = new ActionRowBuilder()
        .addComponents(
            new ButtonBuilder()
                .setLabel(t(locale, 'map.btn_launch'))
                .setStyle(ButtonStyle.Link)
                .setURL(osuDirectPCUrl),
            new ButtonBuilder()
                .setLabel('osu.direct (Web)')
                .setStyle(ButtonStyle.Link)
                .setURL(`https://osu.direct/d/${beatmapset.id}`),
            new ButtonBuilder()
                .setLabel('Nerinyan')
                .setStyle(ButtonStyle.Link)
                .setURL(`https://api.nerinyan.moe/d/${beatmapset.id}?novideo=1`),
            new ButtonBuilder()
                .setLabel('Sayobot')
                .setStyle(ButtonStyle.Link)
                .setURL(`https://txy1.sayobot.cn/beatmaps/download/novideo/${beatmapset.id}`)
        );

    return { embed, components: [row] };
}

// Spectrum difficulty colors based on Figma specs and image reference
const difficultySpectrum = [
    { stars: 0.0, color: '#3884F7' }, // Light Blue
    { stars: 1.5, color: '#38BAF7' }, // Cyan
    { stars: 2.0, color: '#4FFF30' }, // Neon Green (aligns at 2.0)
    { stars: 2.8, color: '#F7E638' }, // Yellow
    { stars: 3.8, color: '#F78A38' }, // Orange
    { stars: 4.7, color: '#F7386C' }, // Pink / Magenta
    { stars: 5.5, color: '#AF38F7' }, // Purple
    { stars: 6.5, color: '#5C5BF7' }, // Blue / Violet
    { stars: 7.5, color: '#1A1899' }, // Dark Blue
    { stars: 9.0, color: '#111111' }  // Dark Indigo/Black
];

function getDifficultyColor(stars) {
    if (stars < 0.1) return '#aaaaaa'; // Gray
    if (stars >= 9.0) return '#111111'; // Toned down black
    
    let lower = difficultySpectrum[0];
    let upper = difficultySpectrum[difficultySpectrum.length - 1];
    
    for (let i = 0; i < difficultySpectrum.length - 1; i++) {
        if (stars >= difficultySpectrum[i].stars && stars <= difficultySpectrum[i+1].stars) {
            lower = difficultySpectrum[i];
            upper = difficultySpectrum[i+1];
            break;
        }
    }
    
    const r1 = parseInt(lower.color.slice(1, 3), 16);
    const g1 = parseInt(lower.color.slice(3, 5), 16);
    const b1 = parseInt(lower.color.slice(5, 7), 16);
    
    const r2 = parseInt(upper.color.slice(1, 3), 16);
    const g2 = parseInt(upper.color.slice(3, 5), 16);
    const b2 = parseInt(upper.color.slice(5, 7), 16);
    
    const range = upper.stars - lower.stars;
    const factor = range > 0 ? (stars - lower.stars) / range : 0;
    
    const r = Math.round(r1 + (r2 - r1) * factor);
    const g = Math.round(g1 + (g2 - g1) * factor);
    const b = Math.round(b1 + (b2 - b1) * factor);
    
    const hex = (x) => x.toString(16).padStart(2, '0');
    return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function adjustColorBrightness(hex, percent) {
    let R = parseInt(hex.substring(1, 3), 16);
    let G = parseInt(hex.substring(3, 5), 16);
    let B = parseInt(hex.substring(5, 7), 16);

    R = Math.max(0, Math.min(255, R + (R * (percent / 100))));
    G = Math.max(0, Math.min(255, G + (G * (percent / 100))));
    B = Math.max(0, Math.min(255, B + (B * (percent / 100))));

    const toHex = (x) => Math.round(x).toString(16).padStart(2, '0');
    return `#${toHex(R)}${toHex(G)}${toHex(B)}`;
}

function parseStarsFromLabel(label) {
    const clean = label.replace('★', '').trim();
    if (clean.endsWith('-')) {
        const val = parseFloat(clean);
        return isNaN(val) ? 1.0 : val * 0.8;
    }
    if (clean.endsWith('+')) {
        const val = parseFloat(clean);
        return isNaN(val) ? 8.0 : val * 1.1;
    }
    if (clean.includes('-')) {
        const parts = clean.split('-');
        const minVal = parseFloat(parts[0]);
        const maxVal = parseFloat(parts[1]);
        if (!isNaN(minVal) && !isNaN(maxVal)) {
            return (minVal + maxVal) / 2;
        }
    }
    const singleVal = parseFloat(clean);
    return isNaN(singleVal) ? 4.0 : singleVal;
}

function toHexColor(color) {
    if (typeof color === 'string') {
        if (color.startsWith('#')) return color;
        const num = parseInt(color, 10);
        if (!isNaN(num)) color = num;
    }
    if (typeof color === 'number') {
        if (color === 0) return '#ff66aa';
        return `#${color.toString(16).padStart(6, '0')}`;
    }
    return '#ff66aa';
}

function mixColors(color1, color2, weight) {
    const r1 = parseInt(color1.substring(1, 3), 16);
    const g1 = parseInt(color1.substring(3, 5), 16);
    const b1 = parseInt(color1.substring(5, 7), 16);

    const r2 = parseInt(color2.substring(1, 3), 16);
    const g2 = parseInt(color2.substring(3, 5), 16);
    const b2 = parseInt(color2.substring(5, 7), 16);

    const r = Math.round(r1 * (1 - weight) + r2 * weight);
    const g = Math.round(g1 * (1 - weight) + g2 * weight);
    const b = Math.round(b1 * (1 - weight) + b2 * weight);

    const hex = (x) => Math.max(0, Math.min(255, x)).toString(16).padStart(2, '0');
    return `#${hex(r)}${hex(g)}${hex(b)}`;
}

/**
 * Dibuja un gráfico de barras moderno para la distribución de estrellas.
 */
function drawStarDistributionChart(sr, totalScores, roleColor, locale = 'es') {
    const width = 600;
    const height = 180;
    const canvas = createCanvas(width * 2, height * 2);
    const ctx = canvas.getContext('2d');
    ctx.scale(2, 2);

    // Fondo del gráfico (charcoal dark)
    ctx.fillStyle = '#181619';
    ctx.fillRect(0, 0, width, height);

    const padding = { top: 35, right: 20, bottom: 35, left: 45 };
    const graphWidth = width - padding.left - padding.right;
    const graphHeight = height - padding.top - padding.bottom;

    // Dibujar fondo de la zona del gráfico con un tono sutilmente más claro
    ctx.fillStyle = '#1f1d21';
    ctx.fillRect(padding.left, padding.top, graphWidth, graphHeight);

    const entries = Object.entries(sr);
    const counts = entries.map(e => e[1]);
    const maxCount = Math.max(...counts, 1);

    const roleColorHex = toHexColor(roleColor);
    const textColor = mixColors('#a5a1a8', roleColorHex, 0.20);
    const gridColor = mixColors('#2e2b31', roleColorHex, 0.10);

    // Cuadrícula horizontal (Grid)
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    ctx.fillStyle = textColor;
    ctx.font = 'bold 9px sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    const gridRows = 3;
    for (let i = 0; i <= gridRows; i++) {
        const pct = i / gridRows;
        const val = Math.round(maxCount * pct);
        const y = padding.top + graphHeight * (1 - pct);

        ctx.beginPath();
        ctx.moveTo(padding.left, y);
        ctx.lineTo(width - padding.right, y);
        ctx.stroke();

        ctx.fillText(val.toString(), padding.left - 8, y);
    }

    // Dibujar las barras y etiquetas del eje X
    const numBars = entries.length;
    const barWidth = (graphWidth / numBars) * 0.7;
    const spacing = (graphWidth / numBars) * 0.3;

    ctx.textAlign = 'center';
    
    for (let i = 0; i < numBars; i++) {
        const [label, count] = entries[i];
        const barHeight = (count / maxCount) * graphHeight;

        const x = padding.left + i * (graphWidth / numBars) + spacing / 2;
        const y = padding.top + graphHeight - barHeight;

        if (barHeight > 0) {
            // Obtener el color del espectro de dificultad según las estrellas de la barra
            const starsVal = parseStarsFromLabel(label);
            const barColor = getDifficultyColor(starsVal);

            // Mezclar de forma muy sutil (15% color de rol, 85% color de dificultad) y oscurecer para la base
            const bottomColor = adjustColorBrightness(mixColors(barColor, roleColorHex, 0.15), -30);

            // Gradiente vertical para la barra (de claro/brillante arriba al color mezclado más sutil abajo)
            const grad = ctx.createLinearGradient(x, y, x, y + barHeight);
            grad.addColorStop(0, adjustColorBrightness(barColor, 15));
            grad.addColorStop(1, bottomColor);

            ctx.fillStyle = grad;

            // Dibujar barra redondeada en el tope
            const radius = Math.min(4, barHeight);
            ctx.beginPath();
            ctx.moveTo(x, y + radius);
            ctx.quadraticCurveTo(x, y, x + radius, y);
            ctx.lineTo(x + barWidth - radius, y);
            ctx.quadraticCurveTo(x + barWidth, y, x + barWidth, y + radius);
            ctx.lineTo(x + barWidth, y + barHeight);
            ctx.lineTo(x, y + barHeight);
            ctx.closePath();
            ctx.fill();

            // Dibujar cantidad encima de la barra
            ctx.fillStyle = '#ffffff';
            ctx.font = 'bold 8px sans-serif';
            ctx.textBaseline = 'bottom';
            ctx.fillText(count.toString(), x + barWidth / 2, y - 3);
        }

        // Etiqueta del eje X (limpiando la estrella '★' para ahorrar espacio si fuera necesario)
        ctx.fillStyle = textColor;
        ctx.font = '9px sans-serif';
        ctx.textBaseline = 'top';
        const cleanLabel = label.replace('★', '');
        ctx.fillText(cleanLabel, x + barWidth / 2, padding.top + graphHeight + 6);
    }

    // Título de la sección
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 11px sans-serif';
    ctx.fillText(locale === 'en' ? 'Star Rating Distribution' : 'Distribución de Estrellas (Star Rating)', padding.left, padding.top - 18);

    return canvas.toBuffer('image/png');
}

/**
 * Renderiza el embed para el comando s.snipes (tops nacionales / snipe.huismetbenen.nl)
 */
function doOsuSnipesEmbed(message, sniped_userdata, osu_userdata, locale = 'es') {
    if (osu_userdata.playmode != 'osu') {
        return t(locale, 'snipes.err_std_only');
    }
    if (!sniped_userdata) {
        return t(locale, 'snipes.err_no_tops', { username: osu_userdata.username });
    }

    const roleColor = message.member?.roles?.highest?.color || '#ffffff';
    const embedColor = roleColor !== 0 && roleColor !== undefined ? roleColor : '#ffffff';
    const icon_url = osu_userdata.team ? osu_userdata.team.flag_url : osu_userdata.avatar_url;

    const mod_mas_usado = Object.entries(sniped_userdata.mods_count ?? {})
        .reduce((max, entry) => entry[1] > max[1] ? entry : max, ['N/A', -1]);

    const mostSnipes_year = Object.entries(sniped_userdata.dates_set ?? {})
        .reduce((max, entry) => entry[1] > max[1] ? entry : max, ['N/A', -1]);

    const footerText = sniped_userdata.active_filters 
        ? `Sengo • Filtros: ${sniped_userdata.active_filters}`
        : "Sengo";

    const embed = new EmbedBuilder()
        .setAuthor({
            name: `${osu_userdata.team ? `[${osu_userdata.team.short_name}]` : ""} ${osu_userdata.username}: ${osu_userdata.statistics.pp}pp`,
            url: `https://osu.ppy.sh/users/${osu_userdata.id}`,
            iconURL: icon_url
        })
        .setColor(embedColor)
        .setFooter({
            text: footerText,
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp();

    const files = [];

    if (sniped_userdata.is_detailed) {
        // Estrellas (Gráfico en Canvas)
        const sr = sniped_userdata.star_ranges || {};
        const totalScores = sniped_userdata.count_total || 1;
        
        try {
            const canvasBuffer = drawStarDistributionChart(sr, totalScores, embedColor, locale);
            const attachment = new AttachmentBuilder(canvasBuffer, { name: 'star_distribution.png' });
            files.push(attachment);
            embed.setImage('attachment://star_distribution.png');
        } catch (e) {
            console.error('[SNIPES-CHART] Error generating canvas distribution chart:', e);
        }

        // Mappers
        const mappersText = (sniped_userdata.top_mappers || [])
            .map((m, idx) => `**#${idx + 1}** ${m[0]} \`(${m[1]} #1s)\``)
            .join('\n') || '*Ninguno*';

        const makeTextSlider = (min, avg, max, minMapId, maxMapId, decimals = 1) => {
            const minStr = decimals === 0 ? Math.round(min).toString() : min.toFixed(decimals);
            const avgStr = decimals === 0 ? Math.round(avg).toString() : avg.toFixed(decimals);
            const maxStr = decimals === 0 ? Math.round(max).toString() : max.toFixed(decimals);
            
            if (Math.abs(max - min) < 0.001) {
                return `\`${avgStr}\``;
            }

            const totalRange = max - min;
            const fraction = (avg - min) / totalRange;
            
            const lineSlots = 10;
            const avgPos = Math.min(lineSlots - 1, Math.max(0, Math.round(fraction * lineSlots)));
            
            const leftDashes = '─'.repeat(avgPos);
            const rightDashes = '─'.repeat(lineSlots - avgPos);
            
            const minLink = minMapId ? `[${minStr}](https://osu.ppy.sh/b/${minMapId})` : minStr;
            const maxLink = maxMapId ? `[${maxStr}](https://osu.ppy.sh/b/${maxMapId})` : maxStr;
            
            return `${minLink} \`${leftDashes}${avgStr}${rightDashes}\` ${maxLink}`;
        };

        // Tech specs
        const techText = `• **BPM**: ${makeTextSlider(sniped_userdata.min_bpm, sniped_userdata.avg_bpm, sniped_userdata.max_bpm, sniped_userdata.min_bpm_mapId, sniped_userdata.max_bpm_mapId, 0)}
• **AR** : ${makeTextSlider(sniped_userdata.min_ar, sniped_userdata.avg_ar, sniped_userdata.max_ar, sniped_userdata.min_ar_mapId, sniped_userdata.max_ar_mapId, 1)}
• **OD** : ${makeTextSlider(sniped_userdata.min_od, sniped_userdata.avg_od, sniped_userdata.max_od, sniped_userdata.min_od_mapId, sniped_userdata.max_od_mapId, 1)}
• **CS** : ${makeTextSlider(sniped_userdata.min_cs, sniped_userdata.avg_cs, sniped_userdata.max_cs, sniped_userdata.min_cs_mapId, sniped_userdata.max_cs_mapId, 1)}
• **PP** : ${makeTextSlider(sniped_userdata.min_pp, sniped_userdata.average_pp, sniped_userdata.max_pp, sniped_userdata.min_pp_mapId, sniped_userdata.max_pp_mapId, 0)}`;

        // Oldest & Newest
        let historyText = '';
        if (sniped_userdata.oldest_score) {
            const os = sniped_userdata.oldest_score;
            const mapTitle = os.ranked_beatmaps?.title || 'Beatmap';
            const mapVer = os.ranked_beatmaps?.version || '';
            const mapUrl = `https://osu.ppy.sh/b/${os.beatmap_id}`;
            const timeUnix = Math.floor(new Date(os.ended_at).getTime() / 1000);
            historyText += t(locale, 'snipes.detail_oldest', { title: mapTitle, version: mapVer, url: mapUrl, time: timeUnix });
        }
        if (sniped_userdata.newest_score) {
            const ns = sniped_userdata.newest_score;
            const mapTitle = ns.ranked_beatmaps?.title || 'Beatmap';
            const mapVer = ns.ranked_beatmaps?.version || '';
            const mapUrl = `https://osu.ppy.sh/b/${ns.beatmap_id}`;
            const timeUnix = Math.floor(new Date(ns.ended_at).getTime() / 1000);
            if (historyText) historyText += '\n';
            historyText += t(locale, 'snipes.detail_newest', { title: mapTitle, version: mapVer, url: mapUrl, time: timeUnix });
        }
        if (!historyText) historyText = '*Ninguno*';

        embed.setTitle(t(locale, 'snipes.detail_title', { username: osu_userdata.username }))
            .setDescription(`${t(locale, 'snipes.total', { count: sniped_userdata.count_total })}
${t(locale, 'snipes.avg_pp', { pp: Math.round(sniped_userdata.average_pp * 100) / 100 })}
${t(locale, 'snipes.most_used_mod', { mod: mod_mas_usado[0], count: mod_mas_usado[1] })}
${t(locale, 'snipes.most_snipes_year', { year: mostSnipes_year[0], count: mostSnipes_year[1] })}`)
            .addFields(
                { name: t(locale, 'snipes.detail_mappers'), value: mappersText, inline: true },
                { name: t(locale, 'snipes.detail_stats'), value: techText, inline: true },
                { name: t(locale, 'snipes.detail_history'), value: historyText, inline: false }
            );
    } else {
        embed.setDescription(`${t(locale, 'snipes.total', { count: sniped_userdata.count_total })}
${t(locale, 'snipes.avg_pp', { pp: Math.round(sniped_userdata.average_pp * 100) / 100 })}
${t(locale, 'snipes.most_used_mod', { mod: mod_mas_usado[0], count: mod_mas_usado[1] })}
${t(locale, 'snipes.most_snipes_year', { year: mostSnipes_year[0], count: mostSnipes_year[1] })}
`);
    }

    const response = { embeds: [embed] };
    if (files.length > 0) {
        response.files = files;
    }
    return response;
}

/**
 * Renderiza el embed de progreso para el cálculo de No-Choke en s.top
 * @param {Object} message - Mensaje de Discord
 * @param {Array<{ text: string, status: 'loading'|'success'|'error'|'warning', duration: number|null, extra: string }>} activeSteps
 * @param {number} totalElapsed - Tiempo transcurrido en ms
 * @param {string} locale - Idioma
 * @returns {EmbedBuilder}
 */
function doOsuTopProgressEmbed(message, activeSteps, totalElapsed, locale = 'es') {
    const roleColor = message?.member?.roles?.highest?.color;
    const embedColor = roleColor !== 0 && roleColor !== undefined ? roleColor : '#ff66aa';

    const descriptionLines = activeSteps.map((s) => {
        let emoji = '⏳';
        if (s.status === 'success') emoji = '✅';
        else if (s.status === 'error') emoji = '❌';
        else if (s.status === 'warning') emoji = '⚠️';

        let durationText = s.duration !== null ? ` - **${s.duration}ms**` : "";
        let extraText = s.extra ? ` ${s.extra}` : "";
        return `${emoji} ${s.text}${durationText}${extraText}`;
    });

    const elapsedSeconds = (totalElapsed / 1000).toFixed(2);
    return new EmbedBuilder()
        .setTitle(t(locale, 'top.nochoke_loading_title'))
        .setDescription(descriptionLines.join('\n'))
        .setColor(embedColor)
        .setFooter({
            text: t(locale, 'general.elapsed_time', { elapsed: elapsedSeconds })
        });
}

/**
 * Renderiza el embed del progreso de scrapeo inicial de snipes
 */
function doOsuSnipesProgressEmbed(percentage, processedMaps, totalMaps, country_code, playmode, locale = 'es') {
    const embed = new EmbedBuilder()
        .setTitle(t(locale, 'snipes.progress_title', { country: country_code }))
        .setDescription(t(locale, 'snipes.progress_desc', {
            mode: playmode === 'osu' ? 'std' : playmode,
            percentage: percentage.toFixed(2),
            processed: processedMaps,
            total: totalMaps
        }))
        .setColor('#ff66aa')
        .setFooter({ text: t(locale, 'snipes.progress_footer') })
        .setTimestamp();

    return { embeds: [embed] };
}

/**
 * Renderiza el embed para la opción de Némesis (s.snipes -nemesis)
 */
function doOsuSnipesNemesisEmbed(message, made, received, osu_userdata, locale = 'es') {
    if (osu_userdata.playmode != 'osu') {
        return t(locale, 'snipes.err_std_only');
    }

    const roleColor = message.member?.roles?.highest?.color || '#ffffff';
    const embedColor = roleColor !== 0 && roleColor !== undefined ? roleColor : '#ffffff';
    const icon_url = osu_userdata.team ? osu_userdata.team.flag_url : osu_userdata.avatar_url;

    // Filtrar usuarios dummy (SYSTEM_NO_SCORE o ID 0)
    const validMade = made.filter(item => item.sniped_id && item.sniped_id.toString() !== '0' && item.sniped_name !== 'SYSTEM_NO_SCORE');
    const validReceived = received.filter(item => item.sniper_id && item.sniper_id.toString() !== '0' && item.sniper_name !== 'SYSTEM_NO_SCORE');

    if (validMade.length === 0 && validReceived.length === 0) {
        return t(locale, 'snipes.nemesis_err_no_history', { username: osu_userdata.username });
    }

    // 1. Tops Arrebatados (Víctimas)
    const victimsMap = {};
    validMade.forEach(item => {
        const name = item.sniped_name || 'Desconocido';
        victimsMap[name] = (victimsMap[name] || 0) + 1;
    });
    const sortedVictims = Object.entries(victimsMap)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5);

    // 2. Enemigos Principales (Némesis)
    const nemesisMap = {};
    validReceived.forEach(item => {
        const name = item.sniper_name || 'Desconocido';
        nemesisMap[name] = (nemesisMap[name] || 0) + 1;
    });
    const sortedNemesis = Object.entries(nemesisMap)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5);

    // 3. Recientes
    const recentMade = validMade.slice(0, 3);
    const recentReceived = validReceived.slice(0, 3);

    const victimsText = sortedVictims.length > 0
        ? sortedVictims.map((v, idx) => `**#${idx + 1}** ${v[0]} \`(${v[1]} #1s)\``).join('\n')
        : `*${t(locale, 'snipes.nemesis_none')}*`;

    const nemesisText = sortedNemesis.length > 0
        ? sortedNemesis.map((n, idx) => `**#${idx + 1}** ${n[0]} \`(${n[1]} #1s)\``).join('\n')
        : `*${t(locale, 'snipes.nemesis_none')}*`;

    const formatMapDisplay = (item) => {
        const title = item.ranked_beatmaps?.title;
        const version = item.ranked_beatmaps?.version;
        if (title && version) return `${title} [${version}]`;
        if (title) return title;
        if (item.beatmap_id) return `Beatmap #${item.beatmap_id}`;
        return 'Beatmap';
    };

    const recentMadeText = recentMade.length > 0
        ? recentMade.map(item => {
            const mapDisplay = formatMapDisplay(item);
            const ppStr = item.pp ? ` (${Math.round(item.pp)}pp)` : '';
            const timeUnix = Math.floor(new Date(item.ended_at).getTime() / 1000);
            return `• A **${item.sniped_name || 'Desconocido'}** en [${mapDisplay}](https://osu.ppy.sh/b/${item.beatmap_id})${ppStr} <t:${timeUnix}:R>`;
        }).join('\n')
        : `*${t(locale, 'snipes.nemesis_none')}*`;

    const recentReceivedText = recentReceived.length > 0
        ? recentReceived.map(item => {
            const mapDisplay = formatMapDisplay(item);
            const ppStr = item.pp ? ` (${Math.round(item.pp)}pp)` : '';
            const timeUnix = Math.floor(new Date(item.ended_at).getTime() / 1000);
            return `• Por **${item.sniper_name || 'Desconocido'}** en [${mapDisplay}](https://osu.ppy.sh/b/${item.beatmap_id})${ppStr} <t:${timeUnix}:R>`;
        }).join('\n')
        : `*${t(locale, 'snipes.nemesis_none')}*`;

    const embed = new EmbedBuilder()
        .setAuthor({
            name: t(locale, 'snipes.nemesis_title', { username: osu_userdata.username }),
            url: `https://osu.ppy.sh/users/${osu_userdata.id}`,
            iconURL: icon_url
        })
        .setColor(embedColor)
        .setThumbnail(osu_userdata.avatar_url)
        .addFields(
            { name: t(locale, 'snipes.nemesis_victims'), value: victimsText, inline: true },
            { name: t(locale, 'snipes.nemesis_enemies'), value: nemesisText, inline: true },
            { name: t(locale, 'snipes.nemesis_recent_made'), value: recentMadeText, inline: false },
            { name: t(locale, 'snipes.nemesis_recent_received'), value: recentReceivedText, inline: false }
        )
        .setFooter({ text: locale === 'en' ? 'Sengo • Nemesis System' : 'Sengo • Sistema de Némesis' })
        .setTimestamp();

    return { embeds: [embed] };
}

function checkOsuData(osu_userdata, locale = 'es') {
    const global_ranking = osu_userdata.statistics.global_rank || 0;
    const peak_ranking = osu_userdata.rank_highest ? osu_userdata.rank_highest.rank : 0;
    const discord_last_peak = osu_userdata.rank_highest ? `<t:${Math.floor((new Date(osu_userdata.rank_highest.updated_at)).getTime() / 1000)}:R>` : `\`${locale === 'en' ? 'never played' : 'nunca jugado'}\``;
    const country_rank = osu_userdata.statistics.rank.country || 0;

    return {
        global_ranking, discord_last_peak, peak_ranking, country_rank
    };
}

/**
 * Renderiza el embed para el perfil de osu! (s.osu)
 */
function doOsuProfileEmbed(message, osu_userdata, osu_mode, is_detailed = false, osuworld_data = null, locale = 'es') {
    const { global_ranking, discord_last_peak, peak_ranking, country_rank } = checkOsuData(osu_userdata, locale);

    const locTag = locale === 'es' ? 'es-ES' : 'en-US';
    const roleColor = message.member?.roles?.highest?.color || '#ffffff';
    const embedColor = roleColor !== 0 && roleColor !== undefined ? roleColor : '#ffffff';
    const icon_url = osu_userdata.team ? osu_userdata.team.flag_url : osu_userdata.avatar_url;

    const join_date = `<t:${Math.floor(new Date(osu_userdata.join_date).getTime() / 1000)}:R>`;

    let top_ranking_str = ['gatari', 'mameosu', 'droid'].includes(osu_userdata.server) ? "" : t(locale, 'profile.top_ranking', {
        rank: formatNumber(peak_ranking, locale),
        peak: discord_last_peak
    });

    let rankedPlayStr = "";
    if (!['gatari', 'mameosu', 'droid'].includes(osu_userdata.server)) {
        const matchmaking = osu_userdata.matchmaking_stats?.find(m => m.pool && m.pool.type === 'ranked_play') || osu_userdata.matchmaking_stats?.[0];
        if (matchmaking && matchmaking.rank) {
            rankedPlayStr = t(locale, 'profile.ranked_play', {
                rank: formatNumber(matchmaking.rank, locale),
                rating: formatNumber(matchmaking.rating || 0, locale)
            });
        }
    }

    const isSupporter = !!osu_userdata.is_supporter;
    let supporterEmoji = "";
    if (isSupporter) {
        const level = osu_userdata.support_level || 1;
        if (level === 2) {
            supporterEmoji = "<:supporter2:1507587013220503633> ";
        } else if (level === 3) {
            supporterEmoji = "<:supporter3:1507587014680383529> ";
        } else {
            supporterEmoji = "<:supporter:1507587101481242704> ";
        }
    }

    let regionalRankStr = "";
    if (osuworld_data && osuworld_data.region_id && osuworld_data.placement) {
        try {
            const regionsData = require("../src/regions.json");
            const regionId = osuworld_data.region_id;
            const countryCode = regionId.split("-")[0];
            const regionName = (regionsData[countryCode] && regionsData[countryCode][regionId]) || regionId;
            const urlRegionName = regionName.replace(/[\s,]+/g, "_");
            regionalRankStr = t(locale, 'profile.regional_placement', {
                placement: osuworld_data.placement,
                url: urlRegionName
            });
        } catch (e) {
            // Silencioso
        }
    }

    const teamPrefix = osu_userdata.team ? `[${osu_userdata.team.short_name}] ` : "";
    const teamStr = osu_userdata.team ? `**• Team: [[${osu_userdata.team.short_name}] ${osu_userdata.team.name}](https://osu.ppy.sh/teams/${osu_userdata.team.id})**\n` : "";
    let titleStr = "";
    if (osu_userdata.title) {
        const titleColour = osu_userdata.profile_colour || osu_userdata.groups?.[0]?.colour || null;
        const ansiColor = hexToAnsiColor(titleColour);
        titleStr = `\n\`\`\`ansi\n${colorear("👑 " + osu_userdata.title, ansiColor, 1)}\n\`\`\``;
    }

    const isDroidProfile = osu_userdata.server === 'droid';
    let topFields;
    if (isDroidProfile) {
        const raw = osu_userdata._droid_raw || {};
        const totalScore = Number(osu_userdata.statistics?.total_score ?? raw.OverallScore ?? 0);
        const compactScore = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(totalScore);
        // ponytail: máximo combo tomado de las jugadas incluidas en la respuesta (Top50 + Last50)
        const plays = [...(raw.Top50Plays || []), ...(raw.Last50Scores || [])];
        const maxCombo = plays.reduce((max, s) => Math.max(max, Number(s?.MapCombo || 0)), Number(osu_userdata.statistics?.maximum_combo || 0));
        const lastLoginMs = raw.LastLogin ? new Date(raw.LastLogin).getTime() : NaN;
        const lastLoginValue = Number.isFinite(lastLoginMs) ? `<t:${Math.floor(lastLoginMs / 1000)}:R>` : '`N/A`';

        topFields = [
            {
                name: t(locale, 'profile.total_score'),
                value: `\`${compactScore}\``,
                inline: true
            },
            {
                name: t(locale, 'profile.max_combo'),
                value: `\`x${formatNumber(maxCombo, locale)}\``,
                inline: true
            },
            {
                name: t(locale, 'profile.last_login'),
                value: lastLoginValue,
                inline: true
            }
        ];
    } else {
        topFields = [
            {
                name: t(locale, 'profile.medals'),
                value: `\`${osu_userdata.user_achievements.length}\``,
                inline: true
            },
            {
                name: t(locale, 'profile.play_time'),
                value: `\`${Math.floor(osu_userdata.statistics.play_time / 3600)} h\``,
                inline: true
            },
            {
                name: t(locale, 'profile.level'),
                value: `\`${osu_userdata.statistics.level.current}.${osu_userdata.statistics.level.progress}\``,
                inline: true
            }
        ];
    }

    const embed = new EmbedBuilder()
        .setAuthor({
            name: t(locale, 'profile.author_title', { mode: getDisplayGamemode(osu_mode, osu_userdata.server), teamPrefix, username: osu_userdata.username }),
            url: getUserUrl(osu_userdata),
            iconURL: icon_url
        })
        .setDescription(t(locale, 'profile.description', {
            globalRank: formatNumber(global_ranking, locale),
            topRankingStr: top_ranking_str,
            countryCode: osu_userdata.country_code.toLowerCase(),
            supporterEmoji,
            countryRank: formatNumber(country_rank, locale),
            regionalRankStr,
            rankedPlayStr,
            teamStr,
            titleStr,
            joinDate: join_date
        }))
        .addFields(
            ...topFields,
            {
                name: "PP",
                value: `\`${formatNumber(Math.round(osu_userdata.statistics.pp), locale)}\``,
                inline: true
            },
            {
                name: t(locale, 'profile.accuracy'),
                value: `\`${osu_userdata.statistics.hit_accuracy.toFixed(2)}%\``,
                inline: true
            },
            {
                name: t(locale, 'profile.play_count'),
                value: `\`${formatNumber(osu_userdata.statistics.play_count, locale)}\``,
                inline: true
            }
        )
        .setImage(osu_userdata.cover_url)
        .setThumbnail(osu_userdata.avatar_url)
        .setColor(embedColor)
        .setFooter({
            text: t(locale, 'profile.footer_page1'),
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp();

    if (!is_detailed) {
        return { embeds: [embed] };
    }

    // Embed detallado (Doble página)
    const emoji_grades = require("../src/emoji_grades.json");
    const getGradeEmoji = (gradeKey) => {
        const data = emoji_grades[gradeKey];
        if (!data) return gradeKey;
        return `<:${data[0]}:${data[1]}>`;
    };

    const grades = osu_userdata.statistics?.grade_counts || { ssh: 0, ss: 0, sh: 0, s: 0, a: 0 };
    const grades_str =
        `${getGradeEmoji("XH")} \`${(grades.ssh || 0).toLocaleString(locTag)}\`   ` +
        `${getGradeEmoji("X")} \`${(grades.ss || 0).toLocaleString(locTag)}\`   ` +
        `${getGradeEmoji("SH")} \`${(grades.sh || 0).toLocaleString(locTag)}\`   ` +
        `${getGradeEmoji("S")} \`${(grades.s || 0).toLocaleString(locTag)}\`   ` +
        `${getGradeEmoji("A")} \`${(grades.a || 0).toLocaleString(locTag)}\``;

    // --- CÁLCULOS PARA EL ANÁLISIS RÁPIDO ---
    const total_grades = (grades.ssh || 0) + (grades.ss || 0) + (grades.sh || 0) + (grades.s || 0) + (grades.a || 0);
    const ss_percent = total_grades > 0 ? (((grades.ssh || 0) + (grades.ss || 0)) / total_grades * 100).toFixed(1) : "0.0";
    const s_percent = total_grades > 0 ? (((grades.sh || 0) + (grades.s || 0)) / total_grades * 100).toFixed(1) : "0.0";
    const a_percent = total_grades > 0 ? ((grades.a || 0) / total_grades * 100).toFixed(1) : "0.0";

    const joinDate = new Date(osu_userdata.join_date);
    const diffDays = Math.max(1, Math.ceil(Math.abs(Date.now() - joinDate) / (1000 * 60 * 60 * 24)));
    const avg_playcount_day = (osu_userdata.statistics.play_count / diffDays).toFixed(1);

    const playcountVal = osu_userdata.statistics.play_count || 0;
    const pp_per_1k = playcountVal > 0 ? (osu_userdata.statistics.pp / (playcountVal / 1000)).toFixed(1) : "0.0";
    const hits_per_play = playcountVal > 0 ? (osu_userdata.statistics.total_hits / playcountVal).toFixed(1) : "0.0";
    const hits_per_min = osu_userdata.statistics.play_time > 0 ? Math.round(osu_userdata.statistics.total_hits / (osu_userdata.statistics.play_time / 60)) : 0;

    let matchmakingSection = "";
    if (!['gatari', 'mameosu', 'droid'].includes(osu_userdata.server)) {
        const matchmaking = osu_userdata.matchmaking_stats?.find(m => m.pool && m.pool.type === 'ranked_play') || osu_userdata.matchmaking_stats?.[0];
        if (matchmaking) {
            matchmakingSection = t(locale, 'profile.matchmaking_detailed_title') + "\n" +
                t(locale, 'profile.matchmaking_season', { season: matchmaking.pool?.name || 'N/A' }) + "\n" +
                t(locale, 'profile.matchmaking_rank', { rank: matchmaking.rank ? matchmaking.rank.toLocaleString(locTag) : t(locale, 'profile.unranked') }) + "\n" +
                t(locale, 'profile.matchmaking_rating', { rating: matchmaking.rating ? matchmaking.rating.toLocaleString(locTag) : 0 }) + "\n" +
                t(locale, 'profile.matchmaking_wins', { wins: matchmaking.first_placements || 0 }) + "\n" +
                t(locale, 'profile.matchmaking_plays', { plays: matchmaking.plays || 0 }) + "\n" +
                t(locale, 'profile.matchmaking_provisional', { provisional: matchmaking.is_rating_provisional ? t(locale, 'profile.matchmaking_provisional_yes') : t(locale, 'profile.matchmaking_provisional_no') }) + "\n\n";
        }
    }

    const analysis_desc =
        t(locale, 'profile.grades_title') + `\n${grades_str}\n\n` +
        t(locale, 'profile.accuracy_profile') + "\n" +
        t(locale, 'profile.ss_ranks', { percent: ss_percent }) + "\n" +
        t(locale, 'profile.s_ranks', { percent: s_percent }) + "\n" +
        t(locale, 'profile.a_ranks', { percent: a_percent }) + "\n\n" +
        t(locale, 'profile.quick_analysis') + "\n" +
        t(locale, 'profile.account_age', { days: diffDays.toLocaleString(locTag) }) + "\n" +
        t(locale, 'profile.followers', { count: (osu_userdata.follower_count || 0).toLocaleString(locTag) }) + "\n" +
        t(locale, 'profile.play_pace', { pace: avg_playcount_day }) + "\n" +
        t(locale, 'profile.pp_efficiency', { eff: pp_per_1k }) + "\n" +
        t(locale, 'profile.hit_consistency', { consistency: hits_per_play }) + "\n\n" +
        matchmakingSection +
        t(locale, 'profile.score_stats_header');

    const embed2 = new EmbedBuilder()
        .setAuthor({
            name: t(locale, 'profile.author_detailed_title', { username: osu_userdata.username }),
            url: getUserUrl(osu_userdata),
            iconURL: icon_url
        })
        .setDescription(analysis_desc)
        .addFields(
            {
                name: t(locale, 'profile.field_ranked_score'),
                value: `\`${(osu_userdata.statistics.ranked_score || 0).toLocaleString(locTag)}\``,
                inline: true
            },
            {
                name: t(locale, 'profile.field_total_score'),
                value: `\`${(osu_userdata.statistics.total_score || 0).toLocaleString(locTag)}\``,
                inline: true
            },
            {
                name: t(locale, 'profile.field_max_combo'),
                value: `\`x${(osu_userdata.statistics.maximum_combo || 0).toLocaleString(locTag)}\``,
                inline: true
            },
            {
                name: t(locale, 'profile.field_total_hits'),
                value: `\`${(osu_userdata.statistics.total_hits || 0).toLocaleString(locTag)}\``,
                inline: true
            },
            {
                name: t(locale, 'profile.field_replays_watched'),
                value: `\`${(osu_userdata.statistics.replays_watched_by_others || 0).toLocaleString(locTag)}\``,
                inline: true
            },
            {
                name: t(locale, 'profile.field_hits_per_minute'),
                value: `\`${hits_per_min.toLocaleString(locTag)}\``,
                inline: true
            }
        );

    // Bloque de Insignias (Badges) en modo detallado
    if (osu_userdata.badges && Array.isArray(osu_userdata.badges) && osu_userdata.badges.length > 0) {
        const totalBadges = osu_userdata.badges.length;
        const maxDisplay = 6;
        const displayedBadges = osu_userdata.badges.slice(0, maxDisplay);

        let badgesText = displayedBadges.map(b => {
            const dateStr = b.awarded_at ? `<t:${Math.floor(new Date(b.awarded_at).getTime() / 1000)}:d>` : '';
            const link = b.url ? `[${b.description}](${b.url})` : b.description;
            return `🎖️ ${dateStr ? dateStr + ' — ' : ''}${link}`;
        }).join('\n');

        if (totalBadges > maxDisplay) {
            badgesText += t(locale, 'profile.more_badges', { count: totalBadges - maxDisplay });
        }

        embed2.addFields({
            name: `${t(locale, 'profile.badges_field')} (${totalBadges})`,
            value: badgesText,
            inline: false
        });
    }

    embed2
        .setColor(embedColor)
        .setFooter({
            text: t(locale, 'profile.footer_page2'),
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp();

    return { embeds: [embed, embed2] };
}

function getOsuCompareContent(parsed_args, username, beatmap_metadata, locale = 'es', customStars = null) {
    const { title } = beatmap_metadata.beatmapset;
    const { difficulty_rating, version, url } = beatmap_metadata;

    const starsVal = customStars !== null ? customStars : difficulty_rating;
    let mapa = `[${title} [${version}] - ${formatDecimal(starsVal || 0, locale, 2) + '★'} ](${url})`;
    const displayMode = getDisplayGamemode(parsed_args.gamemode, parsed_args.server);
    return t(locale, 'compare.list_embed_content', { username, mode: displayMode, mapa });
}


function diffString(diff) {
    if (diff > 0) return `+${diff.toFixed(2)}`;
    if (diff < 0) return `${diff.toFixed(2)}`;
    return `0.00`;
}

async function doOsuReworkMapEmbed(message, beatmap, livePPValues, reworkResult, rework, modsStr, locale = 'es') {
    const embedColor = getEmbedColor(message);
    const beatmap_url = `https://osu.ppy.sh/b/${beatmap.id}`;
    const beatmap_cover = beatmap.beatmapset.covers["cover@2x"];

    const diffPPColor = (diff) => {
        if (diff > 0) return `\u001b[1;32m+${diff.toFixed(2)}\u001b[0m`;
        if (diff < 0) return `\u001b[1;31m${diff.toFixed(2)}\u001b[0m`;
        return `\u001b[1;37m0.00\u001b[0m`;
    };

    const ppSSColor = `\u001b[1;33mSS:\u001b[0m  ${livePPValues.ppSS.toFixed(2)}pp -> ${reworkResult.ppSS.toFixed(2)}pp (${diffPPColor(reworkResult.ppSS - livePPValues.ppSS)})`;
    const pp99Color = `\u001b[1;32m99%:\u001b[0m ${livePPValues.pp99.toFixed(2)}pp -> ${reworkResult.pp99.toFixed(2)}pp (${diffPPColor(reworkResult.pp99 - livePPValues.pp99)})`;
    const pp98Color = `\u001b[1;36m98%:\u001b[0m ${livePPValues.pp98.toFixed(2)}pp -> ${reworkResult.pp98.toFixed(2)}pp (${diffPPColor(reworkResult.pp98 - livePPValues.pp98)})`;
    const pp95Color = `\u001b[1;37m95%:\u001b[0m ${livePPValues.pp95.toFixed(2)}pp -> ${reworkResult.pp95.toFixed(2)}pp (${diffPPColor(reworkResult.pp95 - livePPValues.pp95)})`;
    const ppAnsiBlock = `\`\`\`ansi\n${ppSSColor}\n${pp99Color}\n${pp98Color}\n${pp95Color}\n\`\`\``;

    let modsDisplay = `<:CL:${emoji_mods["CL"]}>`;
    if (modsStr && modsStr.toUpperCase() !== 'NM') {
        const cleanModsStr = modsStr.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
        const chunks = cleanModsStr === 'NM' ? [] : (cleanModsStr.match(/.{1,2}/g) || []);
        modsDisplay = chunks.map(mod => emoji_mods[mod] ? `<:${mod}:${emoji_mods[mod]}>` : `\`${mod}\``).join(" ");
    }
    let statusText = "";
    if (reworkResult.isExactCalculation) {
        statusText = t(locale, 'rework.calc_status_exact_calc');
    } else if (!reworkResult.hasScores) {
        statusText = t(locale, 'rework.calc_status_no_scores');
    } else if (reworkResult.hasExactMatch) {
        statusText = t(locale, 'rework.calc_status_exact', { ratio: (reworkResult.ratio * 100).toFixed(1) });
    } else {
        statusText = t(locale, 'rework.calc_status_estimate', { ratio: (reworkResult.ratio * 100).toFixed(1) });
    }

    const liveStars = livePPValues.liveModStars !== undefined ? livePPValues.liveModStars : livePPValues.baseStars;
    const diffSR = reworkResult.stars - liveStars;
    const srDiffStr = diffSR > 0 ? `+${diffSR.toFixed(2)}` : diffSR.toFixed(2);
    const srDisplay = `${liveStars.toFixed(2)}★ -> ${reworkResult.stars.toFixed(2)}★ (${srDiffStr})`;

    const embed = new EmbedBuilder()
        .setAuthor({
            name: t(locale, 'rework.calc_author', { reworkName: rework.name }),
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd"
        })
        .setTitle(`${beatmap.beatmapset.artist} - ${beatmap.beatmapset.title} [${beatmap.version}]`)
        .setURL(beatmap_url)
        .setImage(beatmap_cover)
        .setColor(embedColor)
        .setDescription(`
**• ${t(locale, 'rework.calc_mods')}:** ${modsDisplay}
**• ${t(locale, 'rework.calc_diff')}:** \`${srDisplay}\`
**• ${t(locale, 'rework.calc_rework')}:** \`${rework.name}\` (\`${rework.code}\` / ID: \`${rework.id}\`)

**${t(locale, 'rework.calc_values_header')}**
${ppAnsiBlock}
${statusText}
        `)
        .setFooter({
            text: "Sengo • PP Rework Beatmap Calc",
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp();

    return embed;
}

async function doOsuReworkUserEmbed(message, osuUser, reworkUser, rework, scores = [], isLoading = false, locale = 'es') {
    const embedColor = getEmbedColor(message);
    const user_url = getUserUrl(osuUser);

    // pp_change_relative es por ejemplo 0.938963 (lo cual es -6.10%)
    const pctChange = ((reworkUser.pp_change_relative - 1) * 100).toFixed(2);
    const pctSign = pctChange > 0 ? "+" : "";

    const diffPPColor = (diff) => {
        if (diff > 0) return `\u001b[1;32m+${diff.toFixed(2)}\u001b[0m`;
        if (diff < 0) return `\u001b[1;31m${diff.toFixed(2)}\u001b[0m`;
        return `\u001b[1;30m0.00\u001b[0m`;
    };

    let statsBlock = "";
    let breakdownTitle = t(locale, 'rework.user_breakdown_weighted');

    if (isLoading) {
        breakdownTitle = t(locale, 'rework.user_breakdown_mods');
        statsBlock = `\`\`\`ansi\n${t(locale, 'rework.user_loading_mods')}\n\`\`\``;
    } else if (scores && scores.length > 0) {
        breakdownTitle = t(locale, 'rework.user_breakdown_mods');
        const modChangesMap = {};
        const modOrder = ["NF", "EZ", "TD", "HD", "HR", "DT", "NC", "HT", "FL", "SO", "SD", "PF"];

        // 1. Determinar el rango original (old_rank) ordenando por live_pp descendente
        const sortedByLive = [...scores]
            .filter(s => s.values && typeof s.values.live_pp === 'number')
            .sort((a, b) => (b.values.live_pp || 0) - (a.values.live_pp || 0));

        const oldRankMap = new Map();
        sortedByLive.forEach((score, idx) => {
            if (score.score_id) {
                oldRankMap.set(score.score_id, idx + 1);
            } else if (score.beatmap && score.beatmap.id) {
                oldRankMap.set(score.beatmap.id, idx + 1);
            }
        });

        // 2. Determinar el nuevo rango (new_rank) ordenando por local_pp descendente
        const sortedByLocal = [...scores]
            .filter(s => s.values && typeof s.values.local_pp === 'number')
            .sort((a, b) => (b.values.local_pp || 0) - (a.values.local_pp || 0));

        for (let idx = 0; idx < sortedByLocal.length; idx++) {
            const score = sortedByLocal[idx];
            const newRank = idx + 1;
            const oldRank = (score.score_id && oldRankMap.has(score.score_id))
                ? oldRankMap.get(score.score_id)
                : (score.beatmap && score.beatmap.id && oldRankMap.has(score.beatmap.id))
                ? oldRankMap.get(score.beatmap.id)
                : (score.old_rank || 101);

            const localPP = score.values.local_pp || 0;
            const livePP = score.values.live_pp || 0;

            // Calcular el PP ponderado (sólo aportan los primeros 100 puestos)
            const weightedLocal = newRank <= 100 ? localPP * Math.pow(0.95, newRank - 1) : 0;
            const weightedLive = oldRank <= 100 ? livePP * Math.pow(0.95, oldRank - 1) : 0;
            const weightedDiff = weightedLocal - weightedLive;

            const filteredMods = score.mods ? score.mods.map(m => m.acronym).filter(a => a !== 'CL') : [];
            filteredMods.sort((a, b) => {
                let idxA = modOrder.indexOf(a);
                let idxB = modOrder.indexOf(b);
                if (idxA === -1) idxA = 999;
                if (idxB === -1) idxB = 999;
                return idxA - idxB;
            });

            const modStr = filteredMods.length > 0 ? filteredMods.join("") : "NM";
            if (!modChangesMap[modStr]) {
                modChangesMap[modStr] = 0;
            }
            modChangesMap[modStr] += weightedDiff;
        }

        const modChangesArray = Object.entries(modChangesMap).map(([mods, change]) => ({
            mods,
            change
        }));

        const positives = modChangesArray.filter(x => x.change > 0).sort((a, b) => b.change - a.change).slice(0, 3);
        const negatives = modChangesArray.filter(x => x.change < 0).sort((a, b) => a.change - b.change).slice(0, 3);

        const formatChange = (val) => {
            const sign = val >= 0 ? "+" : "";
            if (val > 0) return `\u001b[1;32m${sign}${val.toFixed(2)}pp\u001b[0m`;
            if (val < 0) return `\u001b[1;31m${val.toFixed(2)}pp\u001b[0m`;
            return `\u001b[1;30m0.00pp\u001b[0m`;
        };

        const formatModList = (list) => {
            if (list.length === 0) return ` \u001b[1;30m${t(locale, 'rework.user_mods_none')}\u001b[0m\n`;
            return list.map(item => {
                const labelText = item.mods === "NM" ? "NM" : `+${item.mods}`;
                const label = ` \u001b[1;37m${labelText.padEnd(12)}\u001b[1;30m:\u001b[0m`;
                return `${label} ${formatChange(item.change)}`;
            }).join("\n") + "\n";
        };

        let blockText = "";
        blockText += `\u001b[1;32m${t(locale, 'rework.user_mods_gain')}:\u001b[0m\n`;
        blockText += formatModList(positives);
        blockText += `\n\u001b[1;31m${t(locale, 'rework.user_mods_loss')}:\u001b[0m\n`;
        blockText += formatModList(negatives);

        statsBlock = `\`\`\`ansi\n${blockText}\`\`\``;
    } else {
        const aimPP = `\u001b[1;37mWeighted Aim\u001b[1;30m:\u001b[0m     ${(reworkUser.weighted_aim_pp || 0).toFixed(2)}pp`;
        const tapPP = `\u001b[1;37mWeighted Tap\u001b[1;30m:\u001b[0m     ${(reworkUser.weighted_tap_pp || 0).toFixed(2)}pp`;
        const accPP = `\u001b[1;37mWeighted Acc\u001b[1;30m:\u001b[0m     ${(reworkUser.weighted_acc_pp || 0).toFixed(2)}pp`;
        const readPP = `\u001b[1;37mWeighted Reading\u001b[1;30m:\u001b[0m ${(reworkUser.weighted_reading_pp || 0).toFixed(2)}pp`;
        statsBlock = `\`\`\`ansi\n${aimPP}\n${tapPP}\n${accPP}\n${readPP}\n\`\`\``;
    }

    const embed = new EmbedBuilder()
        .setAuthor({
            name: t(locale, 'rework.user_author', { username: osuUser.username }),
            url: user_url,
            iconURL: osuUser.avatar_url,
        })
        .setThumbnail(osuUser.avatar_url)
        .setColor(embedColor)
        .setDescription(`
**• ${t(locale, 'rework.user_rework')}:** \`${rework.name}\` (\`${rework.code}\` / ID: \`${rework.id}\`)
**• ${t(locale, 'rework.user_accuracy')}:** \`${(reworkUser.overall_accuracy || 0).toFixed(2)}%\`

**${t(locale, 'rework.user_comp_header')}:**
▸ **${t(locale, 'rework.user_comp_live')}:** \`${reworkUser.old_pp.toFixed(2)} pp\`
▸ **${t(locale, 'rework.user_comp_rework')}:** \`${reworkUser.new_pp_incl_bonus.toFixed(2)} pp\`
▸ **${t(locale, 'rework.user_comp_change')}:** \`${diffString(reworkUser.pp_change)} pp (${pctSign}${pctChange}%)\`

**${breakdownTitle}**
${statsBlock}
        `)
        .setFooter({
            text: "Sengo • PP Rework User Profile",
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp();

    return embed;
}

async function doOsuReworkListEmbed(message, reworks, locale = 'es') {
    const embedColor = getEmbedColor(message);

    // Agrupar por categoría
    const confirmed = reworks.filter(r => r.category === 'CONFIRMED');
    const proposed = reworks.filter(r => r.category === 'PROPOSED');
    const wip = reworks.filter(r => r.category === 'WIP');

    const formatCategory = (list) => {
        if (list.length === 0) return "*Ninguno*";
        return list.slice(0, 15).map(r => {
            const modeNames = ["std", "taiko", "ctb", "mania"];
            const mode = modeNames[r.gamemode] || "std";
            return `• \`${r.id}\` | **${r.name}** (\`${r.code}\` - *osu!${mode}*)`;
        }).join("\n");
    };

    const embed = new EmbedBuilder()
        .setTitle(t(locale, 'rework.list_title'))
        .setColor(embedColor)
        .setDescription(`
${t(locale, 'rework.list_desc')}

### 🔴 ${t(locale, 'rework.list_confirmed')} (${confirmed.length})
${formatCategory(confirmed)}

### 🟡 ${t(locale, 'rework.list_proposed')} (${proposed.length})
${formatCategory(proposed)}

### 🔵 ${t(locale, 'rework.list_wip')} (${wip.length})
${formatCategory(wip)}
        `)
        .setFooter({
            text: "Sengo • Rework List",
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp();

    return embed;
}

async function doOsuReworkTopEmbed(message, osuUser, sortedScores, rework, startIndex = 0, locale = 'es') {
    const embedColor = getEmbedColor(message);
    const total_plays = sortedScores.length;
    const topScores = sortedScores.slice(startIndex, startIndex + 5);
    const isNoChoke = sortedScores.some(s => s.noChoke);

    const descSuffix = isNoChoke ? " (No Choke)" : "";
    let description = t(locale, 'rework.top_desc', { username: osuUser.username, reworkName: rework.name, reworkCode: rework.code, chokeSuffix: descSuffix }) + "\n\n";

    topScores.forEach((score, index) => {
        const beatmap = score.beatmap || {};
        const values = score.values || {};
        const localPP = values.local_pp || 0;
        const livePP = values.live_pp || 0;
        const diff = localPP - livePP;
        const diffSign = diff >= 0 ? "+" : "";

        // Formatear mods
        const modsStr = score.mods && score.mods.length > 0
            ? `+${score.mods.map(m => m.acronym).filter(a => a !== 'CL').join("")}`
            : "";

        const mapName = `${beatmap.artist} - ${beatmap.title} [${beatmap.diff_name}]`;
        const mapUrl = `https://osu.ppy.sh/b/${beatmap.id}`;

        const emoji = diff >= 0 ? "🟢" : "🔴";
        const diffString = `${emoji} ${diffSign}${diff.toFixed(2)}pp`;

        const oldRank = score.old_rank || "-";
        const newRank = score.new_rank || (startIndex + index + 1);

        description += `**${startIndex + index + 1}.** [${mapName}](${mapUrl}) **${modsStr}**\n`;
        description += ` ▸ **PP:** \`${livePP.toFixed(1)} pp\` ➔ **\`${localPP.toFixed(1)} pp\`** (${diffString})\n`;
        description += ` ▸ **Acc:** \`${score.accuracy.toFixed(2)}%\` | **Rank:** \`#${oldRank}\` ➔ \`#${newRank}\`\n\n`;
    });

    const titleSuffix = isNoChoke ? " (No Choke)" : "";
    const footerSuffix = isNoChoke ? " (No Choke)" : "";

    const embed = new EmbedBuilder()
        .setTitle(t(locale, 'rework.top_title', { username: osuUser.username, chokeSuffix: titleSuffix }))
        .setColor(embedColor)
        .setThumbnail(osuUser.avatar_url || `https://a.ppy.sh/${osuUser.id}`)
        .setDescription(description)
        .setFooter({
            text: `Sengo • PP Rework Top Plays (${startIndex + 1}-${Math.min(total_plays, startIndex + 5)} de ${total_plays}) Birb${footerSuffix}`,
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp();

    return embed;
}

async function doOsuReworkTopSingleEmbed(message, osuUser, score, rework, index, total_plays, locale = 'es') {
    const embedColor = getEmbedColor(message);
    const user_url = getUserUrl(osuUser);
    const avatar_url = osuUser.avatar_url || `https://a.ppy.sh/${osuUser.id}`;

    const beatmap = score.beatmap || {};
    const values = score.values || {};
    const localPP = values.local_pp || 0;
    const livePP = values.live_pp || 0;
    const diff = localPP - livePP;
    const diffSign = diff >= 0 ? "+" : "";
    const emoji = diff >= 0 ? "🟢" : "🔴";
    const diffString = `${emoji} ${diffSign}${diff.toFixed(2)}pp`;

    // Formatear mods
    const modsStr = score.mods && score.mods.length > 0
        ? `+${score.mods.map(m => m.acronym).filter(a => a !== 'CL').join("")}`
        : "";

    const mapName = `${beatmap.artist} - ${beatmap.title} [${beatmap.diff_name}]`;
    const mapUrl = `https://osu.ppy.sh/b/${beatmap.id}`;

    const oldRank = score.old_rank || "-";
    const newRank = score.new_rank || index;

    // Calcular/mostrar estrellas si están disponibles
    const liveSR = beatmap.star_rating || 0;
    const reworkSR = values.sr || liveSR;
    const srDiff = reworkSR - liveSR;
    const srDiffSign = srDiff >= 0 ? "+" : "";
    const srDisplay = `${liveSR.toFixed(2)}★ -> ${reworkSR.toFixed(2)}★ (${srDiffSign}${srDiff.toFixed(2)})`;

    // Desglose de PP en Rework
    const aimPP = `\u001b[1;30mWeighted Aim:\u001b[0m     ${(values.aim_pp || 0).toFixed(2)}pp`;
    const tapPP = `\u001b[1;30mWeighted Tap:\u001b[0m     ${(values.tap_pp || 0).toFixed(2)}pp`;
    const accPP = `\u001b[1;30mWeighted Acc:\u001b[0m     ${(values.acc_pp || 0).toFixed(2)}pp`;
    const readPP = `\u001b[1;30mWeighted Reading:\u001b[0m ${(values.reading_pp || 0).toFixed(2)}pp`;
    const statsBlock = `\`\`\`ansi\n${aimPP}\n${tapPP}\n${accPP}\n${readPP}\n\`\`\``;

    const isNoChoke = !!score.noChoke;
    const chokeSuffix = isNoChoke ? " (No Choke)" : "";
    const authorName = t(locale, 'rework.top_single_author', { index, username: osuUser.username, chokeSuffix });

    const footerText = isNoChoke
        ? `Sengo • PP Rework Top Play #${index} de ${total_plays} (No Choke)`
        : `Sengo • PP Rework Top Play #${index} de ${total_plays}`;

    const descSuffix = isNoChoke ? " (No Choke)" : "";

    const embed = new EmbedBuilder()
        .setAuthor({
            name: authorName,
            url: user_url,
            iconURL: avatar_url
        })
        .setTitle(mapName)
        .setURL(mapUrl)
        .setColor(embedColor)
        .setDescription(`
**• ${t(locale, 'rework.calc_mods')}:** \`${modsStr || 'None'}\`
**• ${t(locale, 'rework.calc_diff')}:** \`${srDisplay}\`
**• ${t(locale, 'rework.calc_rework')}:** \`${rework.name}\` (\`${rework.code}\` / ID: ${rework.id})${descSuffix}

**${t(locale, 'rework.user_comp_header')}:**
▸ **${t(locale, 'rework.user_comp_live')}:** \`${livePP.toFixed(2)} pp\`
▸ **${t(locale, 'rework.user_comp_rework')}:** \`${localPP.toFixed(2)} pp\`
▸ **${t(locale, 'rework.user_comp_change')}:** \`${diffString}\`
▸ **${t(locale, 'rework.top_single_precision')}:** \`${score.accuracy ? score.accuracy.toFixed(2) : '0.00'}%\`
▸ **${t(locale, 'rework.top_single_rank')}:** \`#${oldRank}\` ➔ \`#${newRank}\`

**${t(locale, 'rework.user_breakdown_weighted')}**
${statsBlock}
        `)
        .setFooter({
            text: footerText,
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp();

    return embed;
}

async function doOsuReworkPlayEmbed(message, beatmap, parsedPlay, reworkPP, reworkStars, rework, locale = 'es') {
    const embedColor = getEmbedColor(message);
    const mapName = `${beatmap.beatmapset.artist} - ${beatmap.beatmapset.title} [${beatmap.version}]`;
    const mapUrl = `https://osu.ppy.sh/b/${beatmap.id}`;
    const beatmapCover = beatmap.beatmapset.covers["cover@2x"];

    let modsDisplay = `<:CL:${emoji_mods["CL"]}>`;
    if (parsedPlay.mods && parsedPlay.mods.length > 0) {
        modsDisplay = parsedPlay.mods.map(mod => {
            const modUpper = String(mod || '').trim().toUpperCase();
            return emoji_mods[modUpper] ? `<:${modUpper}:${emoji_mods[modUpper]}>` : `\`${modUpper}\``;
        }).join(" ");
    }

    const diff = reworkPP - parsedPlay.livePP;
    const diffSign = diff >= 0 ? "+" : "";
    const emoji = diff >= 0 ? "🟢" : "🔴";
    const diffString = `${emoji} ${diffSign}${diff.toFixed(2)}pp`;

    // Calcular/mostrar estrellas si están disponibles
    const liveSR = parsedPlay.liveModStars || beatmap.difficulty_rating || 0;
    const reworkSR = reworkStars || liveSR;
    const srDiff = reworkSR - liveSR;
    const srDiffSign = srDiff >= 0 ? "+" : "";
    const srDisplay = `${liveSR.toFixed(2)}★ -> ${reworkSR.toFixed(2)}★ (${srDiffSign}${srDiff.toFixed(2)})`;

    let hitsText = "";
    if (parsedPlay.hits && parsedPlay.hits.length > 0) {
        hitsText = ` [${parsedPlay.hits.join("/")}]`;
    }

    let failedNote = '';
    if (parsedPlay.isFailed) {
        const ratioPercent = parsedPlay.reworkRatio ? ((parsedPlay.reworkRatio - 1) * 100) : 0;
        const ratioSign = ratioPercent >= 0 ? '+' : '';
        const ratioStr = `${ratioSign}${ratioPercent.toFixed(1)}%`;
        failedNote = `\n\n${t(locale, 'rework.failed_play_note', { ratio: ratioStr })}`;
    }

    const isLazerCustomPlay = hasLazerCustomMods(parsedPlay.mods);
    let lazerWarning = '';
    if (isLazerCustomPlay) {
        lazerWarning = `\n\n${t(locale, 'rework.lazer_custom_mods_warning')}`;
    }

    const embed = new EmbedBuilder()
        .setAuthor({
            name: t(locale, 'rework.play_author', { username: parsedPlay.username }),
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd"
        })
        .setTitle(mapName)
        .setURL(mapUrl)
        .setImage(beatmapCover)
        .setColor(embedColor)
        .setDescription(`
**• ${t(locale, 'rework.calc_mods')}:** ${modsDisplay}
**• ${t(locale, 'rework.calc_diff')}:** \`${srDisplay}\`
**• ${t(locale, 'rework.calc_rework')}:** \`${rework.name}\` (\`${rework.code}\` / ID: ${rework.id})

**${t(locale, 'rework.user_comp_header') || 'Comparación de PP'}:**
▸ **${t(locale, 'rework.user_comp_live') || 'PP en Live'}:** \`${parsedPlay.livePP.toFixed(2)} pp\`
▸ **${t(locale, 'rework.user_comp_rework') || 'PP en Rework'}:** \`${reworkPP.toFixed(2)} pp\`
▸ **${t(locale, 'rework.user_comp_change') || 'Cambio'}:** \`${diffString}\`
▸ **${t(locale, 'rework.top_single_precision') || 'Precisión'}:** \`${parsedPlay.accuracy.toFixed(2)}%\`${hitsText}
▸ **Combo:** \`x${parsedPlay.combo || '?'}/${parsedPlay.maxCombo || beatmap.max_combo || '?'}\`${failedNote}${lazerWarning}
        `)
        .setFooter({
            text: isLazerCustomPlay
                ? `Sengo • PP Rework Play Comparison • ⚠️ ${t(locale, 'rework.lazer_custom_mods_footer_tag')}`
                : `Sengo • PP Rework Play Comparison`,
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd",
        })
        .setTimestamp();

    return embed;
}

/**
 * Renderiza la vista paginada de insignias (badges) de un usuario.
 */
function doOsuUserBadgesEmbed(message, osu_userdata, page = 1, locale = 'es') {
    const badges = osu_userdata.badges || [];
    const totalBadges = badges.length;
    const itemsPerPage = 5;
    const totalPages = Math.max(1, Math.ceil(totalBadges / itemsPerPage));
    const currentPage = Math.min(Math.max(1, page), totalPages);

    const startIndex = (currentPage - 1) * itemsPerPage;
    const endIndex = Math.min(startIndex + itemsPerPage, totalBadges);
    const chunk = badges.slice(startIndex, endIndex);

    const roleColor = message.member?.roles?.highest?.color || '#ffffff';
    const embedColor = roleColor !== 0 && roleColor !== undefined ? roleColor : '#ffffff';

    let desc = "";
    chunk.forEach((b, idx) => {
        const globalIdx = startIndex + idx + 1;
        const dateStr = b.awarded_at ? `<t:${Math.floor(new Date(b.awarded_at).getTime() / 1000)}:d>` : '';
        const titlePart = b.url ? `[**${b.description}**](${b.url})` : `**${b.description}**`;
        desc += `\`#${globalIdx}\` 🎖️ ${dateStr ? dateStr + ' — ' : ''}${titlePart}\n\n`;
    });

    const embed = new EmbedBuilder()
        .setAuthor({
            name: t(locale, 'profile.badges_embed_title', { username: osu_userdata.username, count: totalBadges }) || `Insignias de ${osu_userdata.username} (${totalBadges})`,
            url: getUserUrl(osu_userdata),
            iconURL: osu_userdata.avatar_url
        })
        .setDescription(desc || t(locale, 'profile.no_badges'))
        .setColor(embedColor)
        .setThumbnail(chunk[0]?.['image@2x_url'] || chunk[0]?.image_url || osu_userdata.avatar_url)
        .setFooter({
            text: t(locale, 'profile.badges_footer', { page: currentPage, maxPages: totalPages, total: totalBadges }) || `Página ${currentPage} de ${totalPages} • Total: ${totalBadges}`,
            iconURL: "https://jeiden.s-ul.eu/3ssHl9Gd"
        })
        .setTimestamp();

    const row = new ActionRowBuilder();
    if (totalPages > 1) {
        row.addComponents(
            new ButtonBuilder().setCustomId('badges_first').setLabel('<<').setStyle(ButtonStyle.Secondary).setDisabled(currentPage <= 1),
            new ButtonBuilder().setCustomId('badges_prev').setLabel('<').setStyle(ButtonStyle.Secondary).setDisabled(currentPage <= 1),
            new ButtonBuilder().setCustomId('badges_next').setLabel('>').setStyle(ButtonStyle.Secondary).setDisabled(currentPage >= totalPages),
            new ButtonBuilder().setCustomId('badges_last').setLabel('>>').setStyle(ButtonStyle.Secondary).setDisabled(currentPage >= totalPages)
        );
    }
    row.addComponents(
        new ButtonBuilder().setCustomId('badges_back').setLabel(t(locale, 'profile.badges_back')).setEmoji('⬅️').setStyle(ButtonStyle.Primary)
    );

    return {
        embeds: [embed],
        components: [row]
    };
}

module.exports = {
    doOsuEmbed,
    doOsuListEmbed,
    doOsuTopSingleEmbed,
    doOsuTopListEmbed,
    doOsuTopProgressEmbed,
    doOsuCompareSingleEmbed,
    doOsuCompareListEmbed,
    getOsuCompareContent,
    doOsuSubirEmbed,
    doOsuMapEmbed,
    doOsuMapSkillsEmbed,
    buildMapButtonsRows,
    doOsuStrainEmbed,
    doOsuMapsetEmbed,
    doOsuSnipesEmbed,
    doOsuSnipesProgressEmbed,
    doOsuSnipesNemesisEmbed,
    doOsuProfileEmbed,
    doOsuUserBadgesEmbed,
    doOsuReworkMapEmbed,
    doOsuReworkUserEmbed,
    doOsuReworkListEmbed,
    doOsuReworkTopEmbed,
    doOsuReworkTopSingleEmbed,
    doOsuReworkPlayEmbed
};

