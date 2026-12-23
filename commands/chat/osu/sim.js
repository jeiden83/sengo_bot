const { getBeatmap_osu, findBeatmapInChannel } = require("../../utils/osu.js");
const BeatmapModel = require("../../../models/BeatmapModel.js");
const OsuUserModel = require("../../../models/OsuUserModel.js");
const ppEngine = require("../../../utils/ppEngine.js");
const { v2 } = require('osu-api-extended');
const { doOsuEmbed } = require("../../../views/osuEmbeds.js");
const { t } = require("../../../utils/i18n.js");
const config = require("../../../config.js");

function solveHits({ totalObjects, targetAcc, misses = 0, fixed300 = null, fixed100 = null, fixed50 = null, mode = 'osu' }) {
    const N = totalObjects;
    const nMiss = Math.min(misses, N);
    const H = N - nMiss;

    if (H <= 0) {
        return { count300: 0, count100: 0, count50: 0, misses: N, accuracy: 0 };
    }

    let bestDiff = Infinity;
    let bestResult = { count300: H, count100: 0, count50: 0, misses: nMiss, accuracy: 100 };

    if (targetAcc === null || targetAcc === undefined) {
        let c100 = fixed100 !== null ? fixed100 : 0;
        let c50 = fixed50 !== null ? fixed50 : 0;
        let c300 = fixed300 !== null ? fixed300 : Math.max(0, H - c100 - c50);
        let acc = ((300 * c300 + 100 * c100 + 50 * c50) / (300 * N)) * 100;
        return { count300: c300, count100: c100, count50: c50, misses: nMiss, accuracy: acc };
    }

    const min100 = fixed100 !== null ? fixed100 : 0;
    const max100 = fixed100 !== null ? fixed100 : H;

    for (let c100 = min100; c100 <= max100; c100++) {
        const remainingFor50 = H - c100;
        if (remainingFor50 < 0) continue;

        const min50 = fixed50 !== null ? fixed50 : 0;
        const max50 = fixed50 !== null ? fixed50 : remainingFor50;

        for (let c50 = min50; c50 <= max50; c50++) {
            const c300 = H - c100 - c50;
            if (c300 < 0) continue;
            if (fixed300 !== null && c300 !== fixed300) continue;

            let acc = 0;
            if (mode === 'osu' || mode === 0) {
                acc = ((300 * c300 + 100 * c100 + 50 * c50) / (300 * N)) * 100;
            } else if (mode === 'taiko' || mode === 1) {
                acc = ((c300 + 0.5 * c100) / N) * 100;
            } else {
                acc = ((300 * c300 + 100 * c100 + 50 * c50) / (300 * N)) * 100;
            }

            const diff = Math.abs(acc - targetAcc);
            if (diff < bestDiff) {
                bestDiff = diff;
                bestResult = { count300: c300, count100: c100, count50: c50, misses: nMiss, accuracy: acc };
                if (diff < 0.001) break;
            }
        }
        if (bestDiff < 0.001) break;
    }

    return bestResult;
}

function calculateGrade(accuracy, misses, combo, maxCombo) {
    if (misses === 0 && combo >= maxCombo) {
        if (accuracy >= 100.0) return 'X';
        if (accuracy >= 95.0) return 'S';
        return 'S';
    }
    if (accuracy >= 95.0 && misses === 0) return 'S';
    if (accuracy >= 90.0) return 'A';
    if (accuracy >= 80.0) return 'B';
    if (accuracy >= 70.0) return 'C';
    return 'D';
}

function parseSimArgs(args) {
    const options = {
        beatmapId: null,
        targetUser: null,
        mods: null,
        accuracy: null,
        misses: null,
        combo: null,
        mode: null,
        server: null,
        fixed300: null,
        fixed100: null,
        fixed50: null,
        isFC: false
    };

    const argsList = Array.isArray(args) ? args : String(args || '').split(/\s+/);

    for (let i = 0; i < argsList.length; i++) {
        const arg = argsList[i];
        if (typeof arg !== 'string') continue;
        const clean = arg.trim();
        const lower = clean.toLowerCase();

        // 0. Usuario explícito (-u <usuario> / -user <usuario>)
        if ((lower === '-u' || lower === '-user' || lower === '--user') && i + 1 < argsList.length) {
            options.targetUser = argsList[i + 1].trim();
            i++;
            continue;
        }

        // 1. Beatmap URL o ID directo
        const urlMatch = clean.match(/osu\.ppy\.sh\/b(?:eatmaps)?\/(\d+)/) ||
                         clean.match(/osu\.ppy\.sh\/beatmapsets\/\d+#(?:osu|taiko|fruits|mania)\/(\d+)/);
        if (urlMatch) {
            options.beatmapId = urlMatch[1];
            continue;
        }
        if (/^\d{5,10}$/.test(clean) && !options.beatmapId) {
            options.beatmapId = clean;
            continue;
        }

        // 2. Full Combo Flag (-fc / fc)
        if (lower === '-fc' || lower === 'fc') {
            options.isFC = true;
            continue;
        }

        // 3. Mods (+HDDT / + HDDT / -mods HDDT / -m HDDT)
        if (clean.startsWith('+') && !/^\+\d+$/.test(clean)) {
            let modStr = clean.slice(1).trim();
            if (!modStr && i + 1 < argsList.length && !argsList[i + 1].startsWith('-') && !argsList[i + 1].startsWith('+')) {
                modStr = argsList[++i].trim();
            }
            if (modStr) {
                const sanitized = modStr.toUpperCase().replace(/[^A-Z0-9.()]/g, '');
                options.mods = options.mods ? `${options.mods}${sanitized}` : sanitized;
            }
            continue;
        }
        if ((lower === '-mods' || (lower === '-m' && !/^\d+$/.test(argsList[i + 1] || ''))) && i + 1 < argsList.length) {
            const sanitized = argsList[i + 1].toUpperCase().replace(/[^A-Z0-9.()]/g, '');
            options.mods = options.mods ? `${options.mods}${sanitized}` : sanitized;
            i++;
            continue;
        }

        // 4. Accuracy (-acc 99 / 99% / 99.5%)
        if ((lower === '-acc' || lower === '--acc') && i + 1 < argsList.length) {
            const val = parseFloat(argsList[i + 1].replace('%', ''));
            if (!isNaN(val)) options.accuracy = val;
            i++;
            continue;
        }
        if (/^\d+(?:\.\d+)?%$/.test(clean)) {
            const val = parseFloat(clean.replace('%', ''));
            if (!isNaN(val)) options.accuracy = val;
            continue;
        }

        // 5. Misses (-misses 5 / 5m / 5x)
        if ((lower === '-misses' || lower === '-miss' || lower === '-m') && i + 1 < argsList.length && /^\d+$/.test(argsList[i + 1])) {
            options.misses = parseInt(argsList[i + 1]);
            i++;
            continue;
        }
        if (/^\d+m$/i.test(clean) || /^m\d+$/i.test(clean)) {
            options.misses = parseInt(clean.replace(/m/gi, ''));
            continue;
        }

        // 6. Combo (-combo 500 / 500x / c500 / x500)
        if ((lower === '-combo' || lower === '-c') && i + 1 < argsList.length && /^\d+$/.test(argsList[i + 1])) {
            options.combo = parseInt(argsList[i + 1]);
            i++;
            continue;
        }
        if (/^[xc]\d+$/i.test(clean) || /^\d+x$/i.test(clean)) {
            const val = parseInt(clean.replace(/[xc]/gi, ''));
            if (!isNaN(val)) options.combo = val;
            continue;
        }

        // 7. Modos (-modo CTB / -ctb / -taiko / -mania / -std)
        if ((lower === '-modo' || lower === '-mode') && i + 1 < argsList.length) {
            options.mode = argsList[i + 1].toLowerCase();
            i++;
            continue;
        }
        if (lower === '-ctb' || lower === '-catch' || lower === '-fruits') { options.mode = 'fruits'; continue; }
        if (lower === '-taiko') { options.mode = 'taiko'; continue; }
        if (lower === '-mania') { options.mode = 'mania'; continue; }
        if (lower === '-std' || lower === '-osu') { options.mode = 'osu'; continue; }
        if (['-droid', '--droid', '-osudroid', '--osudroid', '-od', '-odroid'].includes(lower)) { options.server = 'droid'; continue; }
        if (['-bancho', '--bancho'].includes(lower)) { options.server = 'bancho'; continue; }

        // Flags de motor de PP (sengo-pp nativo)
        if (lower === '-sengo' || lower === '--sengo' || lower === '-rust' || lower === '-native') { options.ppEngine = 'sengo'; continue; }
        if (lower.startsWith('-pp=') || lower.startsWith('--pp=')) { options.ppEngine = lower.split('=')[1]?.trim(); continue; }
        if (lower.startsWith('-engine=') || lower.startsWith('--engine=')) { options.ppEngine = lower.split('=')[1]?.trim(); continue; }
        if (lower === '-bench' || lower === '--bench' || lower === '-benchmark' || lower === '--benchmark') { options.ppBenchmark = true; continue; }

        // 8. Hit stats específicos (-n300 300 / -n100 5 / -n50 2)
        if (lower === '-n300' && i + 1 < argsList.length) { options.fixed300 = parseInt(argsList[i + 1]); i++; continue; }
        if (lower === '-n100' && i + 1 < argsList.length) { options.fixed100 = parseInt(argsList[i + 1]); i++; continue; }
        if (lower === '-n50' && i + 1 < argsList.length) { options.fixed50 = parseInt(argsList[i + 1]); i++; continue; }

        // 9. Slash format hits: 300/5/2/1 o parcial x/2/x/1
        if (/^(?:[xX\d]+)\/(?:[xX\d]+)\/(?:[xX\d]+)(?:\/(?:[xX\d]+))?$/.test(clean)) {
            const parts = clean.split('/');
            if (parts[0] !== 'x' && parts[0] !== 'X') options.fixed300 = parseInt(parts[0]);
            if (parts[1] !== 'x' && parts[1] !== 'X') options.fixed100 = parseInt(parts[1]);
            if (parts[2] !== 'x' && parts[2] !== 'X') options.fixed50 = parseInt(parts[2]);
            if (parts.length > 3 && parts[3] !== 'x' && parts[3] !== 'X') options.misses = parseInt(parts[3]);
            continue;
        }
    }

    return options;
}

async function run(messages, args) {
    const { message, res, reply, logger } = messages;
    const locale = message.locale || 'es';

    const simOptions = parseSimArgs(args);

    let repliedMsg = null;
    let targetBeatmapId = simOptions.beatmapId;
    let playFromReply = null;

    if (message.reference && message.reference.messageId) {
        try {
            repliedMsg = await message.channel.messages.fetch(message.reference.messageId);
        } catch (e) {}
    }

    // Si hay un mensaje referenciado (reply)
    if (repliedMsg) {
        const embeds = (repliedMsg.embeds && repliedMsg.embeds.length > 0) ? repliedMsg.embeds : [];
        if (embeds.length > 0) {
            const embed = embeds[0];
            const { parsePlayEmbed } = require("./rework.js");
            playFromReply = parsePlayEmbed(embed);

            // Si es un embed de jugada (s.rs, s.r, s.c)
            if (playFromReply && playFromReply.beatmapId) {
                if (!targetBeatmapId) targetBeatmapId = playFromReply.beatmapId;
                if (!simOptions.mods && playFromReply.mods && playFromReply.mods.length > 0) {
                    simOptions.mods = playFromReply.mods.join('');
                }
                if (simOptions.accuracy === null && playFromReply.accuracy) {
                    simOptions.accuracy = playFromReply.accuracy;
                }

                // Al hacer .sim o .sim fc sobre una play sin especificar misses/combo/hits, simular FC con esa misma acc y sin misses
                const hasExplicitNonFc = simOptions.misses !== null || simOptions.combo !== null ||
                    simOptions.fixed300 !== null || simOptions.fixed100 !== null || simOptions.fixed50 !== null;
                if (simOptions.isFC || !hasExplicitNonFc) {
                    simOptions.misses = 0;
                    simOptions.combo = null; // Se calculará al Max Combo del mapa
                } else {
                    if (simOptions.combo === null && playFromReply.combo) {
                        simOptions.combo = playFromReply.combo;
                    }
                    if (simOptions.misses === null && playFromReply.misses !== undefined) {
                        simOptions.misses = playFromReply.misses;
                    }
                }
            } else if (embed.url) {
                const match = embed.url.match(/osu\.ppy\.sh\/b(?:eatmaps)?\/(\d+)/) ||
                              embed.url.match(/osu\.ppy\.sh\/beatmapsets\/\d+#(?:osu|taiko|fruits|mania)\/(\d+)/);
                if (match && !targetBeatmapId) targetBeatmapId = match[1];
            }
        }
    }

    // Si aún no tenemos ID de mapa, buscar en el canal o mensaje referenciado
    if (!targetBeatmapId) {
        const channelResult = reply
            ? await findBeatmapInChannel(reply, true)
            : await findBeatmapInChannel(message, false);

        if (channelResult && channelResult.beatmap_url) {
            const rawUrl = String(channelResult.beatmap_url);
            const match = rawUrl.match(/b(?:eatmaps)?\/(\d+)/) ||
                          rawUrl.match(/#(?:\w+)\/(\d+)/) ||
                          rawUrl.match(/^(\d+)$/);
            if (match) {
                targetBeatmapId = match[1];
            } else if (!rawUrl.startsWith('set/')) {
                targetBeatmapId = rawUrl;
            }
        }
    }

    if (!targetBeatmapId) {
        return t(locale, 'sim.err_no_map');
    }

    // Obtener información del beatmap desde osu! API
    await OsuUserModel.NewloadToken();
    let beatmapData;
    try {
        beatmapData = await BeatmapModel.getBeatmap(targetBeatmapId);
    } catch (e) {
        try {
            const setDetails = await BeatmapModel.getBeatmapset(targetBeatmapId);
            if (setDetails && setDetails.beatmaps && setDetails.beatmaps.length > 0) {
                targetBeatmapId = setDetails.beatmaps[0].id;
                beatmapData = await BeatmapModel.getBeatmap(targetBeatmapId);
            }
        } catch (e2) {}
    }

    if (!beatmapData || !beatmapData.id) {
        return t(locale, 'sim.err_fetch_map');
    }

    if (!simOptions.server && message.author?.id) {
        const linkedForServer = await OsuUserModel.getLinkedUser(res?.User, message.author.id).catch(() => null);
        if (linkedForServer) {
            simOptions.server = OsuUserModel.resolveDefaultServer(linkedForServer);
        }
    }
    const isDroid = simOptions.server === 'droid';
    const requestedModeStr = isDroid ? 'osu' : (simOptions.mode || beatmapData.mode);

    const rawActiveMods = simOptions.mods || 'NM';
    const cleanActiveMods = rawActiveMods.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const activeModsStr = (cleanActiveMods === '' || cleanActiveMods === 'NM') ? 'NM' : cleanActiveMods;
    const droidModsInput = (rawActiveMods.toUpperCase() === 'NM' || rawActiveMods.trim() === '') ? null : rawActiveMods;

    let beatmapMaxCombo, totalObjects, perfMax, perfSim, perfFC, hitsResult, misses, combo, droidSerializedMods = null;

    if (isDroid) {
        const fs = require('fs');
        const droidEngine = require("../../../utils/droidDifficultyEngine.js");
        const filePath = await BeatmapModel.downloadBeatmapOsuFile(beatmapData.beatmapset_id, beatmapData.id, beatmapData).catch(() => null);
        if (!filePath || !fs.existsSync(filePath)) {
            return t(locale, 'sim.err_fetch_map');
        }
        const osuContent = fs.readFileSync(filePath, 'utf8');
        droidSerializedMods = droidModsInput ? droidEngine.parseMods(droidModsInput).serializeMods() : [];
        const droidBase = droidEngine.calculateDroidMapPerformance(osuContent, droidModsInput, { accuracies: [100] }, String(beatmapData.id));
        beatmapMaxCombo = droidBase.maxCombo || beatmapData.max_combo || 1;
        totalObjects = droidBase.totalObjects || 100;

        misses = simOptions.misses !== null ? simOptions.misses : 0;
        combo = simOptions.combo !== null ? simOptions.combo : (misses === 0 ? beatmapMaxCombo : Math.floor(beatmapMaxCombo * 0.9));

        hitsResult = solveHits({
            totalObjects,
            targetAcc: simOptions.accuracy,
            misses,
            fixed300: simOptions.fixed300,
            fixed100: simOptions.fixed100,
            fixed50: simOptions.fixed50,
            mode: 'osu'
        });

        const droidSim = droidEngine.calculateDroidMapPerformance(osuContent, droidModsInput, {
            accuracies: [100],
            sim: {
                combo,
                n300: hitsResult.count300,
                n100: hitsResult.count100,
                n50: hitsResult.count50,
                misses: hitsResult.misses,
                accuracy: hitsResult.accuracy
            }
        }, String(beatmapData.id));

        const maxPP = droidSim.skillsByAcc[0]?.pp || 0;
        perfMax = { pp: maxPP, stars: droidSim.stars, difficulty: { stars: droidSim.stars, maxCombo: beatmapMaxCombo } };
        perfSim = { pp: droidSim.sim?.pp || 0 };
        perfFC = droidSim.sim?.ppFC != null ? { pp: droidSim.sim.ppFC } : null;
    } else {
        // Cargar archivo .osu con el motor seleccionado
        const engine = ppEngine.getEngine(simOptions.ppEngine);
        let map;
        try {
            map = await getBeatmap_osu(beatmapData.beatmapset_id, beatmapData.id, beatmapData, simOptions.ppEngine);
        } catch (e) {
            console.error("Error al cargar .osu para s.sim:", e.message);
            return t(locale, 'sim.err_fetch_map');
        }

        // Aplicar conversión de modo si fue forzado
        const modeNameMap = {
            'osu': engine.GameMode.Osu,
            'std': engine.GameMode.Osu,
            'taiko': engine.GameMode.Taiko,
            'fruits': engine.GameMode.Catch,
            'ctb': engine.GameMode.Catch,
            'catch': engine.GameMode.Catch,
            'mania': engine.GameMode.Mania
        };
        const activeMode = modeNameMap[requestedModeStr] !== undefined ? modeNameMap[requestedModeStr] : engine.GameMode.Osu;

        let diffAttrs;
        try {
            if (map.mode !== activeMode) {
                map.convert(activeMode);
            }

            // Obtener DifficultyAttributes y Stars con el motor activo
            diffAttrs = new engine.Difficulty({ mods: activeModsStr }).calculate(map);
            beatmapMaxCombo = diffAttrs.maxCombo || beatmapData.max_combo || 1;
            totalObjects = map.nObjects || (beatmapData.count_circles + beatmapData.count_sliders + beatmapData.count_spinners) || 100;
        } finally {
            if (map) try { map.free(); } catch (_) {}
        }

        perfMax = new engine.Performance({ mods: activeModsStr }).calculate(diffAttrs);
        if (diffAttrs && typeof diffAttrs.stars === 'number') {
            perfMax.stars = diffAttrs.stars;
        }

        // Determinar Misses y Combo
        misses = simOptions.misses !== null ? simOptions.misses : 0;
        combo = simOptions.combo !== null ? simOptions.combo : (misses === 0 ? beatmapMaxCombo : Math.floor(beatmapMaxCombo * 0.9));

        // Resolver aciertos (300s, 100s, 50s, acc)
        hitsResult = solveHits({
            totalObjects,
            targetAcc: simOptions.accuracy,
            misses,
            fixed300: simOptions.fixed300,
            fixed100: simOptions.fixed100,
            fixed50: simOptions.fixed50,
            mode: requestedModeStr
        });

        // Calcular Performance de la jugada simulada
        perfSim = new engine.Performance({
            mods: activeModsStr,
            n300: hitsResult.count300,
            n100: hitsResult.count100,
            n50: hitsResult.count50,
            misses: hitsResult.misses,
            combo: combo,
            accuracy: hitsResult.accuracy
        }).calculate(diffAttrs);

        // Calcular Performance si la jugada hubiera sido FC (para mostrar el PP entre paréntesis)
        perfFC = null;
        if (misses > 0 || combo < beatmapMaxCombo) {
            perfFC = new engine.Performance({
                mods: activeModsStr,
                n300: hitsResult.count300 + misses,
                n100: hitsResult.count100,
                n50: hitsResult.count50,
                misses: 0,
                combo: beatmapMaxCombo,
                accuracy: hitsResult.accuracy
            }).calculate(diffAttrs);
        }
    }

    const grade = calculateGrade(hitsResult.accuracy, misses, combo, beatmapMaxCombo);

    // Obtener usuario de Discord / Sengo para mostrar en la autoría
    const authorUser = message.author || { username: 'Jugador', avatarURL: () => 'https://a.ppy.sh/0' };
    const avatarUrl = typeof authorUser.avatarURL === 'function' ? authorUser.avatarURL({ extension: 'png' }) : 'https://a.ppy.sh/0';

    let simUser = null;

    if (simOptions.targetUser) {
        try {
            const fetched = await OsuUserModel.getOsuUser({
                username: [simOptions.targetUser],
                gamemode: requestedModeStr,
                server: isDroid ? 'droid' : 'bancho'
            });
            if (fetched && typeof fetched === 'object') {
                simUser = {
                    username: fetched.username,
                    avatar_url: fetched.avatar_url || avatarUrl,
                    id: fetched.id,
                    server: isDroid ? 'droid' : 'bancho'
                };
            }
        } catch (_) {}
    }

    if (!simUser) {
        try {
            const linkedUser = await OsuUserModel.getLinkedUser(res?.User, message.author?.id);
            if (isDroid && linkedUser && linkedUser.droid_uid) {
                const droidUser = await OsuUserModel.getOsuUser({
                    username: [String(linkedUser.droid_uid)],
                    server: 'droid',
                    gamemode: 'osu'
                }).catch(() => null);
                simUser = {
                    username: droidUser?.username || authorUser.username,
                    avatar_url: droidUser?.avatar_url || avatarUrl,
                    id: droidUser?.id || linkedUser.droid_uid,
                    server: 'droid'
                };
            } else if (!isDroid && linkedUser && linkedUser.osu_id) {
                const osuUser = await OsuUserModel.getOsuUser({
                    username: [linkedUser.osu_id],
                    server: linkedUser.osu_server || 'bancho',
                    gamemode: requestedModeStr
                }).catch(() => null);

                if (osuUser) {
                    simUser = {
                        username: osuUser.username,
                        avatar_url: osuUser.avatar_url || avatarUrl,
                        id: osuUser.id,
                        server: linkedUser.osu_server || 'bancho'
                    };
                } else {
                    simUser = {
                        username: authorUser.username,
                        avatar_url: avatarUrl,
                        id: linkedUser.osu_id,
                        server: linkedUser.osu_server || 'bancho'
                    };
                }
            }
        } catch (_) {}
    }

    if (!simUser) {
        simUser = {
            username: authorUser.username,
            avatar_url: avatarUrl,
            id: null,
            server: isDroid ? 'droid' : 'bancho'
        };
    }

    // Construir estructura idéntica a recent_scores para reusar doOsuEmbed
    const simulatedScores = {
        isSimulated: true,
        user: simUser,
        beatmapset: {
            title: beatmapData.beatmapset.title,
            covers: beatmapData.beatmapset.covers
        },
        beatmap: {
            id: beatmapData.id,
            version: beatmapData.version,
            mode: requestedModeStr,
            status: beatmapData.status,
            cs: beatmapData.cs !== undefined ? beatmapData.cs : 0,
            ar: beatmapData.ar !== undefined ? beatmapData.ar : (beatmapData.accuracy !== undefined ? beatmapData.accuracy : 0),
            accuracy: beatmapData.accuracy !== undefined ? beatmapData.accuracy : (beatmapData.ar !== undefined ? beatmapData.ar : 0),
            drain: beatmapData.drain !== undefined ? beatmapData.drain : (beatmapData.hp !== undefined ? beatmapData.hp : 0),
            hp: beatmapData.hp !== undefined ? beatmapData.hp : (beatmapData.drain !== undefined ? beatmapData.drain : 0),
            bpm: beatmapData.bpm || 0
        },
        accuracy: hitsResult.accuracy / 100,
        max_combo: combo,
        passed: misses === 0 || hitsResult.accuracy > 50,
        rank: grade,
        mods: isDroid
            ? (droidSerializedMods || [])
            : (activeModsStr === 'NM' ? [] : (activeModsStr.match(/.{1,2}/g) || [])),
        ...(isDroid ? { droid_mods: droidSerializedMods || [] } : {}),
        statistics: {
            count_300: hitsResult.count300,
            count_100: hitsResult.count100,
            count_50: hitsResult.count50,
            count_miss: hitsResult.misses,
            great: hitsResult.count300,
            ok: hitsResult.count100,
            meh: hitsResult.count50,
            miss: hitsResult.misses
        },
        ended_at: new Date().toISOString()
    };

    const preCalculated = {
        pp: perfSim.pp,
        pp_fc: perfFC ? perfFC.pp : null,
        beatmap_max_combo: beatmapMaxCombo,
        maxAttrs: perfMax
    };

    const embed = await doOsuEmbed(message, simulatedScores, preCalculated, locale);

    if (reply) {
        reply.reply({ embeds: [embed] });
        return;
    }
    return { embeds: [embed] };
}

run.description = "Simula una jugada en un mapa para calcular su PP.";
run.alias = { "simulate": {} };
run.flags = ['gamemode', 'server', 'beatmap', 'mods'];

module.exports = { run, parseSimArgs, solveHits, description: run.description, alias: run.alias };
