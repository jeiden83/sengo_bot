const { getSupabaseClient } = require('../db/database.js');
const OsuTrackerModel = require('../models/OsuTrackerModel.js');
const OsuUserModel = require('../models/OsuUserModel.js');
const OsuScoreModel = require('../models/OsuScoreModel.js');
const { osuApiQueue, isExternalApiOutageError } = require('../utils/OsuApiQueue.js');
const { v2 } = require('osu-api-extended');
const Logger = require('../utils/logger.js');
const { getGuildLanguage } = require('../models/GuildConfigModel.js');
const { getBeatmap, getBeatmap_osu, calculatePP, normalizeScore } = require('../commands/utils/osu.js');
const { doOsuEmbed } = require('../views/osuEmbeds.js');
const { t } = require('../utils/i18n.js');

// Estado en memoria del tracking
const usersMap = new Map(); // osuId -> { osuId, osuUsername, discordId, lastScoreId, isActive, lastActiveAt, servers: [{ guildId, channelId, id, topLimit }] }
const guildTrackLimits = new Map(); // guildId -> limit (number, default 100)
let slowQueue = []; // Array de osuIds
let fastQueue = []; // Array de osuIds

let fastTimeout = null;
let slowTimeout = null;
let isInitialized = false;

// Tiempos límites y retrasos
const ACTIVE_DURATION_MS = 10 * 60 * 1000; // 10 minutos activo

function calculateFastDelay() {
    const n = fastQueue.length;
    if (n === 0) return 15000; // Si no hay activos, re-chequear cada 15s
    // ponytail: delay rápido mínimo de 2500ms para evitar saturación de CPU y rate-limit de TLS en hosting compartido
    return Math.max(20000 / n, 2500);
}

function calculateSlowDelay() {
    const n = slowQueue.length;
    if (n === 0) return 60000; // Si no hay inactivos, re-chequear cada minuto
    // ponytail: ciclo de 10m (600s) con delay mínimo de 4000ms para mantener consumo de CPU < 5% en reposo
    const tLento = n < 10 ? 300 : 600;
    return Math.max((tLento * 1000) / n, 4000);
}

function getNextTickDelay(baseDelayMs) {
    const cooldownRemaining = osuApiQueue.getCooldownRemainingMs();
    if (cooldownRemaining > 0) {
        return Math.max(baseDelayMs, cooldownRemaining + 500);
    }
    return baseDelayMs;
}

/**
 * Obtiene el ID del score más alto actual del usuario para inicializar a los nuevos trackeados.
 */
async function fetchLatestScoreIdForUser(osuId, mode = 'osu') {
    if (osuApiQueue.isInCooldown()) return "0";

    try {
        await OsuUserModel.NewloadToken();
        const best = await osuApiQueue.add(() => v2.scores.list({
            type: 'user_best',
            user_id: osuId,
            mode: mode,
            limit: 1
        }), 0);
        if (best && best.length > 0) {
            return best[0].id.toString();
        }
        
        if (osuApiQueue.isInCooldown()) return "0";

        const recent = await osuApiQueue.add(() => v2.scores.list({
            type: 'user_recent',
            user_id: osuId,
            mode: mode,
            limit: 1,
            include_fails: true
        }), 0);
        if (recent && recent.length > 0) {
            return recent[0].id.toString();
        }
    } catch (err) {
        if (isExternalApiOutageError(err, { includeOsuExtendedTransport: true })) {
            osuApiQueue.recordOutage(err, 'TRACKER-SERVICE');
        } else {
            console.error(`[TRACKER-SERVICE] Error al obtener score más reciente para inicializar usuario ${osuId}:`, err);
        }
    }
    return "0";
}

/**
 * Añade un registro individual a la memoria en caliente.
 */
async function addTrackedUserInMemory(record) {
    const osuId = record.osu_id.toString();
    const topLimit = record.top_limit !== undefined && record.top_limit !== null ? Number(record.top_limit) : null;
    
    // Si ya existe en memoria, agregamos el servidor si no está o actualizamos
    if (usersMap.has(osuId)) {
        const userObj = usersMap.get(osuId);
        const serverExists = userObj.servers.find(s => s.guildId === record.guild_id);
        if (!serverExists) {
            userObj.servers.push({
                guildId: record.guild_id,
                channelId: record.channel_id,
                id: record.id,
                topLimit: topLimit
            });
        } else {
            if (record.channel_id) serverExists.channelId = record.channel_id;
            if (record.top_limit !== undefined) serverExists.topLimit = topLimit;
        }
        // Si el registro de la DB tenía un lastScoreId configurado, lo actualizamos si es mayor
        if (record.last_score_id && (!userObj.lastScoreId || String(record.last_score_id) > String(userObj.lastScoreId))) {
            userObj.lastScoreId = String(record.last_score_id);
        } else if (!userObj.lastScoreId && record.id) {
            // Si venía de modo solo-snipes sin lastScoreId, inicializar para evitar anunciar plays antiguas al añadir .track
            userObj.lastScoreId = await fetchLatestScoreIdForUser(osuId);
            await OsuTrackerModel.updateTrackedUser(record.id, { last_score_id: userObj.lastScoreId });
        }
        return;
    }

    // Si es un usuario nuevo en memoria, inicializamos su lastScoreId si es null
    let lastScoreId = record.last_score_id ? String(record.last_score_id) : null;
    if (!lastScoreId) {
        Logger.system(`[TRACKER-SERVICE] Inicializando lastScoreId para el nuevo usuario trackeado ${record.osu_username} (${osuId})...`);
        lastScoreId = await fetchLatestScoreIdForUser(osuId);
        // Actualizar en base de datos
        await OsuTrackerModel.updateTrackedUser(record.id, { last_score_id: lastScoreId });
    }

    // ponytail: Validar si la actividad reciente de la BD sigue vigente (< 10m). Si el bot reinició, no poner usuarios viejos en cola rápida
    const now = Date.now();
    const lastActiveDate = record.last_active_at ? new Date(record.last_active_at) : null;
    const isStillActive = Boolean(record.is_active && lastActiveDate && (now - lastActiveDate.getTime() < ACTIVE_DURATION_MS));

    const userObj = {
        osuId,
        osuUsername: record.osu_username,
        discordId: record.discord_id,
        lastScoreId: lastScoreId,
        isActive: isStillActive,
        lastActiveAt: isStillActive ? lastActiveDate : null,
        isLinkedSnipes: false,
        servers: [{
            guildId: record.guild_id,
            channelId: record.channel_id,
            id: record.id,
            topLimit: topLimit
        }]
    };

    usersMap.set(osuId, userObj);

    if (userObj.isActive) {
        if (!fastQueue.includes(osuId)) fastQueue.push(osuId);
    } else {
        if (!slowQueue.includes(osuId)) slowQueue.push(osuId);
    }
}

/**
 * Añade un usuario vinculado a Sengo en modo solo-snipes (sin anuncios de top plays en canales).
 * ponytail: no llama a fetchLatestScoreIdForUser al arrancar para evitar ráfagas de API; el primer tick de user_recent inicializa lastScoreId.
 */
function addSnipesOnlyUserInMemory({ osuId, osuUsername = null, discordId = null }) {
    if (!osuId) return;
    const osuIdStr = String(osuId).trim();
    if (!osuIdStr) return;

    if (usersMap.has(osuIdStr)) {
        const existing = usersMap.get(osuIdStr);
        existing.isLinkedSnipes = true;
        if (discordId && !existing.discordId) existing.discordId = discordId;
        if (osuUsername && (!existing.osuUsername || existing.osuUsername.startsWith('User#'))) {
            existing.osuUsername = osuUsername;
        }
        return;
    }

    usersMap.set(osuIdStr, {
        osuId: osuIdStr,
        osuUsername: osuUsername || `User#${osuIdStr}`,
        discordId: discordId || null,
        lastScoreId: null,
        isActive: false,
        lastActiveAt: null,
        isLinkedSnipes: true,
        servers: []
    });

    if (!slowQueue.includes(osuIdStr) && !fastQueue.includes(osuIdStr)) {
        slowQueue.push(osuIdStr);
    }
}

/**
 * Elimina un registro de guild y osuId de la memoria.
 */
function removeTrackedUserInMemory(guildId, osuId) {
    const osuIdStr = osuId.toString();
    if (!usersMap.has(osuIdStr)) return;

    const userObj = usersMap.get(osuIdStr);
    userObj.servers = userObj.servers.filter(s => s.guildId !== guildId);

    if (userObj.servers.length === 0) {
        if (userObj.isLinkedSnipes) {
            Logger.system(`[TRACKER-SERVICE] Usuario ${osuIdStr} removido de servidores de .track; continúa en modo solo-snipes.`);
            return;
        }
        // Eliminar del mapa y colas
        usersMap.delete(osuIdStr);
        slowQueue = slowQueue.filter(id => id !== osuIdStr);
        fastQueue = fastQueue.filter(id => id !== osuIdStr);
        Logger.system(`[TRACKER-SERVICE] Usuario ${osuIdStr} removido completamente del tracking.`);
    }
}

/**
 * Actualiza el canal de tracking en memoria.
 */
function updateTrackChannelInMemory(guildId, channelId) {
    for (const [, userObj] of usersMap) {
        for (const srv of userObj.servers) {
            if (srv.guildId === guildId) {
                srv.channelId = channelId;
            }
        }
    }
}

/**
 * Actualiza el límite de top plays configurado para un servidor en memoria.
 */
function updateGuildTrackLimitInMemory(guildId, limit) {
    if (limit !== null && limit !== undefined) {
        guildTrackLimits.set(guildId, Number(limit));
    } else {
        guildTrackLimits.delete(guildId);
    }
}

/**
 * Obtiene el límite de top plays de un servidor desde la memoria (default 100).
 */
function getGuildTrackLimitFromMemory(guildId) {
    return guildTrackLimits.get(guildId) || 100;
}

/**
 * Procesa un nuevo score detectado, verifica si entra al top 100 de mejores jugadas y las anuncia.
 */
async function processNewScore(client, userObj, score) {
    const osuId = userObj.osuId;

    // ponytail: En osu! únicamente los mapas 'ranked' y 'approved' otorgan PP oficial y pueden ser Top Plays (/scores/best)
    const initialStatus = (score.beatmap?.status || score.beatmapset?.status || '').toLowerCase();
    if (initialStatus && !['ranked', 'approved'].includes(initialStatus)) {
        return;
    }

    // ponytail: Mods no rankeados (Relax, Cinema, etc.) o jugadas sin PP oficial de Bancho (Rate Adjust, etc.) no otorgan PP ni forman parte de Top Plays (/scores/best)
    if (OsuScoreModel.hasUnrankedPPMods(score) || score.ranked === false || !score.pp || score.pp <= 0) {
        return;
    }
    
    // Determinar el límite máximo de top plays configurado entre los servidores que escuchan a este usuario
    let maxTrackLimit = 0;
    for (const srv of userObj.servers || []) {
        if (!srv.channelId) continue;
        let effectiveLimit = 100;
        if (srv.topLimit !== null && srv.topLimit !== undefined && !isNaN(srv.topLimit) && srv.topLimit > 0) {
            effectiveLimit = Number(srv.topLimit);
        } else {
            const guildLimit = guildTrackLimits.get(srv.guildId);
            if (guildLimit !== null && guildLimit !== undefined && !isNaN(guildLimit) && guildLimit > 0) {
                effectiveLimit = Number(guildLimit);
            }
        }
        if (effectiveLimit > maxTrackLimit) maxTrackLimit = effectiveLimit;
    }
    if (maxTrackLimit <= 0) return;
    maxTrackLimit = Math.min(200, maxTrackLimit);

    // 1. Obtener el Top 100/200 de mejores puntuaciones del usuario (solo 2da página si algún server supera top 100)
    const rulesetMap = { 0: 'osu', 1: 'taiko', 2: 'fruits', 3: 'mania' };
    const activeGamemode = score.mode || (score.ruleset_id !== undefined ? rulesetMap[score.ruleset_id] : null) || score.beatmap?.mode || 'osu';
    if (osuApiQueue.isInCooldown()) return;

    const fetchBestScoresPage = async (offset) => osuApiQueue.add(() => v2.scores.list({
        type: 'user_best',
        user_id: osuId,
        mode: activeGamemode,
        limit: 100,
        offset
    }), 0);

    let bestScores;
    try {
        await OsuUserModel.NewloadToken();
        bestScores = await fetchBestScoresPage(0);
    } catch (err) {
        if (isExternalApiOutageError(err, { includeOsuExtendedTransport: true })) {
            osuApiQueue.recordOutage(err, 'TRACKER-SERVICE');
        } else {
            console.error(`[TRACKER-SERVICE] Error al obtener top scores de ${userObj.osuUsername}:`, err);
        }
        return;
    }

    if (maxTrackLimit > 100 && bestScores && Array.isArray(bestScores) && bestScores.length === 100 && !osuApiQueue.isInCooldown()) {
        try {
            const nextBestScores = await fetchBestScoresPage(100);
            if (nextBestScores && Array.isArray(nextBestScores)) {
                bestScores = bestScores.concat(nextBestScores);
            }
        } catch (err) {
            if (isExternalApiOutageError(err, { includeOsuExtendedTransport: true })) {
                osuApiQueue.recordOutage(err, 'TRACKER-SERVICE');
            } else {
                console.error(`[TRACKER-SERVICE] Error al obtener la segunda página del top 200 para ${userObj.osuUsername}:`, err);
            }
        }
    }

    if (!bestScores || !Array.isArray(bestScores)) return;

    // 2. Descartar rápido SIN descargar .osu ni calcular PP si la jugada no puede entrar al Top del usuario
    normalizeScore(score);
    const user_pp = Number(score.pp) || 0;

    // ponytail: En osu! un usuario sólo tiene como máximo 1 score por beatmap en /scores/best.
    // Si ya posee una jugada en este mapa con igual o mayor PP, este score no puede entrar a sus top plays.
    const existingMapPlay = bestScores.find(s =>
        String(s.beatmap?.id) === String(score.beatmap?.id) &&
        (!score.id || String(s.id) !== String(score.id))
    );
    if (existingMapPlay && (existingMapPlay.pp || 0) >= user_pp) {
        return;
    }

    const findScoreIndex = (list) => list.findIndex(s => {
        return (score.id && s.id.toString() === score.id.toString()) ||
            (new Date(s.ended_at || s.created_at).getTime() === new Date(score.ended_at || score.created_at).getTime() &&
                (s.legacy_total_score === score.legacy_total_score || s.total_score === score.total_score));
    });

    let positionIndex = findScoreIndex(bestScores);

    if (positionIndex === -1) {
        const cutoffIdx = Math.min(maxTrackLimit, bestScores.length) - 1;
        const minTopPP = cutoffIdx >= 0 ? (Number(bestScores[cutoffIdx]?.pp) || 0) : 0;
        // Si ya tiene el top lleno y el PP oficial queda debajo del corte (con 2% de margen), no es Top Play: evitar reintento y cálculo PP
        if (bestScores.length >= maxTrackLimit && user_pp < minTopPP * 0.98) {
            return;
        }

        if (!osuApiQueue.isInCooldown()) {
            // ponytail: reintento simple de 5 segundos solo cuando el PP sí califica para el top, mitigando lag de réplica de la API de osu!
            Logger.system(`[TRACKER-SERVICE] Score ${score.id} (${user_pp.toFixed(1)}pp) aún no indexada en el top ${maxTrackLimit} de ${userObj.osuUsername}. Reintentando en 5s...`);
            await new Promise(resolve => setTimeout(resolve, 5000));

            if (osuApiQueue.isInCooldown()) return;

            try {
                bestScores = await fetchBestScoresPage(0);
                if (maxTrackLimit > 100 && bestScores && Array.isArray(bestScores) && bestScores.length === 100 && !osuApiQueue.isInCooldown()) {
                    const nextBestScores = await fetchBestScoresPage(100);
                    if (nextBestScores && Array.isArray(nextBestScores)) {
                        bestScores = bestScores.concat(nextBestScores);
                    }
                }
            } catch (err) {
                if (isExternalApiOutageError(err, { includeOsuExtendedTransport: true })) {
                    osuApiQueue.recordOutage(err, 'TRACKER-SERVICE');
                }
                return;
            }

            if (bestScores && Array.isArray(bestScores)) {
                positionIndex = findScoreIndex(bestScores);
            }
        }
    }

    // ponytail: Fallback predictivo por PP si la API de osu! aún no indexó la jugada en /scores/best
    if (positionIndex === -1 && user_pp > 0 && !OsuScoreModel.hasUnrankedPPMods(score) && score.ranked !== false && bestScores && Array.isArray(bestScores) && bestScores.length > 0) {
        const cutoffIdx = Math.min(maxTrackLimit, bestScores.length) - 1;
        const minTopPP = cutoffIdx >= 0 ? (Number(bestScores[cutoffIdx]?.pp) || 0) : 0;
        if (user_pp >= minTopPP || bestScores.length < maxTrackLimit) {
            const higherPlays = bestScores.filter(s => String(s.beatmap?.id) !== String(score.beatmap?.id) && (s.pp || 0) > user_pp).length;
            if (higherPlays < maxTrackLimit) {
                positionIndex = higherPlays;
                Logger.system(`[TRACKER-SERVICE] Top Play #${positionIndex + 1} identificada predictivamente para ${userObj.osuUsername} (${user_pp.toFixed(2)}pp).`);
            }
        }
    }

    if (positionIndex === -1 || (positionIndex + 1) > maxTrackLimit) {
        return;
    }

    // 3. Confirmado que es Top Play: ahora sí descargar .osu y calcular atributos para el embed
    let mapObj = null;
    let pre_calculated = null;
    try {
        const beatmapData = await getBeatmap(score.beatmap.id);
        const mapStatus = (beatmapData?.status || score.beatmap?.status || score.beatmapset?.status || '').toLowerCase();
        if (mapStatus && !['ranked', 'approved'].includes(mapStatus)) {
            return;
        }

        mapObj = await getBeatmap_osu(score.beatmap.beatmapset_id, score.beatmap.id, beatmapData);

        let maxAttrs = null;
        try {
            maxAttrs = calculatePP(score, mapObj, "maximo_pp");
        } catch (err) {
            console.error("[TRACKER-SERVICE] Error calculating maxAttrs:", err);
        }

        const beatmap_max_combo = beatmapData.max_combo || (maxAttrs && maxAttrs.difficulty ? maxAttrs.difficulty.maxCombo : 0);

        const statistics = score.statistics || {};
        const miss = statistics.miss || 0;
        const total_hits = (statistics.great || 0) + (statistics.ok || 0) + (statistics.meh || 0) + miss;

        let pp_fc = null;
        const isFC = score.perfect || (miss === 0 && score.max_combo >= beatmap_max_combo - 2);
        if (!isFC) {
            try {
                const fc_statistics = {
                    ...statistics,
                    great: (statistics.great || 0) + miss,
                    miss: 0
                };
                const fc_score = {
                    ...score,
                    max_combo: beatmap_max_combo,
                    statistics: fc_statistics
                };
                pp_fc = calculatePP(fc_score, mapObj, null, maxAttrs).pp;
            } catch (err) {
                console.error("[TRACKER-SERVICE] Error calculating pp_fc:", err);
            }
        }

        Logger.system(`[TRACKER-SERVICE] ¡Nueva Top Play #${positionIndex + 1} detectada para ${userObj.osuUsername}!`);

        pre_calculated = {
            "map": mapObj,
            "map_completion": score.passed ? 1.0 : (mapObj.nObjects > 0 ? total_hits / mapObj.nObjects : 0),
            "maxAttrs": maxAttrs,
            "pp": user_pp,
            "beatmap_max_combo": beatmap_max_combo,
            "pp_fc": pp_fc,
            "user_top_pos": positionIndex + 1
        };

        // 4. Enviar el anuncio a cada servidor trackeado
        for (const srv of userObj.servers) {
            if (!srv.channelId) continue;

            // ponytail: compatibilidad total hacia atrás. Si no hay límite explícito o del server, default estricto a 100
            let effectiveLimit = 100;
            if (srv.topLimit !== null && srv.topLimit !== undefined && !isNaN(srv.topLimit) && srv.topLimit > 0) {
                effectiveLimit = Number(srv.topLimit);
            } else {
                const guildLimit = guildTrackLimits.get(srv.guildId);
                if (guildLimit !== null && guildLimit !== undefined && !isNaN(guildLimit) && guildLimit > 0) {
                    effectiveLimit = Number(guildLimit);
                } else {
                    effectiveLimit = 100;
                }
            }

            if ((positionIndex + 1) > effectiveLimit) {
                continue;
            }

            const channel = await client.channels.fetch(srv.channelId).catch(() => null);
            if (!channel || !channel.isTextBased()) continue;

            const locale = await getGuildLanguage(srv.guildId) || 'es';

            // Obtener el preferred_score_mode si es que el usuario está vinculado en la DB
            let preferredScoreMode = 'classic';
            if (userObj.discordId) {
                const supabase = getSupabaseClient();
                const { data: dbUser } = await supabase
                    .from('users')
                    .select('preferred_score_mode')
                    .eq('discord_id', userObj.discordId)
                    .maybeSingle();
                if (dbUser && dbUser.preferred_score_mode) {
                    preferredScoreMode = dbUser.preferred_score_mode;
                }
            }

            const mockMessage = {
                locale: locale,
                guild: client.guilds.cache.get(srv.guildId) || null,
                author: { id: userObj.discordId || client.user.id }
            };

            const embed = await doOsuEmbed(mockMessage, score, pre_calculated, locale, preferredScoreMode);

            // Personalizar el color del embed según el puesto del top
            let embedColor = '#3498db'; // Azul
            const rank = positionIndex + 1;
            if (rank <= 5) embedColor = '#FFD700'; // Dorado
            else if (rank <= 20) embedColor = '#C0C0C0'; // Plateado
            else if (rank <= 50) embedColor = '#CD7F32'; // Bronce
            embed.setColor(embedColor);

            // Personalizar autor del embed
            embed.setAuthor({
                name: `¡Nueva Top Play #${rank}! ▸ ${score.user.username}`,
                url: score.user.server === 'gatari' ? `https://osu.gatari.pw/u/${score.user.id}` : `https://osu.ppy.sh/users/${score.user.id}`,
                iconURL: score.user.avatar_url
            });

            // Si es de otro modo (taiko, catch, mania), indicarlo en el footer
            if (activeGamemode && activeGamemode !== 'osu') {
                const modeNames = {
                    'taiko': 'osu!taiko',
                    'fruits': 'osu!catch',
                    'catch': 'osu!catch',
                    'mania': 'osu!mania'
                };
                const displayModeName = modeNames[activeGamemode] || activeGamemode;
                const footerText = t(locale, 'track.top_play_mode_footer', { mode: displayModeName }) || `Sengo • Modo: ${displayModeName}`;
                const footerIcon = embed.data?.footer?.icon_url || "https://jeiden.s-ul.eu/3ssHl9Gd";
                embed.setFooter({
                    text: footerText,
                    iconURL: footerIcon
                });
            }

            await channel.send({ embeds: [embed] }).catch(err => {
                console.error(`[TRACKER-SERVICE] Error al enviar anuncio de top play a canal ${srv.channelId}:`, err);
            });
        }
    } catch (e) {
        console.error("[TRACKER-SERVICE] Error procesando y anunciando nueva play:", e);
    } finally {
        if (mapObj) {
            try {
                mapObj.free();
            } catch (err) {
                console.error("[TRACKER-SERVICE] Error al liberar Beatmap de WASM:", err);
            }
        }
    }
}

/**
 * Chequea si un usuario tiene un score más reciente.
 * @returns {Promise<boolean>} True si hay un nuevo score
 */
async function checkUserRecentScore(client, userObj) {
    if (osuApiQueue.isInCooldown()) return false;

    const osuId = userObj.osuId;

    try {
        const isSnipesOnly = !userObj.servers || userObj.servers.length === 0;
        await OsuUserModel.NewloadToken();
        const scores = await osuApiQueue.add(() => v2.scores.list({
            type: 'user_recent',
            user_id: osuId,
            include_fails: !isSnipesOnly,
            limit: 5
        }), 0);

        if (!scores || scores.length === 0) return false;

        if (scores[0]?.user?.username && (!userObj.osuUsername || userObj.osuUsername.startsWith('User#'))) {
            userObj.osuUsername = scores[0].user.username;
        }

        // Buscar hasta qué índice habíamos procesado anteriormente
        let stopIndex = userObj.lastScoreId
            ? scores.findIndex(s => String(s.id) === String(userObj.lastScoreId))
            : -1;

        // Si la jugada más reciente ya es la última guardada, no hay novedades
        if (stopIndex === 0) return false;

        // Obtener solo las jugadas nuevas ocurridas tras el último lastScoreId
        const newScores = stopIndex === -1 ? scores : scores.slice(0, stopIndex);
        if (newScores.length === 0) return false;

        // Procesar en orden cronológico (de la más antigua a la más reciente)
        const chronologicalScores = [...newScores].reverse();
        let hadNewScore = false;

        for (const score of chronologicalScores) {
            const scoreIdStr = score.id.toString();

            userObj.lastScoreId = scoreIdStr;

            // ponytail: Verificar si la jugada es un nuevo #1 nacional para registrar snipes en tiempo real
            try {
                await OsuScoreModel.checkAndRecordRealtimeSnipe(score, score.user?.username || userObj.osuUsername);
            } catch (errRealtimeSnipe) {
                console.error("[TRACKER-SERVICE] Error en checkAndRecordRealtimeSnipe:", errRealtimeSnipe);
            }

            // Actualizar en base de datos para todos sus servidores asociados tras procesar snipe
            for (const srv of userObj.servers) {
                await OsuTrackerModel.updateTrackedUser(srv.id, { last_score_id: scoreIdStr }).catch(err => {
                    console.error("[TRACKER-SERVICE] Error al actualizar last_score_id:", err);
                });
            }

            // Procesar y ver si entra en el Top 200 (solo jugadas pasadas y si hay servidores de .track escuchando)
            if (score.passed && userObj.servers.length > 0) {
                await processNewScore(client, userObj, score);
            }
            hadNewScore = true;
        }

        return hadNewScore;
    } catch (err) {
        if (isExternalApiOutageError(err, { includeOsuExtendedTransport: true }) || osuApiQueue.isInCooldown()) {
            osuApiQueue.recordOutage(err, 'TRACKER-SERVICE');
        } else {
            console.error(`[TRACKER-SERVICE] Error al chequear scores recientes para ${userObj.osuUsername}:`, err);
        }
    }

    return false;
}

/**
 * Bucle de sondeo rápido.
 */
async function tickFast(client) {
    const preCooldown = osuApiQueue.getCooldownRemainingMs();
    if (preCooldown > 0) {
        fastTimeout = setTimeout(() => tickFast(client), preCooldown + 500);
        return;
    }

    if (fastQueue.length === 0) {
        fastTimeout = setTimeout(() => tickFast(client), getNextTickDelay(calculateFastDelay()));
        return;
    }

    const osuId = fastQueue.shift();
    const userObj = usersMap.get(osuId);

    if (!userObj) {
        fastTimeout = setTimeout(() => tickFast(client), getNextTickDelay(calculateFastDelay()));
        return;
    }

    const now = Date.now();
    const elapsedSinceLastActive = now - (userObj.lastActiveAt ? userObj.lastActiveAt.getTime() : now);

    // Si pasaron 10 minutos sin actividad, lo pasamos a la cola lenta
    if (elapsedSinceLastActive > ACTIVE_DURATION_MS) {
        userObj.isActive = false;
        userObj.lastActiveAt = null;

        // Actualizar en DB
        for (const srv of userObj.servers) {
            await OsuTrackerModel.updateTrackedUser(srv.id, { is_active: false, last_active_at: null });
        }

        slowQueue.push(osuId);
        Logger.system(`[TRACKER-SERVICE] Usuario ${userObj.osuUsername} pasó a inactivo (cola lenta).`);
    } else {
        // Sondeo rápido
        const hadNewScore = await checkUserRecentScore(client, userObj);
        if (hadNewScore) {
            userObj.lastActiveAt = new Date();
            for (const srv of userObj.servers) {
                await OsuTrackerModel.updateTrackedUser(srv.id, { last_active_at: userObj.lastActiveAt.toISOString() });
            }
        }
        
        // Volver a encolar al final de la cola rápida si sigue activo
        if (userObj.isActive) {
            fastQueue.push(osuId);
        }
    }

    fastTimeout = setTimeout(() => tickFast(client), getNextTickDelay(calculateFastDelay()));
}

/**
 * Bucle de sondeo lento.
 */
async function tickSlow(client) {
    const preCooldown = osuApiQueue.getCooldownRemainingMs();
    if (preCooldown > 0) {
        slowTimeout = setTimeout(() => tickSlow(client), preCooldown + 500);
        return;
    }

    if (slowQueue.length === 0) {
        slowTimeout = setTimeout(() => tickSlow(client), getNextTickDelay(calculateSlowDelay()));
        return;
    }

    const osuId = slowQueue.shift();
    const userObj = usersMap.get(osuId);

    if (!userObj) {
        slowTimeout = setTimeout(() => tickSlow(client), getNextTickDelay(calculateSlowDelay()));
        return;
    }

    // Sondeo lento
    const hadNewScore = await checkUserRecentScore(client, userObj);

    if (hadNewScore) {
        // Pasa a cola rápida
        userObj.isActive = true;
        userObj.lastActiveAt = new Date();

        for (const srv of userObj.servers) {
            await OsuTrackerModel.updateTrackedUser(srv.id, {
                is_active: true,
                last_active_at: userObj.lastActiveAt.toISOString()
            });
        }

        fastQueue.push(osuId);
        Logger.system(`[TRACKER-SERVICE] Actividad detectada para ${userObj.osuUsername}. Pasa a la cola rápida.`);
    } else {
        // Volver a encolar en cola lenta
        slowQueue.push(osuId);
    }

    slowTimeout = setTimeout(() => tickSlow(client), getNextTickDelay(calculateSlowDelay()));
}

/**
 * Inicializa el servicio de tracking de osu!
 */
async function initOsuTracker(client) {
    if (isInitialized) return;
    isInitialized = true;

    Logger.system("[TRACKER-SERVICE] Inicializando servicio de tracking de osu!...");

    // Ejecutar en segundo plano de forma no bloqueante para el arranque de la app
    (async () => {
        try {
            // Cargar límites de servidor configurados
            const limitsMap = await OsuTrackerModel.getAllGuildTrackLimits();
            for (const [gId, lim] of limitsMap) {
                guildTrackLimits.set(gId, lim);
            }

            // Cargar todos los registros del tracker desde la base de datos
            const records = await OsuTrackerModel.getTrackedUsers();
            
            // Inicializar memoria secuencialmente para evitar saturar la API al encender
            for (const record of records) {
                await addTrackedUserInMemory(record);
            }

            const trackedBeforeSnipesOnly = usersMap.size;

            // Incorporar a todos los usuarios vinculados en Sengo en modo solo-snipes (sin anuncios de top plays)
            const linkedSnipesUsers = await OsuTrackerModel.getLinkedSnipesUsers();
            for (const linked of linkedSnipesUsers) {
                addSnipesOnlyUserInMemory({
                    osuId: linked.osu_id,
                    osuUsername: linked.osu_username,
                    discordId: linked.discord_id
                });
            }

            const addedSnipesOnly = usersMap.size - trackedBeforeSnipesOnly;
            Logger.system(`[TRACKER-SERVICE] Cargados ${usersMap.size} usuarios únicos para tracking (${addedSnipesOnly} solo-snipes). Cola Rápida: ${fastQueue.length}, Cola Lenta: ${slowQueue.length}`);

            // Iniciar bucles asíncronos
            tickFast(client);
            tickSlow(client);
        } catch (err) {
            Logger.system(`[TRACKER-SERVICE] Error crítico al inicializar tracker en segundo plano: ${err.message}`);
        }
    })();
}

module.exports = {
    initOsuTracker,
    addTrackedUserInMemory,
    addSnipesOnlyUserInMemory,
    removeTrackedUserInMemory,
    updateTrackChannelInMemory,
    updateGuildTrackLimitInMemory,
    getGuildTrackLimitFromMemory
};
