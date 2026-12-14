const { findBeatmapInChannel, getBeatmap, getBeatmapModeAttributes, getNewBeatmapUserScores, getUnrankedUserScores, argsParserNoCommand } = require("../../utils/osu.js");
const OsuUserModel = require("../../../models/OsuUserModel.js");
const { doOsuGapEmbed, doOsuGapContent } = require("../../../views/osuLeaderboardViews.js");
const { buildPaginationRow } = require("../../../views/osuViewHelpers.js");
const { t } = require("../../../utils/i18n.js");

async function getLinkedMembers(message, res, beatmapMode = 'osu', bypass = false, targetGuildId = null, extraDiscordIds = [], extraOsuIds = []) {
    try {
        const guildId = targetGuildId || (!bypass && message.guild ? message.guild.id : null);
        
        let guild = null;
        if (targetGuildId) {
            guild = await message.client.guilds.fetch(targetGuildId).catch(() => null);
        } else if (!bypass) {
            guild = message.guild;
        }
        
        const effectiveBypass = targetGuildId ? false : bypass;
        const linkedUsers = await OsuUserModel.getLinkedUsers({ guildId, guild, bypass: effectiveBypass });

        if (!linkedUsers || linkedUsers.length === 0) {
            return [];
        }

        // Paso 2: Filtrar los usuarios que coincidan con el gamemode del mapa (estándar por defecto)
        const targetMode = beatmapMode || 'osu';
        const specialDiscordIds = new Set(extraDiscordIds);
        const specialOsuIds = new Set(extraOsuIds);

        const filteredUsers = linkedUsers.filter(user => {
            // Si es un modo alternativo (taiko, fruits, mania) y el servidor tiene pocos usuarios vinculados (<= 30),
            // consultamos a todos los vinculados para ver si tienen alguna play allí, dando soporte a multimodos.
            if (targetMode !== 'osu' && linkedUsers.length <= 30) {
                return true;
            }

            // Si es el autor del comando o del mensaje al que se responde (o el jugador del embed de reply),
            // lo incluimos siempre para garantizar que pueda ver su score sin importar su main_gamemode.
            if (specialDiscordIds.has(user.discord_id) || specialOsuIds.has(String(user.osu_id))) {
                return true;
            }

            const userMode = user.main_gamemode || 'osu';
            return userMode === targetMode;
        });

        // Crear un array para almacenar las IDs y osu_id correspondientes
        return filteredUsers.map(user => {
            return {
                id: user.discord_id,
                osu_id: user.osu_id,
                username: user.username,
                main_gamemode: user.main_gamemode
            };
        });
    } catch (error) {
        console.error('Error obteniendo usuarios linkeados:', error);
        return [];
    }
}

async function run(messages, args){
    const { message, res, reply, logger } = messages;
    const locale = message.locale || 'es';

    const parsed_args = argsParserNoCommand(args);
    let beatmap_url = parsed_args.beatmap_url;
    let bad_response = null;
    if (!beatmap_url) {
        const channelRes = reply ? await findBeatmapInChannel(reply, true, parsed_args.index) : await findBeatmapInChannel(message, false, parsed_args.index);
        beatmap_url = channelRes?.beatmap_url;
        bad_response = channelRes?.bad_response;
    }
    if (!beatmap_url) return bad_response;

    // Para revisar el modo de juego y estado del beatmap
    const beatmap_metadata = await getBeatmap(beatmap_url);

    // Flujo dedicado para osu!droid (-droid)
    if (parsed_args.server === 'droid') {
        const targetGuildId = parsed_args.targetGuildId;
        if (targetGuildId && message.author.id !== process.env.OWNER_ID) {
            return t(locale, 'gap.err_creator_only_server');
        }
        const hasBypassFlag = args && args.some(arg => typeof arg === 'string' && arg.toLowerCase().trim() === '-bypass');
        if (hasBypassFlag && message.author.id !== process.env.OWNER_ID) {
            return t(locale, 'gap.err_creator_only_bypass');
        }
        const isSengoGuild = message.guild && message.guild.id === process.env.SENGOBOT_GUILD_ID;
        const bypass = hasBypassFlag || isSengoGuild;
        if (!message.guild && !bypass && !targetGuildId) {
            return { content: t(locale, 'gap.err_server_only') };
        }

        const BeatmapModel = require("../../../models/BeatmapModel.js");
        const osuDroidModel = require("../../../models/osuDroidModel.js");
        const checksum = beatmap_metadata?.checksum || await BeatmapModel.ensureBeatmapChecksum(beatmap_metadata).catch(() => null);
        if (!checksum) {
            return '❌ No se pudo obtener el hash del beatmap.';
        }

        const effectiveGuildId = targetGuildId || (!bypass && message.guild ? message.guild.id : null);
        const uidSet = new Set();
        const linkedDroid = await osuDroidModel.getLinkedDroidUsers(effectiveGuildId);
        for (const u of linkedDroid) uidSet.add(String(u.droid_uid));

        if (!bypass && message.guild && !targetGuildId) {
            try {
                let membersCache = message.guild.members?.cache;
                if (typeof message.guild.members?.fetch === 'function') {
                    membersCache = await message.guild.members.fetch().catch(() => message.guild.members?.cache);
                }
                if (membersCache && membersCache.size > 0) {
                    const allDroid = await osuDroidModel.getLinkedDroidUsers(null);
                    for (const u of allDroid) {
                        if (membersCache.has(u.discord_id)) uidSet.add(String(u.droid_uid));
                    }
                }
            } catch {}
        }

        if (uidSet.size === 0) {
            return { content: '❌ No se encontraron usuarios con cuenta de `osu!droid` vinculada en este servidor.' };
        }

        const lbData = await osuDroidModel.fetchLeaderboardByHash(checksum, 1).catch(() => null);
        const top50ByUid = new Map();
        for (const p of (lbData?.Top50Plays || [])) {
            const match = typeof p.AvatarUrl === 'string' ? p.AvatarUrl.match(/\/userid\/(\d+)/i) : null;
            const uid = p.UserId || p.Uid || (match ? Number(match[1]) : null);
            if (!uid) continue;
            top50ByUid.set(String(uid), {
                id: p.ScoreId,
                total_score: p.MapTotalScore || 0,
                legacy_total_score: p.MapTotalScore || 0,
                accuracy: p.MapAccuracy || 0,
                max_combo: p.MapCombo || 0,
                rank: p.MapRank || 'A',
                passed: p.MapRank !== 'F',
                pp: p.MapPP || 0,
                mods: Array.isArray(p.Mods) ? p.Mods : [],
                droid_mods: p.Mods,
                statistics: { count_300: p.MapPerfect || 0, count_100: p.MapGood || 0, count_50: p.MapBad || 0, count_miss: p.MapMiss || 0 },
                ended_at: p.PlayedDate || new Date().toISOString(),
                user: { id: uid, username: p.Username, country_code: p.Region ? String(p.Region).toUpperCase() : '', server: 'droid' }
            });
        }

        const droidScores = [];
        const missingUids = [];
        for (const uid of uidSet) {
            if (top50ByUid.has(uid)) droidScores.push(top50ByUid.get(uid));
            else missingUids.push(uid);
        }

        // ponytail: tope de 12 consultas a /score-search para cuidar el rate limit de osu!droid (20 req/min)
        const queried = await Promise.all(missingUids.slice(0, 12).map(uid => osuDroidModel.searchScore(uid, checksum).catch(() => [])));
        for (const arr of queried) {
            if (!Array.isArray(arr) || arr.length === 0) continue;
            const best = arr.reduce((a, b) => ((b.pp || 0) > (a.pp || 0) ? b : a), arr[0]);
            droidScores.push({
                id: best.id,
                total_score: best.score || 0,
                legacy_total_score: best.score || 0,
                accuracy: best.accuracy || 0,
                max_combo: best.combo || 0,
                rank: best.mark || 'A',
                passed: best.mark !== 'F',
                pp: best.pp || 0,
                mods: Array.isArray(best.mods) ? best.mods : [],
                droid_mods: best.mods,
                statistics: { count_300: best.perfect || 0, count_100: best.good || 0, count_50: best.bad || 0, count_miss: best.miss || 0 },
                ended_at: best.date ? new Date(best.date * 1000).toISOString() : new Date().toISOString(),
                user: { id: best.uid, username: best.username || `UID ${best.uid}`, country_code: '', server: 'droid' }
            });
        }

        const filteredDroid = parsed_args.filterPass ? droidScores.filter(s => s.passed) : droidScores;
        if (filteredDroid.length === 0) {
            return { content: `❌ Ninguno de los **${uidSet.size}** jugadores de \`osu!droid\` vinculados tiene puntuaciones registradas en este mapa.` };
        }

        filteredDroid.sort((a, b) => (b.pp || 0) - (a.pp || 0) || (b.total_score || 0) - (a.total_score || 0));
        beatmap_metadata.mode = 'osu';
        const total_plays = filteredDroid.length;
        const max_pages = Math.max(1, Math.ceil(total_plays / 5));
        let startIndex = 0;
        const chunk = filteredDroid.slice(0, 5);
        const content = doOsuGapContent(beatmap_metadata, Array.from(uidSet), filteredDroid, 1, max_pages, locale) + ' *(osu!droid)*';
        const embed = await doOsuGapEmbed(message, chunk, beatmap_metadata, 0, total_plays, locale);
        const payload = {
            content,
            embeds: [embed],
            components: total_plays > 5 ? [buildPaginationRow({ prefix: 'gap', current: 0, total: total_plays, pageSize: 5 })] : []
        };
        const sent = (reply && typeof reply.reply === 'function') ? await reply.reply(payload) : await message.channel.send(payload);
        if (total_plays > 5 && sent && typeof sent.createMessageComponentCollector === 'function') {
            const collector = sent.createMessageComponentCollector({ filter: i => i.user.id === message.author.id, idle: 60000 });
            collector.on('collect', async i => {
                try {
                    await i.deferUpdate();
                    if (i.customId === 'gap_first') startIndex = 0;
                    else if (i.customId === 'gap_prev') startIndex = Math.max(0, startIndex - 5);
                    else if (i.customId === 'gap_next') startIndex = Math.min(total_plays - 1, startIndex + 5);
                    else if (i.customId === 'gap_last') startIndex = (max_pages - 1) * 5;
                    const pageNum = Math.floor(startIndex / 5) + 1;
                    const newContent = doOsuGapContent(beatmap_metadata, Array.from(uidSet), filteredDroid, pageNum, max_pages, locale) + ' *(osu!droid)*';
                    const newEmbed = await doOsuGapEmbed(message, filteredDroid.slice(startIndex, startIndex + 5), beatmap_metadata, startIndex, total_plays, locale);
                    await sent.edit({ content: newContent, embeds: [newEmbed], components: [buildPaginationRow({ prefix: 'gap', current: startIndex, total: total_plays, pageSize: 5 })] });
                } catch {}
            });
            collector.on('end', async () => { try { await sent.edit({ components: [] }); } catch {} });
        }
        return sent;
    }

    const targetGamemode = parsed_args.gamemode || beatmap_metadata.mode;
    const modeAttrs = await getBeatmapModeAttributes(beatmap_metadata, targetGamemode, parsed_args.ppEngine);
    beatmap_metadata.difficulty_rating = modeAttrs.stars;
    if (modeAttrs.maxCombo) {
        beatmap_metadata.max_combo = modeAttrs.maxCombo;
    }
    beatmap_metadata.mode = modeAttrs.mode;

    const targetGuildId = parsed_args.targetGuildId;
    if (targetGuildId) {
        const ownerId = process.env.OWNER_ID;
        if (message.author.id !== ownerId) {
            return t(locale, 'gap.err_creator_only_server');
        }
    }

    const hasBypassFlag = args && args.some(arg => typeof arg === 'string' && arg.toLowerCase().trim() === '-bypass');
    if (hasBypassFlag) {
        const ownerId = process.env.OWNER_ID;
        if (message.author.id !== ownerId) {
            return t(locale, 'gap.err_creator_only_bypass');
        }
    }

    const isSengoGuild = message.guild && message.guild.id === process.env.SENGOBOT_GUILD_ID;
    const bypass = hasBypassFlag || isSengoGuild;

    if (!message.guild && !bypass && !targetGuildId) {
        return { content: t(locale, 'gap.err_server_only') };
    }

    const extraDiscordIds = [];
    const extraOsuIds = [];

    if (message.author?.id) {
        extraDiscordIds.push(message.author.id);
    }
    if (reply) {
        if (reply.author?.id) {
            extraDiscordIds.push(reply.author.id);
        }
        // Intentar extraer osu_id de los embeds de reply (si es un embed de puntuación de Sengo o de otro bot con avatar)
        const iconUrl = reply.embeds?.[0]?.author?.iconURL || reply.embeds?.[0]?.author?.icon_url;
        const osuIdMatch = iconUrl?.match(/a\.ppy\.sh\/(\d+)/);
        if (osuIdMatch && osuIdMatch[1]) {
            extraOsuIds.push(osuIdMatch[1]);
        }
    }

    const usersArray = await getLinkedMembers(message, res, beatmap_metadata.mode, bypass, targetGuildId, extraDiscordIds, extraOsuIds);

    if (usersArray.length === 0) {
        const modeName = beatmap_metadata.mode === 'osu' ? 'standard' : beatmap_metadata.mode;
        const contextKey = targetGuildId ? 'gap.context_server_id' : (bypass ? 'gap.context_globally' : 'gap.context_server');
        const context = t(locale, contextKey, { targetGuildId });
        return { content: t(locale, 'gap.no_users', { context, mode: modeName }) };
    }

    const forceUpdate = args && args.some(arg => typeof arg === 'string' && arg.toLowerCase().trim() === '-force');
    const filterPass = parsed_args.filterPass;

    let user_scores;
    if (beatmap_metadata.status == "pending" || beatmap_metadata.status == "graveyard") {
        user_scores = await getUnrankedUserScores(beatmap_url, beatmap_metadata.mode, usersArray);
    } else {
        user_scores = await getNewBeatmapUserScores(beatmap_url, usersArray, beatmap_metadata.mode, forceUpdate, logger, beatmap_metadata, parsed_args.isLazerMode === true);
    }

    if (filterPass) {
        user_scores = user_scores.filter(score => score.passed);
    }

    if (user_scores.size === 0 || (user_scores.length !== undefined && user_scores.length === 0)) {
        const contextKey = targetGuildId ? 'gap.context_server_id' : (bypass ? 'gap.context_globally' : 'gap.context_server_short');
        const context = t(locale, contextKey, { targetGuildId });
        const filterPassSuffix = filterPass ? t(locale, 'gap.filter_pass_suffix') : '';
        return { content: t(locale, 'gap.no_scores', { count: usersArray.length, context, mode: beatmap_metadata.mode, filterPass: filterPassSuffix }) };
    }

    if (beatmap_metadata.status === 'loved' || beatmap_metadata.status === 'qualified') {
        const hasMissingPP = Array.from(user_scores.values()).some(score => !score.pp);
        if (hasMissingPP) {
            const { getBeatmap_osu, calculatePP } = require("../../utils/osu.js");
            try {
                const map = await getBeatmap_osu(beatmap_metadata.beatmapset_id, beatmap_metadata.id, beatmap_metadata);
                for (let [userId, score] of user_scores) {
                    if (!score.pp) {
                        try {
                            const ppResult = calculatePP(score, map);
                            score.pp = ppResult.pp;
                        } catch (err) {
                            console.error(`[GAP] Error al calcular el PP de respaldo para el usuario ${userId}:`, err);
                        }
                    }
                }
                map.free();
            } catch (err) {
                console.error("[GAP] Error al cargar el beatmap de respaldo para el cálculo de PP:", err);
            }
        }
    }

    // Si el mapa es loved, sera por puntuacion, sino por pp de manera descendente
    const sorted_user_scores = beatmap_metadata.status === "loved"
        ? user_scores.sort((a, b) => b.total_score - a.total_score)
        : user_scores.sort((a, b) => (b.pp ?? 0) - (a.pp ?? 0));

    const scoresArray = Array.from(sorted_user_scores.values());
    const total_plays = scoresArray.length;

    // Obtener la página desde los argumentos del comando
    const max_pages = Math.ceil(total_plays / 5);
    const requestedPage = parsed_args.page || 1;
    if (parsed_args.page && (requestedPage > max_pages || requestedPage < 1)) {
        const pagesText = max_pages === 1 ? t(locale, 'gap.pages_singular') : t(locale, 'gap.pages_plural');
        const warningMsg = t(locale, 'gap.err_page_not_found', { requestedPage, max_pages, pagesText });
        if (reply) {
            reply.reply({ content: warningMsg });
            return;
        }
        return { content: warningMsg };
    }

    let page = requestedPage;
    let startIndex = (page - 1) * 5;

    const content = await doOsuGapContent(beatmap_metadata, usersArray, scoresArray, page, max_pages, locale);
    const initialEmbed = await doOsuGapEmbed(message, scoresArray.slice(startIndex, startIndex + 5), beatmap_metadata, startIndex, total_plays, locale);

    const getGapButtonsRow = (start, total) => {
        return buildPaginationRow({ prefix: 'gap', current: start, total, pageSize: 5 });
    };

    let sent_message;
    if (reply) {
        sent_message = await reply.reply({
            content: content,
            embeds: [initialEmbed],
            components: total_plays > 5 ? [getGapButtonsRow(startIndex, total_plays)] : []
        });
    } else {
        sent_message = await message.channel.send({
            content: content,
            embeds: [initialEmbed],
            components: total_plays > 5 ? [getGapButtonsRow(startIndex, total_plays)] : []
        });
    }

    if (total_plays <= 5) return;

    const filter = btnInt => btnInt.user.id === message.author.id;
    const collector = sent_message.createMessageComponentCollector({
        filter,
        idle: 30000
    });

    collector.on('collect', async i => {
        try {
            await i.deferUpdate();

            if (i.customId === 'gap_first') {
                startIndex = 0;
            } else if (i.customId === 'gap_prev') {
                startIndex = Math.max(0, startIndex - 5);
            } else if (i.customId === 'gap_next') {
                startIndex = startIndex + 5;
            } else if (i.customId === 'gap_last') {
                startIndex = Math.floor((total_plays - 1) / 5) * 5;
            }

            const currentPage = Math.floor(startIndex / 5) + 1;
            const updatedContent = await doOsuGapContent(beatmap_metadata, usersArray, scoresArray, currentPage, max_pages, locale);
            const chunk = scoresArray.slice(startIndex, startIndex + 5);
            const embed = await doOsuGapEmbed(message, chunk, beatmap_metadata, startIndex, total_plays, locale);

            await i.editReply({
                content: updatedContent,
                embeds: [embed],
                components: [getGapButtonsRow(startIndex, total_plays)]
            });
        } catch (err) {
            console.error("Error al navegar la lista de gap:", err);
        }
    });

    collector.on('end', async () => {
        try {
            await sent_message.edit({ components: [] });
        } catch {}
    });

    return;
}

run.alias = {
    "g" : {
        "args" : ""
    }
}

run.description = 
{
    'header' : t('es', 'commands.gap.header'),
    'body' : t('es', 'commands.gap.body'),
    'usage' : t('es', 'commands.gap.usage')
}

module.exports = { run, "description": run.description}