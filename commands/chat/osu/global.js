const OsuUserModel = require("../../../models/OsuUserModel.js");
const { doOsuGlobalRankingEmbed, doOsuGlobalPlaysListEmbed } = require("../../../views/osuRankingViews.js");
const { buildPaginationRow } = require("../../../views/osuViewHelpers.js");
const { argsParserNoCommand } = require("../../utils/argsParser.js");
const { t } = require("../../../utils/i18n.js");

const GAMEMODE_NAMES = {
    osu: 'osu!standard',
    taiko: 'osu!taiko',
    fruits: 'osu!catch',
    mania: 'osu!mania'
};

/**
 * Maneja la vista de mejores jugadas globales (-plays -> osu.ppy.sh/rankings/top-plays/{mode}).
 */
async function handleGlobalTopPlays(messages, targetGamemode, gamemodeName, embedPage) {
    const { message } = messages;
    const locale = message.locale || 'es';
    const pageSize = 5;

    let startIndex = Math.max(0, (embedPage - 1) * pageSize);

    let initial;
    try {
        initial = await OsuUserModel.fetchGlobalTopPlaysPage(targetGamemode, startIndex, pageSize);
    } catch (err) {
        console.error("Error al obtener top plays globales:", err);
        return t(locale, 'global.err_plays_api');
    }

    if (!initial.chunk || initial.chunk.length === 0) {
        return t(locale, 'global.no_plays');
    }

    const total = initial.total;
    const maxStart = Math.max(0, Math.floor((total - 1) / pageSize) * pageSize);
    if (startIndex > maxStart) startIndex = maxStart;

    const embed = doOsuGlobalPlaysListEmbed({
        chunk: initial.chunk,
        startIndex,
        total,
        gamemodeName,
        targetGamemode,
        message
    });

    const hasButtons = total > pageSize;
    const components = hasButtons
        ? [buildPaginationRow({ prefix: 'global_plays', current: startIndex, total, pageSize })]
        : [];

    const sent_message = await message.channel.send({ embeds: [embed], components });
    if (!hasButtons || !sent_message || typeof sent_message.createMessageComponentCollector !== 'function') {
        return sent_message;
    }

    const collector = sent_message.createMessageComponentCollector({
        filter: i => i.user.id === message.author.id,
        idle: 60000
    });

    collector.on('collect', async i => {
        try {
            await i.deferUpdate();

            if (i.customId === 'global_plays_first') {
                startIndex = 0;
            } else if (i.customId === 'global_plays_prev') {
                startIndex = Math.max(0, startIndex - pageSize);
            } else if (i.customId === 'global_plays_next') {
                startIndex = Math.min(maxStart, startIndex + pageSize);
            } else if (i.customId === 'global_plays_last') {
                startIndex = maxStart;
            }

            const nextData = await OsuUserModel.fetchGlobalTopPlaysPage(targetGamemode, startIndex, pageSize);
            const nextEmbed = doOsuGlobalPlaysListEmbed({
                chunk: nextData.chunk,
                startIndex,
                total: nextData.total || total,
                gamemodeName,
                targetGamemode,
                message
            });

            await i.editReply({
                embeds: [nextEmbed],
                components: [buildPaginationRow({ prefix: 'global_plays', current: startIndex, total: nextData.total || total, pageSize })]
            });
        } catch (err) {
            console.error("Error en paginación de global -plays:", err);
        }
    });

    collector.on('end', async () => {
        try {
            await sent_message.edit({ components: [] });
        } catch {}
    });

    return sent_message;
}

async function run(messages, args) {
    const { message } = messages;
    const locale = message.locale || 'es';

    const parsed_args = argsParserNoCommand(args);
    const server = parsed_args.server || 'bancho';
    const isTopPlays = Array.isArray(args) && args.some(
        a => typeof a === 'string' && (a.toLowerCase() === '-plays' || a.toLowerCase() === '--plays')
    );

    // Determinar modo de juego
    let targetGamemode = parsed_args.gamemode;
    if (!targetGamemode) {
        try {
            const user_found = await OsuUserModel.getLinkedUser(messages.res?.User, message.author.id);
            if (user_found && user_found.main_gamemode) {
                targetGamemode = user_found.main_gamemode === 'std' ? 'osu' : user_found.main_gamemode;
            }
        } catch (err) {
            console.error("Error al resolver modo por defecto en global:", err);
        }
    }
    if (!targetGamemode || !GAMEMODE_NAMES[targetGamemode]) {
        targetGamemode = 'osu';
    }
    if (server === 'droid') {
        targetGamemode = 'osu';
    }

    const gamemodeName = server === 'droid' ? 'osu!droid' : GAMEMODE_NAMES[targetGamemode];
    const embedPage = Math.max(1, parsed_args.page || 1);

    // Modo top-plays globales (-plays)
    if (isTopPlays) {
        if (server !== 'bancho') {
            return t(locale, 'global.err_plays_server_unsupported');
        }
        return await handleGlobalTopPlays(messages, targetGamemode, gamemodeName, embedPage);
    }

    // Modo ranking global de amigos (-friends / -amigos)
    let friendsToken = null;
    let friendsOwnerKey = null;
    let friendsUsername = null;

    if (parsed_args.friendsFilter) {
        if (server !== 'bancho') {
            return t(locale, 'global.err_friends_server_unsupported');
        }

        const searchFilter = parsed_args.friendsFilter === 'SELF' ? message.author.id : parsed_args.friendsFilter;
        const userToken = await OsuUserModel.getOAuthTokenRecordByUsernameOrId(searchFilter);
        if (!userToken || !userToken.access_token) {
            const filterName = parsed_args.friendsFilter === 'SELF' ? message.author.username : parsed_args.friendsFilter;
            return t(locale, 'global.err_friends_not_linked', { filter: filterName });
        }

        friendsToken = userToken.access_token;
        friendsOwnerKey = String(userToken.osu_id || userToken.discord_id || userToken.username);
        friendsUsername = userToken.username || message.author.username;
    }

    const pageSize = 10;
    let startIndex = (embedPage - 1) * pageSize;

    let initial;
    try {
        initial = await OsuUserModel.fetchGlobalRankingPage({
            gamemode: targetGamemode,
            startIndex,
            server,
            friendsToken,
            friendsOwnerKey
        });
    } catch (err) {
        console.error(`Error al obtener ranking global (${server}):`, err);
        const status = err?.response?.status;
        if (friendsUsername && (status === 401 || status === 403)) {
            return t(locale, 'global.err_friends_auth', { username: friendsUsername });
        }
        return t(locale, 'global.err_api');
    }

    if (!initial.chunk || initial.chunk.length === 0) {
        return friendsUsername
            ? t(locale, 'global.no_friends_players', { username: friendsUsername })
            : t(locale, 'global.no_players');
    }

    let total = initial.total;
    const getMaxStart = (tot) => Math.max(0, Math.floor((Math.max(1, tot) - 1) / pageSize) * pageSize);

    const buildEmbed = (chunk, idx, tot) => doOsuGlobalRankingEmbed({
        chunk,
        total: tot,
        startIndex: idx,
        gamemodeName,
        targetGamemode,
        server,
        friendsUsername,
        message
    });

    const hasButtons = total > pageSize;
    const components = hasButtons
        ? [buildPaginationRow({ prefix: 'global_rank', current: startIndex, total, pageSize })]
        : [];

    const sent_message = await message.channel.send({
        embeds: [buildEmbed(initial.chunk, startIndex, total)],
        components
    });

    if (!hasButtons || !sent_message || typeof sent_message.createMessageComponentCollector !== 'function') {
        return sent_message;
    }

    const collector = sent_message.createMessageComponentCollector({
        filter: i => i.user.id === message.author.id,
        idle: 60000
    });

    collector.on('collect', async i => {
        try {
            await i.deferUpdate();

            const maxStart = getMaxStart(total);
            if (i.customId === 'global_rank_first') {
                startIndex = 0;
            } else if (i.customId === 'global_rank_prev') {
                startIndex = Math.max(0, startIndex - pageSize);
            } else if (i.customId === 'global_rank_next') {
                startIndex = Math.min(maxStart, startIndex + pageSize);
            } else if (i.customId === 'global_rank_last') {
                startIndex = maxStart;
            }

            const nextData = await OsuUserModel.fetchGlobalRankingPage({
                gamemode: targetGamemode,
                startIndex,
                server,
                friendsToken,
                friendsOwnerKey
            });

            if (nextData.total > 0) total = nextData.total;

            await i.editReply({
                embeds: [buildEmbed(nextData.chunk, startIndex, total)],
                components: [buildPaginationRow({ prefix: 'global_rank', current: startIndex, total, pageSize })]
            });
        } catch (err) {
            console.error("Error en paginación de global:", err);
        }
    });

    collector.on('end', async () => {
        try {
            await sent_message.edit({ components: [] });
        } catch {}
    });

    return sent_message;
}

run.description = {
    'header': t('es', 'commands.global.header'),
    'body': t('es', 'commands.global.body'),
    'usage': t('es', 'commands.global.usage')
};
run.flags = ['-plays', '-friends', '-amigos', '-osu', '-taiko', '-fruits', '-mania', '-bancho', '-gatari', '-mameosu', '-droid', '-p'];

module.exports = { run, description: run.description, flags: run.flags };
