// views/droidRenderEmbeds.js
// Embeds para el render de replays de osu!droid (cola DroidRenderModel).

const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");
const { t } = require("../utils/i18n.js");
const { getEmbedColor } = require("./osuViewHelpers.js");
const { makeProgressBar } = require("./ordrEmbeds.js");
const { formatReplayMods } = require("../models/DroidRenderModel.js");

const FOOTER_ICON = "https://jeiden.s-ul.eu/3ssHl9Gd";

function shortId(id) {
    return String(id || "").slice(0, 8);
}

/** Traduce el código de etapa del worker (queued/starting/downloading/...) al idioma del servidor. */
function translateStage(stage, locale) {
    const key = `render_droid.stage_${stage || 'queued'}`;
    const value = t(locale, key);
    return value && value !== key ? value : (stage || 'queued');
}

/** Descripción con título/jugador del replay si el worker ya los rellenó. */
function describeJob(job, locale, fallbackKey) {
    const lines = [];
    if (job?.title) lines.push(`🎬 **${job.title}**`);
    const mods = formatReplayMods(job?.replay_mods);
    if (job?.player) lines.push(`👤 ${job.player}${mods ? ` • \`${mods}\`` : ''}`);
    const base = t(locale, fallbackKey);
    return lines.length ? `${lines.join('\n')}\n\n${base}` : base;
}

/**
 * Construye los campos de opciones (resolución, FPS y skin).
 * @param {object} options { resolution, fps, skin, skinName }
 * @param {string} locale
 */
function optionFields(options, locale) {
    const rawSkin = options.skinName || options.skin || t(locale, 'render_droid.skin_default');
    const skinLabel = String(rawSkin).length > 42 ? `${String(rawSkin).slice(0, 39)}...` : String(rawSkin);
    return [
        { name: t(locale, 'render_droid.res'), value: `\`${options.resolution || '1280x720'}\``, inline: true },
        { name: t(locale, 'render_droid.fps'), value: `\`${options.fps || 30}\``, inline: true },
        { name: t(locale, 'render_droid.skin'), value: `\`${skinLabel}\``, inline: true }
    ];
}

/**
 * Embed inicial cuando el job entra en la cola.
 * @param {object} message Mensaje de Discord
 * @param {object} job Fila de droid_render_jobs
 * @param {object} options { resolution, fps, skin, queueAhead }
 * @param {string} locale
 */
function doDroidQueueEmbed(message, job, options = {}, locale = 'es') {
    const ahead = Number(options.queueAhead) || 0;
    return new EmbedBuilder()
        .setTitle(t(locale, 'render_droid.queued_title'))
        .setDescription(describeJob(job, locale, 'render_droid.queued_desc'))
        .addFields(
            { name: t(locale, 'render_droid.field_id'), value: `\`#${shortId(job.id)}\``, inline: true },
            { name: t(locale, 'render_droid.field_position'), value: `\`${ahead + 1}\``, inline: true },
            { name: t(locale, 'render_droid.status'), value: `\`${translateStage('queued', locale)}\``, inline: true },
            ...optionFields(options, locale)
        )
        .setColor(getEmbedColor(message))
        .setFooter({ text: "Sengo • osu!droid", iconURL: FOOTER_ICON })
        .setTimestamp();
}

/**
 * Embed de progreso durante el render.
 * @param {object} message Mensaje de Discord
 * @param {object} job Fila de droid_render_jobs
 * @param {object} options { resolution, fps, skin, queueAhead }
 * @param {string} locale
 */
function doDroidProgressEmbed(message, job, options = {}, locale = 'es') {
    const ahead = Number(options.queueAhead) || 0;
    const queued = job.status === 'queued';
    const fields = [
        { name: t(locale, 'render_droid.field_id'), value: `\`#${shortId(job.id)}\``, inline: true },
    ];
    if (queued) {
        fields.push({ name: t(locale, 'render_droid.field_position'), value: `\`${ahead + 1}\``, inline: true });
    }
    fields.push(
        { name: t(locale, 'render_droid.status'), value: `\`${translateStage(job.stage, locale)}\``, inline: true },
        ...optionFields(options, locale),
        { name: t(locale, 'render_droid.bar'), value: makeProgressBar(queued ? 0 : (job.progress || 0)), inline: false }
    );
    return new EmbedBuilder()
        .setTitle(t(locale, 'render_droid.progress_title'))
        .setDescription(describeJob(job, locale, 'render_droid.progress_desc'))
        .addFields(fields)
        .setColor(getEmbedColor(message))
        .setFooter({ text: `Sengo • osu!droid • #${shortId(job.id)}`, iconURL: FOOTER_ICON })
        .setTimestamp();
}

function getStudioBaseUrl() {
    const raw = (process.env.STUDIO_PUBLIC_URL || process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
    return raw || null;
}

/**
 * Embed informativo con enlace directo a Sengo Studio online.
 */
function doDroidStudioEmbed(message, locale = 'es') {
    const base = getStudioBaseUrl() || 'https://sengo-bot.wispbyte.app';
    const studioUrl = `${base}/studio/`;
    const embed = new EmbedBuilder()
        .setTitle(t(locale, 'render_droid.studio_title'))
        .setDescription(t(locale, 'render_droid.studio_desc', { url: studioUrl }))
        .setURL(studioUrl)
        .setColor(getEmbedColor(message))
        .setFooter({ text: 'Sengo • Studio', iconURL: FOOTER_ICON })
        .setTimestamp();
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setLabel(t(locale, 'render_droid.studio_btn'))
            .setStyle(ButtonStyle.Link)
            .setURL(studioUrl)
    );
    return { embed, components: [row] };
}

/**
 * Embed final con el botón de descarga/visualización y acceso a Sengo Studio.
 * @param {object} message Mensaje de Discord
 * @param {object} job Fila de droid_render_jobs
 * @param {string} videoUrl URL del vídeo o página pública de visualización
 * @param {object} options { resolution, fps, skin }
 * @param {string} locale
 * @param {string|null} [watchUrl] URL pública /watch/<id> (opcional)
 * @returns {{ embed: EmbedBuilder, components: ActionRowBuilder[] }}
 */
function doDroidDoneEmbed(message, job, videoUrl, options = {}, locale = 'es', watchUrl = null) {
    const sizeMb = job?.video_size ? `${(Number(job.video_size) / 1048576).toFixed(1)} MB` : 'N/A';
    const desc = describeJob(job, locale, 'render_droid.done_desc') + (job?.cached ? `\n\n${t(locale, 'render_droid.cached_note')}` : '');
    const embed = new EmbedBuilder()
        .setTitle(t(locale, 'render_droid.done_title'))
        .setDescription(desc)
        .addFields(
            { name: t(locale, 'render_droid.field_id'), value: `\`#${shortId(job.id)}\``, inline: true },
            ...optionFields(options, locale),
            { name: t(locale, 'render_droid.size'), value: `\`${sizeMb}\``, inline: true }
        )
        .setColor(getEmbedColor(message))
        .setFooter({ text: `Sengo • osu!droid • #${shortId(job.id)}`, iconURL: FOOTER_ICON })
        .setTimestamp();

    if (watchUrl) {
        embed.setURL(watchUrl);
        embed.setImage(`${watchUrl}/thumb`);
    }

    const buttons = [];
    if (videoUrl) {
        buttons.push(
            new ButtonBuilder()
                .setLabel(t(locale, 'render_droid.done_btn'))
                .setStyle(ButtonStyle.Link)
                .setURL(videoUrl)
        );
    }
    const studioBase = getStudioBaseUrl();
    if (studioBase) {
        buttons.push(
            new ButtonBuilder()
                .setLabel(t(locale, 'render_droid.studio_btn'))
                .setStyle(ButtonStyle.Link)
                .setURL(`${studioBase}/studio/`)
        );
    }
    const components = buttons.length ? [new ActionRowBuilder().addComponents(buttons)] : [];
    return { embed, components };
}

/**
 * Embed de error.
 * @param {object} message Mensaje de Discord
 * @param {object} job Fila de droid_render_jobs (o { id })
 * @param {string} errorMessage
 * @param {string} locale
 */
function doDroidErrorEmbed(message, job, errorMessage, locale = 'es') {
    return new EmbedBuilder()
        .setTitle(t(locale, 'render_droid.error_title'))
        .setDescription(`${t(locale, 'render_droid.error_desc')}\n\n> ❌ **${errorMessage || 'Error desconocido'}**`)
        .setColor(0xff0000)
        .setFooter({ text: `Sengo • osu!droid • #${shortId(job?.id)}`, iconURL: FOOTER_ICON })
        .setTimestamp();
}

/**
 * Embed con el listado de skins publicadas para renders de osu!droid.
 * @param {object} message Mensaje de Discord
 * @param {Array<object>} skins Lista de filas de droid_skins
 * @param {string|null} currentDefaultSlug Slug de la skin predeterminada del usuario (si tiene)
 * @param {string} locale
 */
function doDroidSkinsListEmbed(message, skins = [], currentDefaultSlug = null, locale = 'es') {
    const lines = skins.map((s) => {
        const isCurrent = currentDefaultSlug && s.slug === currentDefaultSlug;
        const badge = isCurrent ? ' ⭐' : '';
        const author = s.author ? ` (${s.author})` : '';
        return `• \`${s.slug}\` — ${s.name}${author}${badge}`;
    });

    const listBody = lines.length
        ? lines.join('\n').slice(0, 3500)
        : t(locale, 'render_droid.skins_empty');

    const footerHint = t(locale, 'render_droid.skins_usage');
    const defaultNote = currentDefaultSlug
        ? `\n\n${t(locale, 'render_droid.skins_current_default', { slug: currentDefaultSlug })}`
        : '';

    return new EmbedBuilder()
        .setTitle(t(locale, 'render_droid.skins_title'))
        .setDescription(`${listBody}${defaultNote}\n\n${footerHint}`)
        .setColor(getEmbedColor(message))
        .setFooter({ text: `Sengo • osu!droid (${skins.length})`, iconURL: FOOTER_ICON })
        .setTimestamp();
}

module.exports = {
    doDroidQueueEmbed,
    doDroidProgressEmbed,
    doDroidDoneEmbed,
    doDroidErrorEmbed,
    doDroidSkinsListEmbed,
    doDroidStudioEmbed,
    getStudioBaseUrl,
    translateStage
};
