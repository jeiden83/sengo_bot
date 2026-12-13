const {
    parseMatchTarget,
    fetchMatch,
    fetchLazerRoom,
    fetchDroidMatch,
    resolveDroidProfiles,
    calculateMatchCosts
} = require('../../../models/OsuMatchModel.js');
const {
    doMatchCostEmbed,
    buildMatchCostContent,
    buildMatchCostComponents,
    HEAD_TO_HEAD_PER_PAGE
} = require('../../../views/osuMatchViews.js');
const { t } = require('../../../utils/i18n.js');

/**
 * Parsea los argumentos del comando `s.mc` / `s.matchcost`.
 * Soporta sintaxis Bathbot (`s.mc <url|id> [warmups]`) y flags opcionales:
 * `-w/-warmups <n>`, `-skip/-skiplast <n>`, `-ez <mult>`, `-full/-f`, `-compact/-c`.
 */
function parseMatchCostArgs(args) {
    const tokens = Array.isArray(args) ? args.map(a => String(a || '').trim()).filter(Boolean) : [];

    let matchInput = null;
    let warmups = null;
    let skipLast = 0;
    let ezMult = 1.0;
    let display = 'compact';
    let forceServer = null;

    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        const lower = token.toLowerCase();

        if (lower === '-droid' || lower === '-od') {
            forceServer = 'droid';
            continue;
        }
        if (lower === '-lazer') {
            forceServer = 'lazer';
            continue;
        }
        if (lower === '-bancho') {
            forceServer = 'bancho';
            continue;
        }
        if (lower === '-full' || lower === '-f' || lower === '-d') {
            display = 'full';
            continue;
        }
        if (lower === '-compact' || lower === '-c') {
            display = 'compact';
            continue;
        }
        if ((lower === '-w' || lower === '-warmups' || lower === '-warmup') && i + 1 < tokens.length) {
            const val = parseInt(tokens[++i], 10);
            if (!Number.isNaN(val) && val >= 0) warmups = val;
            continue;
        }
        if ((lower === '-skip' || lower === '-skiplast' || lower === '-last') && i + 1 < tokens.length) {
            const val = parseInt(tokens[++i], 10);
            if (!Number.isNaN(val) && val >= 0) skipLast = val;
            continue;
        }
        if ((lower === '-ez' || lower === '-ezmult') && i + 1 < tokens.length) {
            const val = parseFloat(tokens[++i]);
            if (Number.isFinite(val) && val > 0 && val <= 100) ezMult = val;
            continue;
        }

        // Argumentos posicionales: primero match_url/id, segundo warmups (igual que Bathbot)
        if (!matchInput) {
            matchInput = token;
        } else if (warmups === null && /^\d+$/.test(token)) {
            warmups = parseInt(token, 10);
        }
    }

    return {
        matchInput,
        warmups: warmups ?? 0,
        skipLast,
        ezMult,
        display,
        forceServer
    };
}

/**
 * Intenta extraer el objetivo (ID y servidor) de una sala del mensaje respondido.
 */
async function extractMatchTargetFromReply(message, forceServer = null) {
    if (!message?.reference?.messageId || !message?.channel?.messages?.fetch) return null;
    try {
        const refMsg = await message.channel.messages.fetch(message.reference.messageId);
        if (!refMsg) return null;

        const fromContent = parseMatchTarget(refMsg.content, forceServer);
        if (fromContent) return fromContent;

        for (const embed of refMsg.embeds || []) {
            const fromUrl = parseMatchTarget(embed.url, forceServer);
            if (fromUrl) return fromUrl;
            const fromDesc = parseMatchTarget(embed.description, forceServer);
            if (fromDesc) return fromDesc;
        }
    } catch {
        // Ignorar si no se puede leer el mensaje referenciado (ej. canal no cacheado o slash externo)
    }
    return null;
}

async function run(messages, args) {
    const { message, reply } = messages;
    const locale = message.locale || 'es';

    const parsed = parseMatchCostArgs(args);
    let target = parseMatchTarget(parsed.matchInput, parsed.forceServer);

    if (!target && !parsed.matchInput) {
        target = await extractMatchTargetFromReply(message, parsed.forceServer);
    }

    if (!target) {
        const msgKey = parsed.matchInput ? 'matchcost.invalid_match' : 'matchcost.missing_match';
        const errorText = t(locale, msgKey);
        if (reply && typeof reply.reply === 'function') {
            await reply.reply({ content: errorText });
        } else {
            await message.channel.send({ content: errorText });
        }
        return;
    }

    let matchData;
    try {
        if (target.source === 'droid') {
            matchData = await fetchDroidMatch(target.id);
        } else if (target.source === 'lazer') {
            matchData = await fetchLazerRoom(target.id);
        } else {
            try {
                matchData = await fetchMatch(target.id);
            } catch (banchoErr) {
                // Fallback automático a sala de osu! Lazer si el usuario pasó un ID numérico sin forzar -bancho
                const isBareId = /^\d+$/.test(String(parsed.matchInput || '').trim());
                if (banchoErr.code === 'MATCH_NOT_FOUND' && !parsed.forceServer && isBareId) {
                    matchData = await fetchLazerRoom(target.id);
                } else {
                    throw banchoErr;
                }
            }
        }
    } catch (err) {
        let errorText;
        if (err.code === 'MATCH_NOT_FOUND') {
            errorText = t(locale, 'matchcost.not_found', { matchId: target.id });
        } else if (err.code === 'MATCH_PRIVATE') {
            errorText = t(locale, 'matchcost.private_match');
        } else {
            console.error('[matchcost] Error al consultar sala multijugador:', err.message);
            errorText = t(locale, 'matchcost.api_error');
        }

        if (reply && typeof reply.reply === 'function') {
            await reply.reply({ content: errorText });
        } else {
            await message.channel.send({ content: errorText });
        }
        return;
    }

    const result = calculateMatchCosts(matchData, {
        warmups: parsed.warmups,
        skipLast: parsed.skipLast,
        ezMult: parsed.ezMult
    });

    if (result.source === 'droid') {
        await resolveDroidProfiles(result);
    }

    let currentDisplay = parsed.display;
    let currentPage = 0;

    const content = buildMatchCostContent(result, locale);
    const embed = doMatchCostEmbed(result, { display: currentDisplay, page: currentPage, locale });
    const components = buildMatchCostComponents(result, { display: currentDisplay, page: currentPage, locale });

    const payload = {
        content: content || undefined,
        embeds: [embed],
        components
    };

    const sentMessage = (reply && typeof reply.reply === 'function')
        ? await reply.reply(payload)
        : await message.channel.send(payload);

    if (!sentMessage || components.length === 0 || typeof sentMessage.createMessageComponentCollector !== 'function') {
        return;
    }

    const totalPages = result.type === 'HeadToHead'
        ? Math.max(1, Math.ceil(result.players.length / HEAD_TO_HEAD_PER_PAGE))
        : 1;

    const collector = sentMessage.createMessageComponentCollector({
        filter: i => i.user.id === message.author.id,
        idle: 60000
    });

    collector.on('collect', async i => {
        try {
            await i.deferUpdate();

            if (i.customId === 'mc_prev') {
                currentPage = Math.max(0, currentPage - 1);
            } else if (i.customId === 'mc_next') {
                currentPage = Math.min(totalPages - 1, currentPage + 1);
            } else if (i.customId === 'mc_toggle_display') {
                currentDisplay = currentDisplay === 'full' ? 'compact' : 'full';
            }

            const updatedEmbed = doMatchCostEmbed(result, { display: currentDisplay, page: currentPage, locale });
            const updatedComponents = buildMatchCostComponents(result, { display: currentDisplay, page: currentPage, locale });

            await i.editReply({
                content: content || undefined,
                embeds: [updatedEmbed],
                components: updatedComponents
            });
        } catch (err) {
            console.error('[matchcost] Error al actualizar vista interactiva:', err.message);
        }
    });

    collector.on('end', async () => {
        try {
            await sentMessage.edit({ components: [] });
        } catch {
            // Ignorar si el mensaje fue eliminado o el canal no está cacheado
        }
    });

    return;
}

run.alias = {
    'mc': { args: '' },
    'matchcosts': { args: '' }
};

run.flags = ['-full', '-compact', '-w', '-warmups', '-skip', '-ez', '-droid', '-lazer', '-bancho'];

run.description = {
    header: t('es', 'commands.matchcost.header'),
    body: t('es', 'commands.matchcost.body'),
    usage: t('es', 'commands.matchcost.usage')
};

module.exports = { run, description: run.description, parseMatchCostArgs };
