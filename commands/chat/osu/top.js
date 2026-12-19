const { getBeatmap_osu, getUserTopScores, getOsuUser, argsParser, getBeatmap, calculatePP, calculateIfFcPP, ensureNoChokeScores, estimateGlobalRankByPP, estimateCountryRankByPP } = require("../../utils/osu.js");
const { estimateDroidRankByPP } = require("../../../models/osuDroidModel.js");
const { sortScores, hasCustomSort } = require("../../../models/OsuScoreModel.js");

const { doOsuTopSingleEmbed, doOsuTopListEmbed, doOsuTopProgressEmbed } = require("../../../views/osuEmbeds.js");
const { buildPaginationRow, buildTopSingleButtonsRow, formatMods, isDroidScore } = require("../../../views/osuViewHelpers.js");
const { t } = require("../../../utils/i18n.js");

function matchCondition(stars, cond) {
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
            case '>':
                return stars >= (val + 1);
            case '<':
                return stars < val;
            case '>=':
                return stars >= val;
            case '<=':
                return stars < (val + 1);
            case '=':
            case '==':
                return stars >= val && stars < (val + 1);
        }
    }
    return true;
}

async function run(messages, args, options = {}) {
    const { message, res } = messages;
    const locale = message.locale || 'es';

    // Parseamos args
    const parser_res = await argsParser(args, {
        "message": message,
        "res": res,
        "command_function": getUserTopScores,
        "ignoreBeatmap": true
    });

    if (typeof parser_res.fn_response === 'string') return parser_res.fn_response;

    if (!Array.isArray(parser_res.fn_response) || parser_res.fn_response.length === 0) {
        return t(locale, 'top.err_no_scores');
    }
    // Asignar el top PP original a cada score (1-indexed)
    parser_res.fn_response.forEach((score, idx) => {
        score.originalRank = idx + 1;
    });

    let originalScores = parser_res.fn_response;
    let sentMessage = null;

    // ponytail: Soporte de desglose de skills para s.skills -top o s.top -skill con paridad 1:1 sengo-pp
    if (options.isSkillTop || parser_res.parsed_args.skillFilter) {
        const mode = parser_res.parsed_args.gamemode || "osu";
        let selectedSkill = options.requestedSkill || parser_res.parsed_args.skillFilter;
        const { analyzeSkillsBreakdown } = require("../../../models/SkillsModel.js");
        const skillsData = await analyzeSkillsBreakdown(originalScores, mode, {
            force: Boolean(parser_res.parsed_args.force || parser_res.parsed_args.forceUpdate)
        });

        if (!selectedSkill) {
            const keys = skillsData.skillKeys || ['aim', 'speed', 'acc', 'reading'];
            const candidates = keys.map(k => ({ key: k, val: skillsData[k] || 0 }));
            candidates.sort((a, b) => b.val - a.val);
            selectedSkill = candidates[0].key;
        }

        originalScores.forEach(s => {
            const pts = s.skills?.[selectedSkill];
            s.skillPoints = typeof pts === "number" ? pts : 0;
            s.selectedSkill = selectedSkill;
        });

        if (!hasCustomSort(parser_res.parsed_args)) {
            originalScores.sort((a, b) => (b.skillPoints || 0) - (a.skillPoints || 0));
            originalScores.forEach((score, idx) => {
                score.skillRank = idx + 1;
            });
        }

        parser_res.parsed_args.skillInfo = {
            key: selectedSkill,
            avgPoints: skillsData[selectedSkill] || 0
        };
    }

    if (parser_res.parsed_args.nochoke) {
        const originalSorted = [...originalScores].sort((a, b) => (b.pp || 0) - (a.pp || 0));
        let originalTopPP = 0;
        for (let i = 0; i < Math.min(originalSorted.length, 100); i++) {
            originalTopPP += (originalSorted[i].pp || 0) * Math.pow(0.95, i);
        }
        const userProfilePromise = getOsuUser(parser_res.parsed_args).catch(() => null);

        const processStartTime = Date.now();
        let stepStartTime = Date.now();

        const stepTemplates = [
            t(locale, 'top.step_fetch_scores'),
            t(locale, 'top.step_calc_nochoke')
        ];

        const activeSteps = [
            {
                text: stepTemplates[0],
                status: 'success',
                duration: null,
                extra: `(\`${originalScores.length}\` ${t(locale, 'top.plays_unit')})`
            },
            {
                text: stepTemplates[1],
                status: 'loading',
                duration: null,
                extra: `(\`0/${originalScores.length}\` ${t(locale, 'top.maps_unit')})`
            }
        ];

        const updateProgress = async (stepIndex, status, extra = "") => {
            const step = activeSteps[stepIndex];
            if (step) {
                step.status = status;
                if (extra) step.extra = extra;
                if (status === 'success' || status === 'error') {
                    if (step.duration === null) {
                        step.duration = Date.now() - stepStartTime;
                    }
                }
            }

            const totalElapsed = Date.now() - processStartTime;
            const progressEmbed = doOsuTopProgressEmbed(message, activeSteps, totalElapsed, locale);

            try {
                if (!sentMessage) {
                    if (res && typeof res.reply === 'function') {
                        sentMessage = await res.reply({ embeds: [progressEmbed], fetchReply: true });
                    } else {
                        sentMessage = await message.channel.send({ embeds: [progressEmbed] });
                    }
                } else if (typeof sentMessage.edit === 'function') {
                    await sentMessage.edit({ embeds: [progressEmbed] });
                }
            } catch {
                // Silencioso
            }
        };

        // Enviar embed de carga inicial
        await updateProgress(1, 'loading', `(\`0/${originalScores.length}\` mapas)`);
        stepStartTime = Date.now();

        await ensureNoChokeScores(originalScores, parser_res.parsed_args.gamemode, parser_res.parsed_args.ppEngine, async (done, total) => {
            const stepElapsed = Date.now() - stepStartTime;
            const isDone = done === total;
            await updateProgress(1, isDone ? 'success' : 'loading', `(\`${done}/${total}\` mapas) - **${stepElapsed}ms**`);
        });

        originalScores.forEach(score => {
            score.originalPP = score.pp;
            score.originalAccuracy = score.accuracy;
            score.originalRankGrade = score.rank;
            score.originalStats = score.statistics;
            score.originalCombo = score.max_combo;

            if (score.noChoke) {
                score.pp = score.noChoke.pp;
                score.accuracy = score.noChoke.accuracy / 100;
                score.rank = score.noChoke.rank;
                score.statistics = score.noChoke.statistics;
                score.max_combo = score.noChoke.max_combo;
            }
        });
        originalScores.sort((a, b) => (b.pp || 0) - (a.pp || 0));
        originalScores.forEach((score, idx) => {
            score.noChokeRank = idx + 1;
        });

        let simulatedTopPP = 0;
        for (let i = 0; i < Math.min(originalScores.length, 100); i++) {
            simulatedTopPP += (originalScores[i].pp || 0) * Math.pow(0.95, i);
        }

        const osuUser = await userProfilePromise;
        let originalTotalPP = originalTopPP;
        let simulatedTotalPP = simulatedTopPP;

        if (osuUser && osuUser.statistics && typeof osuUser.statistics.pp === 'number') {
            const profilePP = osuUser.statistics.pp;
            const bonusPP = Math.max(0, profilePP - originalTopPP);
            originalTotalPP = profilePP;
            simulatedTotalPP = simulatedTopPP + bonusPP;
        }

        const diffPP = simulatedTotalPP - originalTotalPP;

        const originalGlobalRank = osuUser?.statistics?.global_rank || osuUser?.statistics?.rank?.global || null;
        const originalCountryRank = osuUser?.statistics?.rank?.country ?? osuUser?.statistics?.country_rank ?? null;
        const countryCode = osuUser?.country_code || osuUser?.country?.code || null;
        const gamemode = parser_res.parsed_args.gamemode || "osu";
        const server = osuUser?.server || parser_res.parsed_args.server || "bancho";

        let simulatedGlobalRank = null;
        let simulatedCountryRank = null;

        if (server === 'bancho' || server === 'droid') {
            if (diffPP === 0) {
                simulatedGlobalRank = originalGlobalRank;
                simulatedCountryRank = originalCountryRank;
            } else if (diffPP > 0) {
                const isDroid = server === 'droid';
                const hasCountry = Boolean(countryCode && countryCode !== 'XX');
                const [globalRes, countryRes] = await Promise.allSettled([
                    isDroid
                        ? estimateDroidRankByPP(simulatedTotalPP, 'all', originalGlobalRank)
                        : estimateGlobalRankByPP(simulatedTotalPP, gamemode),
                    hasCountry
                        ? (isDroid
                            ? estimateDroidRankByPP(simulatedTotalPP, countryCode, originalCountryRank)
                            : estimateCountryRankByPP(countryCode, simulatedTotalPP, gamemode, originalCountryRank))
                        : Promise.resolve(null)
                ]);

                if (globalRes.status === 'fulfilled' && globalRes.value) {
                    simulatedGlobalRank = globalRes.value;
                    if (originalGlobalRank && simulatedGlobalRank > originalGlobalRank) {
                        simulatedGlobalRank = originalGlobalRank;
                    }
                }

                if (countryRes.status === 'fulfilled' && countryRes.value) {
                    simulatedCountryRank = countryRes.value;
                    if (originalCountryRank && simulatedCountryRank > originalCountryRank) {
                        simulatedCountryRank = originalCountryRank;
                    }
                }
            }
        }

        const diffGlobalRank = (originalGlobalRank && simulatedGlobalRank) ? (originalGlobalRank - simulatedGlobalRank) : null;
        const diffCountryRank = (originalCountryRank && simulatedCountryRank) ? (originalCountryRank - simulatedCountryRank) : null;

        parser_res.parsed_args.noChokePPSummary = {
            originalPP: originalTotalPP,
            simulatedPP: simulatedTotalPP,
            diffPP: diffPP,
            originalGlobalRank,
            simulatedGlobalRank,
            diffGlobalRank,
            originalCountryRank,
            simulatedCountryRank,
            diffCountryRank,
            countryCode
        };

        if ((options.isSkillTop || parser_res.parsed_args.skillFilter) && !hasCustomSort(parser_res.parsed_args)) {
            originalScores.sort((a, b) => (b.skillPoints || 0) - (a.skillPoints || 0));
            originalScores.forEach((score, idx) => {
                score.skillRank = idx + 1;
            });
        }
    }


    // APLICAR FILTROS SOLICITADOS
    let filtered_scores = originalScores;

    // Helper para extraer acrónimos de mods (soporta objetos { acronym } y strings; oculta CL y RV\d+ salvo petición explícita)
    const extractModAcronyms = (mods, filterStr) => {
        const hasExplicitCL = filterStr.includes("CL");
        const hasExplicitRV = /RV\d*/.test(filterStr);
        return (Array.isArray(mods) ? mods : [])
            .map(m => (typeof m === 'string' ? m : m?.acronym))
            .filter(Boolean)
            .map(a => a.toUpperCase())
            .filter(mod => (hasExplicitCL || mod !== 'CL') && (hasExplicitRV || !/^RV\d+$/.test(mod)));
    };

    // 1. Filtrar por mods exactos (-m)
    if (parser_res.parsed_args.modFilter !== null) {
        const filterStr = parser_res.parsed_args.modFilter.toUpperCase();

        filtered_scores = filtered_scores.filter(score => {
            const filteredScoreAcronyms = extractModAcronyms(score.mods, filterStr);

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

    // 2. Filtrar por mods contenidos (-mx)
    if (parser_res.parsed_args.modContainFilter !== null) {
        const filterStr = parser_res.parsed_args.modContainFilter.toUpperCase();

        const filterChunks = [];
        for (let j = 0; j < filterStr.length; j += 2) {
            filterChunks.push(filterStr.slice(j, j + 2));
        }

        filtered_scores = filtered_scores.filter(score => {
            const filteredScoreAcronyms = extractModAcronyms(score.mods, filterStr);

            if (filterStr === "NM" || filterStr === "NONE") {
                return filteredScoreAcronyms.length === 0;
            }

            return filterChunks.every(mod => filteredScoreAcronyms.includes(mod));
        });
    }

    // 3. Filtrar por nombre de mapa, artista o dificultad (-?)
    if (parser_res.parsed_args.searchFilter !== null) {
        const query = parser_res.parsed_args.searchFilter;
        filtered_scores = filtered_scores.filter(score => {
            const title = (score.beatmapset.title || "").toLowerCase();
            const artist = (score.beatmapset.artist || "").toLowerCase();
            const version = (score.beatmap.version || "").toLowerCase();
            return title.includes(query) || artist.includes(query) || version.includes(query);
        });
    }

    // 4. Filtrar por PP y contar (-g)
    let ppThresholdCount = 0;
    if (parser_res.parsed_args.ppThreshold !== null) {
        const threshold = parser_res.parsed_args.ppThreshold;
        // Filtramos para mostrar solo esas jugadas
        filtered_scores = filtered_scores.filter(score => (score.pp || 0) >= threshold);
        ppThresholdCount = filtered_scores.length;
    }

    // 4b. Hidratar metadatos de beatmaps para osu!droid bajo demanda (solo si se filtra por SR o se ordena por stats del mapa)
    const srFilters = parser_res.parsed_args.srFilters;
    const needsBeatmapStats = Boolean(
        (srFilters && srFilters.length > 0) ||
        parser_res.parsed_args.bpmSort ||
        parser_res.parsed_args.csSort ||
        parser_res.parsed_args.arSort ||
        parser_res.parsed_args.odSort ||
        parser_res.parsed_args.hpSort ||
        parser_res.parsed_args.durationSort
    );

    if (needsBeatmapStats && filtered_scores.length > 0) {
        const OsuScoreModel = require("../../../models/OsuScoreModel.js");
        await OsuScoreModel.hydrateDroidBeatmaps(filtered_scores);
    }

    // 4c. Filtrar por Star Rating / Dificultad (-sr / -diff)
    if (srFilters && srFilters.length > 0) {
        // En osu!droid el SR de la DB/API es el base de Bancho sin mods; calcular SR real de droid antes de filtrar
        const droidForSr = filtered_scores.filter(
            s => (s.user?.server === 'droid' || parser_res.parsed_args.server === 'droid') && s.beatmap?.beatmapset_id && s.beatmap?.id
        );
        if (droidForSr.length > 0) {
            const droidEngine = require("../../../utils/droidDifficultyEngine.js");
            const BeatmapModel = require("../../../models/BeatmapModel.js");
            const fs = require("fs");
            const BATCH_SIZE = 8;
            for (let i = 0; i < droidForSr.length; i += BATCH_SIZE) {
                const batch = droidForSr.slice(i, i + BATCH_SIZE);
                await Promise.all(batch.map(async (score) => {
                    try {
                        const bInfo = score.beatmap;
                        const filePath = await BeatmapModel.downloadBeatmapOsuFile(bInfo.beatmapset_id, bInfo.id, bInfo);
                        if (filePath && fs.existsSync(filePath)) {
                            const osuContent = fs.readFileSync(filePath, 'utf8');
                            const resStars = droidEngine.calculateDroidStars(osuContent, score, String(bInfo.id));
                            if (resStars && resStars.stars > 0) {
                                score._droidStars = resStars.stars;
                                score.beatmap.difficulty_rating = resStars.stars;
                                if (resStars.maxCombo) {
                                    score.beatmap_max_combo = resStars.maxCombo;
                                    score.beatmap.max_combo = resStars.maxCombo;
                                }
                            }
                        }
                    } catch (_) {}
                }));
            }
        }

        filtered_scores = filtered_scores.filter(score => {
            const stars = score._droidStars != null
                ? score._droidStars
                : (score.beatmap?.difficulty_rating ? parseFloat(score.beatmap.difficulty_rating) : 0);
            return srFilters.every(cond => matchCondition(stars, cond));
        });
    }

    // 5. Ordenar según criterios especificados (-r, -c, -acc, -bpm, -cs, -ar, -od, -hp)
    sortScores(filtered_scores, parser_res.parsed_args, parser_res.parsed_args.gamemode || 'osu');

    // Si no quedan jugadas tras aplicar los filtros
    if (filtered_scores.length === 0) {
        const username = parser_res.fn_response[0].user.username;
        let errorMsg = t(locale, 'top.err_no_filtered_scores', { username });
        if (parser_res.parsed_args.modFilter !== null) errorMsg += t(locale, 'top.filter_exact_mods', { val: parser_res.parsed_args.modFilter });
        if (parser_res.parsed_args.modContainFilter !== null) errorMsg += t(locale, 'top.filter_contain_mods', { val: parser_res.parsed_args.modContainFilter });
        if (parser_res.parsed_args.searchFilter !== null) errorMsg += t(locale, 'top.filter_search', { val: parser_res.parsed_args.searchFilter });
        if (parser_res.parsed_args.ppThreshold !== null) errorMsg += t(locale, 'top.filter_pp', { val: parser_res.parsed_args.ppThreshold });
        if (srFilters && srFilters.length > 0) {
            const filterStrings = srFilters.map(f => `${f.op}${f.valStr}`);
            errorMsg += t(locale, 'top.filter_difficulty', { val: filterStrings.join(t(locale, 'general.and')) });
        }
        if (sentMessage && typeof sentMessage.edit === 'function') {
            try {
                await sentMessage.edit({ content: errorMsg, embeds: [] });
                return;
            } catch {
                return errorMsg;
            }
        }
        return errorMsg;
    }

    const total_plays = filtered_scores.length;

    // ----------------------------------------------------
    // Modo 1: Single Play Display (-i <index>)
    // ----------------------------------------------------
    if (parser_res.parsed_args.explicitIndex) {
        let index = parser_res.parsed_args.index || 1;
        let content_msg = '';

        if (index > total_plays) {
            content_msg = t(locale, 'top.warn_max_index', { total: total_plays });
            index = total_plays;
        } else if (index < 1) {
            content_msg = t(locale, 'top.warn_invalid_index');
            index = 1;
        } else {
            content_msg = t(locale, 'top.showing_score_index', { index, total: total_plays });
        }

        const OsuUserModel = require("../../../models/OsuUserModel.js");
        const linkedUser = await OsuUserModel.getLinkedUser(res?.User, message.author.id);
        let currentScoreMode = (linkedUser && linkedUser.preferred_score_mode) ? linkedUser.preferred_score_mode : 'classic';

        if (parser_res.parsed_args.lazerMode) {
            currentScoreMode = 'lazer';
            OsuUserModel.setPreferredScoreMode(message.author.id, 'lazer').catch(() => {});
        } else if (parser_res.parsed_args.stableMode) {
            currentScoreMode = 'classic';
            OsuUserModel.setPreferredScoreMode(message.author.id, 'classic').catch(() => {});
        }

        // Función auxiliar para procesar y construir el embed de un score determinado
        async function processScore(scoreIndex) {
            const score = filtered_scores[scoreIndex - 1];
            if (isDroidScore(score) && score.replay === undefined) {
                const { checkReplayExists } = require("../../../models/osuDroidModel.js");
                score.replay = await checkReplayExists(score.id);
            }
            if (score && score.beatmap) {
                const { setChannelRecentPlayType } = require("../../utils/channelPlayCache.js");
                setChannelRecentPlayType(message.channel.id, score.beatmap.id, currentScoreMode === 'lazer');
            }
            const stats = score.statistics || {};
            const great = stats.great !== undefined ? stats.great : (stats.count_300 || 0);
            const ok = stats.ok !== undefined ? stats.ok : (stats.count_100 || 0);
            const meh = stats.meh !== undefined ? stats.meh : (stats.count_50 || 0);
            const miss = stats.miss !== undefined ? stats.miss : (stats.count_miss || 0);
            const total_hits = great + ok + meh + miss;
            if (!score.beatmap?.id && score.beatmap?.checksum) {
                try {
                    const BeatmapModel = require("../../../models/BeatmapModel.js");
                    const bInfo = await BeatmapModel.lookupBeatmapByMD5(score.beatmap.checksum);
                    if (bInfo) {
                        BeatmapModel.enrichBeatmapMetadata(score.beatmap, bInfo);
                        if (bInfo.beatmapset) {
                            if (!score.beatmapset) score.beatmapset = {};
                            BeatmapModel.enrichBeatmapsetMetadata(score.beatmapset, bInfo.beatmapset);
                        }
                    }
                } catch {}
            }
            let beatmap = null;
            let map = null;
            let maxAttrs = null;
            if (score.beatmap?.id) {
                try {
                    beatmap = await getBeatmap(score.beatmap.id);
                    map = await getBeatmap_osu(score.beatmap.beatmapset_id, score.beatmap.id, beatmap, parser_res.parsed_args.ppEngine);
                    maxAttrs = calculatePP(score, map, "maximo_pp", null, parser_res.parsed_args.ppEngine);
                } catch (_) {}
            }

            let user_pp = score.pp ? score.pp : (map && maxAttrs ? calculatePP(score, map, null, maxAttrs, parser_res.parsed_args.ppEngine).pp : 0);
            let beatmap_max_combo = (beatmap && beatmap.max_combo) || (maxAttrs && maxAttrs.difficulty ? maxAttrs.difficulty.maxCombo : (score.max_combo || 0));

            let pp_fc = null;
            const isFC = score.perfect || (miss === 0 && score.max_combo >= beatmap_max_combo - 2);
            if (!isFC) {
                try {
                    pp_fc = calculateIfFcPP(score, map, maxAttrs, parser_res.parsed_args.ppEngine);
                } catch (err) {
                    console.error("Error calculating pp_fc:", err);
                }
            }

            // ponytail: Motor nativo oficial de dificultad y PP táctil para osu!droid (@rian8337)
            if (score.user?.server === 'droid') {
                try {
                    const droidEngine = require("../../../utils/droidDifficultyEngine.js");
                    const BeatmapModel = require("../../../models/BeatmapModel.js");
                    const fs = require("fs");
                    let bInfo = score.beatmap;
                    if (!bInfo?.id && bInfo?.checksum) {
                        bInfo = await BeatmapModel.lookupBeatmapByMD5(bInfo.checksum);
                        if (bInfo) {
                            BeatmapModel.enrichBeatmapMetadata(score.beatmap, bInfo);
                            if (bInfo.beatmapset) {
                                if (!score.beatmapset) score.beatmapset = {};
                                BeatmapModel.enrichBeatmapsetMetadata(score.beatmapset, bInfo.beatmapset);
                            }
                        }
                    }
                    if (bInfo?.beatmapset_id && bInfo?.id) {
                        const filePath = await BeatmapModel.downloadBeatmapOsuFile(bInfo.beatmapset_id, bInfo.id, bInfo);
                        if (filePath && fs.existsSync(filePath)) {
                            const osuContent = fs.readFileSync(filePath, 'utf8');
                            const droidAttrs = droidEngine.calculateDroidPlayAttributes(osuContent, score, String(bInfo.id));
                            if (droidAttrs) {
                                maxAttrs = droidAttrs.maxAttrs;
                                user_pp = score.pp || droidAttrs.user_pp;
                                pp_fc = droidAttrs.pp_fc;
                                beatmap_max_combo = droidAttrs.beatmap_max_combo;
                                if (score.beatmap) {
                                    score.beatmap.difficulty_rating = droidAttrs.stars;
                                    if (droidAttrs.baseStats) {
                                        if (score.beatmap.cs == null) score.beatmap.cs = droidAttrs.baseStats.cs;
                                        if (score.beatmap.ar == null) score.beatmap.ar = droidAttrs.baseStats.ar;
                                        if (score.beatmap.accuracy == null) score.beatmap.accuracy = droidAttrs.baseStats.od;
                                        if (score.beatmap.hp == null) score.beatmap.hp = droidAttrs.baseStats.hp;
                                        if (score.beatmap.drain == null) score.beatmap.drain = droidAttrs.baseStats.hp;
                                        if (score.beatmap.bpm == null) score.beatmap.bpm = droidAttrs.baseStats.bpm;
                                    }
                                }
                            }
                        }
                    }
                } catch (err) {
                    console.warn("[top] Error calculando PP nativo de osu!droid:", err.message);
                }
            }

            const pre_calculated = {
                "map": map,
                "map_completion": score.passed ? 1.0 : (map.nObjects > 0 ? total_hits / map.nObjects : 0),
                "maxAttrs": maxAttrs,
                "pp": user_pp,
                "beatmap_max_combo": beatmap_max_combo,
                "pp_fc": pp_fc
            };

            try {
                return await doOsuTopSingleEmbed(message, score, pre_calculated, scoreIndex, total_plays, parser_res.parsed_args, ppThresholdCount, locale, currentScoreMode);
            } finally {
                if (map) try { map.free(); } catch (_) {}
            }
        }

        const initialEmbed = await processScore(index);

        const getSingleButtonsRow = (curr, max, scoreObj, renderDisabled = false) => {
            return buildTopSingleButtonsRow(curr, max, scoreObj, renderDisabled, currentScoreMode);
        };

        let sent_message;
        if (sentMessage && typeof sentMessage.edit === 'function') {
            try {
                sent_message = await sentMessage.edit({
                    content: content_msg,
                    embeds: [initialEmbed],
                    components: getSingleButtonsRow(index, total_plays, filtered_scores[index - 1])
                });
            } catch {
                sent_message = await message.channel.send({
                    content: content_msg,
                    embeds: [initialEmbed],
                    components: getSingleButtonsRow(index, total_plays, filtered_scores[index - 1])
                });
            }
        } else {
            sent_message = await message.channel.send({
                content: content_msg,
                embeds: [initialEmbed],
                components: getSingleButtonsRow(index, total_plays, filtered_scores[index - 1])
            });
        }

        const filter = btnInt => btnInt.user.id === message.author.id;
        const collector = sent_message.createMessageComponentCollector({
            filter,
            idle: 30000
        });

        collector.on('collect', async i => {
            try {
                if (i.customId === 'top_render') {
                    const currentScore = filtered_scores[index - 1];
                    const isDroid = isDroidScore(currentScore);
                    try {
                        const updatedComponents = getSingleButtonsRow(index, total_plays, currentScore, true);
                        if (typeof i.update === 'function') {
                            await i.update({ components: updatedComponents });
                        } else {
                            await i.deferUpdate();
                        }
                    } catch (err) {
                        console.error("Error al deshabilitar el botón de render en top:", err);
                        try { await i.deferUpdate(); } catch {}
                    }

                    if (isDroid) {
                        const username = currentScore.user?.username || parser_res.parsed_args.username?.[0] || 'Usuario';
                        const infoMsg = await i.channel.send(t(locale, 'render_droid.preparing', { username }));
                        try {
                            const osuDroidModel = require('../../../models/osuDroidModel.js');
                            const renderCmd = require('./render.js');
                            const replayBuffer = await osuDroidModel.downloadReplay(currentScore.id);
                            const mockMessages = {
                                message: {
                                    author: i.user,
                                    guild: i.guild,
                                    locale,
                                    channel: {
                                        id: i.channel?.id,
                                        send: async (options) => {
                                            try { await infoMsg.delete(); } catch {}
                                            return await i.channel.send(options);
                                        },
                                        sendTyping: async () => {}
                                    }
                                }
                            };
                            await renderCmd.startDroidRenderFlow(mockMessages, replayBuffer, `droid_${currentScore.id}.odr`, {}, locale);
                        } catch (err) {
                            console.error("Error al encolar render de osu!droid desde top:", err);
                            await infoMsg.edit(err.isCooldownError ? `⏳ ${err.message}` : `❌ **Error:** ${t(locale, 'render_droid.err_fetch_replay')}`).catch(() => {});
                        }
                        return;
                    }

                    const infoMsg = await i.channel.send(`📥 **[o!rdr]** Preparando renderizado para la jugada de **${currentScore.user?.username || 'Usuario'}**...`);
                    
                    try {
                        const OsuUserModel = require('../../../models/OsuUserModel.js');
                        const scoreId = currentScore.id;
                        const replayBuffer = await OsuUserModel.downloadReplay(scoreId, currentScore.mode || parser_res.parsed_args?.gamemode || 'osu');
                        
                        const renderCmd = require('./render.js');
                        const mockMessages = {
                            message: {
                                author: i.user,
                                locale: locale,
                                channel: {
                                    send: async (options) => {
                                        try { await infoMsg.delete(); } catch {}
                                        return await i.channel.send(options);
                                    },
                                    sendTyping: async () => {}
                                }
                            }
                        };
                        
                        let beatmapInfo = null;
                        try {
                            beatmapInfo = await getBeatmap(currentScore.beatmap.id);
                        } catch (err) {
                            console.warn("[top_render] No se pudo obtener metadatos adicionales del beatmap:", err.message);
                        }

                        const username = currentScore.user?.username || parser_res.parsed_args.username?.[0] || 'Usuario';
                        const artist = currentScore.beatmapset?.artist || beatmapInfo?.beatmapset?.artist || '';
                        const title = currentScore.beatmapset?.title || beatmapInfo?.beatmapset?.title || '';
                        const version = currentScore.beatmap?.version || beatmapInfo?.version || '';
                        const stars = (currentScore.beatmap?.difficulty_rating || beatmapInfo?.difficulty_rating)
                            ? ` (${(currentScore.beatmap?.difficulty_rating || beatmapInfo?.difficulty_rating).toFixed(2)}★)`
                            : '';
                        const modsString = currentScore.mods && currentScore.mods.length > 0 ? ` +${formatMods(currentScore.mods, currentScore)}` : '';
                        const accuracy = currentScore.accuracy ? ` | Accuracy: ${(currentScore.accuracy * 100).toFixed(2)}%` : '';
                        const customDescription = `${username} on ${artist} - ${title} [${version}]${stars}${modsString}${accuracy}`;

                        await renderCmd.startRenderFlow(
                            mockMessages,
                            replayBuffer,
                            `recent_${scoreId}.osr`,
                            { skin: 'default', resolution: '1280x720', skinSpecified: false, customDescription },
                            locale
                        );
                        
                    } catch (err) {
                        console.error("Error al descargar replay de Top Play:", err);
                        await infoMsg.edit(err.isCooldownError ? `❌ ${err.message}` : `❌ **Error:** ${t(locale, 'render.err_fetch_replay')}`);
                    }
                    return;
                }

                await i.deferUpdate();

                if (i.customId.startsWith('top_toggle_score_')) {
                    currentScoreMode = currentScoreMode === 'classic' ? 'lazer' : 'classic';
                    await OsuUserModel.setPreferredScoreMode(message.author.id, currentScoreMode);
                    const currentMapId = filtered_scores[index - 1]?.beatmap?.id;
                    if (currentMapId) {
                        const { setChannelRecentPlayType } = require("../../utils/channelPlayCache.js");
                        setChannelRecentPlayType(message.channel.id, currentMapId, currentScoreMode === 'lazer');
                    }
                } else if (i.customId === 'top_first') {
                    index = 1;
                } else if (i.customId === 'top_prev') {
                    index = Math.max(1, index - 1);
                } else if (i.customId === 'top_next') {
                    index = Math.min(total_plays, index + 1);
                } else if (i.customId === 'top_last') {
                    index = total_plays;
                }

                content_msg = t(locale, 'top.showing_score_index', { index, total: total_plays });
                const embed = await processScore(index);

                await i.editReply({
                    content: content_msg,
                    embeds: [embed],
                    components: getSingleButtonsRow(index, total_plays, filtered_scores[index - 1])
                });
            } catch (err) {
                console.error("Error al navegar single top score:", err);
            }
        });

        collector.on('end', async () => {
            try {
                await sent_message.edit({ components: [] });
            } catch {}
        });

        return;
    }

    // ----------------------------------------------------
    // Modo 2: List Mode Display (Por defecto, paginación con -p)
    // ----------------------------------------------------
    let page = parser_res.parsed_args.page || 1;
    const max_pages = Math.ceil(total_plays / 5);
    if (page > max_pages) page = max_pages;
    if (page < 1) page = 1;

    let startIndex = (page - 1) * 5;

    async function getListStars(chunk) {
        // Consultar en lote la información de ranked_beatmaps para los mapas del chunk que aún no tengan max_combo
        const missingComboIds = chunk
            .filter(s => s.beatmap?.id && !s.beatmap?.max_combo && !s.beatmap_max_combo)
            .map(s => s.beatmap.id);

        if (missingComboIds.length > 0) {
            try {
                const BeatmapModel = require("../../../models/BeatmapModel.js");
                const dbBeatmaps = await BeatmapModel.batchGetBeatmaps(missingComboIds);
                const mapById = new Map(dbBeatmaps.map(b => [b.id, b]));
                for (const score of chunk) {
                    if (score.beatmap?.id && mapById.has(score.beatmap.id)) {
                        const dbMap = mapById.get(score.beatmap.id);
                        if (dbMap.max_combo) {
                            score.beatmap_max_combo = dbMap.max_combo;
                            if (score.beatmap) score.beatmap.max_combo = dbMap.max_combo;
                        }
                    }
                }
            } catch (_) {}
        }

        return Promise.all(chunk.map(async (score) => {
            const rulesetMap = { 0: 'osu', 1: 'taiko', 2: 'fruits', 3: 'mania' };
            const targetMode = score.mode || (score.ruleset_id !== undefined ? rulesetMap[score.ruleset_id] : null) || parser_res.parsed_args.gamemode || score.beatmap?.mode || 'osu';
            const isDroid = score.user?.server === 'droid' || parser_res.parsed_args.server === 'droid';

            if (!isDroid && score.mods.length === 0 && score.beatmap?.mode === targetMode && score.beatmap?.difficulty_rating && (score.beatmap_max_combo || score.beatmap?.max_combo)) {
                return score.beatmap.difficulty_rating;
            }

            if (isDroid) {
                if (score._droidStars != null) return score._droidStars;
                try {
                    const droidEngine = require("../../../utils/droidDifficultyEngine.js");
                    const BeatmapModel = require("../../../models/BeatmapModel.js");
                    const fs = require("fs");
                    let bInfo = score.beatmap;
                    if (!bInfo?.id && bInfo?.checksum) {
                        bInfo = await BeatmapModel.lookupBeatmapByMD5(bInfo.checksum);
                    }
                    if (bInfo?.beatmapset_id && bInfo?.id) {
                        const filePath = await BeatmapModel.downloadBeatmapOsuFile(bInfo.beatmapset_id, bInfo.id, bInfo);
                        if (filePath && fs.existsSync(filePath)) {
                            const osuContent = fs.readFileSync(filePath, 'utf8');
                            const droidAttrs = droidEngine.calculateDroidPlayAttributes(osuContent, score, String(bInfo.id));
                            if (droidAttrs) {
                                if (droidAttrs.beatmap_max_combo) {
                                    score.beatmap_max_combo = droidAttrs.beatmap_max_combo;
                                    if (score.beatmap) score.beatmap.max_combo = droidAttrs.beatmap_max_combo;
                                }
                                return droidAttrs.stars;
                            }
                        }
                    }
                } catch (_) {}
                return score.beatmap?.difficulty_rating || 0;
            }

            if (!score.beatmap?.id) {
                if (score.beatmap?.checksum) {
                    try {
                        const BeatmapModel = require("../../../models/BeatmapModel.js");
                        const bInfo = await BeatmapModel.lookupBeatmapByMD5(score.beatmap.checksum);
                        if (bInfo) {
                            BeatmapModel.enrichBeatmapMetadata(score.beatmap, bInfo);
                            if (bInfo.beatmapset) {
                                if (!score.beatmapset) score.beatmapset = {};
                                BeatmapModel.enrichBeatmapsetMetadata(score.beatmapset, bInfo.beatmapset);
                            }
                            if (bInfo.max_combo) {
                                score.beatmap_max_combo = bInfo.max_combo;
                                if (score.beatmap) score.beatmap.max_combo = bInfo.max_combo;
                            }
                        }
                    } catch {}
                }
                return score.beatmap?.difficulty_rating || 0;
            }
            try {
                const beatmap = await getBeatmap(score.beatmap.id);
                const map = await getBeatmap_osu(score.beatmap.beatmapset_id, score.beatmap.id, beatmap, parser_res.parsed_args.ppEngine);
                const maxAttrs = calculatePP(score, map, "maximo_pp", null, parser_res.parsed_args.ppEngine);
                const stars = maxAttrs.stars || (maxAttrs.difficulty ? maxAttrs.difficulty.stars : score.beatmap.difficulty_rating);
                const maxCombo = maxAttrs.difficulty?.maxCombo || maxAttrs.maxCombo;
                if (maxCombo) {
                    score.beatmap_max_combo = maxCombo;
                    if (score.beatmap) score.beatmap.max_combo = maxCombo;
                }
                map.free();
                return stars;
            } catch {
                return score.beatmap?.difficulty_rating || 0;
            }
        }));
    }

    const initialChunk = filtered_scores.slice(startIndex, startIndex + 5);
    const initialStars = await getListStars(initialChunk);
    const initialListEmbed = await doOsuTopListEmbed(message, parser_res.parsed_args, initialChunk, startIndex, total_plays, ppThresholdCount, initialStars, locale);

    const getListButtonsRow = (start, total) => {
        return buildPaginationRow({ prefix: 'rsl', current: start, total, pageSize: 5 });
    };

    let sent_message;
    if (sentMessage && typeof sentMessage.edit === 'function') {
        try {
            sent_message = await sentMessage.edit({
                content: null,
                embeds: [initialListEmbed],
                components: [getListButtonsRow(startIndex, total_plays)]
            });
        } catch {
            sent_message = await message.channel.send({
                embeds: [initialListEmbed],
                components: [getListButtonsRow(startIndex, total_plays)]
            });
        }
    } else {
        sent_message = await message.channel.send({
            embeds: [initialListEmbed],
            components: [getListButtonsRow(startIndex, total_plays)]
        });
    }

    const filter = btnInt => btnInt.user.id === message.author.id;
    const collector = sent_message.createMessageComponentCollector({
        filter,
        idle: 60000
    });

    collector.on('collect', async i => {
        try {
            await i.deferUpdate();

            if (i.customId === 'rsl_first') {
                startIndex = 0;
            } else if (i.customId === 'rsl_prev') {
                startIndex = Math.max(0, startIndex - 5);
            } else if (i.customId === 'rsl_next') {
                startIndex = startIndex + 5;
            } else if (i.customId === 'rsl_last') {
                startIndex = Math.floor((total_plays - 1) / 5) * 5;
            }

            const chunk = filtered_scores.slice(startIndex, startIndex + 5);
            const stars = await getListStars(chunk);
            const embed = await doOsuTopListEmbed(message, parser_res.parsed_args, chunk, startIndex, total_plays, ppThresholdCount, stars, locale);

            await i.editReply({
                embeds: [embed],
                components: [getListButtonsRow(startIndex, total_plays)]
            });
        } catch (err) {
            console.error("Error al navegar la lista de mejores scores:", err);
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
    "maniatop" : {
        "args" : "-mania"
    },
    "ctbtop" : {
        "args" : "-ctb"
    },
    "taikotop" : {
        "args" : "-taiko"
    },
    "osutop" : {
        "args" : ""
    },
}

run.description = {
    'header' : t('es', 'commands.top.header'),
    'body' : t('es', 'commands.top.body'),
    'usage' : t('es', 'commands.top.usage')
}

module.exports = { run, "description": run.description }