const { getBeatmap_osu, saveUserscore, getUserRecentScores, argsParser, getBeatmap, calculatePP, calculateIfFcPP, calculateMapCompletion } = require("../../utils/osu.js");
const { t } = require("../../../utils/i18n.js");

const { doOsuEmbed, doOsuListEmbed } = require("../../../views/osuEmbeds.js");
const { buildPaginationRow, buildRecentButtonsRow, formatMods, isDroidScore } = require("../../../views/osuViewHelpers.js");

async function run(messages, args) {
    const { message, res, interaction } = messages;
    const locale = message.locale || 'es';

    const OsuUserModel = require("../../../models/OsuUserModel.js");
    // ponytail: lanzar getLinkedUser y argsParser en paralelo para no sumar el RTT de Supabase antes de consultar Bancho
    const [linkedUser, parser_res] = await Promise.all([
        OsuUserModel.getLinkedUser(res?.User, message.author.id),
        argsParser(args, {
            "message": message,
            "res": res,
            "command_function": getUserRecentScores,
            "ignoreBeatmap": true
        })
    ]);
    let currentScoreMode = (linkedUser && linkedUser.preferred_score_mode) ? linkedUser.preferred_score_mode : 'classic';

    if (typeof parser_res.fn_response === 'string') return parser_res.fn_response;

    
    if (parser_res.parsed_args.lazerMode) {
        currentScoreMode = 'lazer';
        OsuUserModel.setPreferredScoreMode(message.author.id, 'lazer').catch(() => {});
    } else if (parser_res.parsed_args.stableMode) {
        currentScoreMode = 'classic';
        OsuUserModel.setPreferredScoreMode(message.author.id, 'classic').catch(() => {});
    }
    
    if (!Array.isArray(parser_res.fn_response) || parser_res.fn_response.length === 0) {
        return t(locale, 'recent.err_no_scores');
    }

    const OsuScoreModel = require("../../../models/OsuScoreModel.js");
    const rawUsername = parser_res.fn_response[0]?.user?.username || parser_res.parsed_args.username?.[0] || '';

    // Detectar flag de -rework / -rew en s.rs
    const isRework = parser_res.parsed_args.reworkMode || parser_res.parsed_args.reworkQuery !== null || args.some(arg => typeof arg === 'string' && (arg.toLowerCase().startsWith('-rework') || arg.toLowerCase().startsWith('-rew')));

    // ponytail: comprobar snipes en segundo plano sobre las jugadas reales antes de filtrar
    try {
        const playsToCheck = parser_res.fn_response.slice(0, 5);
        for (const play of playsToCheck) {
            if (play.user?.server !== 'droid' && play.beatmap?.id) {
                const sniperUsername = play.user?.username || parser_res.parsed_args.username?.[0] || 'Desconocido';
                OsuScoreModel.checkAndRecordRealtimeSnipe(play, sniperUsername).catch(err => {
                    console.error("[RS-BACKGROUND-SNIPE] Error al comprobar snipe en segundo plano:", err);
                });
            }
        }
    } catch (err) {
        console.error("[RS-BACKGROUND-SNIPE] Error crítico iniciando comprobación de snipes:", err);
    }

    // Hidratar metadatos de beatmaps para osu!droid bajo demanda si se filtra por SR o se ordena por stats del mapa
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
    if (needsBeatmapStats) {
        await OsuScoreModel.hydrateDroidBeatmaps(parser_res.fn_response);
    }

    // Aplicar filtros de consulta (-p, -m, -mx, -?, -g, -sr/-diff)
    const filterPass = parser_res.parsed_args.filterPass;
    const hasQueryFilters = Boolean(
        parser_res.parsed_args.modFilter !== null ||
        parser_res.parsed_args.modContainFilter !== null ||
        parser_res.parsed_args.searchFilter !== null ||
        parser_res.parsed_args.ppThreshold !== null ||
        (srFilters && srFilters.length > 0)
    );

    if (filterPass || hasQueryFilters) {
        parser_res.fn_response = OsuScoreModel.filterScores(parser_res.fn_response, parser_res.parsed_args);
    }

    if (parser_res.fn_response.length === 0) {
        if (filterPass && !hasQueryFilters) {
            return t(locale, 'recent.err_no_scores_pass');
        }
        let errorMsg = t(locale, 'recent.err_no_filtered_scores', { username: rawUsername });
        if (filterPass) errorMsg += t(locale, 'recent.filter_pass');
        if (parser_res.parsed_args.modFilter !== null) errorMsg += t(locale, 'top.filter_exact_mods', { val: parser_res.parsed_args.modFilter });
        if (parser_res.parsed_args.modContainFilter !== null) errorMsg += t(locale, 'top.filter_contain_mods', { val: parser_res.parsed_args.modContainFilter });
        if (parser_res.parsed_args.searchFilter !== null) errorMsg += t(locale, 'top.filter_search', { val: parser_res.parsed_args.searchFilter });
        if (parser_res.parsed_args.ppThreshold !== null) errorMsg += t(locale, 'top.filter_pp', { val: parser_res.parsed_args.ppThreshold });
        if (srFilters && srFilters.length > 0) {
            const filterStrings = srFilters.map(f => `${f.op}${f.valStr}`);
            errorMsg += t(locale, 'top.filter_difficulty', { val: filterStrings.join(t(locale, 'general.and')) });
        }
        return errorMsg;
    }

    // Ordenamiento personalizado (-acc, -c, -bpm, -cs, -ar, -od, -hp, -dur, -r, -rev) cuando no se pide -b
    if (!parser_res.parsed_args.bestSort && (OsuScoreModel.hasCustomSort(parser_res.parsed_args) || parser_res.parsed_args.reverseSort)) {
        OsuScoreModel.sortScores(parser_res.fn_response, parser_res.parsed_args, parser_res.parsed_args.gamemode || 'osu');
    }

    if (parser_res.parsed_args.bestSort && Array.isArray(parser_res.fn_response) && parser_res.fn_response.length > 0) {
        let loading_msg;
        try {
            loading_msg = await message.channel.send(t(locale, 'recent.sorting_loading'));
        } catch (e) {
            console.error("Error al enviar mensaje temporal en rs -b:", e);
        }

        for (let i = 0; i < parser_res.fn_response.length; i++) {
            const score = parser_res.fn_response[i];
            if (score.pp !== null && score.pp !== undefined) {
                score.calculatedPP = score.pp;
                continue;
            }
            if (!score.beatmap?.id) {
                score.calculatedPP = score.pp || 0;
                continue;
            }
            try {
                const beatmap = await getBeatmap(score.beatmap.id);
                const map = await getBeatmap_osu(score.beatmap.beatmapset_id, score.beatmap.id, beatmap);
                const maxAttrs = calculatePP(score, map, "maximo_pp");
                const user_pp = calculatePP(score, map, null, maxAttrs).pp;
                score.calculatedPP = user_pp || 0;
                map.free();
            } catch (err) {
                console.error(`Error calculando PP para score en map ${score.beatmap.id}:`, err);
                score.calculatedPP = 0;
            }
        }

        // Ordenar por PP de mayor a menor
        parser_res.fn_response.sort((a, b) => {
            const ppA = a.calculatedPP !== undefined ? a.calculatedPP : (a.pp || 0);
            const ppB = b.calculatedPP !== undefined ? b.calculatedPP : (b.pp || 0);
            return ppB - ppA;
        });

        if (loading_msg && typeof loading_msg.delete === 'function') {
            const isMocked = message.channel.send.toString().includes("editReply");
            if (!isMocked) {
                try {
                    await loading_msg.delete();
                } catch {}
            }
        }
    }

    const total_plays = parser_res.fn_response.length;

    // Interceptamos si se activa el modo de lista (-l)
    if (parser_res.parsed_args.listMode) {
        let startIndex = 0;
        const initialListEmbed = await doOsuListEmbed(message, parser_res.parsed_args, parser_res.fn_response.slice(startIndex, startIndex + 5), startIndex, total_plays, null, locale);

        const getListButtonsRow = (start, total) => {
            return buildPaginationRow({ prefix: 'rsl', current: start, total, pageSize: 5 });
        };

        const sent_message = await message.channel.send({
            embeds: [initialListEmbed],
            components: [getListButtonsRow(startIndex, total_plays)]
        });

        // Función para procesar secuencialmente el chunk en segundo plano y actualizar UX
        const processChunk = async (msg_obj, start) => {
            const chunk = parser_res.fn_response.slice(start, start + 5);
            
            for (let i = 0; i < chunk.length; i++) {
                const score = chunk[i];
                const globalIndex = start + i + 1;

                if (score.calculatedPP !== undefined) continue;

                // Actualizar footer para la play actual si seguimos en la misma página
                if (start === startIndex) {
                    const tempEmbed = await doOsuListEmbed(message, parser_res.parsed_args, chunk, start, total_plays, globalIndex, locale);
                    try {
                        await msg_obj.edit({ embeds: [tempEmbed] });
                    } catch {}
                }

                const stats = score.statistics || {};
                const great = stats.great !== undefined ? stats.great : (stats.count_300 || 0);
                const ok = stats.ok !== undefined ? stats.ok : (stats.count_100 || 0);
                const meh = stats.meh !== undefined ? stats.meh : (stats.count_50 || 0);
                const miss = stats.miss !== undefined ? stats.miss : (stats.count_miss || 0);
                const perfect = stats.perfect !== undefined ? stats.perfect : (stats.count_geki || 0);
                const good = stats.good !== undefined ? stats.good : (stats.count_katu || 0);
                const total_hits = great + ok + meh + miss;
                let ppVal = score.pp;
                let starsVal = score.beatmap.difficulty_rating;
                let passPercent = 0;

                const isDroid = score.user?.server === 'droid' || parser_res.parsed_args.server === 'droid';
                if (isDroid) {
                    try {
                        const droidEngine = require("../../../utils/droidDifficultyEngine.js");
                        const BeatmapModel = require("../../../models/BeatmapModel.js");
                        const fs = require("fs");
                        let bInfo = score.beatmap;
                        if (!bInfo?.id && bInfo?.checksum) {
                            bInfo = await BeatmapModel.lookupBeatmapByMD5(bInfo.checksum);
                        }
                        if (bInfo) {
                            BeatmapModel.enrichBeatmapMetadata(score.beatmap, bInfo);
                            if (bInfo.beatmapset) {
                                if (!score.beatmapset) score.beatmapset = {};
                                BeatmapModel.enrichBeatmapsetMetadata(score.beatmapset, bInfo.beatmapset);
                            }
                        }
                        if (bInfo?.beatmapset_id && bInfo?.id) {
                            const filePath = await BeatmapModel.downloadBeatmapOsuFile(bInfo.beatmapset_id, bInfo.id, bInfo);
                            if (filePath && fs.existsSync(filePath)) {
                                const osuContent = fs.readFileSync(filePath, 'utf8');
                                const droidAttrs = droidEngine.calculateDroidPlayAttributes(osuContent, score, String(bInfo.id));
                                if (droidAttrs) {
                                    ppVal = score.pp || droidAttrs.user_pp;
                                    starsVal = droidAttrs.stars;
                                    if (score.beatmap) {
                                        score.beatmap.difficulty_rating = droidAttrs.stars;
                                        if (droidAttrs.baseStats) {
                                            if (score.beatmap.cs == null) score.beatmap.cs = droidAttrs.baseStats.cs;
                                            if (score.beatmap.ar == null) score.beatmap.ar = droidAttrs.baseStats.ar;
                                            if (score.beatmap.accuracy == null) score.beatmap.accuracy = droidAttrs.baseStats.od;
                                            if (score.beatmap.hp == null) score.beatmap.hp = droidAttrs.baseStats.hp;
                                            if (score.beatmap.bpm == null) score.beatmap.bpm = droidAttrs.baseStats.bpm;
                                        }
                                    }
                                }
                            }
                        }
                    } catch (err) {
                        console.warn(`[rs-list] Error calculando dificultad nativa de osu!droid para #${globalIndex}:`, err.message);
                    }
                } else {
                    try {
                        const beatmap = await getBeatmap(score.beatmap.id);
                        const map = await getBeatmap_osu(score.beatmap.beatmapset_id, score.beatmap.id, beatmap);
                        const maxAttrs = calculatePP(score, map, "maximo_pp");
                        
                        if (!ppVal) {
                            ppVal = calculatePP(score, map, null, maxAttrs).pp;
                        }

                        const beatmap_max_combo = (maxAttrs && maxAttrs.difficulty ? maxAttrs.difficulty.maxCombo : beatmap.max_combo) || 0;
                        const completionRatio = calculateMapCompletion(score, map, beatmap_max_combo, currentScoreMode);
                        passPercent = completionRatio * 100;

                        if (maxAttrs && maxAttrs.difficulty && maxAttrs.difficulty.stars !== undefined) {
                            starsVal = maxAttrs.difficulty.stars;
                        }
                        
                        if (globalIndex === 1) {
                            const pre_calculated = {
                                "map": map,
                                "map_completion": score.passed ? 1.0 : completionRatio,
                                "maxAttrs": maxAttrs,
                                "pp": ppVal,
                                "beatmap_max_combo": beatmap_max_combo
                            };
                            saveUserscore(score, pre_calculated, true).catch(err => console.error("❌ [List-Save] Error al guardar score en segundo plano:", err));
                        }
                        
                        map.free();
                    } catch (err) {
                        console.error(`Error al procesar PP de #${globalIndex}:`, err);
                    }
                }

                score.calculatedPP = ppVal || 0;
                score.calculatedStars = starsVal;
                score.calculatedPassPercent = passPercent;
            }

            // Renderizado final
            if (start === startIndex) {
                const finalEmbed = await doOsuListEmbed(message, parser_res.parsed_args, chunk, start, total_plays, null, locale);
                try {
                    await msg_obj.edit({ embeds: [finalEmbed] });
                } catch {}
            }
        };

        // Iniciamos el cálculo en background para la primera página
        processChunk(sent_message, startIndex);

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

                const chunk = parser_res.fn_response.slice(startIndex, startIndex + 5);
                const embed = await doOsuListEmbed(message, parser_res.parsed_args, chunk, startIndex, total_plays, null, locale);

                await i.editReply({
                    embeds: [embed],
                    components: [getListButtonsRow(startIndex, total_plays)]
                });

                // Lanzar procesamiento en background para la nueva página seleccionada
                processChunk(sent_message, startIndex);
            } catch (err) {
                console.error("Error al navegar la lista de scores recientes:", err);
            }
        });

        collector.on('end', async () => {
            try {
                await sent_message.edit({ components: [] });
            } catch {}
        });

        // Registrar tipo de score en canal e invalidar caché de .rec si aplica
        try {
            const targetScore = parser_res.fn_response[0];
            if (targetScore && targetScore.beatmap?.id) {
                const { setChannelRecentPlayType } = require("../../utils/channelPlayCache.js");
                const isLazer = currentScoreMode === 'lazer';
                setChannelRecentPlayType(message.channel.id, targetScore.beatmap.id, isLazer);

                // Invalidar caché de .rec si el mapa jugado coincide con una recomendación cacheada
                try {
                    const osuUserId = parser_res.parsed_args.username?.[0]?.toString();
                    if (osuUserId) {
                        const { invalidateRecCacheIfPlayed } = require("./recommend.js");
                        const gamemode = parser_res.parsed_args.gamemode || 'osu';
                        invalidateRecCacheIfPlayed(osuUserId, targetScore.beatmap.id, gamemode);
                    }
                } catch {
                    // Silenciar: no debe afectar el flujo principal
                }
            }
        } catch (err) {
            console.error("[RECENT-PLAY] Error al procesar caché de jugada reciente (lista):", err);
        }

        return;
    }
    let index = parser_res.parsed_args.index || 1;
    let content_msg = '';

    if (index > total_plays) {
        content_msg = t(locale, 'recent.index_warning_max', { total: total_plays });
        index = total_plays;
    } else if (index < 1) {
        content_msg = t(locale, 'recent.index_warning_invalid');
        index = 1;
    } else {
        content_msg = t(locale, 'recent.showing_index', { index, total: total_plays });
    }

    // Función auxiliar para procesar y construir el embed de un score determinado
    async function processScore(scoreIndex) {
        const recent_scores = parser_res.fn_response[scoreIndex - 1];
        if (isDroidScore(recent_scores) && recent_scores.replay === undefined) {
            const { checkReplayExists } = require("../../../models/osuDroidModel.js");
            recent_scores.replay = await checkReplayExists(recent_scores.id);
        }
        const isLazer = currentScoreMode === 'lazer';
        const { setChannelRecentPlayType } = require("../../utils/channelPlayCache.js");
        if (recent_scores.beatmap?.id) {
            setChannelRecentPlayType(message.channel.id, recent_scores.beatmap.id, isLazer);
        } else if (recent_scores.beatmap?.checksum) {
            try {
                const BeatmapModel = require("../../../models/BeatmapModel.js");
                const bInfo = await BeatmapModel.lookupBeatmapByMD5(recent_scores.beatmap.checksum);
                if (bInfo) {
                    BeatmapModel.enrichBeatmapMetadata(recent_scores.beatmap, bInfo);
                    if (bInfo.beatmapset) {
                        if (!recent_scores.beatmapset) recent_scores.beatmapset = {};
                        BeatmapModel.enrichBeatmapsetMetadata(recent_scores.beatmapset, bInfo.beatmapset);
                    }
                    setChannelRecentPlayType(message.channel.id, recent_scores.beatmap.id, isLazer);
                }
            } catch (_) {}
        }

        const stats = recent_scores.statistics || {};
        const great = stats.great !== undefined ? stats.great : (stats.count_300 || 0);
        const ok = stats.ok !== undefined ? stats.ok : (stats.count_100 || 0);
        const meh = stats.meh !== undefined ? stats.meh : (stats.count_50 || 0);
        const miss = stats.miss !== undefined ? stats.miss : (stats.count_miss || 0);
        const total_hits = great + ok + meh + miss;

        let beatmap = null;
        let map = null;
        let maxAttrs = null;
        if (recent_scores.beatmap?.id) {
            try {
                beatmap = await getBeatmap(recent_scores.beatmap.id);
                if (beatmap) {
                    const BeatmapModel = require("../../../models/BeatmapModel.js");
                    BeatmapModel.enrichBeatmapMetadata(recent_scores.beatmap, beatmap);
                    if (beatmap.beatmapset) {
                        if (!recent_scores.beatmapset) recent_scores.beatmapset = {};
                        BeatmapModel.enrichBeatmapsetMetadata(recent_scores.beatmapset, beatmap.beatmapset);
                    }
                }
                map = await getBeatmap_osu(recent_scores.beatmap.beatmapset_id, recent_scores.beatmap.id, beatmap);
                maxAttrs = calculatePP(recent_scores, map, "maximo_pp");
            } catch (err) {
                console.warn("[rs] No se pudo calcular PP con rosu-pp:", err.message);
            }
        }

        let user_pp = recent_scores.pp ? recent_scores.pp : (map && maxAttrs ? calculatePP(recent_scores, map, null, maxAttrs).pp : 0);

        let beatmap_max_combo = (maxAttrs && maxAttrs.difficulty ? maxAttrs.difficulty.maxCombo : beatmap?.max_combo) || (recent_scores.max_combo || 0);
        let pp_fc = null;
        const isFC = recent_scores.perfect || (miss === 0 && recent_scores.max_combo >= beatmap_max_combo - 2);

        if (!isFC && map && maxAttrs) {
            try {
                pp_fc = calculateIfFcPP(recent_scores, map, maxAttrs);
            } catch (err) {
                console.error("Error calculating pp_fc:", err);
            }
        }

        // ponytail: Motor nativo oficial de dificultad y PP táctil para osu!droid (@rian8337)
        if (recent_scores.user?.server === 'droid' || parser_res.parsed_args.server === 'droid') {
            try {
                const droidEngine = require("../../../utils/droidDifficultyEngine.js");
                const BeatmapModel = require("../../../models/BeatmapModel.js");
                const fs = require("fs");
                let bInfo = recent_scores.beatmap;
                if (!bInfo?.id && bInfo?.checksum) {
                    bInfo = await BeatmapModel.lookupBeatmapByMD5(bInfo.checksum);
                    if (bInfo) {
                        BeatmapModel.enrichBeatmapMetadata(recent_scores.beatmap, bInfo);
                        if (bInfo.beatmapset) {
                            if (!recent_scores.beatmapset) recent_scores.beatmapset = {};
                            BeatmapModel.enrichBeatmapsetMetadata(recent_scores.beatmapset, bInfo.beatmapset);
                        }
                    }
                }
                if (bInfo?.beatmapset_id && bInfo?.id) {
                    const filePath = await BeatmapModel.downloadBeatmapOsuFile(bInfo.beatmapset_id, bInfo.id, bInfo);
                    if (filePath && fs.existsSync(filePath)) {
                        const osuContent = fs.readFileSync(filePath, 'utf8');
                        const droidAttrs = droidEngine.calculateDroidPlayAttributes(osuContent, recent_scores, String(bInfo.id));
                        if (droidAttrs) {
                            maxAttrs = droidAttrs.maxAttrs;
                            user_pp = recent_scores.pp || droidAttrs.user_pp;
                            pp_fc = droidAttrs.pp_fc;
                            beatmap_max_combo = droidAttrs.beatmap_max_combo;
                            if (recent_scores.beatmap) {
                                recent_scores.beatmap.difficulty_rating = droidAttrs.stars;
                                if (droidAttrs.baseStats) {
                                    if (recent_scores.beatmap.cs == null) recent_scores.beatmap.cs = droidAttrs.baseStats.cs;
                                    if (recent_scores.beatmap.ar == null) recent_scores.beatmap.ar = droidAttrs.baseStats.ar;
                                    if (recent_scores.beatmap.accuracy == null) recent_scores.beatmap.accuracy = droidAttrs.baseStats.od;
                                    if (recent_scores.beatmap.hp == null) recent_scores.beatmap.hp = droidAttrs.baseStats.hp;
                                    if (recent_scores.beatmap.drain == null) recent_scores.beatmap.drain = droidAttrs.baseStats.hp;
                                    if (recent_scores.beatmap.bpm == null) recent_scores.beatmap.bpm = droidAttrs.baseStats.bpm;
                                }
                            }
                        }
                    }
                }
            } catch (err) {
                console.warn("[rs] Error calculando PP nativo de osu!droid:", err.message);
            }
        }

        let reworkCodeUsed = 'master';
        let reworkStarsUsed = null;

        if (isRework && recent_scores.beatmap?.id) {
            try {
                const ReworkModel = require("../../../models/ReworkModel.js");
                const activeModsStr = recent_scores.mods ? (Array.isArray(recent_scores.mods) ? recent_scores.mods.map(m => typeof m === 'string' ? m : (m.acronym || m)).join('') : recent_scores.mods) : '';
                const reworkQuery = parser_res.parsed_args.reworkQuery || "";
                const reworkObj = await ReworkModel.getReworkByQuery(reworkQuery, recent_scores.beatmap.mode || 'osu');
                reworkCodeUsed = reworkObj ? reworkObj.code : 'master';

                const rawAcc = recent_scores.accuracy > 1 ? recent_scores.accuracy : recent_scores.accuracy * 100;

                // 1. PP del score jugado en Rework
                const reworkCalc = await ReworkModel.calculateReworkPPForScoreExact(
                    recent_scores.beatmap.id,
                    activeModsStr,
                    {
                        accuracy: rawAcc,
                        combo: recent_scores.max_combo,
                        count_100: ok,
                        count_50: meh,
                        misses: miss,
                        livePP: user_pp
                    },
                    recent_scores.beatmap.mode || 'osu',
                    reworkCodeUsed
                );
                if (reworkCalc && reworkCalc.pp) {
                    user_pp = reworkCalc.pp;
                }
                if (reworkCalc && reworkCalc.stars) {
                    reworkStarsUsed = reworkCalc.stars;
                }

                // 2. Max PP (100% SS) en Rework
                try {
                    const ssReworkCalc = await ReworkModel.calculateReworkPPForScoreExact(
                        recent_scores.beatmap.id,
                        activeModsStr,
                        {
                            accuracy: 100.0,
                            combo: beatmap_max_combo,
                            count_100: 0,
                            count_50: 0,
                            misses: 0,
                            livePP: maxAttrs ? maxAttrs.pp : 0
                        },
                        recent_scores.beatmap.mode || 'osu',
                        reworkCodeUsed
                    );
                    if (ssReworkCalc && ssReworkCalc.pp) {
                        maxAttrs = {
                            ...maxAttrs,
                            pp: ssReworkCalc.pp
                        };
                    }
                } catch (ssErr) {
                    console.error("Error calculando Rework Max PP:", ssErr.message);
                }

                // 3. If FC PP en Rework (si no fue FC)
                if (!isFC) {
                    try {
                        const totalHits = great + ok + meh + miss;
                        const fcAcc = Math.min(100.0, rawAcc + (totalHits > 0 ? (miss / totalHits) * 100 : 0));
                        const fcReworkCalc = await ReworkModel.calculateReworkPPForScoreExact(
                            recent_scores.beatmap.id,
                            activeModsStr,
                            {
                                accuracy: fcAcc,
                                combo: beatmap_max_combo,
                                count_100: ok,
                                count_50: meh,
                                misses: 0,
                                livePP: pp_fc || user_pp
                            },
                            recent_scores.beatmap.mode || 'osu',
                            reworkCodeUsed
                        );
                        if (fcReworkCalc && fcReworkCalc.pp) {
                            pp_fc = fcReworkCalc.pp;
                        }
                    } catch (fcErr) {
                        console.error("Error calculando Rework If FC PP:", fcErr.message);
                    }
                }
            } catch (reworkErr) {
                console.error("Error al calcular Rework PP para rs -rework:", reworkErr.message);
            }
        }

        const pre_calculated = {
            "map": map,
            "map_completion": recent_scores.passed ? 1.0 : calculateMapCompletion(recent_scores, map, beatmap_max_combo, currentScoreMode),
            "maxAttrs": maxAttrs,
            "pp": user_pp,
            "beatmap_max_combo": beatmap_max_combo,
            "pp_fc": pp_fc,
            "isRework": isRework,
            "reworkCode": reworkCodeUsed,
            "reworkStars": reworkStarsUsed
        };

        if (recent_scores.beatmap?.id) {
            saveUserscore(recent_scores, pre_calculated, true).catch(err => console.error("❌ [RS-Save] Error al guardar score en segundo plano:", err));
        }
        try {
            return await doOsuEmbed(message, recent_scores, pre_calculated, locale, currentScoreMode);
        } finally {
            if (map) try { map.free(); } catch (_) {}
        }
    }

    async function triggerFailStrainEmbed(sentMessageOrInteraction, score, mainEmbed, components, scoreIndex) {
        try {
            const fs = require("fs");
            const path = require("path");

            const stats = score.statistics || {};
            const great = stats.great !== undefined ? stats.great : (stats.count_300 || 0);
            const ok = stats.ok !== undefined ? stats.ok : (stats.count_100 || 0);
            const meh = stats.meh !== undefined ? stats.meh : (stats.count_50 || 0);
            const miss = stats.miss !== undefined ? stats.miss : (stats.count_miss || 0);
            const total_hits = great + ok + meh + miss;

            const beatmap = await getBeatmap(score.beatmap.id);
            const map = await getBeatmap_osu(score.beatmap.beatmapset_id, score.beatmap.id, beatmap);

            const activeModsStr = score.mods && score.mods.length > 0 
                ? score.mods.map(m => m.acronym || m).join('') 
                : '';
            const activeMode = parser_res.parsed_args.gamemode || score.mode || 'osu';

            // Carpeta de caché local
            const cacheDir = path.resolve(__dirname, "../../../db/local/beatmap.osu", String(beatmap.beatmapset_id));
            if (!fs.existsSync(cacheDir)) {
                fs.mkdirSync(cacheDir, { recursive: true });
            }

            // Calcular la duración total ajustada por el multiplicador de velocidad
            const { BeatmapAttributesBuilder } = require("../../../utils/ppEngine.js");
            const attrsBuilder = new BeatmapAttributesBuilder({
                map: map,
                mods: activeModsStr
            });
            const mapAttrs = attrsBuilder.build();
            const speedMultiplier = mapAttrs.clockRate || 1.0;
            const totalLength = Math.floor(beatmap.total_length / speedMultiplier);

            const beatmap_max_combo = beatmap.max_combo || (mapAttrs.maxCombo || 0);
            const failPercent = calculateMapCompletion(score, map, beatmap_max_combo, activeMode);
            const failLabel = `FAIL (${Math.round(failPercent * 100)}%)`;

            // Calcular la posición temporal exacta en el eje X (tiempo) usando hitobjects del archivo .osu
            let failPercentTime = failPercent;
            const osuFilePath = path.join(cacheDir, `${beatmap.id}.osu`);
            if (fs.existsSync(osuFilePath)) {
                try {
                    const osuContent = fs.readFileSync(osuFilePath, 'utf8');
                    const lines = osuContent.split(/\r?\n/);
                    let inHitObjects = false;
                    const times = [];
                    for (const line of lines) {
                        const trimmed = line.trim();
                        if (trimmed === '[HitObjects]') {
                            inHitObjects = true;
                            continue;
                        }
                        if (inHitObjects) {
                            if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
                                break;
                            }
                            if (trimmed === '') continue;
                            const parts = trimmed.split(',');
                            if (parts.length >= 3) {
                                const tVal = parseInt(parts[2], 10);
                                if (!isNaN(tVal)) {
                                    times.push(tVal);
                                }
                            }
                        }
                    }
                    if (times.length > 0) {
                        const failIndex = Math.max(0, Math.min(Math.floor(failPercent * (times.length - 1)), times.length - 1));
                        const failTimeMs = times[failIndex];
                        const totalLengthMs = totalLength * 1000;
                        if (totalLengthMs > 0) {
                            failPercentTime = Math.max(0, Math.min(1, failTimeMs / totalLengthMs));
                        }
                    }
                } catch (err) {
                    console.error("Error al parsear hitobjects del .osu para obtener tiempo de fallo:", err);
                }
            }

            const cacheFileName = `${beatmap.id}_${activeMode}_${activeModsStr || 'nomod'}_fail_${total_hits}.png`;
            const cacheFilePath = path.join(cacheDir, cacheFileName);

            let graphBuffer;
            if (fs.existsSync(cacheFilePath)) {
                graphBuffer = fs.readFileSync(cacheFilePath);
                map.free();
            } else {
                const { generateStrainGraph } = require("../../../utils/strainGraph.js");
                
                try {
                    // Convertir el modo de juego si es necesario
                    const requestedMode = parser_res.parsed_args.gamemode;
                    if (beatmap.mode === 'osu' && requestedMode && requestedMode !== 'osu') {
                        const { GameMode } = require("../../../utils/ppEngine.js");
                        const modeMap = {
                            'osu': GameMode.Osu,
                            'taiko': GameMode.Taiko,
                            'fruits': GameMode.Catch,
                            'mania': GameMode.Mania
                        };
                        if (modeMap[requestedMode] !== undefined) {
                            map.convert(modeMap[requestedMode]);
                        }
                    }

                    graphBuffer = generateStrainGraph(map, activeModsStr, activeMode, totalLength, failPercentTime, failLabel);
                    fs.writeFileSync(cacheFilePath, graphBuffer);
                } finally {
                    map.free();
                }
            }

            // Evitar condiciones de carrera si el usuario ya navegó a otra jugada
            if (scoreIndex !== index) return;

            const { AttachmentBuilder } = require("discord.js");
            const strainsAttachment = new AttachmentBuilder(graphBuffer, { name: 'strains.png' });

            const { doOsuStrainEmbed } = require("../../../views/osuEmbeds.js");
            const { getEmbedColor } = require("../../../views/osuViewHelpers.js");
            const embedColor = getEmbedColor(message);
            const strainEmbed = doOsuStrainEmbed({ embedColor });

            if (typeof sentMessageOrInteraction.editReply === 'function') {
                await sentMessageOrInteraction.editReply({
                    embeds: [mainEmbed, strainEmbed],
                    components,
                    files: [strainsAttachment]
                });
            } else if (interaction && typeof interaction.editReply === 'function') {
                await interaction.editReply({
                    embeds: [mainEmbed, strainEmbed],
                    components,
                    files: [strainsAttachment]
                });
            } else {
                try {
                    await sentMessageOrInteraction.edit({
                        embeds: [mainEmbed, strainEmbed],
                        components,
                        files: [strainsAttachment]
                    });
                } catch (editErr) {
                    if ((editErr.code === 50001 || editErr.status === 403) && interaction && typeof interaction.editReply === 'function') {
                        await interaction.editReply({
                            embeds: [mainEmbed, strainEmbed],
                            components,
                            files: [strainsAttachment]
                        });
                    } else {
                        throw editErr;
                    }
                }
            }
        } catch (err) {
            console.error("Error al generar gráfico de fail-strain en rs:", err);
        }
    }

    // Procesamos la jugada inicial
    const initialEmbed = await processScore(index);
    const targetScore = parser_res.fn_response[index - 1];

    const sent_message = await message.channel.send({
        content: content_msg,
        embeds: [initialEmbed],
        components: buildRecentButtonsRow(index, total_plays, targetScore, false, currentScoreMode)
    });

    if (targetScore && !targetScore.passed) {
        triggerFailStrainEmbed(sent_message, targetScore, initialEmbed, buildRecentButtonsRow(index, total_plays, targetScore, false, currentScoreMode), index);
    }

    const filter = btnInt => btnInt.user.id === message.author.id;
    const collector = sent_message.createMessageComponentCollector({
        filter,
        idle: 30000 // Timeout de 30 segundos inactivo
    });

    collector.on('collect', async i => {
        try {
            if (i.customId === 'rs_render') {
                const currentScore = parser_res.fn_response[index - 1];
                const isDroid = isDroidScore(currentScore);
                
                // Deshabilitar botón de render en el mensaje original para evitar flood
                try {
                    const updatedComponents = buildRecentButtonsRow(index, total_plays, currentScore, true, currentScoreMode);
                    if (typeof i.update === 'function') {
                        await i.update({ components: updatedComponents });
                    } else {
                        await i.deferUpdate();
                    }
                } catch (err) {
                    console.error("Error al deshabilitar el botón de render en rs:", err);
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
                        console.error("Error al encolar render de osu!droid desde rs:", err);
                        await infoMsg.edit(err.isCooldownError ? `⏳ ${err.message}` : `❌ **Error:** ${t(locale, 'render_droid.err_fetch_replay')}`).catch(() => {});
                    }
                    return;
                }
                
                const infoMsg = await i.channel.send(`📥 **[o!rdr]** Preparando renderizado para la jugada de **${currentScore.user?.username || 'Usuario'}**...`);
                
                try {
                    const OsuUserModel = require('../../../models/OsuUserModel.js');
                    const scoreId = currentScore.id;
                    const scoreGamemode = currentScore.mode || parser_res.parsed_args?.gamemode || 'osu';
                    const username = currentScore.user?.username || parser_res.parsed_args.username?.[0] || 'Usuario';
                    
                    let replayBuffer = null;
                    try {
                        replayBuffer = await OsuUserModel.downloadReplay(scoreId, scoreGamemode);
                    } catch (downloadErr) {
                        // Si falló por 404 (replay aún no sincronizado en osu! tras jugarse en Lazer)
                        if (downloadErr.is404 || downloadErr.status === 404) {
                            const delays = [3000, 5000, 7000];
                            for (let attempt = 0; attempt < delays.length; attempt++) {
                                await infoMsg.edit(`⏳ **[o!rdr]** La repetición se está procesando en osu!... Comprobando disponibilidad (${attempt + 1}/${delays.length})...`).catch(() => {});
                                await new Promise(r => setTimeout(r, delays[attempt]));
                                try {
                                    replayBuffer = await OsuUserModel.downloadReplay(scoreId, scoreGamemode);
                                    if (replayBuffer) break;
                                } catch (_) {}
                            }
                        }

                        // Si tras los reintentos rápidos aún no está disponible, iniciar watcher en background
                        if (!replayBuffer) {
                            if (downloadErr.is404 || downloadErr.status === 404) {
                                await infoMsg.edit(t(locale, 'render.replay_processing_watch')).catch(() => {});
                                startReplayBackgroundWatcher({
                                    scoreId,
                                    mode: scoreGamemode,
                                    username,
                                    sentMessage: sent_message,
                                    infoMsg,
                                    locale,
                                    getComponents: (renderDisabled) => buildRecentButtonsRow(index, total_plays, currentScore, renderDisabled, currentScoreMode),
                                    getCurrentScoreId: () => parser_res.fn_response[index - 1]?.id
                                });
                                return;
                            }
                            throw downloadErr;
                        }
                    }

                    // Invocar el flujo de renderizado usando startRenderFlow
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
                        console.warn("[rs_render] No se pudo obtener metadatos adicionales del beatmap:", err.message);
                    }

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
                    console.error("Error al descargar replay de Recent Play:", err);
                    await infoMsg.edit(err.isCooldownError ? `❌ ${err.message}` : `❌ **Error:** ${t(locale, 'render.err_fetch_replay')}`);
                }
                return;
            }

            await i.deferUpdate();

            if (i.customId.startsWith('rs_toggle_score_')) {
                currentScoreMode = currentScoreMode === 'classic' ? 'lazer' : 'classic';
                await OsuUserModel.setPreferredScoreMode(message.author.id, currentScoreMode);
                const currentMapId = parser_res.fn_response[index - 1]?.beatmap?.id;
                if (currentMapId) {
                    const { setChannelRecentPlayType } = require("../../utils/channelPlayCache.js");
                    setChannelRecentPlayType(message.channel.id, currentMapId, currentScoreMode === 'lazer');
                }
            } else if (i.customId === 'rs_oldest') {
                index = total_plays;
            } else if (i.customId === 'rs_older') {
                index = Math.min(total_plays, index + 1);
            } else if (i.customId === 'rs_newer') {
                index = Math.max(1, index - 1);
            } else if (i.customId === 'rs_newest') {
                index = 1;
            }

            const nextScore = parser_res.fn_response[index - 1];
            const embed = await processScore(index);
            const content = t(locale, 'recent.showing_index', { index, total: total_plays });
            const nextComponents = buildRecentButtonsRow(index, total_plays, nextScore, false, currentScoreMode);

            await i.editReply({
                content: content,
                embeds: [embed],
                components: nextComponents,
                files: []
            });

            if (nextScore && !nextScore.passed) {
                triggerFailStrainEmbed(i, nextScore, embed, nextComponents, index);
            }
        } catch (err) {
            console.error("Error al navegar entre scores con botones:", err);
        }
    });

    collector.on('end', async () => {
        try {
            await sent_message.edit({ components: [] });
        } catch (e) {
            // Ignorar si el mensaje original fue borrado
        }
    });

    // Invalidar caché de .rec si el mapa más reciente coincide con una recomendación cacheada
    try {
        const mostRecentScore = parser_res.fn_response[0];
        if (mostRecentScore && mostRecentScore.beatmap) {
            const osuUserId = parser_res.parsed_args.username?.[0]?.toString();
            if (osuUserId) {
                const { invalidateRecCacheIfPlayed } = require("./recommend.js");
                const gamemode = parser_res.parsed_args.gamemode || 'osu';
                invalidateRecCacheIfPlayed(osuUserId, mostRecentScore.beatmap.id, gamemode);
            }
        }
    } catch (err) {
        console.error("[RECENT-REC] Error al invalidar recomendación:", err);
    }

    return;
}

/**
 * Monitorea periódicamente en segundo plano la disponibilidad de la repetición
 * en los servidores de osu! (común para partidas recién enviadas por Lazer).
 * En cuanto el archivo está listo, reactiva el botón de render (🎬) en el mensaje.
 */
function startReplayBackgroundWatcher({ scoreId, mode, username, sentMessage, infoMsg, locale, getComponents, getCurrentScoreId }) {
    const OsuUserModel = require('../../../models/OsuUserModel.js');
    let attempts = 0;
    const maxAttempts = 10; // 10 intentos x 12s = 120s (2 minutos)
    const intervalMs = 12000;

    const interval = setInterval(async () => {
        attempts++;
        try {
            const isReady = await OsuUserModel.checkReplayAvailable(scoreId, mode);
            if (isReady) {
                clearInterval(interval);
                // Si la puntuación actual en el mensaje sigue siendo la misma, habilitar el botón
                if (getCurrentScoreId() === scoreId && sentMessage && typeof sentMessage.edit === 'function') {
                    await sentMessage.edit({ components: getComponents(false) }).catch(() => {});
                }
                if (infoMsg && typeof infoMsg.edit === 'function') {
                    await infoMsg.edit(t(locale, 'render.replay_ready_notice', { username })).catch(() => {});
                    setTimeout(() => { infoMsg.delete().catch(() => {}); }, 15000);
                }
                return;
            }

            if (attempts >= maxAttempts) {
                clearInterval(interval);
                // Si se agotan los intentos, re-habilitar el botón para que el usuario pueda probar manualmente
                if (getCurrentScoreId() === scoreId && sentMessage && typeof sentMessage.edit === 'function') {
                    await sentMessage.edit({ components: getComponents(false) }).catch(() => {});
                }
                if (infoMsg && typeof infoMsg.edit === 'function') {
                    await infoMsg.edit(t(locale, 'render.replay_timeout_notice', { username })).catch(() => {});
                    setTimeout(() => { infoMsg.delete().catch(() => {}); }, 20000);
                }
            }
        } catch (_) {
            // Silenciar error transitorio en comprobación
        }
    }, intervalMs);
}

run.alias = {
	"rm": {
		"args" : "-mania"
	},
	"rc": {
		"args" : "-ctb"
	}, 
	"rt": {
		"args" : "-taiko"
	}, 
	"recent": {
		"args" : ""
	},
	"r": {
		"args" : ""
	}
}

run.flags = ['-?', '-m', '-mx', '-sr', '-g', '-p', '-l', '-b', '-i', '-acc', '-c', '-bpm', '-cs', '-ar', '-od', '-hp', '-dur', '-r', '-rev', '-rework', '-lazer', '-stable'];

run.description = {
    'header': t('es', 'commands.rs.header'),
    'body': t('es', 'commands.rs.body'),
    'usage': t('es', 'commands.rs.usage')
}

module.exports = { run, "description": run.description}