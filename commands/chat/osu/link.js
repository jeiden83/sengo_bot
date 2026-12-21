const OsuUserModel = require("../../../models/OsuUserModel.js");
const osuDroidModel = require("../../../models/osuDroidModel.js");
const { argsParserNoCommand } = require("../../utils/osu.js"); 
const { getRedirectUri, getAuthUrl } = require("../../../utils/osuAuth.js");
const { doOsuOAuthEmbed } = require("../../../views/osuUserViews.js");
const { t } = require("../../../utils/i18n.js");

async function run(messages, args) {
    const { message, res, logger } = messages;
    const locale = message.locale || 'es';

    try {
        const discord_id = message.author.id;

        const safeArgs = Array.isArray(args) ? args : [];
        const respondText = async (text) => {
            if (messages.isSlash && messages.interaction) {
                await messages.interaction.reply({ content: text });
                return true;
            }
            return text;
        };

        // 1. Si se provee la palabra "unlink" o "desvincular"
        const isUnlink = safeArgs.some(arg => typeof arg === 'string' && (arg.toLowerCase() === 'unlink' || arg.toLowerCase() === 'desvincular'));
        const isDefaultFlag = safeArgs.some(arg => typeof arg === 'string' && ['-default', '--default', '-def', '--def'].includes(arg.toLowerCase()));
        const SERVER_ALIASES = {
            bancho: 'bancho',
            droid: 'droid', osudroid: 'droid', od: 'droid', odroid: 'droid', dpp: 'droid',
            gatari: 'gatari',
            mameosu: 'mameosu', mamesosu: 'mameosu', mosu: 'mameosu'
        };
        const normalizeServerToken = (raw) => {
            if (!raw || typeof raw !== 'string') return null;
            const key = raw.toLowerCase().replace(/^--?/, '').trim();
            return SERVER_ALIASES[key] || null;
        };
        let requestedServer = null;
        for (let i = 0; i < safeArgs.length; i++) {
            const raw = safeArgs[i];
            if (typeof raw !== 'string') continue;
            const lower = raw.toLowerCase();
            if (['-server', '--server', '-srv', '--srv'].includes(lower) && typeof safeArgs[i + 1] === 'string') {
                const candidate = normalizeServerToken(safeArgs[i + 1]);
                if (candidate) requestedServer = candidate;
            } else if (lower.startsWith('-server=') || lower.startsWith('--server=') || lower.startsWith('-srv=') || lower.startsWith('--srv=')) {
                const candidate = normalizeServerToken(raw.split('=')[1]);
                if (candidate) requestedServer = candidate;
            } else if (lower.startsWith('-default=') || lower.startsWith('--default=')) {
                const candidate = normalizeServerToken(raw.split('=')[1]);
                if (candidate) requestedServer = candidate;
            } else {
                const candidate = normalizeServerToken(raw);
                if (candidate && (raw.startsWith('-') || isDefaultFlag)) {
                    requestedServer = candidate;
                }
            }
        }
        const nonFlagTokens = safeArgs.filter(arg => {
            if (typeof arg !== 'string') return false;
            if (arg.startsWith('-')) return false;
            const lower = arg.toLowerCase();
            if (lower === 'unlink' || lower === 'desvincular') return false;
            if (isDefaultFlag && normalizeServerToken(arg)) return false;
            return true;
        });

        // 1.2. Cambiar servidor predeterminado sin vincular cuenta nueva (ej: s.link -default droid / s.link -server mameosu)
        if (!isUnlink && (isDefaultFlag || (requestedServer && requestedServer !== 'droid')) && nonFlagTokens.length === 0) {
            if (!requestedServer) {
                return respondText(t(locale, 'link.default_usage'));
            }
            const prefRes = await OsuUserModel.setPreferredServer(discord_id, requestedServer);
            if (!prefRes.success) {
                return respondText(t(locale, 'link.default_error'));
            }
            return respondText(t(locale, 'link.default_updated', { server: requestedServer }));
        }

        // 1.5. Flujo para osu!droid (-droid)
        const DROID_FLAGS = new Set(['-droid', '--droid', '-osudroid', '--osudroid', '-od', '-odroid']);
        const isDroid = safeArgs.some(arg => typeof arg === 'string' && DROID_FLAGS.has(arg.toLowerCase()));
        if (isDroid) {
            const respond = respondText;

            if (isUnlink) {
                const existing = await OsuUserModel.getLinkedUser(res?.User, discord_id);
                await osuDroidModel.unlinkDroidUser(discord_id);
                if (existing?.osu_server === 'droid') {
                    await OsuUserModel.setPreferredServer(discord_id, 'bancho');
                }
                return respond(t(locale, 'droid.unlink_success') || '✅ Se ha desvinculado tu cuenta de osu!droid.');
            }

            const target = safeArgs.filter(a => typeof a === 'string' && !a.startsWith('-')).join(' ').trim();
            if (!target) {
                return respond(t(locale, 'droid.link_usage') || '💡 Uso: `s.link -droid <nombre_o_uid>`');
            }

            if (logger) logger.process(t(locale, 'droid.searching') || 'Consultando API de osu!droid...');
            const profile = await osuDroidModel.resolveDroidUser(target);
            if (!profile) {
                return respond(t(locale, 'droid.user_not_found', { user: target }) || `❌ No se encontró al jugador **${target}** en osu!droid.`);
            }

            const linkRes = await osuDroidModel.linkDroidUser(discord_id, profile.UserId);
            if (!linkRes.success) {
                return respond(`❌ Error al vincular cuenta en la base de datos: ${linkRes.error}`);
            }

            // Si pasó -default o no tiene cuenta de Bancho vinculada, guardar droid como servidor preferido
            const existingUser = await OsuUserModel.getLinkedUser(res?.User, discord_id);
            const hasBancho = Boolean(existingUser && existingUser.osu_id);
            let defaultNote = '';
            if (isDefaultFlag || !hasBancho) {
                await OsuUserModel.setPreferredServer(discord_id, 'droid');
                defaultNote = `\n${t(locale, 'link.default_updated', { server: 'droid' })}`;
            } else {
                defaultNote = `\n${t(locale, 'link.default_tip', { server: 'droid' })}`;
            }

            return respond((t(locale, 'droid.link_success', { username: profile.Username, uid: profile.UserId }) ||
                `✅ Cuenta de osu!droid **${profile.Username}** (UID: \`${profile.UserId}\`) vinculada exitosamente.`) + defaultNote);
        }

        // 2. Verificar si se solicitó explícitamente el flujo tradicional (chat)
        const isChat = args && args.some(arg => typeof arg === 'string' && arg.toLowerCase() === '-chat');

        // Manejo especial para Comandos Slash
        if (messages.isSlash && messages.interaction) {
            const interaction = messages.interaction;

            if (isUnlink) {
                if (logger) logger.process(t(locale, 'link.unlinking'));
                await OsuUserModel.unlinkUser(res.User, discord_id);
                await interaction.reply({ content: t(locale, 'link.unlink_success') });
                return true;
            }

            if (isChat) {
                const cleanArgs = args.filter(arg => typeof arg === 'string' && arg.toLowerCase() !== '-chat');
                const parsed_args = argsParserNoCommand(cleanArgs);

                if (parsed_args.username[0].length === 0) {
                    if (logger) logger.process(t(locale, 'link.unlinking_legacy'));
                    await OsuUserModel.unlinkUser(res.User, discord_id);
                    await interaction.reply({ content: t(locale, 'link.unlink_success_legacy', { username: message.author.username }) });
                    return true;
                }

                if (logger) logger.process(t(locale, 'link.fetching_user', { username: parsed_args.username[0] }));
                const osu_user = await OsuUserModel.getOsuUser(parsed_args);

                if (typeof osu_user === "string") {
                    await interaction.reply({ content: t(locale, 'link.user_not_exist', { username: parsed_args.username[0] }) });
                    return true;
                }

                if (logger) logger.process(t(locale, 'link.saving_link', { username: osu_user.username }));
                const resRecord = await OsuUserModel.linkUser(res.User, discord_id, osu_user.id, parsed_args.gamemode);
                const replyText = (resRecord.status === 1) ?
                    t(locale, 'link.link_success', { username: osu_user.username }) : t(locale, 'link.link_error');

                await interaction.reply({ content: replyText });
                return true;
            }

            // Flujo OAuth por defecto para Slash: efímero en el chat
            if (logger) logger.process(t(locale, 'link.generating_url'));
            const redirectUri = getRedirectUri();
            const authUrl = getAuthUrl(discord_id, redirectUri);
            const embed = doOsuOAuthEmbed(authUrl, message);

            await interaction.reply({ embeds: [embed], ephemeral: true });
            return true;
        }

        // Flujo para comandos de Chat (no slash)
        if (isUnlink) {
            if (logger) logger.process(t(locale, 'link.unlinking'));
            await OsuUserModel.unlinkUser(res.User, discord_id);
            return t(locale, 'link.unlink_success');
        }

        if (isChat) {
            // Filtrar el flag -chat de los argumentos
            const cleanArgs = args.filter(arg => typeof arg === 'string' && arg.toLowerCase() !== '-chat');
            const parsed_args = argsParserNoCommand(cleanArgs);

            // Si no hay un nombre
            if (parsed_args.username[0].length === 0) {
                if (logger) logger.process(t(locale, 'link.unlinking_legacy'));
                await OsuUserModel.unlinkUser(res.User, discord_id);
                return t(locale, 'link.unlink_success_legacy', { username: message.author.username });
            }

            // Hay un nombre en el argumento
            if (logger) logger.process(t(locale, 'link.fetching_user', { username: parsed_args.username[0] }));
            const osu_user = await OsuUserModel.getOsuUser(parsed_args);

            if (typeof osu_user === "string") return t(locale, 'link.user_not_exist', { username: parsed_args.username[0] });
            
            if (logger) logger.process(t(locale, 'link.saving_link', { username: osu_user.username }));
            return OsuUserModel.linkUser(res.User, discord_id, osu_user.id, parsed_args.gamemode)
                .then(resRecord => (resRecord.status === 1) ?
                    t(locale, 'link.link_success', { username: osu_user.username }) : t(locale, 'link.link_error')
            );
        }

        // Flujo OAuth por defecto para Chat: envía DM
        if (logger) logger.process(t(locale, 'link.generating_url'));
        // Obtener URLs para OAuth
        const redirectUri = getRedirectUri();
        const authUrl = getAuthUrl(discord_id, redirectUri);

        // Crear Embed bonito utilizando la capa de visualización (View)
        const embed = doOsuOAuthEmbed(authUrl, message);

        if (logger) logger.process(t(locale, 'link.sending_dm'));
        // Enviar por DM para máxima privacidad
        try {
            await message.author.send({ embeds: [embed] });
            const replyText = t(locale, 'link.check_dm');
            if (typeof message.reply === 'function') {
                await message.reply(replyText);
                return null;
            }
            return replyText;
        } catch (dmError) {
            console.error(`Error al enviar DM de vinculación a ${message.author.username}:`, dmError);
            return t(locale, 'link.err_dm');
        }

    } catch (error) {
        console.error('Error en el comando link:', error);
        return t(locale, 'link.err_unexpected');
    }
}

run.description = {
    'header': t('es', 'commands.link.header'),
    'body': t('es', 'commands.link.body'),
    'usage': t('es', 'commands.link.usage')
};
run.flags = ['-chat', '-droid', '-default', '-server', '-gatari', '-mameosu', '-bancho'];

module.exports = { run, description: run.description, flags: run.flags };