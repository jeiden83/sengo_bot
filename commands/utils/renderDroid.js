// commands/utils/renderDroid.js
// Flujo de renderizado de replays de osu!droid (.odr/.edr) y gestión de skins publicadas.

const { t } = require("../../utils/i18n.js");
const OrdrModel = require("../../models/OrdrModel.js");
const DroidRenderModel = require("../../models/DroidRenderModel.js");
const DroidSkinModel = require("../../models/DroidSkinModel.js");
const StudioModel = require("../../models/StudioModel.js");
const { getSupabaseClient } = require("../../db/database.js");
const studioOpt = require("../../vendor/studio/options.js");
const {
    doDroidQueueEmbed,
    doDroidProgressEmbed,
    doDroidDoneEmbed,
    doDroidErrorEmbed,
    doDroidSkinsListEmbed,
    doDroidStudioEmbed,
    getStudioBaseUrl
} = require("../../views/droidRenderEmbeds.js");

const RENDER_COOLDOWN_MS = 5 * 60 * 1000;
const DROID_POLL_MS = 2500;
const DROID_MAX_WAIT_MS = 45 * 60 * 1000;

/**
 * Convierte una marca de tiempo (`mm:ss`, `mm:ss.s`, `ss` o `ss.s`) a milisegundos.
 * @param {string} raw
 * @returns {number|null}
 */
function parseTrimTimestamp(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    if (/^\d+(?:\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
    const parts = s.split(':').map(p => p.trim());
    if (parts.length === 2 && parts.every(p => /^\d+(?:\.\d+)?$/.test(p))) {
        return Math.round((Number(parts[0]) * 60 + Number(parts[1])) * 1000);
    }
    if (parts.length === 3 && parts.every(p => /^\d+(?:\.\d+)?$/.test(p))) {
        return Math.round((Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2])) * 1000);
    }
    return NaN;
}

/**
 * Extrae opciones del render de osu!droid desde los argumentos del comando.
 * Soporta -res/-resolution, -fps, -skin, -preset, -trim/-start/-end, -default/-setskin y -nocache.
 * @param {string[]} args
 * @returns {{ resolution?: string, fps?: number, skin?: string, preset?: string, trimStart?: number|null, trimEnd?: number|null, trimInvalid?: boolean, saveDefault?: boolean, no_cache?: boolean }}
 */
function parseDroidArgs(args = []) {
    const options = {};
    for (let i = 0; i < args.length; i++) {
        const arg = String(args[i]).toLowerCase();
        if ((arg === '-res' || arg === '-resolution') && i + 1 < args.length) {
            const value = String(args[i + 1]).toLowerCase();
            if (/^\d{3,4}x\d{3,4}$/.test(value)) options.resolution = value;
            i++;
        } else if (arg === '-fps' && i + 1 < args.length) {
            const fps = parseInt(args[i + 1], 10);
            if (fps >= 30 && fps <= 120) options.fps = fps;
            i++;
        } else if (arg === '-skin' && i + 1 < args.length) {
            options.skin = String(args[i + 1]).trim();
            i++;
        } else if (arg === '-preset' && i + 1 < args.length) {
            options.preset = String(args[i + 1]).trim();
            i++;
        } else if ((arg === '-trim' || arg === '-clip') && i + 1 < args.length) {
            const raw = String(args[i + 1]).trim();
            const dash = raw.indexOf('-');
            if (dash === -1) {
                const startMs = parseTrimTimestamp(raw);
                if (Number.isFinite(startMs)) options.trimStart = startMs;
                else options.trimInvalid = true;
            } else {
                const left = raw.slice(0, dash).trim();
                const right = raw.slice(dash + 1).trim();
                const sMs = left ? parseTrimTimestamp(left) : null;
                const eMs = right ? parseTrimTimestamp(right) : null;
                if ((left && !Number.isFinite(sMs)) || (right && !Number.isFinite(eMs)) || (sMs == null && eMs == null)) {
                    options.trimInvalid = true;
                } else {
                    if (sMs != null) options.trimStart = sMs;
                    if (eMs != null) options.trimEnd = eMs;
                }
            }
            i++;
        } else if (arg === '-start' && i + 1 < args.length) {
            const ms = parseTrimTimestamp(args[i + 1]);
            if (Number.isFinite(ms)) options.trimStart = ms;
            else options.trimInvalid = true;
            i++;
        } else if (arg === '-end' && i + 1 < args.length) {
            const ms = parseTrimTimestamp(args[i + 1]);
            if (Number.isFinite(ms)) options.trimEnd = ms;
            else options.trimInvalid = true;
            i++;
        } else if (arg === '-setskin' && i + 1 < args.length) {
            options.skin = String(args[i + 1]).trim();
            options.saveDefault = true;
            i++;
        } else if (arg === '-default') {
            options.saveDefault = true;
        } else if (arg === '-nocache' || arg === '--no-cache') {
            options.no_cache = true;
        }
    }
    return options;
}

/**
 * Lista los presets disponibles para un usuario de Discord:
 * presets propios en `studio_presets` (si tiene `studio_profiles` vinculado) + presets integrados.
 */
async function listPresetsForDiscordUser(discordId) {
    const builtins = StudioModel.loadBuiltinPresets();
    if (!discordId) return builtins;
    const sb = getSupabaseClient();
    if (!sb) return builtins;
    try {
        let profileId = null;
        const { data: prof } = await sb
            .from('studio_profiles')
            .select('id')
            .eq('discord_id', String(discordId))
            .maybeSingle();
        if (prof?.id) {
            profileId = prof.id;
        } else {
            const { data: usr } = await sb
                .from('users')
                .select('osu_id')
                .eq('discord_id', String(discordId))
                .maybeSingle();
            if (usr?.osu_id) {
                const { data: p2 } = await sb
                    .from('studio_profiles')
                    .select('id')
                    .eq('osu_id', String(usr.osu_id))
                    .maybeSingle();
                if (p2?.id) profileId = p2.id;
            }
        }
        if (!profileId) return builtins;
        return await StudioModel.listPresets(`user:${profileId}`);
    } catch (err) {
        console.warn('[DroidRender] Error listando presets de Studio:', err.message);
        return builtins;
    }
}

/**
 * Resuelve un preset por nombre (exacto o coincidencia parcial única).
 */
async function resolveDroidPreset(discordId, query) {
    const want = String(query || '').trim().toLowerCase();
    if (!want) return { preset: null, matches: [] };
    const all = await listPresetsForDiscordUser(discordId);
    const exact = all.find(p => String(p.name || '').toLowerCase() === want || String(p.id || '').toLowerCase() === `builtin:${want}`);
    if (exact) return { preset: exact, matches: [exact] };
    const matches = all.filter(p => String(p.name || '').toLowerCase().includes(want));
    if (matches.length === 1) return { preset: matches[0], matches };
    return { preset: null, matches };
}

/**
 * Formatea un error de validación de skin (no encontrada o ambigua) en el idioma del usuario.
 */
function formatSkinResolutionError(query, matches, locale) {
    if (matches && matches.length > 1) {
        const list = matches.slice(0, 8).map(s => `• \`${s.slug}\` — ${s.name}`).join('\n');
        return t(locale, 'render_droid.err_skin_ambiguous', { query, list });
    }
    return t(locale, 'render_droid.err_skin_not_found', { query });
}

/**
 * Busca un adjunto .odr/.edr en el mensaje actual o en el mensaje respondido.
 */
function findDroidAttachment(messages) {
    const { message, reply } = messages;
    let droidAttachment = message.attachments?.find(a => /\.(odr|edr)$/i.test(a.name || ''));
    if (!droidAttachment && reply && reply.attachments) {
        droidAttachment = reply.attachments.find(a => /\.(odr|edr)$/i.test(a.name || ''));
    }
    return droidAttachment || null;
}

/**
 * Devuelve el embed con el enlace directo a Sengo Studio online (`s.render studio`).
 */
function handleDroidStudioLink(messages, locale = 'es') {
    const { embed, components } = doDroidStudioEmbed(messages.message, locale);
    return { embeds: [embed], components };
}

/**
 * Devuelve el embed con el catálogo de skins publicadas de osu!droid (`s.render skins` / `-skins`).
 */
async function handleDroidSkinsList(messages, locale = 'es') {
    const { message } = messages;
    try {
        try {
            await message.channel.sendTyping();
        } catch (err) {
            console.error("[S.RENDER] Error al enviar sendTyping (-skins):", err.message);
        }
        const [skins, currentDefault] = await Promise.all([
            DroidSkinModel.listSkins({ forceRefresh: true }),
            DroidSkinModel.getUserDefaultSkin(message.author?.id)
        ]);
        const embed = doDroidSkinsListEmbed(message, skins, currentDefault, locale);
        return { embeds: [embed] };
    } catch (err) {
        console.error("[S.RENDER] Error al listar skins de osu!droid:", err);
        return t(locale, 'render_droid.err_skins_fetch');
    }
}

/**
 * Guarda o restablece la skin predeterminada de osu!droid del usuario (`s.render -setskin <...>`).
 */
async function handleDroidSetSkin(messages, skinQuery, locale = 'es') {
    const { message } = messages;
    if (!skinQuery) {
        return t(locale, 'render_droid.err_setskin_usage');
    }
    const resolved = await DroidSkinModel.resolveSkin(skinQuery, { forceRefresh: true });
    if (resolved.isDefault) {
        await DroidSkinModel.setUserDefaultSkin(message.author?.id, null);
        return t(locale, 'render_droid.default_skin_cleared');
    }
    if (!resolved.skin) {
        return formatSkinResolutionError(skinQuery, resolved.matches, locale);
    }
    await DroidSkinModel.setUserDefaultSkin(message.author?.id, resolved.skin.slug);
    return t(locale, 'render_droid.default_skin_saved', {
        name: resolved.skin.name,
        slug: resolved.skin.slug
    });
}

/**
 * Descarga el adjunto .odr/.edr y ejecuta el flujo completo de renderizado de osu!droid.
 */
async function handleDroidAttachmentRender(messages, droidAttachment, args, locale = 'es') {
    const { message } = messages;
    try {
        await message.channel.sendTyping();
    } catch (err) {
        console.error("[S.RENDER] Error al enviar sendTyping (droid):", err.message);
    }
    const response = await fetch(droidAttachment.url);
    if (!response.ok) {
        throw new Error(`Failed to fetch attachment: ${response.statusText}`);
    }
    const droidBuffer = Buffer.from(await response.arrayBuffer());
    const droidOptions = parseDroidArgs(args);
    await startDroidRenderFlow(messages, droidBuffer, droidAttachment.name, droidOptions, locale);
}

/**
 * Flujo completo de render de osu!droid: resuelve skin, verifica cooldown, encola el job (Supabase),
 * muestra el embed de cola y hace polling del worker local hasta que termina.
 * @param {object} messages Objeto conteniendo message y reply
 * @param {Buffer} replayBuffer Buffer del archivo .odr/.edr
 * @param {string} fileName Nombre original del replay
 * @param {object} options { resolution, fps, skin, saveDefault, no_cache }
 * @param {string} locale Código de idioma
 * @returns {Promise<string>} ID del job
 */
async function startDroidRenderFlow(messages, replayBuffer, fileName, options = {}, locale = 'es') {
    const { message } = messages;
    const userId = message?.author?.id;

    // Validar recorte (-trim / -start / -end) antes de consumir cooldown o subir el replay
    const hasTrim = options.trimStart != null || options.trimEnd != null;
    if (options.trimInvalid || (options.trimStart != null && options.trimEnd != null && options.trimEnd <= options.trimStart)) {
        const tErr = new Error(t(locale, 'render_droid.err_trim_invalid'));
        tErr.isValidationError = true;
        throw tErr;
    }

    // 0. Resolver preset de Sengo Studio: explícito (-preset <nombre>) o predeterminado del usuario en Studio
    let selectedPreset = null;
    if (options.preset) {
        const resPreset = await resolveDroidPreset(userId, options.preset);
        if (!resPreset.preset) {
            const msg = resPreset.matches.length > 1
                ? t(locale, 'render_droid.err_preset_ambiguous', {
                    query: options.preset,
                    list: resPreset.matches.slice(0, 8).map(p => `• \`${p.name}\``).join('\n')
                })
                : t(locale, 'render_droid.err_preset_not_found', {
                    query: options.preset,
                    url: `${getStudioBaseUrl() || 'https://sengo-bot.wispbyte.app'}/studio/#/presets`
                });
            const pErr = new Error(msg);
            pErr.isValidationError = true;
            throw pErr;
        }
        selectedPreset = resPreset.preset;
    } else if (userId) {
        const allPresets = await listPresetsForDiscordUser(userId);
        selectedPreset = allPresets.find(p => !p.builtin && p.is_default) || null;
    }

    const presetNorm = selectedPreset ? studioOpt.normalize(selectedPreset.options || {}, { strict: false }) : null;

    // 1. Resolver skin antes del cooldown y de subir el replay (fallo rápido si el slug no existe)
    let selectedSkin = null;
    let studioSkinName = null;
    if (options.skin) {
        const resolved = await DroidSkinModel.resolveSkin(options.skin);
        if (!resolved.isDefault && !resolved.skin) {
            const skinErr = new Error(formatSkinResolutionError(options.skin, resolved.matches, locale));
            skinErr.isValidationError = true;
            throw skinErr;
        }
        selectedSkin = resolved.skin;
        if (options.saveDefault && userId) {
            DroidSkinModel.setUserDefaultSkin(userId, selectedSkin ? selectedSkin.slug : null).catch(err => {
                console.warn(`[DroidRender] No se pudo guardar la skin predeterminada para ${userId}:`, err.message);
            });
        }
    } else if (presetNorm?.skin_id) {
        const sb = getSupabaseClient();
        if (sb) {
            const { data: skinRow } = await sb
                .from('studio_skins')
                .select('name')
                .eq('id', String(presetNorm.skin_id))
                .maybeSingle();
            studioSkinName = skinRow?.name || null;
        }
    } else if (userId) {
        const savedSlug = await DroidSkinModel.getUserDefaultSkin(userId);
        if (savedSlug) {
            try {
                selectedSkin = await DroidSkinModel.findSkinBySlug(savedSlug);
            } catch (err) {
                console.warn(`[DroidRender] Error al resolver skin predeterminada "${savedSlug}":`, err.message);
            }
        }
    }

    // El dev (OWNER_ID en .env) no tiene cooldown en renders de osu!droid.
    const ownerId = process.env.OWNER_ID || require("../../config.js").OWNER_ID;
    const isDev = !!userId && !!ownerId && String(userId) === String(ownerId);

    // Cooldown compartido con o!rdr (1 render cada 5 minutos), salvo para el dev
    if (userId && !isDev) {
        try {
            const lastRenderMs = await OrdrModel.getRenderCooldown(userId);
            if (lastRenderMs) {
                const timePassed = Date.now() - lastRenderMs;
                if (timePassed < RENDER_COOLDOWN_MS) {
                    const cooldownEndSeconds = Math.floor((lastRenderMs + RENDER_COOLDOWN_MS) / 1000);
                    const discordTimestamp = `<t:${cooldownEndSeconds}:R>`;
                    const errMessage = t(locale, 'render.err_cooldown', { time: discordTimestamp });
                    const cooldownErr = new Error(`${message.author.toString()}, ${errMessage}`);
                    cooldownErr.isCooldownError = true;
                    throw cooldownErr;
                }
            }
        } catch (err) {
            if (err.isCooldownError) throw err;
            console.warn(`[DroidRender] Error al consultar cooldown para ${userId}:`, err.message);
        }
    }

    const presetVideo = presetNorm?.video || {};
    const resolution = options.resolution
        ? String(options.resolution).toLowerCase()
        : (presetVideo.width && presetVideo.height ? `${presetVideo.width}x${presetVideo.height}` : '1280x720');
    const [w, h] = resolution.split('x').map(n => parseInt(n, 10));
    const width = w || 1280;
    const height = h || 720;
    const fps = options.fps || presetVideo.fps || 30;

    const jobOptions = { width, height, fps };
    if (presetNorm) {
        jobOptions.preset = studioOpt.toRendererPreset(presetNorm);
        jobOptions.preset.video = { ...(jobOptions.preset.video || {}), width, height, fps };
        jobOptions.preset_name = selectedPreset.name;
        if (!selectedSkin && presetNorm.skin_id) {
            jobOptions.studio_skin_id = String(presetNorm.skin_id);
        }
    }
    if (hasTrim) {
        jobOptions.preset = jobOptions.preset || {};
        jobOptions.preset.trim = {
            start: options.trimStart != null ? options.trimStart : (jobOptions.preset.trim?.start ?? null),
            end: options.trimEnd != null ? options.trimEnd : (jobOptions.preset.trim?.end ?? null)
        };
    }
    if (options.no_cache) jobOptions.bypass_cache = true;
    if (selectedSkin) {
        jobOptions.skin_id = selectedSkin.id;
        jobOptions.skin = selectedSkin.slug;
    }

    const job = await DroidRenderModel.createJob({
        discordId: userId,
        channelId: message.channel?.id,
        guildId: message.guild?.id,
        replayBuffer,
        replayName: fileName,
        options: jobOptions,
        locale
    });

    if (userId && !isDev) {
        try {
            await OrdrModel.setRenderCooldown(userId);
        } catch (err) {
            console.warn(`[DroidRender] Error al registrar cooldown para ${userId}:`, err.message);
        }
    }

    const ctx = {
        resolution: `${width}x${height}`,
        fps,
        skin: selectedSkin?.slug || null,
        skinName: selectedSkin?.name || studioSkinName || null
    };
    const ahead = await DroidRenderModel.getQueueAhead(job);
    const sentMessage = await message.channel.send({
        embeds: [doDroidQueueEmbed(message, job, { ...ctx, queueAhead: ahead }, locale)]
    });

    const startedAt = Date.now();
    let lastEdit = 0;
    let lastStage = '';
    let lastProgress = -1;

    for (;;) {
        await new Promise(r => setTimeout(r, DROID_POLL_MS));

        if (Date.now() - startedAt > DROID_MAX_WAIT_MS) {
            await DroidRenderModel.cancelJob(job.id, 'timeout');
            DroidRenderModel.removeReplay(job).catch(() => {});
            try {
                await sentMessage.edit({
                    embeds: [doDroidErrorEmbed(message, job, t(locale, 'render_droid.err_timeout'), locale)],
                    components: []
                });
            } catch (err) {
                console.error(`[DroidRender] Error al editar el embed de timeout de #${job.id}:`, err.message);
            }
            return job.id;
        }

        const cur = await DroidRenderModel.getJob(job.id);
        if (!cur) continue;

        if (cur.status === 'done') {
            const studioBase = (process.env.STUDIO_PUBLIC_URL || process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
            const watchUrl = studioBase ? `${studioBase}/watch/${cur.id}` : null;
            const videoUrl = watchUrl || (await DroidRenderModel.getVideoUrl(cur));
            DroidRenderModel.removeReplay(cur).catch(() => {});
            console.log(`[DroidRender] Render #${job.id} finalizado correctamente.`);
            try {
                const { embed, components } = doDroidDoneEmbed(message, cur, videoUrl, ctx, locale, watchUrl);
                await sentMessage.edit({ embeds: [embed], components });
                if (videoUrl) {
                    await sentMessage.channel.send({ content: videoUrl });
                }
            } catch (err) {
                console.error(`[DroidRender] Error al editar el embed final de #${job.id}:`, err.message);
            }
            return job.id;
        }

        if (cur.status === 'error') {
            DroidRenderModel.removeReplay(cur).catch(() => {});
            console.error(`[DroidRender] Render #${job.id} falló: ${cur.error || 'error desconocido'}`);
            try {
                await sentMessage.edit({
                    embeds: [doDroidErrorEmbed(message, cur, cur.error, locale)],
                    components: []
                });
            } catch (err) {
                console.error(`[DroidRender] Error al editar el embed de error de #${job.id}:`, err.message);
            }
            return job.id;
        }

        // Actualización del embed de progreso (con throttling para respetar el rate limit de Discord)
        const now = Date.now();
        const stageChanged = cur.stage !== lastStage;
        const progressChanged = cur.progress !== lastProgress;
        if (stageChanged || (progressChanged && now - lastEdit > 3000)) {
            lastStage = cur.stage;
            lastProgress = cur.progress;
            lastEdit = now;
            let queueAhead = 0;
            if (cur.status === 'queued') {
                queueAhead = await DroidRenderModel.getQueueAhead(cur);
            }
            try {
                await sentMessage.edit({
                    embeds: [doDroidProgressEmbed(message, cur, { ...ctx, queueAhead }, locale)]
                });
            } catch (err) {
                console.error(`[DroidRender] Error al editar el embed de progreso de #${job.id}:`, err.message);
            }
        }
    }
}

module.exports = {
    parseDroidArgs,
    findDroidAttachment,
    handleDroidSkinsList,
    handleDroidStudioLink,
    handleDroidSetSkin,
    handleDroidAttachmentRender,
    listPresetsForDiscordUser,
    resolveDroidPreset,
    startDroidRenderFlow
};
