// commands/utils/renderBancho.js
// Flujo de renderizado de replays de osu!standard (.osr) vía o!rdr.

const { parseOSR } = require("./osr_parser.js");
const { t } = require("../../utils/i18n.js");
const OrdrModel = require("../../models/OrdrModel.js");
const { doQueueEmbed, doProgressEmbed, doDoneEmbed, doErrorEmbed } = require("../../views/ordrEmbeds.js");

const RENDER_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * Extrae parámetros opcionales de o!rdr (-skin y -res/-resolution).
 * @param {string[]} args
 * @returns {{ skin: string|undefined, resolution: string, skinSpecified: boolean }}
 */
function parseOrdrArgs(args = []) {
    let skin = undefined;
    let resolution = '1280x720';
    let skinSpecified = false;

    for (let i = 0; i < args.length; i++) {
        const arg = String(args[i]).toLowerCase();
        if (arg === '-skin' && i + 1 < args.length) {
            skin = args[i + 1];
            skinSpecified = true;
            i++;
        } else if ((arg === '-res' || arg === '-resolution') && i + 1 < args.length) {
            resolution = args[i + 1];
            i++;
        }
    }

    return { skin, resolution, skinSpecified };
}

/**
 * Consulta y devuelve el embed con el preset de o!rdr del usuario (`s.render -config` / `/render config`).
 */
async function handleOrdrConfig(messages, locale = 'es') {
    const { message } = messages;
    try {
        try {
            await message.channel.sendTyping();
        } catch (err) {
            console.error("[S.RENDER] Error al enviar sendTyping:", err.message);
        }

        const preset = await OrdrModel.getUserPreset(message.author.id);
        if (!preset) {
            return t(locale, 'render.no_preset_found');
        }

        const name = preset.presetName || "Sin nombre";
        const lastSaved = preset.lastSavedOn ? new Date(preset.lastSavedOn).toLocaleDateString(locale) : "N/A";

        let description = t(locale, 'render.config_desc', { name, lastSaved });
        if (preset.isDevSimulated) {
            description += t(locale, 'render.dev_mode_preset_warning') + `\n\n`;
        }
        description += t(locale, 'render.config_how_to_change');

        const embed = {
            title: t(locale, 'render.config_title'),
            description,
            color: 0x3498db,
            footer: {
                text: `Sengo • o!rdr presets`,
                icon_url: message.client?.user?.displayAvatarURL() || ""
            }
        };
        return { embeds: [embed] };
    } catch (err) {
        console.error("Error al obtener la configuración de o!rdr:", err);
        return t(locale, 'render.err_config_fetch');
    }
}

/**
 * Obtiene el buffer .osr desde el adjunto del mensaje, mensaje respondido o URL de score Top Global.
 * @returns {Promise<{ replayBuffer: Buffer, fileName: string } | null>}
 */
async function extractOrdrReplay(messages) {
    const { message, reply } = messages;

    let attachment = message.attachments?.find(a => a.name?.toLowerCase().endsWith('.osr'));
    if (!attachment && reply && reply.attachments) {
        attachment = reply.attachments.find(a => a.name?.toLowerCase().endsWith('.osr'));
    }

    if (attachment) {
        const response = await fetch(attachment.url);
        if (!response.ok) {
            throw new Error(`Failed to fetch attachment: ${response.statusText}`);
        }
        return {
            replayBuffer: Buffer.from(await response.arrayBuffer()),
            fileName: attachment.name
        };
    }

    // Fallback: si se respondió a un embed (.rs / score), intentar descargar el replay oficial (Top Global)
    const targetMsg = reply || message;
    const combinedText =
        (targetMsg.content || '') + ' ' +
        (targetMsg.embeds?.[0]?.description || '') + ' ' +
        (targetMsg.embeds?.[0]?.url || '') + ' ' +
        (targetMsg.embeds?.[0]?.author?.url || '');
    const scoreIdMatch = combinedText.match(/osu\.ppy\.sh\/scores\/(?:osu\/)?(\d+)/i);

    if (scoreIdMatch) {
        const scoreId = scoreIdMatch[1];
        try {
            const OsuUserModel = require("../../models/OsuUserModel.js");
            const buffer = await OsuUserModel.downloadReplay(scoreId, 'osu');
            if (buffer) {
                return { replayBuffer: buffer, fileName: `score_${scoreId}.osr` };
            }
        } catch (dlErr) {
            console.error("[S.RENDER] Error intentando descargar replay Top Global:", dlErr.message);
        }
    }

    return null;
}

/**
 * Ejecuta la validación del .osr y dispara el flujo completo en o!rdr.
 */
async function handleOrdrRender(messages, args, locale = 'es') {
    const extracted = await extractOrdrReplay(messages);
    if (!extracted) {
        return t(locale, 'render.err_no_attachment');
    }

    const { replayBuffer, fileName } = extracted;
    const replayData = parseOSR(replayBuffer);
    if (!replayData) {
        return t(locale, 'replay.err_invalid_replay');
    }

    // o!rdr y Sengo solo soportan osu!standard (modo 0)
    if (replayData.gameMode !== 0) {
        return t(locale, 'render.err_only_std');
    }

    const parsed = parseOrdrArgs(args);
    await startRenderFlow(messages, replayBuffer, fileName, parsed, locale);
    return undefined;
}

/**
 * Inicia el flujo completo de renderizado en o!rdr: encolamiento, WebSocket y embeds.
 * @param {object} messages Objeto conteniendo message y reply
 * @param {Buffer} replayBuffer Buffer del archivo replay .osr
 * @param {string} fileName Nombre del archivo replay
 * @param {object} options Opciones de skin y resolución
 * @param {string} locale Código de idioma
 * @returns {Promise<number>} ID del render
 */
async function startRenderFlow(messages, replayBuffer, fileName, options = {}, locale = 'es') {
    const { message } = messages;
    const userId = message?.author?.id;

    // Verificar cooldown persistente del usuario (1 render cada 5 minutos)
    if (userId) {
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
            console.warn(`[startRenderFlow] Error al consultar cooldown para ${userId}:`, err.message);
        }
    }

    let skin = options.skin;
    const resolution = options.resolution || '1280x720';

    // Si el usuario no especificó skin manualmente, enviamos 'default' como placeholder obligatorio para la validación HTTP.
    // Si la API key está verificada en o!rdr, el servidor pisará automáticamente este valor con el preset del usuario.
    if (!options.skinSpecified) {
        skin = 'default';
    }

    const renderParams = {
        replayBuffer,
        fileName,
        resolution,
        discordUserId: userId,
        locale,
        skin
    };

    console.log(`🎨 [Render] Parámetros finales: skin=${skin} (preset=${!options.skinSpecified}), resolution=${resolution}, discordUserId=${userId}`);

    const renderData = await OrdrModel.requestRender(renderParams);

    if (userId) {
        await OrdrModel.setRenderCooldown(userId);
    }

    const renderId = renderData.renderID;
    const skinDisplay = options.skinSpecified ? skin : (t(locale, 'render.preset_skin') || 'Preset');

    const queueEmbed = doQueueEmbed(message, renderId, { skin: skinDisplay, resolution }, locale);
    const sentMessage = await message.channel.send({ embeds: [queueEmbed] });

    let lastEditTime = Date.now();
    let lastState = '';
    let lastProgress = -1;

    OrdrModel.trackProgress(renderId, {
        onAdded: () => {
            console.log(`[o!rdr] Render #${renderId} agregado a la cola.`);
        },
        onProgress: async (data) => {
            const now = Date.now();
            const stateChanged = data.state !== lastState;
            const progressChanged = data.progress !== lastProgress;

            if (stateChanged || (progressChanged && (now - lastEditTime > 2500))) {
                lastState = data.state;
                lastProgress = data.progress;
                lastEditTime = now;

                const progressEmbed = doProgressEmbed(
                    message,
                    renderId,
                    data.progress,
                    data.state,
                    options.customDescription || data.description,
                    { skin: skinDisplay, resolution },
                    locale
                );

                try {
                    await sentMessage.edit({ embeds: [progressEmbed] });
                } catch (err) {
                    console.error(`[o!rdr] Error al editar mensaje de progreso para #${renderId}:`, err);
                }
            }
        },
        onDone: async (data) => {
            console.log(`[o!rdr] Render #${renderId} finalizado correctamente.`);
            const { embed, components } = doDoneEmbed(
                message,
                renderId,
                data.videoUrl,
                options.customDescription || data.description,
                { skin: skinDisplay, resolution },
                locale
            );

            try {
                // ponytail: Enviar directamente el embed y enlace del video sin descargar/re-subir el MP4 para ahorrar ~50MB de bandwidth por render
                await sentMessage.edit({ embeds: [embed], components });
                await sentMessage.channel.send({ content: data.videoUrl });
            } catch (err) {
                console.error(`[o!rdr] Error al editar mensaje final para #${renderId}:`, err);
            }
        },
        onError: async (errorMessage) => {
            console.error(`[o!rdr] Render #${renderId} falló: ${errorMessage}`);
            const errorEmbed = doErrorEmbed(message, renderId, errorMessage, locale);

            try {
                await sentMessage.edit({ embeds: [errorEmbed], components: [] });
            } catch (err) {
                console.error(`[o!rdr] Error al editar mensaje de error para #${renderId}:`, err);
            }
        }
    }, locale);

    return renderId;
}

module.exports = {
    RENDER_COOLDOWN_MS,
    parseOrdrArgs,
    handleOrdrConfig,
    extractOrdrReplay,
    handleOrdrRender,
    startRenderFlow
};
