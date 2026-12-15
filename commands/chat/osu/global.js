const OsuUserModel = require("../../../models/OsuUserModel.js");
const { doOsuGlobalRankingEmbed, doOsuGlobalPlaysListEmbed } = require("../../../views/osuRankingViews.js");
const { buildPaginationRow } = require("../../../views/osuViewHelpers.js");
const { argsParserNoCommand } = require("../../utils/argsParser.js");
const { t } = require("../../../utils/i18n.js");

const GAMEMODE_NAMES = {
    osu: 'osu!standard',
    taiko: 'osu!taiko',
    fruits: 'osu!catch',
    mania: 'osu!mania'
};

const OSU_SERVER_TOKENS = new Set([
    'bancho', 'gatari', 'mameosu', 'mamesosu', 'mosu', 'droid', 'osudroid', 'odroid'
]);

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
    return true;
}

/**
 * Normaliza los mods de una jugada (lazer array de objetos o strings) a siglas en mayúsculas.
 */
function extractModAcronyms(mods) {
    if (!Array.isArray(mods)) return [];
    return mods
        .map(m => (typeof m === 'string' ? m : (m && m.acronym ? m.acronym : '')).toUpperCase())
        .filter(m => m && m !== 'CL');
}

function parseModFilterPairs(str) {
    const clean = (str || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!clean || clean === 'NM' || clean === 'NOMOD') return [];
    const out = [];
    for (let i = 0; i < clean.length; i += 2) {
        out.push(clean.slice(i, i + 2));
    }
    return out;
}

/**
 * Detecta si se pidió el ranking del servidor de Discord (-server / -servidor / -srv sin nombre de servidor osu! detrás).
 */
function detectDiscordServerFlag(args) {
    if (!Array.isArray(args)) return false;
    for (let i = 0; i < args.length; i++) {
        if (typeof args[i] !== 'string') continue;
        const low = args[i].toLowerCase().trim();
        if (low === '-servidor' || low === '--servidor') return true;
        if (low === '-server' || low === '--server' || low === '-srv' || low === '--srv') {
            const next = typeof args[i + 1] === 'string' ? args[i + 1].toLowerCase().replace(/^--?/, '').trim() : '';
            if (!next || !OSU_SERVER_TOKENS.has(next)) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Detecta variante de osu!mania (-4k / -7k).
 */
function detectManiaVariant(args) {
    if (!Array.isArray(args)) return null;
    for (const a of args) {
        if (typeof a !== 'string') continue;
        const clean = a.toLowerCase().replace(/^--?/, '').trim();
        if (clean === '4k') return '4k';
        if (clean === '7k') return '7k';
    }
    return null;
}

/**
 * Calcula las estrellas reales con mods usando sengo-pp para el bloque visible de jugadas.
 */
async function computeListStars(chunk) {
    const { getBeatmap, getBeatmap_osu, calculatePP } = require("../../utils/osu.js");
    const starsMap = {};
    await Promise.all(chunk.map(async (score) => {
        const key = score.id || score.beatmap?.id;
        try {
            const beatmap = await getBeatmap(score.beatmap.id);
            const map = await getBeatmap_osu(score.beatmapset.id, score.beatmap.id, beatmap);
            const maxAttrs = calculatePP(score, map, "maximo_pp");
            const stars = maxAttrs.stars || (maxAttrs.difficulty ? maxAttrs.difficulty.stars : score.beatmap.difficulty_rating);
            map.free();
            starsMap[key] = stars;
        } catch {
            starsMap[key] = score.beatmap?.difficulty_rating || 0;
        }
    }));
    return starsMap;
}

/**
 * Maneja la vista de mejores jugadas globales (-plays -> osu.ppy.sh/rankings/top-plays/{mode}).
 * Soporta filtros (-m, -mx, -pais, -?, -g, -sr, -r, -acc, -c, -rev), vista individual (-i <n>) y SR real con sengo-pp.
 */
async function handleGlobalTopPlays(messages, parsed_args, targetGamemode, gamemodeName, embedPage) {
    const { message, res } = messages;
    const locale = message.locale || 'es';
    const pageSize = 5;

    // Resolver filtro de país opcional (-pais XX)
    let countryFilter = null;
    if (parsed_args.country) {
        if (parsed_args.country === 'SELF') {
            try {
                const userToken = await OsuUserModel.getOAuthTokenRecord(message.author.id);
                if (userToken?.country_code) countryFilter = userToken.country_code.toUpperCase();
            } catch {}
        } else {
            countryFilter = parsed_args.country.toUpperCase();
        }
    }

    const hasFilters = Boolean(
        countryFilter ||
        parsed_args.modFilter != null ||
        parsed_args.modContainFilter != null ||
        parsed_args.searchFilter ||
        parsed_args.ppThreshold != null ||
        (parsed_args.srFilters && parsed_args.srFilters.length > 0) ||
        parsed_args.recentSort ||
        parsed_args.accSort ||
        parsed_args.comboSort ||
        parsed_args.reverseSort
    );

    // Si hay filtros activos o vista individual -i, cargamos el pool en memoria (top 500 cacheado si hay filtros, o la página correspondiente si solo es -i)
    let filteredScores = null;
    let total = 0;

    try {
        if (hasFilters) {
            const allScores = await OsuUserModel.fetchGlobalTopPlaysBulk(targetGamemode, 5);
            let list = allScores;

            if (countryFilter) {
                list = list.filter(s => (s.user?.country_code || '').toUpperCase() === countryFilter);
            }

            if (parsed_args.modFilter != null) {
                const reqMods = parseModFilterPairs(parsed_args.modFilter).sort();
                list = list.filter(s => {
                    const sMods = extractModAcronyms(s.mods).sort();
                    return sMods.length === reqMods.length && sMods.every((m, idx) => m === reqMods[idx]);
                });
            }

            if (parsed_args.modContainFilter != null) {
                const reqMods = parseModFilterPairs(parsed_args.modContainFilter);
                list = list.filter(s => {
                    const sMods = extractModAcronyms(s.mods);
                    if (reqMods.length === 0) return sMods.length === 0;
                    return reqMods.every(rm => sMods.includes(rm));
                });
            }

            if (parsed_args.searchFilter) {
                const q = parsed_args.searchFilter.toLowerCase();
                list = list.filter(s => {
                    const hay = `${s.beatmapset?.title || ''} ${s.beatmapset?.artist || ''} ${s.beatmap?.version || ''} ${s.user?.username || ''}`.toLowerCase();
                    return hay.includes(q);
                });
            }

            if (parsed_args.ppThreshold != null) {
                list = list.filter(s => Number(s.pp || 0) >= parsed_args.ppThreshold);
            }

            if (parsed_args.srFilters && parsed_args.srFilters.length > 0) {
                // ponytail: filtramos sobre difficulty_rating (SR base) para evitar descargar 500 .osu; las 5 visibles muestran SR real con sengo-pp.
                list = list.filter(s => {
                    const sr = Number(s.beatmap?.difficulty_rating || 0);
                    return parsed_args.srFilters.every(cond => matchStarCondition(sr, cond));
                });
            }

            if (parsed_args.recentSort) {
                list = [...list].sort((a, b) => new Date(b.ended_at || 0) - new Date(a.ended_at || 0));
            } else if (parsed_args.accSort) {
                list = [...list].sort((a, b) => (b.accuracy || 0) - (a.accuracy || 0));
            } else if (parsed_args.comboSort) {
                list = [...list].sort((a, b) => (b.max_combo || 0) - (a.max_combo || 0));
            }

            if (parsed_args.reverseSort) {
                list = [...list].reverse();
            }

            filteredScores = list;
            total = list.length;
        } else if (parsed_args.explicitIndex) {
            const targetIdx = Math.max(1, parsed_args.index || 1);
            const webPageStart = Math.floor((targetIdx - 1) / 100) * 100;
            const pageRes = await OsuUserModel.fetchGlobalTopPlaysPage(targetGamemode, webPageStart, 100);
            filteredScores = pageRes.chunk || [];
            total = filteredScores.length;
            // Ajustar índice relativo a la página web cargada
            parsed_args._singleOffset = webPageStart;
        }
    } catch (err) {
        console.error("Error al obtener top plays globales:", err);
        return t(locale, 'global.err_plays_api');
    }

    // --- MODO SINGLE PLAY (-i <n>) ---
    if (parsed_args.explicitIndex) {
        if (!filteredScores || filteredScores.length === 0) {
            return hasFilters ? t(locale, 'global.no_plays_filtered') : t(locale, 'global.no_plays');
        }

        const singleOffset = parsed_args._singleOffset || 0;
        let index = Math.max(1, (parsed_args.index || 1) - singleOffset);
        if (index > filteredScores.length) index = filteredScores.length;

        const { doOsuTopSingleEmbed } = require("../../../views/osuEmbeds.js");
        const { buildTopSingleButtonsRow } = require("../../../views/osuViewHelpers.js");
        const linkedUser = await OsuUserModel.getLinkedUser(res?.User, message.author.id);
        let currentScoreMode = (linkedUser && linkedUser.preferred_score_mode) ? linkedUser.preferred_score_mode : 'classic';

        const processScore = async (scoreIndex) => {
            const score = filteredScores[scoreIndex - 1];
            const stats = score.statistics || {};
            const great = stats.great !== undefined ? stats.great : (stats.count_300 || 0);
            const ok = stats.ok !== undefined ? stats.ok : (stats.count_100 || 0);
            const meh = stats.meh !== undefined ? stats.meh : (stats.count_50 || 0);
            const miss = stats.miss !== undefined ? stats.miss : (stats.count_miss || 0);
            const total_hits = great + ok + meh + miss;

            const { getBeatmap, getBeatmap_osu, calculatePP, calculateIfFcPP } = require("../../utils/osu.js");
            const beatmap = await getBeatmap(score.beatmap.id);
            const map = await getBeatmap_osu(score.beatmapset.id, score.beatmap.id, beatmap);
            const maxAttrs = calculatePP(score, map, "maximo_pp");

            const user_pp = score.pp ? score.pp : calculatePP(score, map, null, maxAttrs).pp;
            const beatmap_max_combo = beatmap.max_combo || (maxAttrs && maxAttrs.difficulty ? maxAttrs.difficulty.maxCombo : 0);

            let pp_fc = null;
            const isFC = score.perfect || (score.accuracy === 1) || (miss === 0 && score.max_combo !== null && score.max_combo >= beatmap_max_combo - 2);
            if (!isFC) {
                try {
                    pp_fc = calculateIfFcPP(score, map, maxAttrs);
                } catch {}
            }

            const pre_calculated = {
                map,
                map_completion: score.passed ? 1.0 : (map.nObjects > 0 ? total_hits / map.nObjects : 0),
                maxAttrs,
                pp: user_pp,
                beatmap_max_combo,
                pp_fc
            };

            const displayRank = score.originalRank || (singleOffset + scoreIndex);
            const embed = await doOsuTopSingleEmbed(message, score, pre_calculated, displayRank, total, parsed_args, null, locale, currentScoreMode);
            map.free();
            return embed;
        };

        const initialEmbed = await processScore(index);
        const getSingleButtonsRow = (curr, max, scoreObj, renderDisabled = false) =>
            buildTopSingleButtonsRow(curr, max, scoreObj, renderDisabled, currentScoreMode);

        const sent_message = await message.channel.send({
            content: t(locale, 'top.showing_score_index', { index: singleOffset + index, total: singleOffset + filteredScores.length }),
            embeds: [initialEmbed],
            components: getSingleButtonsRow(index, filteredScores.length, filteredScores[index - 1])
        });

        if (!sent_message || typeof sent_message.createMessageComponentCollector !== 'function') {
            return sent_message;
        }

        const collector = sent_message.createMessageComponentCollector({
            filter: btnInt => btnInt.user.id === message.author.id,
            idle: 30000
        });

        collector.on('collect', async i => {
            try {
                if (i.customId === 'top_render') {
                    const currentScore = filteredScores[index - 1];
                    try {
                        const updatedComponents = getSingleButtonsRow(index, filteredScores.length, currentScore, true);
                        if (typeof i.update === 'function') await i.update({ components: updatedComponents });
                        else await i.deferUpdate();
                    } catch {
                        try { await i.deferUpdate(); } catch {}
                    }
                    const infoMsg = await i.channel.send(`📥 **[o!rdr]** Preparando renderizado para la jugada de **${currentScore.user?.username || 'Usuario'}**...`);
                    try {
                        const replayBuffer = await OsuUserModel.downloadReplay(currentScore.id, targetGamemode);
                        const renderCmd = require("./render.js");
                        const mockMessages = {
                            message: { ...message, channel: i.channel, author: i.user },
                            res,
                            reply: { reply: async (opts) => await i.channel.send(opts) }
                        };
                        await renderCmd.startRenderFlow(
                            mockMessages,
                            replayBuffer,
                            `global_${currentScore.id}.osr`,
                            { skin: 'default', resolution: '1280x720', skinSpecified: false },
                            locale
                        );
                    } catch {
                        await infoMsg.edit(`❌ **Error:** ${t(locale, 'render.err_fetch_replay')}`);
                    }
                    return;
                }

                await i.deferUpdate();
                if (i.customId.startsWith('top_toggle_score_')) {
                    currentScoreMode = currentScoreMode === 'classic' ? 'lazer' : 'classic';
                    await OsuUserModel.setPreferredScoreMode(message.author.id, currentScoreMode);
                } else if (i.customId === 'top_first') {
                    index = 1;
                } else if (i.customId === 'top_prev') {
                    index = Math.max(1, index - 1);
                } else if (i.customId === 'top_next') {
                    index = Math.min(filteredScores.length, index + 1);
                } else if (i.customId === 'top_last') {
                    index = filteredScores.length;
                }

                const embed = await processScore(index);
                await i.editReply({
                    content: t(locale, 'top.showing_score_index', { index: singleOffset + index, total: singleOffset + filteredScores.length }),
                    embeds: [embed],
                    components: getSingleButtonsRow(index, filteredScores.length, filteredScores[index - 1])
                });
            } catch (btnErr) {
                console.error("Error en botón de single play de global -plays:", btnErr);
            }
        });

        collector.on('end', async () => {
            try {
                await sent_message.edit({ components: getSingleButtonsRow(index, filteredScores.length, filteredScores[index - 1], true) });
            } catch {}
        });

        return sent_message;
    }

    // --- MODO LISTA (5 jugadas por página) ---
    let startIndex = Math.max(0, (embedPage - 1) * pageSize);

    const getChunk = async (idx) => {
        if (hasFilters) {
            return {
                chunk: filteredScores.slice(idx, idx + pageSize),
                total: filteredScores.length
            };
        }
        return await OsuUserModel.fetchGlobalTopPlaysPage(targetGamemode, idx, pageSize);
    };

    let initial;
    try {
        initial = await getChunk(startIndex);
    } catch (err) {
        console.error("Error al obtener top plays globales:", err);
        return t(locale, 'global.err_plays_api');
    }

    if (!initial.chunk || initial.chunk.length === 0) {
        return hasFilters ? t(locale, 'global.no_plays_filtered') : t(locale, 'global.no_plays');
    }

    total = initial.total;
    const maxStart = Math.max(0, Math.floor((total - 1) / pageSize) * pageSize);
    if (startIndex > maxStart) startIndex = maxStart;

    const initialStars = await computeListStars(initial.chunk);
    const embed = doOsuGlobalPlaysListEmbed({
        chunk: initial.chunk,
        startIndex,
        total,
        gamemodeName,
        targetGamemode,
        starsMap: initialStars,
        parsed_args,
        countryFilter,
        message
    });

    const hasButtons = total > pageSize;
    const components = hasButtons
        ? [buildPaginationRow({ prefix: 'global_plays', current: startIndex, total, pageSize })]
        : [];

    const sent_message = await message.channel.send({ embeds: [embed], components });
    if (!hasButtons || !sent_message || typeof sent_message.createMessageComponentCollector !== 'function') {
        return sent_message;
    }

    const collector = sent_message.createMessageComponentCollector({
        filter: i => i.user.id === message.author.id,
        idle: 60000
    });

    collector.on('collect', async i => {
        try {
            await i.deferUpdate();

            if (i.customId === 'global_plays_first') {
                startIndex = 0;
            } else if (i.customId === 'global_plays_prev') {
                startIndex = Math.max(0, startIndex - pageSize);
            } else if (i.customId === 'global_plays_next') {
                startIndex = Math.min(maxStart, startIndex + pageSize);
            } else if (i.customId === 'global_plays_last') {
                startIndex = maxStart;
            }

            const nextData = await getChunk(startIndex);
            const nextStars = await computeListStars(nextData.chunk);
            const nextTotal = nextData.total || total;
            const nextEmbed = doOsuGlobalPlaysListEmbed({
                chunk: nextData.chunk,
                startIndex,
                total: nextTotal,
                gamemodeName,
                targetGamemode,
                starsMap: nextStars,
                parsed_args,
                countryFilter,
                message
            });

            await i.editReply({
                embeds: [nextEmbed],
                components: [buildPaginationRow({ prefix: 'global_plays', current: startIndex, total: nextTotal, pageSize })]
            });
        } catch (err) {
            console.error("Error en paginación de global -plays:", err);
        }
    });

    collector.on('end', async () => {
        try {
            await sent_message.edit({ components: [] });
        } catch {}
    });

    return sent_message;
}

/**
 * Maneja el ranking de miembros vinculados del servidor de Discord (.global -server).
 */
async function handleDiscordServerRanking(messages, { targetGamemode, gamemodeName, server, isScoreSort, embedPage }) {
    const { message, res } = messages;
    const locale = message.locale || 'es';

    if (!message.guild) {
        return t(locale, 'global.err_server_dm');
    }

    if (server !== 'bancho' && server !== 'droid') {
        return t(locale, 'global.err_server_unsupported');
    }

    if (isScoreSort && server === 'droid') {
        return t(locale, 'global.err_score_server_unsupported');
    }

    const linkedUsers = await OsuUserModel.getLinkedUsers({
        guildId: message.guild.id,
        guild: message.guild,
        bypass: false
    });

    if (!linkedUsers || linkedUsers.length === 0) {
        return t(locale, 'global.err_server_no_linked');
    }

    const rankingType = isScoreSort ? 'score' : 'performance';
    let allPlayers;
    try {
        allPlayers = await OsuUserModel.fetchDiscordServerRanking({
            linkedUsers,
            gamemode: targetGamemode,
            server,
            rankingType,
            guildKey: message.guild.id
        });
    } catch (err) {
        console.error("Error al obtener ranking de servidor Discord:", err);
        return t(locale, 'global.err_api');
    }

    if (!allPlayers || allPlayers.length === 0) {
        return t(locale, 'global.no_players');
    }

    let highlightUserId = null;
    try {
        const selfLinked = await OsuUserModel.getLinkedUser(res?.User, message.author.id);
        if (selfLinked) {
            highlightUserId = server === 'droid' ? selfLinked.droid_uid : selfLinked.osu_id;
        }
    } catch {}

    const pageSize = 10;
    const total = allPlayers.length;
    const maxStart = Math.max(0, Math.floor((total - 1) / pageSize) * pageSize);
    let startIndex = Math.min(maxStart, Math.max(0, (embedPage - 1) * pageSize));

    const buildEmbed = (idx) => doOsuGlobalRankingEmbed({
        chunk: allPlayers.slice(idx, idx + pageSize),
        total,
        startIndex: idx,
        gamemodeName,
        targetGamemode,
        server,
        isScoreSort,
        isDiscordServer: true,
        guildName: message.guild.name,
        highlightUserId,
        message
    });

    const hasButtons = total > pageSize;
    const components = hasButtons
        ? [buildPaginationRow({ prefix: 'global_srv', current: startIndex, total, pageSize })]
        : [];

    const sent_message = await message.channel.send({
        embeds: [buildEmbed(startIndex)],
        components
    });

    if (!hasButtons || !sent_message || typeof sent_message.createMessageComponentCollector !== 'function') {
        return sent_message;
    }

    const collector = sent_message.createMessageComponentCollector({
        filter: i => i.user.id === message.author.id,
        idle: 60000
    });

    collector.on('collect', async i => {
        try {
            await i.deferUpdate();
            if (i.customId === 'global_srv_first') startIndex = 0;
            else if (i.customId === 'global_srv_prev') startIndex = Math.max(0, startIndex - pageSize);
            else if (i.customId === 'global_srv_next') startIndex = Math.min(maxStart, startIndex + pageSize);
            else if (i.customId === 'global_srv_last') startIndex = maxStart;

            await i.editReply({
                embeds: [buildEmbed(startIndex)],
                components: [buildPaginationRow({ prefix: 'global_srv', current: startIndex, total, pageSize })]
            });
        } catch (err) {
            console.error("Error en paginación de global -server:", err);
        }
    });

    collector.on('end', async () => {
        try {
            await sent_message.edit({ components: [] });
        } catch {}
    });

    return sent_message;
}

async function run(messages, args) {
    const { message } = messages;
    const locale = message.locale || 'es';

    const parsed_args = argsParserNoCommand(args);
    const server = parsed_args.server || 'bancho';
    const isTopPlays = Array.isArray(args) && args.some(
        a => typeof a === 'string' && (a.toLowerCase() === '-plays' || a.toLowerCase() === '--plays')
    );
    const isScoreSort = Boolean(parsed_args.scoreSort);
    const variant = detectManiaVariant(args);
    const isDiscordServer = detectDiscordServerFlag(args);

    // Determinar modo de juego
    let targetGamemode = parsed_args.gamemode;
    if (variant) {
        targetGamemode = 'mania';
    }
    if (!targetGamemode) {
        try {
            const user_found = await OsuUserModel.getLinkedUser(messages.res?.User, message.author.id);
            if (user_found && user_found.main_gamemode) {
                targetGamemode = user_found.main_gamemode === 'std' ? 'osu' : user_found.main_gamemode;
            }
        } catch (err) {
            console.error("Error al resolver modo por defecto en global:", err);
        }
    }
    if (!targetGamemode || !GAMEMODE_NAMES[targetGamemode]) {
        targetGamemode = 'osu';
    }
    if (server === 'droid') {
        targetGamemode = 'osu';
    }

    const baseModeName = server === 'droid' ? 'osu!droid' : GAMEMODE_NAMES[targetGamemode];
    const gamemodeName = (variant && targetGamemode === 'mania' && server === 'bancho')
        ? `${baseModeName} ${variant.toUpperCase()}`
        : baseModeName;
    const embedPage = Math.max(1, parsed_args.page || 1);

    // 1. Modo top-plays globales (-plays)
    if (isTopPlays) {
        if (server !== 'bancho') {
            return t(locale, 'global.err_plays_server_unsupported');
        }
        return await handleGlobalTopPlays(messages, parsed_args, targetGamemode, baseModeName, embedPage);
    }

    // 2. Modo ranking del servidor de Discord (-server)
    if (isDiscordServer) {
        return await handleDiscordServerRanking(messages, {
            targetGamemode,
            gamemodeName: baseModeName,
            server,
            isScoreSort,
            embedPage
        });
    }

    // Validaciones de flags exclusivos de ciertos servidores
    if (isScoreSort && server !== 'bancho' && server !== 'mameosu') {
        return t(locale, 'global.err_score_server_unsupported');
    }
    if (variant && server !== 'bancho') {
        return t(locale, 'global.err_variant_server_unsupported');
    }

    // 3. Modo ranking global de amigos (-friends / -amigos)
    let friendsToken = null;
    let friendsOwnerKey = null;
    let friendsUsername = null;
    let highlightUserId = null;
    let referenceUserPP = null;

    if (parsed_args.friendsFilter) {
        if (server !== 'bancho') {
            return t(locale, 'global.err_friends_server_unsupported');
        }

        const searchFilter = parsed_args.friendsFilter === 'SELF' ? message.author.id : parsed_args.friendsFilter;
        const userToken = await OsuUserModel.getOAuthTokenRecordByUsernameOrId(searchFilter);
        if (!userToken || !userToken.access_token) {
            const filterName = parsed_args.friendsFilter === 'SELF' ? message.author.username : parsed_args.friendsFilter;
            return t(locale, 'global.err_friends_not_linked', { filter: filterName });
        }

        friendsToken = userToken.access_token;
        friendsOwnerKey = String(userToken.osu_id || userToken.discord_id || userToken.username);
        friendsUsername = userToken.username || message.author.username;
        highlightUserId = userToken.osu_id || null;
    }

    const rankingType = isScoreSort ? 'score' : 'performance';
    const pageSize = 10;
    let startIndex = (embedPage - 1) * pageSize;

    let initial;
    try {
        initial = await OsuUserModel.fetchGlobalRankingPage({
            gamemode: targetGamemode,
            startIndex,
            server,
            friendsToken,
            friendsOwnerKey,
            rankingType,
            variant
        });
    } catch (err) {
        console.error(`Error al obtener ranking global (${server}):`, err);
        const status = err?.response?.status;
        if (friendsUsername && (status === 401 || status === 403)) {
            return t(locale, 'global.err_friends_auth', { username: friendsUsername });
        }
        return t(locale, 'global.err_api');
    }

    if (!initial.chunk || initial.chunk.length === 0) {
        return friendsUsername
            ? t(locale, 'global.no_friends_players', { username: friendsUsername })
            : t(locale, 'global.no_players');
    }

    // Resolver PP de referencia del usuario para mostrar delta en -friends
    if (friendsUsername && highlightUserId && !isScoreSort) {
        const selfInChunk = initial.chunk.find(item => String(item.user_id || item.user?.id) === String(highlightUserId));
        if (selfInChunk && selfInChunk.pp != null) {
            referenceUserPP = Number(selfInChunk.pp);
        } else {
            try {
                const selfProfile = await OsuUserModel.getOsuUser({
                    username: [String(highlightUserId)],
                    gamemode: targetGamemode,
                    server: 'bancho'
                });
                if (selfProfile?.statistics?.pp != null) {
                    referenceUserPP = Number(selfProfile.statistics.pp);
                }
            } catch {}
        }
    }

    let total = initial.total;
    const getMaxStart = (tot) => Math.max(0, Math.floor((Math.max(1, tot) - 1) / pageSize) * pageSize);

    const buildEmbed = (chunk, idx, tot) => doOsuGlobalRankingEmbed({
        chunk,
        total: tot,
        startIndex: idx,
        gamemodeName,
        targetGamemode,
        server,
        friendsUsername,
        isScoreSort,
        variant,
        highlightUserId,
        referenceUserPP,
        message
    });

    const hasButtons = total > pageSize;
    const components = hasButtons
        ? [buildPaginationRow({ prefix: 'global_rank', current: startIndex, total, pageSize })]
        : [];

    const sent_message = await message.channel.send({
        embeds: [buildEmbed(initial.chunk, startIndex, total)],
        components
    });

    if (!hasButtons || !sent_message || typeof sent_message.createMessageComponentCollector !== 'function') {
        return sent_message;
    }

    const collector = sent_message.createMessageComponentCollector({
        filter: i => i.user.id === message.author.id,
        idle: 60000
    });

    collector.on('collect', async i => {
        try {
            await i.deferUpdate();

            const maxStart = getMaxStart(total);
            if (i.customId === 'global_rank_first') {
                startIndex = 0;
            } else if (i.customId === 'global_rank_prev') {
                startIndex = Math.max(0, startIndex - pageSize);
            } else if (i.customId === 'global_rank_next') {
                startIndex = Math.min(maxStart, startIndex + pageSize);
            } else if (i.customId === 'global_rank_last') {
                startIndex = maxStart;
            }

            const nextData = await OsuUserModel.fetchGlobalRankingPage({
                gamemode: targetGamemode,
                startIndex,
                server,
                friendsToken,
                friendsOwnerKey,
                rankingType,
                variant
            });

            if (nextData.total > 0) total = nextData.total;

            await i.editReply({
                embeds: [buildEmbed(nextData.chunk, startIndex, total)],
                components: [buildPaginationRow({ prefix: 'global_rank', current: startIndex, total, pageSize })]
            });
        } catch (err) {
            console.error("Error en paginación de global:", err);
        }
    });

    collector.on('end', async () => {
        try {
            await sent_message.edit({ components: [] });
        } catch {}
    });

    return sent_message;
}

run.description = {
    'header': t('es', 'commands.global.header'),
    'body': t('es', 'commands.global.body'),
    'usage': t('es', 'commands.global.usage')
};
run.flags = [
    '-plays', '-friends', '-amigos', '-score', '-server', '-4k', '-7k',
    '-osu', '-taiko', '-fruits', '-mania',
    '-bancho', '-gatari', '-mameosu', '-droid',
    '-pais', '-m', '-mx', '-?', '-g', '-sr', '-r', '-acc', '-c', '-rev', '-i', '-p'
];

module.exports = { run, description: run.description, flags: run.flags };
