const { findBeatmapInChannel, getBeatmap, getBeatmapModeAttributes, argsParserNoCommand, NewloadToken } = require("../../utils/osu.js");
const OsuUserModel = require("../../../models/OsuUserModel.js");
const { buildPaginationRow } = require("../../../views/osuViewHelpers.js");
const { osuApiQueue } = require("../../../utils/OsuApiQueue.js");

const leaderboardCache = new Map();
const CACHE_TTL = 30000; // 30 segundos de caché para tablas de clasificación

async function fetchLeaderboardCached(url, headers, logger = null) {
    const now = Date.now();
    const isPersonalized = url.includes('type=friend');
    const authHeader = isPersonalized && headers && headers['Authorization'] ? headers['Authorization'] : '';
    const cacheKey = isPersonalized ? `${url}|${authHeader}` : url;
    const cached = leaderboardCache.get(cacheKey);

    if (cached && (now - cached.timestamp) < CACHE_TTL) {
        if (logger) logger.process(`Caché: Usando leaderboard desde la caché para ${url.substring(url.indexOf('/beatmaps/'))}`);
        return cached.data;
    }

    const resJson = await osuApiQueue.add(async () => {
        const apiRes = await fetch(url, { headers });
        if (!apiRes.ok) {
            throw new Error(`Status ${apiRes.status}`);
        }
        return await apiRes.json();
    }, 10);

    const scores = resJson.scores || resJson || [];

    leaderboardCache.set(cacheKey, { data: scores, timestamp: now });
    return scores;
}


const { doOsuLbEmbed, doOsuLbContent } = require("../../../views/osuLeaderboardViews.js");
const { t } = require("../../../utils/i18n.js");

async function run(messages, args) {
    const { message, res, reply, logger } = messages;
    const locale = message.locale || 'es';

    const parsed_args = argsParserNoCommand(args);
    if (parsed_args.server === 'droid') {
        if (parsed_args.country) {
            const countryArg = parsed_args.country === 'SELF' ? '' : ` ${parsed_args.country}`;
            return t(locale, 'leaderboard.err_droid_country_unsupported', { country: countryArg });
        }

        let beatmap_url = parsed_args.beatmap_url;
        let findResult = null;
        if (!beatmap_url) {
            findResult = reply ? await findBeatmapInChannel(reply, true, parsed_args.index) : await findBeatmapInChannel(message, false, parsed_args.index);
            beatmap_url = findResult?.beatmap_url;
        }
        if (!beatmap_url) {
            return findResult?.bad_response || t(locale, 'leaderboard.no_map_found');
        }

        const BeatmapModel = require("../../../models/BeatmapModel.js");
        const beatmap_metadata = await getBeatmap(beatmap_url);
        const beatmapChecksum = beatmap_metadata?.checksum || await BeatmapModel.ensureBeatmapChecksum(beatmap_metadata).catch(() => null);
        if (!beatmap_metadata || !beatmapChecksum) {
            return '❌ No se pudo obtener el hash del beatmap.';
        }

        const osuDroidModel = require("../../../models/osuDroidModel.js");
        const isDroidServerLb = (parsed_args.friendsFilter === "SELF" && message.guild !== null && message.guild !== undefined);
        const lbData = await osuDroidModel.fetchLeaderboardByHash(beatmapChecksum, 1).catch(() => null);
        const plays = lbData?.Top50Plays || [];

        let normalizedScores = plays.map((p, idx) => {
            const mods = Array.isArray(p.Mods) ? p.Mods.map(m => m.acronym).filter(Boolean) : [];
            const avatarUidMatch = typeof p.AvatarUrl === 'string' ? p.AvatarUrl.match(/\/userid\/(\d+)/i) : null;
            const resolvedUid = p.UserId || p.Uid || (avatarUidMatch ? Number(avatarUidMatch[1]) : null);
            const hasHitStats = p.MapPerfect != null || p.MapGood != null || p.MapBad != null || p.MapMiss != null;
            return {
                id: p.ScoreId,
                total_score: p.MapTotalScore || 0,
                legacy_total_score: p.MapTotalScore || 0,
                accuracy: p.MapAccuracy || 0,
                max_combo: p.MapCombo || 0,
                rank: p.MapRank || 'A',
                passed: p.MapRank !== 'F',
                pp: p.MapPP || 0,
                mods: mods,
                droid_mods: p.Mods,
                statistics: hasHitStats ? {
                    count_300: p.MapPerfect || 0,
                    count_100: p.MapGood || 0,
                    count_50: p.MapBad || 0,
                    count_miss: p.MapMiss || 0
                } : null,
                ended_at: p.PlayedDate || null,
                leaderboardRank: p.Rank || idx + 1,
                user: {
                    id: resolvedUid,
                    username: p.Username,
                    country_code: p.Region ? String(p.Region).toUpperCase() : "",
                    avatar_url: resolvedUid ? osuDroidModel.getAvatarUrl(resolvedUid) : null,
                    server: 'droid'
                }
            };
        });

        let droidServerTitle = 'osu!droid';
        if (isDroidServerLb) {
            const guildId = message.guild.id;
            const guildUidSet = new Set();
            const byGuild = await osuDroidModel.getLinkedDroidUsers(guildId);
            for (const u of byGuild) guildUidSet.add(String(u.droid_uid));

            try {
                let membersCache = message.guild.members?.cache;
                if (typeof message.guild.members?.fetch === 'function') {
                    membersCache = await message.guild.members.fetch().catch(() => message.guild.members?.cache);
                }
                if (membersCache && membersCache.size > 0) {
                    const allDroid = await osuDroidModel.getLinkedDroidUsers(null);
                    for (const u of allDroid) {
                        if (membersCache.has(u.discord_id)) {
                            guildUidSet.add(String(u.droid_uid));
                        }
                    }
                }
            } catch {}

            if (guildUidSet.size === 0) {
                return `❌ No se encontraron miembros con cuenta de \`osu!droid\` vinculada en **${message.guild.name}**.`;
            }

            const top50ByUid = new Map();
            for (const s of normalizedScores) {
                if (s.user?.id) top50ByUid.set(String(s.user.id), s);
            }

            const serverScores = [];
            const missingUids = [];
            for (const uid of guildUidSet) {
                if (top50ByUid.has(uid)) {
                    serverScores.push(top50ByUid.get(uid));
                } else {
                    missingUids.push(uid);
                }
            }

            // ponytail: tope de 12 consultas a /score-search para no saturar el rate limit de osu!droid (20 req/min); upgrade: cola dedicada con caché distribuida
            const uidsToQuery = missingUids.slice(0, 12);
            const queriedResults = await Promise.all(
                uidsToQuery.map(uid => osuDroidModel.searchScore(uid, beatmapChecksum).catch(() => []))
            );
            for (const arr of queriedResults) {
                if (!Array.isArray(arr) || arr.length === 0) continue;
                const best = arr.reduce((a, b) => ((b.score || 0) > (a.score || 0) ? b : a), arr[0]);
                const mods = Array.isArray(best.mods) ? best.mods.map(m => (typeof m === 'string' ? m : m?.acronym)).filter(Boolean) : [];
                serverScores.push({
                    id: best.id,
                    total_score: best.score || 0,
                    legacy_total_score: best.score || 0,
                    accuracy: best.accuracy || 0,
                    max_combo: best.combo || 0,
                    rank: best.mark || 'A',
                    passed: best.mark !== 'F',
                    pp: best.pp || 0,
                    mods: mods,
                    droid_mods: best.mods,
                    statistics: {
                        count_300: best.perfect || 0,
                        count_100: best.good || 0,
                        count_50: best.bad || 0,
                        count_miss: best.miss || 0
                    },
                    ended_at: best.date ? new Date(best.date * 1000).toISOString() : null,
                    leaderboardRank: null,
                    user: {
                        id: best.uid,
                        username: best.username || `UID ${best.uid}`,
                        country_code: "",
                        avatar_url: best.uid ? osuDroidModel.getAvatarUrl(best.uid) : null,
                        server: 'droid'
                    }
                });
            }

            serverScores.sort((a, b) => (b.total_score || 0) - (a.total_score || 0));
            normalizedScores = serverScores;
            droidServerTitle = `${message.guild.name} (osu!droid)`;
        }

        if (normalizedScores.length === 0) {
            return t(locale, 'droid.lb_empty') || '❌ No se encontraron jugadas en osu!droid para este mapa.';
        }

        let filteredScores = normalizedScores;
        if (parsed_args.modFilter !== null) {
            const filterStr = parsed_args.modFilter.toUpperCase();
            filteredScores = filteredScores.filter(score => {
                const scoreAcronyms = (score.mods || []).map(m => String(m).toUpperCase()).filter(m => m !== 'CL');
                if (filterStr === 'NM' || filterStr === 'NONE') return scoreAcronyms.length === 0;
                const chunks = [];
                for (let j = 0; j < filterStr.length; j += 2) chunks.push(filterStr.slice(j, j + 2));
                return scoreAcronyms.sort().join('') === chunks.sort().join('');
            });
        }
        if (parsed_args.modContainFilter !== null) {
            const filterStr = parsed_args.modContainFilter.toUpperCase();
            const chunks = [];
            for (let j = 0; j < filterStr.length; j += 2) chunks.push(filterStr.slice(j, j + 2));
            filteredScores = filteredScores.filter(score => {
                const scoreAcronyms = (score.mods || []).map(m => String(m).toUpperCase()).filter(m => m !== 'CL');
                if (filterStr === 'NM' || filterStr === 'NONE') return scoreAcronyms.length === 0;
                return chunks.every(mod => scoreAcronyms.includes(mod));
            });
        }
        if (filteredScores.length === 0) {
            return t(locale, 'droid.lb_empty') || '❌ No se encontraron jugadas en osu!droid que coincidan con esos filtros.';
        }

        const total_plays = filteredScores.length;
        let page = parsed_args.page || 1;
        const max_pages = Math.max(1, Math.ceil(total_plays / 5));
        if (page > max_pages) page = max_pages;
        if (page < 1) page = 1;

        let startIndex = (page - 1) * 5;
        const chunk = filteredScores.slice(startIndex, startIndex + 5);

        const content = doOsuLbContent(beatmap_metadata, 'osu', null, null, false, locale, droidServerTitle);
        const embed = doOsuLbEmbed(message, chunk, beatmap_metadata, startIndex, total_plays, page, max_pages, parsed_args, null, locale);

        const getLbButtonsRow = (start, total) => {
            return buildPaginationRow({ prefix: 'lb', current: start, total, pageSize: 5 });
        };

        let sent_message;
        const payload = {
            content: content,
            embeds: [embed],
            components: total_plays > 5 ? [getLbButtonsRow(startIndex, total_plays)] : []
        };

        if (reply && typeof reply.reply === 'function') {
            sent_message = await reply.reply(payload);
        } else {
            sent_message = await message.channel.send(payload);
        }

        if (total_plays <= 5 || !sent_message || typeof sent_message.createMessageComponentCollector !== 'function') return sent_message;

        const btnFilter = btnInt => btnInt.user.id === message.author.id;
        const collector = sent_message.createMessageComponentCollector({
            filter: btnFilter,
            idle: 60000
        });

        collector.on('collect', async i => {
            try {
                await i.deferUpdate();
                if (i.customId === 'lb_first') startIndex = 0;
                else if (i.customId === 'lb_prev') startIndex = Math.max(0, startIndex - 5);
                else if (i.customId === 'lb_next') startIndex = Math.min(total_plays - 1, startIndex + 5);
                else if (i.customId === 'lb_last') startIndex = (max_pages - 1) * 5;

                const currPage = Math.floor(startIndex / 5) + 1;
                const newChunk = filteredScores.slice(startIndex, startIndex + 5);
                const newEmbed = doOsuLbEmbed(message, newChunk, beatmap_metadata, startIndex, total_plays, currPage, max_pages, parsed_args, null, locale);
                await sent_message.edit({
                    content: content,
                    embeds: [newEmbed],
                    components: [getLbButtonsRow(startIndex, total_plays)]
                });
            } catch (err) {
                console.error("[lb-droid] Error en collector:", err);
            }
        });

        collector.on('end', async () => {
            try { await sent_message.edit({ components: [] }); } catch {}
        });

        return sent_message;
    }
    let beatmap_url = parsed_args.beatmap_url;
    let countryFilter = parsed_args.country;
    let friendsFilter = parsed_args.friendsFilter;
    let friendsUsername = null;
    let detected_gamemode = null;

    const isServerLeaderboard = (friendsFilter === "SELF" && message.guild !== null && message.guild !== undefined);

    // Verificar requerimiento de OAuth para funciones avanzadas de ranking
    const hasOAuthFilters = !isServerLeaderboard && (
        (friendsFilter !== null && friendsFilter !== undefined) ||
        (countryFilter !== null && countryFilter !== undefined) ||
        (parsed_args.modFilter !== null && parsed_args.modFilter !== undefined) ||
        (parsed_args.modContainFilter !== null && parsed_args.modContainFilter !== undefined)
    );

    if (hasOAuthFilters) {
        const { getRedirectUri, getAuthUrl } = require("../../../utils/osuAuth.js");
        const OsuUserModel = require("../../../models/OsuUserModel.js");
        const hasTokenRecord = await OsuUserModel.getOAuthTokenRecord(message.author.id);
        if (!hasTokenRecord) {
            if (logger) logger.failed("OAuth requerido para filtros avanzados.");
            try {
                const { doOsuOAuthEmbed } = require("../../../views/osuUserViews.js");
                const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");

                const redirectUri = getRedirectUri();
                const authUrl = getAuthUrl(message.author.id, redirectUri);
                const embed = doOsuOAuthEmbed(authUrl);

                const button = new ButtonBuilder()
                    .setLabel(t(locale, 'leaderboard.oauth_button_label'))
                    .setStyle(ButtonStyle.Link)
                    .setURL(authUrl);
                const row = new ActionRowBuilder().addComponents(button);

                await message.author.send({ embeds: [embed], components: [row] });
                return t(locale, 'leaderboard.err_oauth_required');
            } catch (dmError) {
                console.error("Error al enviar DM de vinculación segura:", dmError);
                return t(locale, 'leaderboard.err_oauth_required_dm_failed');
            }
        }

        const token = await OsuUserModel.getValidTokenForUser(message.author.id);
        if (!token) {
            return t(locale, 'leaderboard.err_session_validation');
        }
    }

    if (!beatmap_url) {
        if (logger) logger.process("Buscando beatmap reciente en el canal");
        const result = reply ? await findBeatmapInChannel(reply, true, parsed_args.index) : await findBeatmapInChannel(message, false, parsed_args.index);
        beatmap_url = result.beatmap_url;
        detected_gamemode = result.gamemode;
        if (!beatmap_url) return result.bad_response;
    }

    if (logger) logger.process("Obteniendo metadatos del beatmap");
    const beatmap_metadata = await getBeatmap(beatmap_url);

    let isStableMode = parsed_args.stableMode;
    let isLazerMode = parsed_args.lazerMode;

    if (!isStableMode && !isLazerMode) {
        const { getChannelRecentPlayType } = require("../../utils/channelPlayCache.js");
        const cachedType = getChannelRecentPlayType(message.channel.id, beatmap_metadata.id);
        if (cachedType === 'lazer') {
            isLazerMode = true;
        } else if (cachedType === 'stable') {
            isStableMode = true;
        } else {
            const linkedUser = await OsuUserModel.getLinkedUser(res?.User, message.author.id);
            if (linkedUser && linkedUser.preferred_score_mode) {
                if (linkedUser.preferred_score_mode === 'lazer') {
                    isLazerMode = true;
                } else {
                    isStableMode = true;
                }
            } else {
                const channelFallback = getChannelRecentPlayType(message.channel.id);
                if (channelFallback === 'lazer') {
                    isLazerMode = true;
                } else {
                    isStableMode = true; // default fallback
                }
            }
        }
    }

    const { setChannelRecentPlayType } = require("../../utils/channelPlayCache.js");
    setChannelRecentPlayType(message.channel.id, beatmap_metadata.id, !!isLazerMode);

    const legacyOnlyVal = isStableMode ? 1 : 0;
    parsed_args.isLazerMode = isLazerMode;

    const unranked_statuses = new Set(['pending', 'graveyard', 'wip']);
    if (unranked_statuses.has(beatmap_metadata.status)) {
        return t(locale, 'leaderboard.err_no_leaderboard_online', { status: beatmap_metadata.status });
    }

    // Resolver país si es "SELF"
    if (countryFilter === "SELF") {
        let dbCountry = null;
        try {
            const userToken = await OsuUserModel.getOAuthTokenRecord(message.author.id);
            if (userToken && userToken.country_code) {
                dbCountry = userToken.country_code.toUpperCase();
            }
        } catch (err) {
            console.error("Error al buscar país del usuario:", err);
        }
        countryFilter = dbCountry || "VE";
    }

    let targetGamemode;
    if (parsed_args.gamemode) {
        targetGamemode = parsed_args.gamemode;
    } else if (beatmap_metadata.mode && beatmap_metadata.mode !== 'osu') {
        targetGamemode = beatmap_metadata.mode;
    } else {
        targetGamemode = detected_gamemode || beatmap_metadata.mode || 'osu';
    }
    const modeAttrs = await getBeatmapModeAttributes(beatmap_metadata, targetGamemode, parsed_args.ppEngine);
    beatmap_metadata.difficulty_rating = modeAttrs.stars;
    if (modeAttrs.maxCombo) {
        beatmap_metadata.max_combo = modeAttrs.maxCombo;
    }
    beatmap_metadata.mode = modeAttrs.mode;

    // APLICAR FILTROS DE MODS
    const modsStr = parsed_args.modFilter || "";
    const modsArray = [];
    if (modsStr) {
        if (modsStr === "NM" || modsStr === "NONE") {
            modsArray.push("NM");
        } else {
            for (let j = 0; j < modsStr.length; j += 2) {
                modsArray.push(modsStr.slice(j, j + 2).toUpperCase());
            }
        }
    }

    let scores = null;
    let usedSupporter = null;

    const hasFilters = (friendsFilter !== null && friendsFilter !== undefined) ||
        (countryFilter !== null && countryFilter !== undefined) ||
        (modsArray.length > 0) ||
        (parsed_args.modFilter !== null && parsed_args.modFilter !== undefined) ||
        (parsed_args.modContainFilter !== null && parsed_args.modContainFilter !== undefined);

    let globalScoresPromise = null;
    if (hasFilters) {
        globalScoresPromise = (async () => {
            try {
                const fs = require('fs');
                let globalToken = null;
                try {
                    const tokenData = JSON.parse(fs.readFileSync('./osu_api_extended_token.json', 'utf8'));
                    globalToken = tokenData.access_token;
                } catch { }

                if (!globalToken) return [];

                const globalUrl = `https://osu.ppy.sh/api/v2/beatmaps/${beatmap_metadata.id}/scores?mode=${targetGamemode}&legacy_only=${legacyOnlyVal}`;
                return await fetchLeaderboardCached(globalUrl, {
                    'Authorization': `Bearer ${globalToken}`,
                    'Content-Type': 'application/json',
                    'x-api-version': '20240728'
                }, logger);
            } catch (err) {
                console.error("Error al obtener global scores en paralelo:", err);
            }
            return [];
        })();
    }

    // 0. Caso leaderboard de amigos
    if (friendsFilter) {
        const searchFilter = friendsFilter === "SELF" ? message.author.id : friendsFilter;
        const userToken = await OsuUserModel.getOAuthTokenRecordByUsernameOrId(searchFilter);
        if (!userToken) {
            const filterName = friendsFilter === "SELF" ? message.author.username : friendsFilter;
            return t(locale, 'leaderboard.err_user_not_found', { filter: filterName });
        }

        if (!userToken.is_supporter) {
            return t(locale, 'leaderboard.err_no_supporter', { username: userToken.username });
        }

        friendsUsername = userToken.username;
        usedSupporter = {
            username: userToken.username,
            fallback: false
        };

        if (logger) logger.process(`Obteniendo ranking de amigos de ${friendsUsername}`);
        try {
            const urlObj = new URL(`https://osu.ppy.sh/api/v2/beatmaps/${beatmap_metadata.id}/scores`);
            urlObj.searchParams.append('mode', targetGamemode);
            urlObj.searchParams.append('type', 'friend');
            urlObj.searchParams.append('legacy_only', legacyOnlyVal);
            if (modsArray.length > 0) {
                modsArray.forEach(mod => urlObj.searchParams.append('mods[]', mod));
            }

            scores = await fetchLeaderboardCached(urlObj.toString(), {
                'Authorization': `Bearer ${userToken.access_token}`,
                'Content-Type': 'application/json',
                'x-api-version': '20240728'
            }, logger);
        } catch (e) {
            console.error("Error al obtener friends ranking:", e);
            const is403 = e.message && e.message.includes('403');
            if (is403) {
                return t(locale, 'leaderboard.err_auth_403', { username: friendsUsername });
            }
            return t(locale, 'leaderboard.err_friends_api', { username: friendsUsername });
        }
    }
    // 1. Caso leaderboard nacional
    else if (countryFilter) {
        if (logger) logger.process(`Buscando supporter de ${countryFilter} en la pool`);
        const supporterRes = await OsuUserModel.getSupporterTokenForCountry(countryFilter);
        if (!supporterRes) {
            return t(locale, 'leaderboard.err_no_supporter_pool', { country: countryFilter });
        }
        usedSupporter = supporterRes;

        if (logger) logger.process(`Obteniendo ranking nacional de ${countryFilter} con el token de ${supporterRes.username}`);

        try {
            const urlObj = new URL(`https://osu.ppy.sh/api/v2/beatmaps/${beatmap_metadata.id}/scores`);
            urlObj.searchParams.append('mode', targetGamemode);
            urlObj.searchParams.append('type', 'country');
            urlObj.searchParams.append('legacy_only', legacyOnlyVal);
            urlObj.searchParams.append('country', countryFilter.toUpperCase());
            if (modsArray.length > 0) {
                modsArray.forEach(mod => urlObj.searchParams.append('mods[]', mod));
            }

            scores = await fetchLeaderboardCached(urlObj.toString(), {
                'Authorization': `Bearer ${supporterRes.token}`,
                'Content-Type': 'application/json',
                'x-api-version': '20240728'
            }, logger);
        } catch (e) {
            console.error("Error al obtener country ranking:", e);
            return t(locale, 'leaderboard.err_country_api');
        }
    }
    // 2. Caso leaderboard con mods exactos (Dedicated mods)
    else if (modsArray.length > 0) {
        if (logger) logger.process(`Buscando algún supporter en la pool para filtrar mods`);
        const supporterRes = await OsuUserModel.getSupporterTokenForCountry("ANY");
        if (supporterRes) {
            usedSupporter = supporterRes;
            if (logger) logger.process(`Obteniendo leaderboard con mods exactos usando el token de ${supporterRes.username}`);
            try {
                const urlObj = new URL(`https://osu.ppy.sh/api/v2/beatmaps/${beatmap_metadata.id}/scores`);
                urlObj.searchParams.append('mode', targetGamemode);
                urlObj.searchParams.append('legacy_only', legacyOnlyVal);
                modsArray.forEach(mod => urlObj.searchParams.append('mods[]', mod));

                scores = await fetchLeaderboardCached(urlObj.toString(), {
                    'Authorization': `Bearer ${supporterRes.token}`,
                    'Content-Type': 'application/json',
                    'x-api-version': '20240728'
                }, logger);
            } catch (e) {
                console.error("Error al obtener mod leaderboard con supporter:", e);
            }
        }
    }

    // 3. Fallback a consulta estándar global
    if (!scores) {
        await NewloadToken();
        if (logger) logger.process("Obteniendo leaderboard global estándar");
        try {
            const fs = require('fs');
            let globalToken = null;
            try {
                const tokenData = JSON.parse(fs.readFileSync('./osu_api_extended_token.json', 'utf8'));
                globalToken = tokenData.access_token;
            } catch (err) {
                console.error("Error al leer osu_api_extended_token.json:", err);
            }

            if (!globalToken) {
                throw new Error("No global token available");
            }

            const urlObj = new URL(`https://osu.ppy.sh/api/v2/beatmaps/${beatmap_metadata.id}/scores`);
            urlObj.searchParams.append('mode', targetGamemode);
            urlObj.searchParams.append('legacy_only', legacyOnlyVal);
            if (modsArray.length > 0) {
                modsArray.forEach(mod => urlObj.searchParams.append('mods[]', mod));
            }

            scores = await fetchLeaderboardCached(urlObj.toString(), {
                'Authorization': `Bearer ${globalToken}`,
                'Content-Type': 'application/json',
                'x-api-version': '20240728'
            }, logger);
        } catch (e) {
            console.error("Error al obtener leaderboard:", e);
            return t(locale, 'leaderboard.err_fetch_api');
        }
    }

    if (!scores || !Array.isArray(scores) || scores.length === 0) {
        return t(locale, 'leaderboard.err_no_scores');
    }

    // Ordenar puntuaciones por score clásico/legacy o score de Lazer descendente para evitar inconsistencias visuales
    const getRawScore = s => {
        if (isLazerMode) {
            return s.total_score || s.score || 0;
        }
        return (s.legacy_total_score && s.legacy_total_score > 0) ? s.legacy_total_score :
            (s.classic_total_score && s.classic_total_score > 0) ? s.classic_total_score :
                s.total_score || s.score || 0;
    };
    scores.sort((a, b) => getRawScore(b) - getRawScore(a));

    let globalScores = [];
    if (globalScoresPromise) {
        if (logger) logger.process("Esperando cruce de posiciones globales...");
        globalScores = await globalScoresPromise;
    }

    const globalMap = new Map();
    globalScores.forEach((s, idx) => {
        globalMap.set(s.id.toString(), idx + 1);
    });

    // Asignamos la posición global si existe cruce, sino usamos el índice local
    scores.forEach((score, idx) => {
        if (hasFilters && globalScores.length > 0) {
            const globalPos = globalMap.get(score.id.toString());
            score.leaderboardRank = globalPos !== undefined ? globalPos : "50+";
        } else {
            score.leaderboardRank = idx + 1;
        }
    });

    // APLICAR FILTROS DE MODS (Si no se hicieron a nivel de API o para el filtrado -mx de contención)
    let filtered_scores = scores;

    if (parsed_args.modFilter !== null && parsed_args.modFilter !== undefined) {
        const filterStr = parsed_args.modFilter;
        const hasExplicitCL = filterStr.includes("CL");

        filtered_scores = filtered_scores.filter(score => {
            const scoreAcronyms = score.mods.map(m => m.acronym || m);
            const filteredScoreAcronyms = hasExplicitCL ? scoreAcronyms : scoreAcronyms.filter(mod => mod !== 'CL');

            if (filterStr === "NM" || filterStr === "NONE") {
                return filteredScoreAcronyms.length === 0;
            }

            const getModChunks = (str) => {
                const chunks = [];
                for (let j = 0; j < str.length; j += 2) {
                    chunks.push(str.slice(j, j + 2));
                }
                return chunks.sort().join("").toUpperCase();
            };
            const filterNormalized = getModChunks(filterStr);
            const scoreNormalized = filteredScoreAcronyms.sort().join("").toUpperCase();
            return scoreNormalized === filterNormalized;
        });
    }

    // 2. Filtrar por mods contenidos (-mx) - Siempre en memoria
    if (parsed_args.modContainFilter !== null && parsed_args.modContainFilter !== undefined) {
        const filterStr = parsed_args.modContainFilter;
        const hasExplicitCL = filterStr.includes("CL");

        const filterChunks = [];
        for (let j = 0; j < filterStr.length; j += 2) {
            filterChunks.push(filterStr.slice(j, j + 2));
        }

        filtered_scores = filtered_scores.filter(score => {
            const scoreAcronyms = score.mods.map(m => m.acronym || m);
            const filteredScoreAcronyms = hasExplicitCL ? scoreAcronyms : scoreAcronyms.filter(mod => mod !== 'CL');

            if (filterStr === "NM" || filterStr === "NONE") {
                return filteredScoreAcronyms.length === 0;
            }

            return filterChunks.every(mod => filteredScoreAcronyms.includes(mod));
        });
    }

    if (filtered_scores.length === 0) {
        let errorMsg = t(locale, 'leaderboard.err_no_filtered_scores');
        if (parsed_args.modFilter !== null && parsed_args.modFilter !== undefined) {
            errorMsg += t(locale, 'leaderboard.filter_exact_mods', { val: parsed_args.modFilter });
        }
        if (parsed_args.modContainFilter !== null && parsed_args.modContainFilter !== undefined) {
            errorMsg += t(locale, 'leaderboard.filter_contain_mods', { val: parsed_args.modContainFilter });
        }
        return errorMsg;
    }

    // Simular PP para los scores que no tengan (por ejemplo, si el mapa es loved)
    let needsPP = filtered_scores.some(s => !s.pp);
    if (needsPP) {
        if (logger) logger.process("Simulando PP en el beatmap para puntuaciones sin PP");
        const { getBeatmap_osu, calculatePP } = require("../../utils/osu.js");
        let map;
        try {
            map = await getBeatmap_osu(beatmap_metadata.beatmapset_id, beatmap_metadata.id, beatmap_metadata);
            for (let score of filtered_scores) {
                if (!score.pp) {
                    try {
                        const ppResult = calculatePP(score, map);
                        score.pp = ppResult.pp;
                    } catch {
                        score.pp = 0;
                    }
                }
            }
            map.free();
        } catch (e) {
            console.error("Error al cargar beatmap para simulación de PP:", e);
        }
    }

    // Paginación
    const total_plays = filtered_scores.length;
    const max_pages = Math.ceil(total_plays / 5);
    const requestedPage = parsed_args.page || 1;

    if (parsed_args.page && (requestedPage > max_pages || requestedPage < 1)) {
        const pagesText = max_pages === 1 ? t(locale, 'leaderboard.pages_singular') : t(locale, 'leaderboard.pages_plural');
        const warningMsg = t(locale, 'leaderboard.err_page_not_found', {
            requested: requestedPage,
            total: max_pages,
            pagesText
        });
        if (reply) {
            reply.reply({ content: warningMsg });
            return;
        }
        return { content: warningMsg };
    }

    let page = requestedPage;
    let startIndex = (page - 1) * 5;

    const content = await doOsuLbContent(beatmap_metadata, targetGamemode, countryFilter, friendsUsername, isLazerMode, locale);
    const initialEmbed = await doOsuLbEmbed(message, filtered_scores.slice(startIndex, startIndex + 5), beatmap_metadata, startIndex, total_plays, page, max_pages, parsed_args, usedSupporter, locale);

    const getLbButtonsRow = (start, total) => {
        return buildPaginationRow({ prefix: 'lb', current: start, total, pageSize: 5 });
    };

    let sent_message;
    if (reply) {
        sent_message = await reply.reply({
            content: content,
            embeds: [initialEmbed],
            components: total_plays > 5 ? [getLbButtonsRow(startIndex, total_plays)] : []
        });
    } else {
        sent_message = await message.channel.send({
            content: content,
            embeds: [initialEmbed],
            components: total_plays > 5 ? [getLbButtonsRow(startIndex, total_plays)] : []
        });
    }

    if (total_plays <= 5) return;

    const btnFilter = btnInt => btnInt.user.id === message.author.id;
    const collector = sent_message.createMessageComponentCollector({
        filter: btnFilter,
        idle: 30000
    });

    collector.on('collect', async i => {
        try {
            await i.deferUpdate();

            if (i.customId === 'lb_first') {
                startIndex = 0;
            } else if (i.customId === 'lb_prev') {
                startIndex = Math.max(0, startIndex - 5);
            } else if (i.customId === 'lb_next') {
                startIndex = startIndex + 5;
            } else if (i.customId === 'lb_last') {
                startIndex = Math.floor((total_plays - 1) / 5) * 5;
            }

            const currentPage = Math.floor(startIndex / 5) + 1;
            const chunk = filtered_scores.slice(startIndex, startIndex + 5);
            const embed = await doOsuLbEmbed(message, chunk, beatmap_metadata, startIndex, total_plays, currentPage, max_pages, parsed_args, usedSupporter, locale);

            await i.editReply({
                embeds: [embed],
                components: [getLbButtonsRow(startIndex, total_plays)]
            });
        } catch (err) {
            console.error("Error al navegar la lista de leaderboard:", err);
        }
    });

    collector.on('end', async () => {
        try {
            await sent_message.edit({ components: [] });
        } catch { }
    });

    return;
}

run.alias = {
    "leaderboard": {
        "args": ""
    },
    "lbm": {
        "args": "-mania"
    },
    "lbc": {
        "args": "-ctb"
    },
    "lbt": {
        "args": "-taiko"
    },
    "lbp": {
        "args": "-pais"
    }
}

run.description = {
    'header': t('es', 'commands.lb.header'),
    'body': t('es', 'commands.lb.body'),
    'usage': t('es', 'commands.lb.usage')
}

module.exports = { run, "description": run.description }
