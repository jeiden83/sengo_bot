// commands/chat/osu/render.js
// Router principal de renderizado: despacha entre Bancho/o!rdr (.osr) y osu!droid (.odr/.edr).

const { t } = require("../../../utils/i18n.js");
const {
    handleOrdrConfig,
    handleOrdrRender,
    startRenderFlow
} = require("../../utils/renderBancho.js");
const {
    parseDroidArgs,
    findDroidAttachment,
    handleDroidSkinsList,
    handleDroidStudioLink,
    handleDroidSetSkin,
    handleDroidAttachmentRender,
    startDroidRenderFlow
} = require("../../utils/renderDroid.js");

async function run(messages, args = []) {
    const { message } = messages;
    const locale = message.locale || 'es';

    // Detectar subcomando opcional al inicio (s.render skins | config | setskin | droid | osu | bancho)
    const first = String(args[0] || '').toLowerCase();
    let forcedMode = null;
    let effectiveArgs = args;

    if (first === 'skins') {
        return handleDroidSkinsList(messages, locale);
    }
    if (first === 'studio') {
        return handleDroidStudioLink(messages, locale);
    }
    if (first === 'config') {
        return handleOrdrConfig(messages, locale);
    }
    if (first === 'setskin') {
        try {
            return await handleDroidSetSkin(messages, args[1] ? String(args[1]).trim() : null, locale);
        } catch (err) {
            console.error("Error en s.render setskin:", err);
            return t(locale, 'general.error_unexpected');
        }
    }
    if (first === 'droid') {
        forcedMode = 'droid';
        effectiveArgs = args.slice(1);
    } else if (first === 'osu' || first === 'bancho') {
        forcedMode = 'bancho';
        effectiveArgs = args.slice(1);
    }

    // Flags directos sin subcomando (retrocompatibilidad)
    if (effectiveArgs.some(arg => String(arg).toLowerCase() === '-skins')) {
        return handleDroidSkinsList(messages, locale);
    }
    if (effectiveArgs.some(arg => String(arg).toLowerCase() === '-config')) {
        return handleOrdrConfig(messages, locale);
    }

    try {
        // --- Flujo osu!droid (.odr / .edr o subcomando explícito droid) ---
        const droidAttachment = findDroidAttachment(messages);
        if (droidAttachment && forcedMode !== 'bancho') {
            await handleDroidAttachmentRender(messages, droidAttachment, effectiveArgs, locale);
            return;
        }
        if (forcedMode === 'droid') {
            const parsedDroid = parseDroidArgs(effectiveArgs);
            if (parsedDroid.saveDefault) {
                return await handleDroidSetSkin(messages, parsedDroid.skin, locale);
            }
            return t(locale, 'render_droid.err_expected_droid');
        }

        // Configurar skin predeterminada de osu!droid sin adjuntar replay (-setskin / -skin ... -default)
        const parsedDroid = parseDroidArgs(effectiveArgs);
        if (parsedDroid.saveDefault && forcedMode !== 'bancho') {
            return await handleDroidSetSkin(messages, parsedDroid.skin, locale);
        }

        // --- Flujo Bancho / osu!standard (.osr o embed Top Global vía o!rdr) ---
        return await handleOrdrRender(messages, effectiveArgs, locale);
    } catch (err) {
        if (err.isCooldownError) {
            return `⏳ ${err.message}`;
        }
        if (err.isValidationError) {
            return err.message;
        }
        console.error("Error en s.render:", err);
        if (err.message && !err.message.includes('Unexpected token') && !err.message.includes('fetch')) {
            return `❌ ${err.message}`;
        }
        return t(locale, 'general.error_unexpected');
    }
}

run.alias = {
    "render": { "args": "" }
};

run.flags = ['-skin', '-skins', '-setskin', '-default', '-res', '-resolution', '-fps', '-preset', '-trim', '-start', '-end', '-nocache', '-config'];

run.description = {
    'header': t('es', 'commands.render.header'),
    'body': t('es', 'commands.render.body'),
    'usage': t('es', 'commands.render.usage')
};

module.exports = { run, startRenderFlow, startDroidRenderFlow, description: run.description };
