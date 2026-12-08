const { argsParser, getUserTopScores, getBeatmapUserScore } = require("../../utils/osu.js");
const { doOsuRecommendEmbed, buildRecommendButtonsRow, doRecommendUserTagsEmbed, doRecommendLoadingEmbed } = require("../../../views/recommendViews.js");
const OsuUserModel = require("../../../models/OsuUserModel.js");
const RecommendationModel = require("../../../models/RecommendationModel.js");
const { t } = require("../../../utils/i18n.js");

const recommendCache = new Map();
const CACHE_TTL = 10 * 60 * 1000; // 10 minutos
const scoreCheckCache = new Map();

function getModAcronyms(modsBitmask) {
    const bitVal = parseInt(modsBitmask, 10);
    if (isNaN(bitVal) || bitVal === 0) return "NoMod";

    const ModList = [
        { bit: 1, acronym: 'NF' },
        { bit: 2, acronym: 'EZ' },
        { bit: 8, acronym: 'HD' },
        { bit: 16, acronym: 'HR' },
        { bit: 32, acronym: 'SD' },
        { bit: 64, acronym: 'DT' },
        { bit: 128, acronym: 'RX' },
        { bit: 256, acronym: 'HT' },
        { bit: 512, acronym: 'NC' },
        { bit: 1024, acronym: 'FL' },
        { bit: 4096, acronym: 'SO' },
        { bit: 16384, acronym: 'PF' }
    ];
    let mods = [];
    for (let mod of ModList) {
        if ((bitVal & mod.bit) === mod.bit) {
            if (mod.acronym === 'NC') mods = mods.filter(m => m !== 'DT');
            if (mod.acronym === 'PF') mods = mods.filter(m => m !== 'SD');
            mods.push(mod.acronym);
        }
    }
    return mods.length > 0 ? mods.join("") : "NoMod";
}

async function checkHasScore(beatmapId, userId, gamemode = 'osu', top100Ids = null, server = 'bancho') {
    const idStr = beatmapId.toString();
    if (top100Ids && top100Ids.has(idStr)) {
        return true;
    }

    // ponytail: En osu!droid /score-search tiene rate limit estricto (20 req/min); evitamos consultarlo por candidato
    if (server === 'droid') {
        return false;
    }

    const cacheKey = `${userId}:${idStr}:${gamemode}:${server}`;
    const cached = scoreCheckCache.get(cacheKey);
    if (cached) {
        if (cached.hasScore || (Date.now() - cached.timestamp < 60 * 60 * 1000)) {
            return cached.hasScore;
        }
    }

    try {
        const score = await getBeatmapUserScore({
            beatmap_url: idStr,
            username: [userId],
            gamemode: gamemode,
            server: server
        });
        const hasScore = score !== null && score !== undefined;
        scoreCheckCache.set(cacheKey, {
            hasScore,
            timestamp: Date.now()
        });
        return hasScore;
    } catch {
        return false;
    }
}

function selectRecommendedFromTier(tier) {
    if (!tier || tier.length === 0) return null;
    
    // Encontrar el elemento con la afinidad máxima
    const best = tier.reduce((max, current) => current.matchScore > max.matchScore ? current : max, tier[0]);
    const maxScore = best.matchScore;

    // 40% de probabilidad de tomar uno con 10% a 50% menos de afinidad
    if (Math.random() < 0.40) {
        const minTarget = maxScore * 0.50;
        const maxTarget = maxScore * 0.90;
        let choices = tier.filter(x => x.matchScore >= minTarget && x.matchScore <= maxTarget);
        if (choices.length === 0) {
            choices = tier.filter(x => x.matchScore < maxScore);
        }
        if (choices.length === 0) {
            choices = tier.filter(x => x !== best);
        }
        if (choices.length > 0) {
            const chosen = choices[Math.floor(Math.random() * choices.length)];
            if (chosen !== best) {
                chosen.isRandomAffinity = true;
            }
            return chosen;
        }
    }
    return best;
}

async function preloadDefaultRecommendation(osuUserId, username, avatarUrl, res, gamemode = 'osu') {
    try {
        const gamemodeKey = gamemode || 'osu';
        const cacheKey = `${osuUserId}:${gamemodeKey}`;
        const existing = recommendCache.get(cacheKey);
        if (existing && (Date.now() - existing.timestamp < CACHE_TTL)) {
            return;
        }

        const topScores = await getUserTopScores({
            username: [osuUserId],
            gamemode: gamemodeKey,
            limit: 100
        });

        if (!Array.isArray(topScores) || topScores.length === 0) return;

        const profile = {
            id: osuUserId,
            username: username || topScores[0].user.username,
            avatar_url: avatarUrl || topScores[0].user.avatar_url
        };

        const userProfile = await RecommendationModel.buildUserProfileAsync(topScores, null, gamemodeKey);
        if (!userProfile) return;

        const top15 = topScores.slice(0, 15);
        let totalPP = 0;
        top15.forEach(score => {
            totalPP += score.pp;
        });
        const averagePP = totalPP / top15.length;

        // Desplazar el rango hacia arriba para fomentar push de nuevos top plays (35% prob. de rango extra)
        let minPP, maxPP;
        let isPPExpanded = false;
        if (Math.random() < 0.35) {
            minPP = averagePP * 1.02;
            maxPP = averagePP * 1.30;
            isPPExpanded = true;
        } else {
            minPP = averagePP * 0.98;
            maxPP = averagePP * 1.22;
        }

        const candidates = await RecommendationModel.getPersonalizedRecommendations({
            topScores,
            customMinPP: minPP,
            customMaxPP: maxPP,
            customMods: null, // Permitir 80/20 mod selection
            style: 'standard',
            showPlayed: false,
            gamemode: gamemodeKey
        });

        const filteredCandidates = [];
        const seenBeatmapsets = new Set();
        for (const candidate of candidates) {
            if (filteredCandidates.length >= 12) break;
            if (seenBeatmapsets.has(candidate.beatmapsetId)) continue;
            seenBeatmapsets.add(candidate.beatmapsetId);
            filteredCandidates.push(candidate);
        }

        let finalRecs = [];
        if (filteredCandidates.length >= 3) {
            const pool = filteredCandidates.slice(0, 12);
            pool.sort((a, b) => b.popularity - a.popularity);
            const N = pool.length;
            const tierSize = Math.floor(N / 3);
            const highTier = pool.slice(0, tierSize);
            const midTier = pool.slice(tierSize, 2 * tierSize);
            const lowTier = pool.slice(2 * tierSize);
            
            const rec1 = selectRecommendedFromTier(highTier);
            const rec2 = selectRecommendedFromTier(midTier);
            const rec3 = selectRecommendedFromTier(lowTier);
            
            if (rec1) finalRecs.push(rec1);
            if (rec2) finalRecs.push(rec2);
            if (rec3) finalRecs.push(rec3);
            
            for (const item of filteredCandidates) {
                if (finalRecs.length >= 3) break;
                if (!finalRecs.some(r => r.beatmapId === item.beatmapId)) {
                    finalRecs.push(item);
                }
            }
            finalRecs.sort((a, b) => b.popularity - a.popularity);
        } else {
            finalRecs = filteredCandidates;
        }

        await RecommendationModel.recalculateExactPP(finalRecs, null, gamemodeKey);

        // ponytail: Filtro post-recalculación para evitar discrepancias groseras con el rango solicitado
        const minAllowedPreload = minPP * 0.75;
        const maxAllowedPreload = maxPP * 1.25;
        const strictlyValidPreload = finalRecs.filter(r => {
            const comparePP = (r.isChokePusher && r.pushPP) ? r.pushPP : (r.maxPP || 0);
            return !comparePP || (comparePP >= minAllowedPreload && comparePP <= maxAllowedPreload * 1.35);
        });
        if (strictlyValidPreload.length > 0) {
            finalRecs = strictlyValidPreload;
        }

        if (isPPExpanded) {
            finalRecs.forEach(r => r.isPPExpanded = true);
        }

        if (finalRecs.length > 0) {
            recommendCache.set(cacheKey, {
                recommendations: finalRecs,
                minPP,
                maxPP,
                suggestedMod: userProfile.preferredMod,
                profile,
                style: 'standard',
                timestamp: Date.now()
            });
        }
    } catch (e) {
        // Silenciar errores en background
    }
}

/**
 * Invalida el caché de recomendaciones si el usuario jugó un mapa que está en su caché.
 * Se ejecuta en segundo plano sin bloquear el flujo del bot.
 * @param {string} osuUserId - ID numérico del usuario de osu!
 * @param {number|string} beatmapId - ID del beatmap jugado recientemente
 * @param {string} [gamemode='osu'] - Modo de juego activo
 */
function invalidateRecCacheIfPlayed(osuUserId, beatmapId, gamemode = 'osu') {
    try {
        const cacheKey = `${osuUserId}:${gamemode}`;
        const cached = recommendCache.get(cacheKey);
        if (!cached || !cached.recommendations) return;

        const playedId = beatmapId.toString();
        const isInCache = cached.recommendations.some(
            rec => rec.beatmapId.toString() === playedId
        );

        if (isInCache) {
            recommendCache.delete(cacheKey);
        }
    } catch {
        // Silenciar errores: esta función es de segundo plano
    }
}

async function run(messages, args) {
    const { message, res, logger, interaction } = messages;
    const locale = message.locale || 'es';
    const isSlash = !!interaction;
    let statusMessage = null;
    let isInitialRun = true;

    async function updateStatus(stepText, consoleText) {
        if (logger && typeof logger.process === 'function') {
            logger.process(consoleText || stepText);
        }
        try {
            const displayMsg = t(locale, 'recommend.msg_thinking', { step: stepText });
            if (isSlash) {
                await interaction.editReply({ content: displayMsg });
            } else {
                if (!statusMessage) {
                    statusMessage = await message.channel.send({ content: displayMsg });
                } else {
                    await statusMessage.edit({ content: displayMsg });
                }
            }
        } catch (err) {
            console.error("Error al actualizar estado de recommend:", err.message);
        }
    }

    // 1. Filtrar los flags personalizados de recommend para que argsParser no se confunda
    let showPlayed = false;
    let customMinPP = null;
    let customMaxPP = null;
    let customMods = null;
    let forceRefresh = false;
    let currentStyle = 'standard';
    let isPPExpanded = false;
    let customUserTag = null;
    let showUserTagsList = false;

    const cleanArgs = [];
    let skipNext = false;
    for (let i = 0; i < args.length; i++) {
        if (skipNext) {
            skipNext = false;
            continue;
        }
        if (args[i] === null || args[i] === undefined || typeof args[i] !== 'string') {
            continue;
        }
        const arg = args[i].trim().toLowerCase();
        if (arg === "-jugados" || arg === "-played") {
            showPlayed = true;
            continue;
        }
        if (arg === "-force" || arg === "-forzar") {
            forceRefresh = true;
            continue;
        }
        if (arg === "-pp" || arg === "-g") {
            if (i + 1 < args.length && typeof args[i + 1] === 'string') {
                const nextVal = args[i + 1].trim();
                const rangeMatch = nextVal.match(/^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/);
                if (rangeMatch) {
                    customMinPP = parseFloat(rangeMatch[1]);
                    customMaxPP = parseFloat(rangeMatch[2]);
                } else {
                    const singlePP = parseFloat(nextVal);
                    if (!isNaN(singlePP)) {
                        customMinPP = singlePP * 0.90;
                        customMaxPP = singlePP * 1.10;
                    }
                }
                skipNext = true;
            }
            continue;
        }
        if (arg === "-mods" || arg === "-m") {
            if (i + 1 < args.length && typeof args[i + 1] === 'string') {
                customMods = args[i + 1].trim().toUpperCase();
                skipNext = true;
            }
            continue;
        }
        if (arg === "-usertag" || arg === "-usertags" || arg === "-ut") {
            if (i + 1 < args.length && typeof args[i + 1] === 'string' && !args[i + 1].startsWith('-')) {
                let val = args[i + 1].trim();
                if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                    val = val.slice(1, -1);
                }
                customUserTag = val;
                skipNext = true;
            } else {
                showUserTagsList = true;
            }
            continue;
        }
        if (arg === "-tags" || arg === "-t") {
            currentStyle = 'tags';
            continue;
        }
        if (arg === "-aim" || arg === "-a") {
            currentStyle = 'aim';
            continue;
        }
        if (arg === "-speed" || arg === "-s") {
            currentStyle = 'speed';
            continue;
        }
        if (arg === "-length" || arg === "-longitud") {
            currentStyle = 'length';
            continue;
        }
        if (arg === "-rarezas" || arg === "-r") {
            currentStyle = 'rarezas';
            continue;
        }
        cleanArgs.push(args[i]);
    }

    if (showUserTagsList) {
        try {
            const { getSupabaseClient } = require("../../../db/database.js");
            const { getEmbedColor } = require("../../../views/osuViewHelpers.js");
            const dbClient = getSupabaseClient();
            
            const { data: tags, error } = await dbClient
                .from('user_tags_counts')
                .select('*')
                .order('count', { ascending: false });

            if (error || !tags || tags.length === 0) {
                const errorMsg = t(locale, 'recommend.usertags_err_empty');
                if (isSlash) return interaction.editReply({ content: errorMsg });
                return message.channel.send(errorMsg);
            }

            const categories = {};
            tags.forEach(row => {
                const parts = row.tag.split('/');
                const catName = parts.length > 1 ? parts[0] : 'otros';
                
                if (!categories[catName]) categories[catName] = [];
                categories[catName].push({ count: row.count, full: row.tag });
            });

            const categoryEmojis = {
                'skillset': '⚡ skillset',
                'streams': '🌊 streams',
                'jumps': '🎯 jumps',
                'tech': '🛠️ tech',
                'style': '🎨 style',
                'reading': '👁️ reading',
                'sliders': '🔄 sliders',
                'meta': '📊 meta',
                'additions': '🎵 additions',
                'context': '🌐 context',
                'gimmick': '🧠 gimmick',
                'expression': '💬 expression',
                'otros': t(locale, 'recommend.cat_other')
            };

            const embed = doRecommendUserTagsEmbed(message, categories, categoryEmojis, locale);

            if (isSlash) {
                await interaction.editReply({ embeds: [embed] });
            } else {
                await message.channel.send({ embeds: [embed] });
            }
            return;
        } catch (err) {
            console.error("Error al listar user tags:", err);
            const errorMsg = t(locale, 'recommend.usertags_err_failed');
            if (isSlash) return interaction.editReply({ content: errorMsg });
            return message.channel.send(errorMsg);
        }
    }

    // 2. Parseamos argumentos con argsParser de Sengo
    await updateStatus(t(locale, 'recommend.step_profile'), t(locale, 'recommend.step_profile_log'));
    const parser_res = await argsParser(cleanArgs, {
        "message": message,
        "res": res,
        "command_function": getUserTopScores,
        "resolveUserByIndex": true,
        "ignoreBeatmap": true
    });

    if (typeof parser_res.fn_response === 'string') {
        if (isSlash) {
            await interaction.editReply({ content: parser_res.fn_response });
        } else if (statusMessage) {
            await statusMessage.edit({ content: parser_res.fn_response });
        } else {
            await message.channel.send(parser_res.fn_response);
        }
        return;
    }
    if (!Array.isArray(parser_res.fn_response) || parser_res.fn_response.length === 0) {
        const errorMsg = t(locale, 'recommend.err_no_plays_or_profile');
        if (isSlash) {
            await interaction.editReply({ content: errorMsg });
        } else if (statusMessage) {
            await statusMessage.edit({ content: errorMsg });
        } else {
            await message.channel.send(errorMsg);
        }
        return;
    }

    const topScores = parser_res.fn_response;
    const osuUserId = parser_res.parsed_args.username[0];
    const activeServer = parser_res.parsed_args.server || topScores[0]?.user?.server || "bancho";
    const isDroid = activeServer === "droid";
    const activeGamemode = isDroid ? "osu" : (parser_res.parsed_args.gamemode || "osu");
    const serverCacheSuffix = activeServer !== "bancho" ? `:${activeServer}` : "";

    if (isDroid) {
        await RecommendationModel.enrichDroidTopScores(topScores);
    }

    const top100Ids = new Set(
        topScores.filter(score => score.beatmap?.id != null).map(score => score.beatmap.id.toString())
    );

    if (!customMods) {
        if (parser_res.parsed_args.modFilter) {
            customMods = parser_res.parsed_args.modFilter;
        } else if (parser_res.parsed_args.modContainFilter) {
            customMods = parser_res.parsed_args.modContainFilter;
        }
    }

    // Consultar si el usuario que invocó el comando tiene supporter activo
    const linkedUser = await OsuUserModel.getLinkedUser(res.User, message.author.id);
    let hasSupporter = linkedUser ? !!linkedUser.is_supporter : false;

    // Verificar si es una consulta por defecto (sin filtros custom y estilo standard)
    const isDefaultRun = (customMinPP === null && customMaxPP === null && customMods === null && showPlayed === false && currentStyle === 'standard' && customUserTag === null);

    // Si se usa -force, borrar la caché del usuario antes de continuar
    if (forceRefresh) {
        const forceCacheKey = `${osuUserId}:${activeGamemode}${serverCacheSuffix}`;
        recommendCache.delete(forceCacheKey);
    }

    let currentRecs = [];
    let minPP;
    let maxPP;
    let activeMods;
    let preferredMod = "NM";
    let suggestedMod;
    let profile;
    let totalHotScrapes = 0;

    async function fetchAndFilterRecs(targetMinPP, targetMaxPP, localSkipSet, isFallbackRun = false) {
        const candidates = await RecommendationModel.getPersonalizedRecommendations({
            topScores,
            customMinPP: targetMinPP,
            customMaxPP: targetMaxPP,
            customMods: customMods,
            style: currentStyle,
            customUserTag: customUserTag,
            showPlayed,
            skipSet: localSkipSet,
            gamemode: activeGamemode,
            server: activeServer
        });

        const acceptedHigh = [];
        const acceptedMid = [];
        const acceptedLow = [];
        const seenBeatmapsets = new Set();

        for (const candidate of candidates) {
            if (acceptedHigh.length >= 10 && acceptedMid.length >= 10 && acceptedLow.length >= 10) {
                break;
            }
            if (seenBeatmapsets.has(candidate.beatmapsetId)) continue;

            const pop = candidate.popularity;
            if (pop >= 1000000 && acceptedHigh.length >= 10) continue;
            if (pop >= 150000 && pop < 1000000 && acceptedMid.length >= 10) continue;
            if (pop < 150000 && acceptedLow.length >= 10) continue;

            const idStr = candidate.beatmapId.toString();
            const isCached = isDroid || scoreCheckCache.has(`${osuUserId}:${idStr}:${activeGamemode}:${activeServer}`) || (top100Ids && top100Ids.has(idStr));

            const hasScore = await checkHasScore(candidate.beatmapId, osuUserId, activeGamemode, top100Ids, activeServer);
            
            let tagIsValid = true;
            if (customUserTag || ['aim', 'speed'].includes(currentStyle)) {
                const memValid = RecommendationModel.isCandidateTagValidInMemory(candidate, customUserTag, currentStyle);
                if (memValid !== null) {
                    tagIsValid = memValid;
                } else {
                    // Limitar a un máximo de 6 scrapes en caliente acumulados por comando
                    if (totalHotScrapes < 6) {
                        totalHotScrapes++;
                        tagIsValid = await RecommendationModel.validateCandidateTags(
                            candidate.beatmapId, 
                            candidate.beatmapsetId, 
                            customUserTag, 
                            currentStyle
                        );
                    } else {
                        tagIsValid = false; // Detener scraping en caliente para evitar latencias de Discord
                    }
                }
            }
            if (!tagIsValid) continue;

            let accepted = false;
            if (showPlayed) {
                if (hasScore) accepted = true;
            } else {
                if (!hasScore) accepted = true;
            }

            if (accepted) {
                seenBeatmapsets.add(candidate.beatmapsetId);
                
                // Si es un fallback/búsqueda relajada, reducir su matchScore en base al desvío de parámetros
                if (isFallbackRun) {
                    candidate.matchScore = Math.max(45, Math.round(candidate.matchScore * 0.80));
                    candidate.isRandomAffinity = true; // Agrega el emoji 🎲
                    if (!candidate.matchReasons.includes("Rango PP ampliado")) {
                        candidate.matchReasons.push("Rango PP/BPM ampliado");
                    }
                }
                
                if (pop >= 1000000) {
                    acceptedHigh.push(candidate);
                } else if (pop >= 150000) {
                    acceptedMid.push(candidate);
                } else {
                    acceptedLow.push(candidate);
                }
            }

            if (!isCached) {
                await new Promise(resolve => setTimeout(resolve, 80));
            }
        }

        // Ordenar cada lista por afinidad descendente usando rawScore
        acceptedHigh.sort((a, b) => b.rawScore - a.rawScore);
        acceptedMid.sort((a, b) => b.rawScore - a.rawScore);
        acceptedLow.sort((a, b) => b.rawScore - a.rawScore);

        // En osu!droid, recalcular DPP nativo sobre un pool amplio antes de elegir los 3 finales
        // para garantizar que todos los mapas recomendados estén dentro del rango real de PP
        if (isDroid) {
            const droidPool = [
                ...acceptedHigh.slice(0, 6),
                ...acceptedMid.slice(0, 6),
                ...acceptedLow.slice(0, 6)
            ];
            await RecommendationModel.recalculateExactPP(droidPool, customMods, activeGamemode, null, 'droid');

            const minRefFactor = isFallbackRun ? 0.84 : 0.92;
            const maxRefFactor = isFallbackRun ? 1.35 : 1.18;

            const isValidDroidPP = (c) => {
                if (!c._droidRecalculated || !c.maxPP) return false;
                const usePush = c.pushPP && (c.isChokePusher || (c.pushAcc && c.pushAcc < 0.98));
                const refPP = usePush ? c.pushPP : (c.pp99 || c.maxPP);
                return refPP >= targetMinPP * minRefFactor
                    && refPP <= targetMaxPP * maxRefFactor;
            };

            const validHigh = acceptedHigh.slice(0, 6).filter(isValidDroidPP);
            const validMid = acceptedMid.slice(0, 6).filter(isValidDroidPP);
            const validLow = acceptedLow.slice(0, 6).filter(isValidDroidPP);

            acceptedHigh.length = 0; acceptedHigh.push(...validHigh);
            acceptedMid.length = 0; acceptedMid.push(...validMid);
            acceptedLow.length = 0; acceptedLow.push(...validLow);
        }

        const result = [];
        // Intentar tomar la mejor de cada categoría usando selectRecommendedFromTier
        const rec1 = selectRecommendedFromTier(acceptedHigh);
        const rec2 = selectRecommendedFromTier(acceptedMid);
        const rec3 = selectRecommendedFromTier(acceptedLow);
        
        if (rec1) result.push(rec1);
        if (rec2) result.push(rec2);
        if (rec3) result.push(rec3);

        // Si no llegamos a 3, rellenamos con el resto
        if (result.length < 3) {
            const remaining = [];
            const usedIds = new Set(result.map(r => r.beatmapId));
            const allRemaining = [
                ...acceptedHigh,
                ...acceptedMid,
                ...acceptedLow
            ];
            allRemaining.forEach(c => {
                if (!usedIds.has(c.beatmapId)) {
                    remaining.push(c);
                }
            });
            remaining.sort((a, b) => b.rawScore - a.rawScore);
            for (const item of remaining) {
                if (result.length >= 3) break;
                result.push(item);
            }
        }

        return result;
    }

    const cacheKey = `${osuUserId}:${activeGamemode}${serverCacheSuffix}`;
    const cached = isDefaultRun ? recommendCache.get(cacheKey) : null;

    if (cached && (Date.now() - cached.timestamp < CACHE_TTL)) {
        currentRecs = cached.recommendations;
        minPP = cached.minPP;
        maxPP = cached.maxPP;
        activeMods = cached.activeMods || cached.suggestedMod || "NM";
        preferredMod = cached.preferredMod || (cached.suggestedMod === "DT" ? "DT" : "NM");
        suggestedMod = activeMods === "NM" ? (preferredMod === "NM" ? "DT" : preferredMod) : "NM";
        profile = cached.profile;
        currentStyle = cached.style || 'standard';
        isPPExpanded = cached.isPPExpanded || false;
    } else {
        // Obtener perfil del usuario para mostrar información correcta en el embed
        if (activeServer !== 'bancho') {
            await updateStatus(t(locale, 'recommend.step_profile_analyze'), t(locale, 'recommend.step_profile_analyze_log'));
            profile = {
                id: topScores[0]?.user?.id || osuUserId,
                username: topScores[0]?.user?.username || String(osuUserId),
                avatar_url: topScores[0]?.user?.avatar_url,
                server: activeServer
            };
        } else {
            try {
                await updateStatus(t(locale, 'recommend.step_profile_analyze'), t(locale, 'recommend.step_profile_analyze_log'));
                const { Client } = require('osu-web.js');
                const token = await OsuUserModel.loadToken();
                const client = new Client(token.access_token);
                profile = await client.users.getUser(parseInt(osuUserId), { urlParams: { mode: activeGamemode } });
            } catch {
                profile = {
                    id: osuUserId,
                    username: topScores[0].user.username,
                    avatar_url: topScores[0].user.avatar_url
                };
            }
        }

        const userProfile = await RecommendationModel.buildUserProfileAsync(topScores, null, activeGamemode);
        preferredMod = userProfile.preferredMod || "NM";
        activeMods = customMods || preferredMod;
        suggestedMod = activeMods === "NM" ? (preferredMod === "NM" ? "DT" : preferredMod) : "NM";

        // Calcular rango de PP recomendado
        const top15 = topScores.slice(0, 15);
        let totalPP = 0;
        top15.forEach(score => {
            totalPP += score.pp;
        });
        const averagePP = totalPP / top15.length;

        // Desplazar el rango hacia arriba para fomentar push de nuevos top plays (35% prob. de rango extra)
        isPPExpanded = false;
        if (customMinPP === null) {
            if (Math.random() < 0.35) {
                minPP = averagePP * 1.02;
                maxPP = averagePP * 1.30;
                isPPExpanded = true;
            } else {
                minPP = averagePP * 0.98;
                maxPP = averagePP * 1.22;
            }
        } else {
            minPP = customMinPP;
            maxPP = customMaxPP;
        }

        const skipSetLocal = new Set();

        async function getRecommendations() {
            try {
                if (isInitialRun) {
                    await updateStatus(t(locale, 'recommend.step_query_db'), t(locale, 'recommend.step_query_db_log'));
                }
                
                // Intento 1: Búsqueda ideal
                totalHotScrapes = 0;
                let finalRecs = await fetchAndFilterRecs(minPP, maxPP, skipSetLocal, false);

                if (isInitialRun) {
                    await updateStatus(t(locale, 'recommend.step_filter_plays'), t(locale, 'recommend.step_filter_plays_log'));
                }

                // Intento 2: Si no tenemos al menos 3 recomendaciones, relajamos la tolerancia de PP/BPM
                if (finalRecs.length < 3) {
                    const relaxedMinPP = minPP * 0.80;
                    const relaxedMaxPP = maxPP * 1.25;

                    // Agregar los ya encontrados al skip set temporal de la segunda búsqueda para que no se dupliquen
                    const fallbackSkipSet = new Set(skipSetLocal);
                    finalRecs.forEach(r => {
                        fallbackSkipSet.add(r.beatmapId);
                        if (r.beatmapsetId) {
                            fallbackSkipSet.add(r.beatmapsetId.toString());
                        }
                    });

                    const fallbackRecs = await fetchAndFilterRecs(relaxedMinPP, relaxedMaxPP, fallbackSkipSet, true);
                    
                    // Rellenar con los mapas del fallback relajado
                    for (const candidate of fallbackRecs) {
                        if (finalRecs.length >= 3) break;
                        finalRecs.push(candidate);
                    }
                }

                // Ordenar por popularidad descendente para presentación
                finalRecs.sort((a, b) => b.popularity - a.popularity);

                if (isPPExpanded) {
                    finalRecs.forEach(r => r.isPPExpanded = true);
                }

                await RecommendationModel.recalculateExactPP(finalRecs, customMods, activeGamemode, null, activeServer);

                // ponytail: Filtro post-recalculación para evitar discrepancias groseras con el rango solicitado
                const minAllowed = isDroid ? (minPP * 0.85) : (minPP * 0.75);
                const maxAllowed = maxPP * 1.25;
                const strictlyValid = finalRecs.filter(r => {
                    const usePush = r.pushPP && (r.isChokePusher || (r.pushAcc && r.pushAcc < 0.98));
                    const comparePP = usePush ? r.pushPP : (r.maxPP || 0);
                    return !comparePP || (comparePP >= minAllowed && comparePP <= maxAllowed * 1.35);
                });
                if (strictlyValid.length > 0) {
                    finalRecs = strictlyValid;
                }

                return finalRecs;
            } catch (err) {
                console.error("Error al obtener recomendaciones de base de datos:", err);
                return [];
            }
        }

        currentRecs = await getRecommendations();

        if (isDefaultRun && currentRecs.length > 0) {
            recommendCache.set(cacheKey, {
                recommendations: currentRecs,
                minPP,
                maxPP,
                activeMods,
                preferredMod,
                suggestedMod: activeMods,
                profile,
                style: currentStyle,
                isPPExpanded,
                timestamp: Date.now()
            });
        }
    }

    if (activeServer === 'bancho' && profile && profile.id && linkedUser && linkedUser.osu_id && profile.id.toString() === linkedUser.osu_id.toString()) {
        const apiSupporter = !!profile.is_supporter;
        if (apiSupporter && !hasSupporter) {
            hasSupporter = true;
            const supabase = res.supabaseClient;
            if (supabase) {
                supabase.from('users')
                    .update({ is_supporter: true })
                    .eq('discord_id', message.author.id)
                    .then(() => {})
                    .catch(() => {});
            }
        }
    }

    const skipSet = new Set();
    currentRecs.forEach(c => {
        skipSet.add(c.beatmapId);
        if (c.beatmapsetId) {
            skipSet.add(c.beatmapsetId.toString());
        }
    });

    let params = { minPP, maxPP, mods: activeMods, showPlayed, hasSupporter, style: currentStyle, customUserTag, gamemode: activeGamemode, server: activeServer };
    let embed = doOsuRecommendEmbed(message, profile, currentRecs, params, locale);
    let rows = buildRecommendButtonsRow(params, suggestedMod, currentRecs.length > 0, currentRecs, hasSupporter, locale);

    let sentMessage;
    if (isSlash) {
        sentMessage = await interaction.editReply({
            content: "",
            embeds: [embed],
            components: rows
        });
    } else {
        if (statusMessage) {
            sentMessage = await statusMessage.edit({
                content: "",
                embeds: [embed],
                components: rows
            });
        } else {
            sentMessage = await message.channel.send({
                embeds: [embed],
                components: rows
            });
        }
    }

    isInitialRun = false;

    if (!sentMessage || typeof sentMessage.createMessageComponentCollector !== 'function') {
        return;
    }

    const collector = sentMessage.createMessageComponentCollector({
        filter: btnInt => btnInt.user.id === message.author.id,
        idle: 120000
    });

    async function getRecommendationsForButtons() {
        try {
            totalHotScrapes = 0;
            // Intento 1: Búsqueda ideal
            let finalRecs = await fetchAndFilterRecs(minPP, maxPP, skipSet, false);

            // Intento 2: Búsqueda relajada si faltan recomendaciones
            if (finalRecs.length < 3) {
                const relaxedMinPP = minPP * 0.80;
                const relaxedMaxPP = maxPP * 1.25;

                const fallbackSkipSet = new Set(skipSet);
                finalRecs.forEach(r => {
                    fallbackSkipSet.add(r.beatmapId);
                    if (r.beatmapsetId) {
                        fallbackSkipSet.add(r.beatmapsetId.toString());
                    }
                });

                const fallbackRecs = await fetchAndFilterRecs(relaxedMinPP, relaxedMaxPP, fallbackSkipSet, true);
                for (const candidate of fallbackRecs) {
                    if (finalRecs.length >= 3) break;
                    finalRecs.push(candidate);
                }
            }

            // Ordenar por popularidad descendente para presentación
            finalRecs.sort((a, b) => b.popularity - a.popularity);

            if (isPPExpanded) {
                finalRecs.forEach(r => r.isPPExpanded = true);
            }

            await RecommendationModel.recalculateExactPP(finalRecs, customMods, activeGamemode, null, activeServer);

            // ponytail: Filtro post-recalculación para evitar discrepancias groseras con el rango solicitado
            const minAllowedReroll = isDroid ? (minPP * 0.85) : (minPP * 0.75);
            const maxAllowedReroll = maxPP * 1.25;
            const strictlyValidReroll = finalRecs.filter(r => {
                const usePush = r.pushPP && (r.isChokePusher || (r.pushAcc && r.pushAcc < 0.98));
                const comparePP = usePush ? r.pushPP : (r.maxPP || 0);
                return !comparePP || (comparePP >= minAllowedReroll && comparePP <= maxAllowedReroll * 1.35);
            });
            if (strictlyValidReroll.length > 0) {
                finalRecs = strictlyValidReroll;
            }

            return finalRecs;
        } catch (err) {
            console.error("Error al obtener recomendaciones de botones:", err);
            return [];
        }
    }

    collector.on('collect', async i => {
        try {
            await i.deferUpdate();

            const loadingEmbed = doRecommendLoadingEmbed(embed, locale);
            await i.editReply({ embeds: [loadingEmbed] });

            if (i.customId === 'rec_refresh') {
                // Mantener skipSet
            } else if (i.customId === 'rec_more_pp') {
                minPP *= 1.10;
                maxPP *= 1.10;
                skipSet.clear();
            } else if (i.customId === 'rec_less_pp') {
                minPP *= 0.90;
                maxPP *= 0.90;
                skipSet.clear();
            } else if (i.customId === 'rec_toggle_mods') {
                activeMods = activeMods === "NM" ? (preferredMod === "NM" ? "DT" : preferredMod) : "NM";
                suggestedMod = activeMods === "NM" ? (preferredMod === "NM" ? "DT" : preferredMod) : "NM";
                customMods = activeMods;
                skipSet.clear();
            } else if (i.customId === 'rec_toggle_played') {
                showPlayed = !showPlayed;
                skipSet.clear();
            } else if (i.customId === 'rec_style_aim') {
                currentStyle = 'aim';
                customUserTag = null;
                skipSet.clear();
            } else if (i.customId === 'rec_style_speed') {
                currentStyle = 'speed';
                customUserTag = null;
                skipSet.clear();
            } else if (i.customId === 'rec_style_length') {
                currentStyle = 'length';
                customUserTag = null;
                skipSet.clear();
            } else if (i.customId === 'rec_style_rarezas') {
                currentStyle = 'rarezas';
                customUserTag = null;
                skipSet.clear();
            } else if (i.customId === 'rec_style_tags') {
                currentStyle = 'tags';
                customUserTag = null;
                skipSet.clear();
            } else if (i.customId === 'rec_style_reset') {
                currentStyle = 'standard';
                customUserTag = null;
                skipSet.clear();
            }

            currentRecs = await getRecommendationsForButtons();
            currentRecs.forEach(c => {
                skipSet.add(c.beatmapId);
                if (c.beatmapsetId) {
                    skipSet.add(c.beatmapsetId.toString());
                }
            });

            params = { minPP, maxPP, mods: activeMods, showPlayed, hasSupporter, style: currentStyle, customUserTag, gamemode: activeGamemode, server: activeServer };
            embed = doOsuRecommendEmbed(message, profile, currentRecs, params, locale);
            rows = buildRecommendButtonsRow(params, suggestedMod, currentRecs.length > 0, currentRecs, hasSupporter, locale);

            await i.editReply({
                embeds: [embed],
                components: rows
            });
        } catch (err) {
            console.error("Error al procesar interacción de botones en recommend:", err);
        }
    });

    collector.on('end', async () => {
        try {
            await sentMessage.edit({ components: [] });
        } catch {}
    });

    return;
}

run.alias = {
    "recomendar": {
        "args": ""
    },
    "rec": {
        "args": ""
    }
};

run.description = {
    'header': t('es', 'commands.recommend.header'),
    'body': t('es', 'commands.recommend.body'),
    'usage': t('es', 'commands.recommend.usage')
};

module.exports = { run, description: run.description, preloadDefaultRecommendation, invalidateRecCacheIfPlayed };
