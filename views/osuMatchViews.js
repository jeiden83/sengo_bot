const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { getEmbedColor } = require('./osuViewHelpers.js');
const { t } = require('../utils/i18n.js');

const OSU_BASE = 'https://osu.ppy.sh/';
const DROID_COLOR = 0xff79c6;
const MAX_DESCRIPTION_LEN = 4096;
const MAX_FIELD_LEN = 1024;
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
    const icons = ['🥇', '🥈', '🥉'];
    for (let i = 0; i < Math.min(3, topCandidates.length); i++) {
        medals.set(topCandidates[i].userId, icons[i]);
    }
    return medals;
}

/**
 * Formatea el nombre del jugador (con enlace a Bancho o en negrita para osu!droid).
 */
function formatPlayerLink(username, userId, source, isBold = false) {
    const safeName = username.replace(/([_*~`|\[\]()])/g, '\\$1');
    if (source === 'droid') {
        return isBold ? `**${safeName}**` : safeName;
    }
    return isBold ? `[**${safeName}**](${OSU_BASE}u/${userId})` : `[${safeName}](${OSU_BASE}u/${userId})`;
}

/**
 * Formatea líneas compactas con estilo propio de Sengo:
 * Medalla o badge `#N` a la izquierda, jugador, matchcost destacado y mapas jugados.
 */
function formatCompactLines(players, usersMap, medalsMap, totalGames, startIndex = 1, source = 'bancho') {
    const lines = [];
    for (let i = 0; i < players.length; i++) {
        const entry = players[i];
        const rankNum = startIndex + i;
        const medal = medalsMap.get(entry.userId);
        const prefix = medal ? `${medal}` : `\`#${rankNum}\``;
        const username = getUsername(usersMap, entry.userId);
        const namePart = formatPlayerLink(username, entry.userId, source, Boolean(medal));
        const costStr = entry.matchCost.toFixed(2);
        const playedStr = totalGames > 0 ? ` *(${entry.played}/${totalGames})*` : '';

        lines.push(`${prefix} ${namePart} — **\`${costStr}\`**${playedStr}`);
    }
    return lines.join('\n');
}

/**
 * Formatea líneas completas (desglose matemático de rendimiento, participación, mods, tiebreaker y promedio).
 */
function formatFullLines(players, usersMap, startIndex = 1, source = 'bancho') {
    const lines = [];
    for (let i = 0; i < players.length; i++) {
        const entry = players[i];
        const rankNum = startIndex + i;
        const username = getUsername(usersMap, entry.userId);
        const namePart = formatPlayerLink(username, entry.userId, source, rankNum <= 3);
        const costStr = entry.matchCost.toFixed(2);
        const perfStr = entry.performanceCost.toFixed(2);
        const partStr = entry.participationBonusFactor.toFixed(2);
        const modsStr = entry.modsBonusFactor.toFixed(2);
        const tbStr = entry.tiebreakerBonus.toFixed(2);
        const avgStr = formatWithCommas(entry.avgScore);

        lines.push(
            `\`#${rankNum}\` ${namePart}\n` +
            `↳ \`${costStr} = (${perfStr} × ${partStr} × ${modsStr}) + ${tbStr}\` • \`${avgStr}\``
        );
    }
    return lines.join('\n');
}

function truncateText(text, maxLen, fallback) {
    if (text.length <= maxLen) return text;

    const suffix = '\n...';
    let truncated = text;
    while (truncated.length + suffix.length > maxLen) {
        const lastNewline = truncated.lastIndexOf('\n');
        if (lastNewline === -1) return fallback;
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
 * Construye el Embed principal de Match Cost con estilo visual propio de Sengo.
 */
function doMatchCostEmbed(result, { display = 'compact', page = 0, locale = 'es' } = {}) {
    const matchId = result.match?.id;
    const source = result.source || 'bancho';
    const rawName = String(result.match?.name || `Match #${matchId}`);
    const cleanTitle = rawName.replace(/[()]/g, '').trim() || rawName;
    const matchUrl = result.matchUrl || `${OSU_BASE}community/matches/${matchId}`;

    const authorName = source === 'droid'
        ? t(locale, 'matchcost.author_droid')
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

    if (!isFull && result.mvpAvatarUrl) {
        embed.setThumbnail(result.mvpAvatarUrl);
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

        const headerLines = [
            `${scoreIcon} **${scoreLabel}:** 🔵 **${blueScore}** — **${redScore}** 🔴`,
            `🗺️ **${mapsLabel}**${mvpBanner}`
        ];

        const medals = getMedalsMap(result);
        const blueLines = isFull
            ? formatFullLines(result.blue.players, result.users, 1, source)
            : formatCompactLines(result.blue.players, result.users, medals, result.gamesCount, 1, source);
        const redLines = isFull
            ? formatFullLines(result.red.players, result.users, 1, source)
            : formatCompactLines(result.red.players, result.users, medals, result.gamesCount, 1, source);

        const blueTitle = `🔵 ${t(locale, 'matchcost.blue_team')} (${blueScore})`;
        const redTitle = `🔴 ${t(locale, 'matchcost.red_team')} (${redScore})`;

        // Usar campos separados por equipo si caben en 1024 caracteres; si no, volcar a la descripción
        if ((blueLines || '-').length <= MAX_FIELD_LEN && (redLines || '-').length <= MAX_FIELD_LEN) {
            embed.setDescription(headerLines.join('\n'));
            embed.addFields(
                { name: blueTitle, value: blueLines || '-', inline: false },
                { name: redTitle, value: redLines || '-', inline: false }
            );
        } else {
            const fullDesc = [
                ...headerLines,
                '',
                `**${blueTitle}**`,
                blueLines || '-',
                '',
                `**${redTitle}**`,
                redLines || '-'
            ].join('\n');
            embed.setDescription(truncateText(fullDesc, MAX_DESCRIPTION_LEN, t(locale, 'matchcost.too_many_players')));
        }

        embed.setFooter({
            text: isFull
                ? t(locale, 'matchcost.full_footer')
                : t(locale, 'matchcost.compact_footer', { count: result.gamesCount })
        });

        return embed;
    }

    // HeadToHead con paginación de 20 jugadores por página
    const totalPages = Math.max(1, Math.ceil(result.players.length / HEAD_TO_HEAD_PER_PAGE));
    const safePage = Math.max(0, Math.min(page, totalPages - 1));
    const startIdx = safePage * HEAD_TO_HEAD_PER_PAGE;
    const slice = result.players.slice(startIdx, startIdx + HEAD_TO_HEAD_PER_PAGE);

    const medals = safePage === 0 ? getMedalsMap(result) : new Map();
    const lines = isFull
        ? formatFullLines(slice, result.users, startIdx + 1, source)
        : formatCompactLines(slice, result.users, medals, result.gamesCount, startIdx + 1, source);

    const playersLabel = t(locale, 'matchcost.players_count', { count: result.players.length });
    const header = `🗺️ **${mapsLabel}** • 👥 **${playersLabel}**${mvpBanner}`;

    embed.setDescription(
        truncateText(`${header}\n\n${lines}`, MAX_DESCRIPTION_LEN, t(locale, 'matchcost.too_many_players'))
    );

    const baseFooter = isFull
        ? t(locale, 'matchcost.full_footer')
        : t(locale, 'matchcost.compact_footer', { count: result.gamesCount });
    const pageFooter = totalPages > 1
        ? ` | ${t(locale, 'matchcost.page_footer', { current: safePage + 1, total: totalPages })}`
        : '';

    embed.setFooter({ text: `${baseFooter}${pageFooter}` });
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
