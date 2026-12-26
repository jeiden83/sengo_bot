const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { getEmbedColor } = require('./osuViewHelpers.js');
const { t } = require('../utils/i18n.js');

const OSU_BASE = 'https://osu.ppy.sh/';
const DROID_COLOR = 0xff79c6;
const MAX_DESCRIPTION_LEN = 4096;
const HEAD_TO_HEAD_PER_PAGE = 20;

function formatWithCommas(num) {
    return Math.trunc(Number(num) || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function getUsername(usersMap, userId) {
    return usersMap?.get(userId)?.username || `<user ${userId}>`;
}

/**
 * Obtiene el jugador MVP global (mayor matchcost).
 */
function getMvpEntry(result) {
    if (result.type === 'TeamVS') {
        const candidates = [result.red.players[0], result.blue.players[0]].filter(Boolean);
        candidates.sort((a, b) => b.matchCost - a.matchCost);
        return candidates[0] || null;
    }
    if (result.type === 'HeadToHead') {
        return result.players[0] || null;
    }
    return null;
}

/**
 * Calcula los anchos máximos de columna para alinear el bloque monospace.
 */
function computeLengths(playerLists, usersMap, startIndex = 1) {
    const lengths = {
        index: 2,
        name: 0,
        performance: 0,
        participation: 0,
        mods: 0,
        tiebreaker: 0,
        avgScore: 0
    };

    for (const list of playerLists) {
        for (let idx = 0; idx < list.length; idx++) {
            const entry = list[idx];
            const displayIdx = `${startIndex + idx}.`;
            const name = getUsername(usersMap, entry.userId);
            const perf = entry.performanceCost.toFixed(2);
            const part = entry.participationBonusFactor.toFixed(2);
            const mods = entry.modsBonusFactor.toFixed(2);
            const tb = entry.tiebreakerBonus.toFixed(2);
            const avg = formatWithCommas(entry.avgScore);

            if (displayIdx.length > lengths.index) lengths.index = displayIdx.length;
            if (name.length > lengths.name) lengths.name = name.length;
            if (perf.length > lengths.performance) lengths.performance = perf.length;
            if (part.length > lengths.participation) lengths.participation = part.length;
            if (mods.length > lengths.mods) lengths.mods = mods.length;
            if (tb.length > lengths.tiebreaker) lengths.tiebreaker = tb.length;
            if (avg.length > lengths.avgScore) lengths.avgScore = avg.length;
        }
    }

    return lengths;
}

/**
 * Obtiene el mapa de medallas 🥇 🥈 🥉 para los 3 mejores matchcosts globales de la sala.
 */
function getMedalsMap(result) {
    const topCandidates = [];

    if (result.type === 'TeamVS') {
        topCandidates.push(...result.red.players.slice(0, 3));
        topCandidates.push(...result.blue.players.slice(0, 3));
        topCandidates.sort((a, b) => b.matchCost - a.matchCost);
    } else if (result.type === 'HeadToHead') {
        topCandidates.push(...result.players.slice(0, 3));
    }

    const medals = new Map();
    const icons = [' 🥇', ' 🥈', ' 🥉'];
    for (let i = 0; i < Math.min(3, topCandidates.length); i++) {
        medals.set(topCandidates[i].userId, icons[i]);
    }
    return medals;
}

function formatPlayerName(nameStr, userId, usersMap, source) {
    if (source === 'droid') {
        const profileUrl = usersMap?.get(userId)?.profile_url;
        return profileUrl ? `[\`${nameStr}\`](${profileUrl})` : `\`${nameStr}\``;
    }
    return `[\`${nameStr}\`](${OSU_BASE}u/${userId})`;
}

function formatCompactLines(players, lengths, usersMap, medalsMap, startIndex = 1, source = 'bancho') {
    const lines = [];
    for (let i = 0; i < players.length; i++) {
        const entry = players[i];
        const idxStr = `${startIndex + i}.`.padEnd(lengths.index, ' ');
        const nameStr = getUsername(usersMap, entry.userId).padEnd(lengths.name, ' ');
        const costStr = entry.matchCost.toFixed(2);
        const medal = medalsMap.get(entry.userId) || '';
        lines.push(`\`${idxStr}\` ${formatPlayerName(nameStr, entry.userId, usersMap, source)} \`${costStr}\`${medal}`);
    }
    return lines.join('\n');
}

function formatFullLines(players, lengths, usersMap, startIndex = 1, source = 'bancho', showTiebreaker = true) {
    const lines = [];
    for (let i = 0; i < players.length; i++) {
        const entry = players[i];
        const idxStr = `${startIndex + i}.`.padEnd(lengths.index, ' ');
        const nameStr = getUsername(usersMap, entry.userId).padEnd(lengths.name, ' ');
        const costStr = entry.matchCost.toFixed(2);
        const perfStr = entry.performanceCost.toFixed(2).padStart(lengths.performance, ' ');
        const partStr = entry.participationBonusFactor.toFixed(2).padStart(lengths.participation, ' ');
        const modsStr = entry.modsBonusFactor.toFixed(2).padStart(lengths.mods, ' ');
        const tbPart = showTiebreaker ? ` + ${entry.tiebreakerBonus.toFixed(2).padStart(lengths.tiebreaker, ' ')}` : '';
        const avgStr = formatWithCommas(entry.avgScore).padStart(lengths.avgScore, ' ');

        lines.push(
            `\`${idxStr}\` ${formatPlayerName(nameStr, entry.userId, usersMap, source)} ` +
            `\`${costStr} = (${perfStr} * ${partStr} * ${modsStr})${tbPart}\` \`${avgStr}\``
        );
    }
    return lines.join('\n');
}

function truncateDescription(description, locale) {
    if (description.length <= MAX_DESCRIPTION_LEN) return description;

    const suffix = '\n...';
    let truncated = description;
    while (truncated.length + suffix.length > MAX_DESCRIPTION_LEN) {
        const lastNewline = truncated.lastIndexOf('\n');
        if (lastNewline === -1) {
            return t(locale, 'matchcost.too_many_players');
        }
        truncated = truncated.slice(0, lastNewline);
    }
    return truncated + suffix;
}

/**
 * Construye el texto informativo superior si se usaron warmups, skip_last o multiplicador EZ.
 */
function buildMatchCostContent(result, locale = 'es') {
    const parts = [];

    if (result.warmups > 0) {
        parts.push(
            result.warmups === 1
                ? t(locale, 'matchcost.ignoring_warmup_one')
                : t(locale, 'matchcost.ignoring_warmup_many', { count: result.warmups })
        );
    }

    if (result.skipLast > 0) {
        parts.push(
            result.skipLast === 1
                ? t(locale, 'matchcost.ignoring_last_one')
                : t(locale, 'matchcost.ignoring_last_many', { count: result.skipLast })
        );
    }

    if (result.ezMult !== 1.0) {
        parts.push(t(locale, 'matchcost.ez_mult_info', { mult: result.ezMult.toFixed(2) }));
    }

    return parts.length > 0 ? parts.join(' • ') : '';
}

/**
 * Construye el Embed principal de Match Cost (cabecera resumen de Sengo + tabla alineada).
 */
function doMatchCostEmbed(result, { display = 'compact', page = 0, locale = 'es' } = {}) {
    const matchId = result.match?.id;
    const source = result.source || 'bancho';
    const rawName = String(result.match?.name || `Match #${matchId}`);
    const cleanTitle = rawName.replace(/[()]/g, '').trim() || rawName;
    const matchUrl = result.matchUrl || `${OSU_BASE}community/matches/${matchId}`;

    const authorName = source === 'droid'
        ? t(locale, 'matchcost.author_droid')
        : source === 'lazer'
            ? t(locale, 'matchcost.author_lazer')
            : t(locale, 'matchcost.author_bancho');

    const embed = new EmbedBuilder()
        .setColor(source === 'droid' ? DROID_COLOR : getEmbedColor('osu'))
        .setAuthor({ name: authorName })
        .setTitle(cleanTitle)
        .setURL(matchUrl);

    if (result.type === 'NoGames') {
        const desc = result.warmups === 1
            ? t(locale, 'matchcost.no_games_one')
            : t(locale, 'matchcost.no_games_many', { warmups: result.warmups });
        embed.setDescription(desc);
        return embed;
    }

    const isFull = display === 'full';
    const mvp = getMvpEntry(result);
    const mvpName = mvp ? getUsername(result.users, mvp.userId) : null;
    const mvpCost = mvp ? mvp.matchCost.toFixed(2) : null;
    const allPlayers = result.type === 'TeamVS'
        ? [...result.blue.players, ...result.red.players]
        : result.players;
    const hasTiebreaker = allPlayers.some(p => (p.tiebreakerBonus || 0) > 0);

    if (result.mvpAvatarUrl) {
        embed.setThumbnail(result.mvpAvatarUrl);
    }
    if (isFull) {
        embed.setFooter({ text: t(locale, hasTiebreaker ? 'matchcost.full_footer' : 'matchcost.full_footer_no_tb') });
    }

    const mapsLabel = result.gamesCount === 1
        ? t(locale, 'matchcost.maps_one')
        : t(locale, 'matchcost.maps_many', { count: result.gamesCount });

    const mvpBanner = mvpName
        ? ` • ⭐ **MVP:** **${mvpName}** (\`${mvpCost}\`)`
        : '';

    if (result.type === 'TeamVS') {
        const blueScore = result.blue.winCount;
        const redScore = result.red.winCount;
        const scoreIcon = result.finished ? '🏆' : '⚡';
        const scoreLabel = result.finished
            ? t(locale, 'matchcost.final_score')
            : t(locale, 'matchcost.current_score');

        const lengths = computeLengths([result.blue.players, result.red.players], result.users, 1);
        const medals = getMedalsMap(result);

        const blueLines = isFull
            ? formatFullLines(result.blue.players, lengths, result.users, 1, source, hasTiebreaker)
            : formatCompactLines(result.blue.players, lengths, result.users, medals, 1, source);

        const redLines = isFull
            ? formatFullLines(result.red.players, lengths, result.users, 1, source, hasTiebreaker)
            : formatCompactLines(result.red.players, lengths, result.users, medals, 1, source);

        const sections = [
            `${scoreIcon} **${scoreLabel}:** 🔵 **${blueScore}** — **${redScore}** 🔴`,
            `🗺️ **${mapsLabel}**${mvpBanner}`,
            '',
            `:large_blue_diamond: **${t(locale, 'matchcost.blue_team')}**`,
            blueLines || '-',
            '',
            `:small_red_triangle: **${t(locale, 'matchcost.red_team')}**`,
            redLines || '-'
        ];

        embed.setDescription(truncateDescription(sections.join('\n'), locale));
        return embed;
    }

    // HeadToHead con paginación de 20 jugadores por página
    const totalPages = Math.max(1, Math.ceil(result.players.length / HEAD_TO_HEAD_PER_PAGE));
    const safePage = Math.max(0, Math.min(page, totalPages - 1));
    const startIdx = safePage * HEAD_TO_HEAD_PER_PAGE;
    const slice = result.players.slice(startIdx, startIdx + HEAD_TO_HEAD_PER_PAGE);

    const lengths = computeLengths([slice], result.users, startIdx + 1);
    const medals = safePage === 0 ? getMedalsMap(result) : new Map();

    const lines = isFull
        ? formatFullLines(slice, lengths, result.users, startIdx + 1, source, hasTiebreaker)
        : formatCompactLines(slice, lengths, result.users, medals, startIdx + 1, source);

    const playersLabel = t(locale, 'matchcost.players_count', { count: result.players.length });
    const header = `🗺️ **${mapsLabel}** • 👥 **${playersLabel}**${mvpBanner}`;

    embed.setDescription(truncateDescription(`${header}\n\n${lines}`, locale));

    if (totalPages > 1) {
        const pageFooter = t(locale, 'matchcost.page_footer', { current: safePage + 1, total: totalPages });
        const existingFooter = embed.data.footer?.text;
        embed.setFooter({ text: existingFooter ? `${existingFooter} | ${pageFooter}` : pageFooter });
    }

    return embed;
}

/**
 * Construye la fila de botones interactivos (cambio Compact/Full y paginación si aplica).
 */
function buildMatchCostComponents(result, { display = 'compact', page = 0, locale = 'es' } = {}) {
    if (result.type === 'NoGames') return [];

    const row = new ActionRowBuilder();
    const isFull = display === 'full';

    if (result.type === 'HeadToHead') {
        const totalPages = Math.max(1, Math.ceil(result.players.length / HEAD_TO_HEAD_PER_PAGE));
        if (totalPages > 1) {
            row.addComponents(
                new ButtonBuilder()
                    .setCustomId('mc_prev')
                    .setLabel('◀')
                    .setStyle(ButtonStyle.Secondary)
                    .setDisabled(page <= 0),
                new ButtonBuilder()
                    .setCustomId('mc_next')
                    .setLabel('▶')
                    .setStyle(ButtonStyle.Secondary)
                    .setDisabled(page >= totalPages - 1)
            );
        }
    }

    row.addComponents(
        new ButtonBuilder()
            .setCustomId('mc_toggle_display')
            .setLabel(isFull ? t(locale, 'matchcost.btn_compact') : t(locale, 'matchcost.btn_full'))
            .setStyle(ButtonStyle.Primary)
    );

    return [row];
}

module.exports = {
    doMatchCostEmbed,
    buildMatchCostContent,
    buildMatchCostComponents,
    HEAD_TO_HEAD_PER_PAGE
};
