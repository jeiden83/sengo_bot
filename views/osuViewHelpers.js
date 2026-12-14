const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const emoji_mods = require("../src/emoji_mods.json");
const emoji_grades = require("../src/emoji_grades.json");
const emoji_difficulties = require("../src/emoji_difficulties.json");
const { colorear } = require("../commands/utils/admin.js");
const { formatNumber, formatDecimal } = require("../utils/i18n.js");

function getEmbedColor(message) {
    const roleColor = message.member?.roles?.highest?.color || '#ffffff';
    return roleColor !== 0 && roleColor !== undefined ? roleColor : '#ffffff';
}

function getFormattedScore(score, scoreMode = 'classic', locale = 'es') {
    const raw_score = scoreMode === 'lazer'
        ? (score.total_score || score.score || 0)
        : ((score.legacy_total_score && score.legacy_total_score > 0) ? score.legacy_total_score :
           (score.classic_total_score && score.classic_total_score > 0) ? score.classic_total_score :
           score.total_score || score.score || 0);
    return formatNumber(raw_score, locale);
}

function getGradeEmoji(rank, passed) {
    const rank_aliases = { "SS": "X", "SSH": "XH" };
    const rank_key = !passed ? "F" : (rank_aliases[rank] ?? rank);
    const grade_emoji = emoji_grades[rank_key] ?? emoji_grades["F"];
    return grade_emoji[0] === "grade_f" ? `:${grade_emoji[1]}:` : `<:${grade_emoji[0]}:${grade_emoji[1]}>`;
}

/**
 * Determina si una jugada proviene de osu! lazer.
 * Verifica build_id o si los puntajes total y legacy difieren (lazer estandarizado).
 */
function isLazerScore(score) {
    if (!score) return false;
    if (score.build_id !== null && score.build_id !== undefined) return true;
    if (score.is_lazer === true) return true;
    const total = Number(score.total_score || 0);
    const legacy = Number(score.legacy_total_score || 0);
    return total > 0 && legacy > 0 && total !== legacy;
}

function formatMods(mods, isLazer, isDroid = false) {
    if (!mods) return `<:NM:${emoji_mods["NM"]}>`;

    if (typeof mods === 'string') {
        const cleanStr = mods.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
        mods = (cleanStr === 'NM' || cleanStr === '') ? [] : (cleanStr.match(/.{1,2}/g) || []);
    }

    let effectiveIsLazer = false;
    let isDroidServer = false;

    if (typeof isLazer === 'object' && isLazer !== null) {
        effectiveIsLazer = isLazerScore(isLazer);
        isDroidServer = isLazer.server === 'droid' || isLazer.user?.server === 'droid' || isLazer.droid_mods !== undefined;
    } else {
        effectiveIsLazer = Boolean(isLazer);
        isDroidServer = isDroid === true ||
            isDroid === 'droid' ||
            (typeof isDroid === 'object' && isDroid !== null && (isDroid.server === 'droid' || isDroid.user?.server === 'droid' || isDroid.droid_mods !== undefined)) ||
            isLazer === 'droid';
    }

    let modsCopy = Array.isArray(mods) ? [...mods] : [];
    if (isDroidServer) {
        // En osu!droid no hay separación de servidores o clientes (Bancho vs Lazer), por lo que nunca se denota con el mod CL
        modsCopy = modsCopy.filter(m => (m.acronym || m) !== 'CL');
    } else if (!effectiveIsLazer) {
        const hasCL = modsCopy.some(m => (m.acronym || m) === 'CL');
        if (!hasCL) {
            const isObjectMod = modsCopy.length > 0 && typeof modsCopy[0] === 'object';
            if (isObjectMod) {
                modsCopy.push({ acronym: 'CL' });
            } else {
                modsCopy.push('CL');
            }
        }
    }

    if (modsCopy.length === 0) return `<:NM:${emoji_mods["NM"]}>`;

    return modsCopy.reduce((acc, mod) => {
        let settings_str = '';
        if (mod && mod.settings) {
            if (mod.acronym === 'DT' || mod.acronym === 'NC' || mod.acronym === 'HT') {
                if (mod.settings.speed_change) settings_str = `(${mod.settings.speed_change}x)`;
            } else if (mod.acronym === 'CS') {
                if (mod.settings.rateMultiplier != null) settings_str = `(${mod.settings.rateMultiplier}x)`;
            } else if (mod.acronym === 'DA') {
                let da_changes = [];
                if (mod.settings.circle_size !== undefined) da_changes.push(`CS${mod.settings.circle_size}`);
                if (mod.settings.approach_rate !== undefined) da_changes.push(`AR${mod.settings.approach_rate}`);
                if (mod.settings.overall_difficulty !== undefined) da_changes.push(`OD${mod.settings.overall_difficulty}`);
                if (mod.settings.drain_rate !== undefined) da_changes.push(`HP${mod.settings.drain_rate}`);
                if (da_changes.length > 0) settings_str = `(${da_changes.join(' ')})`;
            }
        }
        const rawAcronym = (typeof mod === 'object' && mod !== null) ? mod.acronym : mod;
        const modAcronym = String(rawAcronym || '').trim().toUpperCase();
        if (!modAcronym || modAcronym === 'NM') return acc;

        const emojiId = emoji_mods[modAcronym];
        const emojiStr = emojiId ? `<:${modAcronym}:${emojiId}>` : `\`${modAcronym}\``;
        return `${acc}${emojiStr}${settings_str}`;
    }, '');
}

function getStatsString(statistics = {}, mode = 'osu') {
    if (!statistics || statistics.is_estimated) {
        if (mode === 'mania') return `[?/?/?/?/?/?]`;
        if (mode === 'taiko') return `[?/?/?]`;
        return `[?/?/?/?]`;
    }
    const perfect = statistics.perfect !== undefined ? statistics.perfect : (statistics.count_geki || 0);
    const great = statistics.great !== undefined ? statistics.great : (statistics.count_300 || 0);
    const good = statistics.good !== undefined ? statistics.good : (statistics.count_katu || 0);
    const ok = statistics.ok !== undefined ? statistics.ok : (statistics.count_100 || 0);
    const meh = statistics.meh !== undefined ? statistics.meh : (statistics.count_50 || 0);
    const miss = statistics.miss !== undefined ? statistics.miss : (statistics.count_miss || 0);

    const missStr = miss > 0 ? colorear(miss, "rojo") : miss;

    if (mode === 'mania') {
        return `[${colorear(perfect, "cyan")}/${colorear(great, "amarillo")}/${colorear(good, "verde")}/${colorear(ok, "azul")}/${colorear(meh, "magenta")}/${missStr}]`;
    } else if (mode === 'taiko') {
        return `[${great}/${ok}/${missStr}]`;
    } else {
        return `[${great}/${ok}/${meh}/${missStr}]`;
    }
}

function getPlainStatsString(statistics = {}, mode = 'osu') {
    if (!statistics || statistics.is_estimated) {
        if (mode === 'mania') return `[?/?/?/?/?/?]`;
        if (mode === 'taiko') return `[?/?/?]`;
        return `[?/?/?/?]`;
    }
    const perfect = statistics.perfect !== undefined ? statistics.perfect : (statistics.count_geki || 0);
    const great = statistics.great !== undefined ? statistics.great : (statistics.count_300 || 0);
    const good = statistics.good !== undefined ? statistics.good : (statistics.count_katu || 0);
    const ok = statistics.ok !== undefined ? statistics.ok : (statistics.count_100 || 0);
    const meh = statistics.meh !== undefined ? statistics.meh : (statistics.count_50 || 0);
    const miss = statistics.miss !== undefined ? statistics.miss : (statistics.count_miss || 0);

    if (mode === 'mania') {
        return `[${perfect}/${great}/${good}/${ok}/${meh}/${miss}]`;
    } else if (mode === 'taiko') {
        return `[${great}/${ok}/${miss}]`;
    } else {
        return `[${great}/${ok}/${meh}/${miss}]`;
    }
}

function isLovedScore(score) {
    if (!score) return false;
    const b = score.beatmap || {};
    const bs = score.beatmapset || {};
    const status = b.status ?? bs.status ?? b.ranked_status ?? bs.ranked_status ?? b.ranked ?? bs.ranked ?? score.beatmap_status ?? score.status;
    if (typeof status === 'string' && status.toLowerCase() === 'loved') return true;
    if (status === 4) return true;
    return false;
}

function buildAnsiBlock(stats_str, user_pp, max_pp, pp_fc, locale = 'es') {
    const parseVal = (v) => {
        if (typeof v === 'number') return v;
        if (!v) return 0;
        let s = String(v).trim();
        if (s.includes('.') && s.includes(',')) {
            if (s.indexOf('.') < s.indexOf(',')) {
                // Formato es-ES: 1.333,81 -> 1333.81
                s = s.replace(/\./g, '').replace(',', '.');
            } else {
                // Formato en-US: 1,333.81 -> 1333.81
                s = s.replace(/,/g, '');
            }
        } else if (s.includes(',')) {
            s = s.replace(',', '.');
        }
        return parseFloat(s) || 0;
    };
    const numUserPp = parseVal(user_pp);
    const numMaxPp = (max_pp !== null && max_pp !== undefined) ? parseVal(max_pp) : null;
    const numPpFc = (pp_fc !== null && pp_fc !== undefined) ? parseVal(pp_fc) : null;

    let ppStr = '';
    const zeroPpFormatted = `${formatDecimal(0, locale)}PP`;
    if (numUserPp <= 0 && (!numMaxPp || numMaxPp <= 0)) {
        ppStr = colorear(zeroPpFormatted);
    } else if (numPpFc && numPpFc > 0 && numUserPp > 0) {
        ppStr = `${colorear(formatDecimal(numUserPp, locale) + 'PP')}/${colorear("(" + formatDecimal(numPpFc, locale) + "PP)", "amarillo", 0)}`;
    } else {
        const maxPpStr = (numMaxPp !== null && !isNaN(numMaxPp) && numMaxPp > 0) ? `${formatDecimal(numMaxPp, locale)}PP` : '';
        ppStr = `${colorear(formatDecimal(numUserPp, locale) + 'PP')}${maxPpStr ? '/' + colorear(maxPpStr, "amarillo", 0) : ''}`;
    }
    return `\`\`\`ansi\n${stats_str} • ${ppStr}\n\`\`\``;
}

function hexToAnsiColor(hex) {
    if (!hex || typeof hex !== 'string') return "amarillo";
    const cleaned = hex.replace('#', '');
    const num = parseInt(cleaned, 16);
    if (isNaN(num)) return "amarillo";
    const r = (num >> 16) & 255;
    const g = (num >> 8) & 255;
    const b = num & 255;

    const ansiMap = [
        { name: "rojo", r: 255, g: 85, b: 85 },
        { name: "verde", r: 85, g: 255, b: 85 },
        { name: "amarillo", r: 255, g: 215, b: 0 },
        { name: "azul", r: 85, g: 85, b: 255 },
        { name: "magenta", r: 200, g: 85, b: 255 },
        { name: "cyan", r: 85, g: 255, b: 255 },
        { name: "blanco", r: 255, g: 255, b: 255 }
    ];

    let closest = "amarillo";
    let minDist = Infinity;
    for (const c of ansiMap) {
        const dist = Math.hypot(r - c.r, g - c.g, b - c.b);
        if (dist < minDist) {
            minDist = dist;
            closest = c.name;
        }
    }
    return closest;
}

const getFlagEmoji = (countryCode) => {
    if (!countryCode || typeof countryCode !== 'string') return "🏴";
    return countryCode
        .toUpperCase()
        .replace(/./g, char => String.fromCodePoint(0x1F1E6 - 65 + char.charCodeAt()));
};

/**
 * Genera una fila de botones de paginación estándar (<<, <, >, >>).
 * @param {Object} params - Parámetros de configuración.
 * @param {string} params.prefix - Prefijo para los customIds (ej: 'amigos', 'rsl', 'con').
 * @param {number} params.current - El valor actual (puede ser 0-indexed start o 1-indexed index).
 * @param {number} params.total - El total de elementos o páginas.
 * @param {number} [params.pageSize=10] - El tamaño del paso (solo usado para 0-indexed).
 * @param {boolean} [params.oneIndexed=false] - Indica si el valor 'current' y los límites están basados en 1 (como rs_newest o top_first).
 * @param {Object} [params.customSuffixes] - Sufijos personalizados opcionales para los customIds.
 * @returns {ActionRowBuilder} Fila de acción con los botones configurados.
 */
function buildPaginationRow({ prefix, current, total, pageSize = 10, oneIndexed = false, customSuffixes = null }) {
    const suffixes = customSuffixes || (oneIndexed
        ? { first: 'newest', prev: 'newer', next: 'older', last: 'oldest' }
        : { first: 'first', prev: 'prev', next: 'next', last: 'last' });

    let disablePrev = false;
    let disableNext = false;

    if (oneIndexed) {
        disablePrev = current <= 1;
        disableNext = current >= total;
    } else {
        disablePrev = current <= 0;
        disableNext = current + pageSize >= total;
    }

    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`${prefix}_${suffixes.first}`)
            .setLabel('<<')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(disablePrev),
        new ButtonBuilder()
            .setCustomId(`${prefix}_${suffixes.prev}`)
            .setLabel('<')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(disablePrev),
        new ButtonBuilder()
            .setCustomId(`${prefix}_${suffixes.next}`)
            .setLabel('>')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(disableNext),
        new ButtonBuilder()
            .setCustomId(`${prefix}_${suffixes.last}`)
            .setLabel('>>')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(disableNext)
    );
}

function normalizeGameMode(mode) {
    if (!mode && mode !== 0) return 'osu';
    if (typeof mode === 'number') {
        if (mode === 1) return 'taiko';
        if (mode === 2) return 'fruits';
        if (mode === 3) return 'mania';
        return 'osu';
    }
    const m = String(mode).toLowerCase();
    if (m === 'taiko' || m === '1') return 'taiko';
    if (m === 'fruits' || m === 'ctb' || m === 'catch' || m === '2') return 'fruits';
    if (m === 'mania' || m === '3') return 'mania';
    return 'osu';
}

function getDifficultyEmoji(stars, mode = 'osu') {
    const normalizedMode = normalizeGameMode(mode);
    const modeEmojis = emoji_difficulties[normalizedMode] || emoji_difficulties['osu'] || emoji_difficulties;

    let key = "easy";
    if (typeof stars !== 'number' || isNaN(stars) || stars <= 0) key = "easy";
    else if (stars < 2.0) key = "easy";        // Easy: 0.0 - 1.99
    else if (stars < 2.7) key = "normal";      // Normal: 2.0 - 2.69
    else if (stars < 4.0) key = "hard";        // Hard: 2.7 - 3.99
    else if (stars < 5.3) key = "insane";      // Insane: 4.0 - 5.29
    else if (stars < 6.5) key = "expert";      // Expert: 5.3 - 6.49
    else key = "expert_plus";                  // Expert+: 6.5 and above

    return modeEmojis[key] || emoji_difficulties[key] || "";
}

/**
 * Genera la fila de botones de paginación para Recent Score, añadiendo el botón de renderizar si procede.
 */
function buildRecentButtonsRow(current, total, score, renderDisabled = false, scoreMode = 'classic') {
    const row1 = buildPaginationRow({ prefix: 'rs', current, total, oneIndexed: true });

    const isDroid = Boolean(score && (score.user?.server === 'droid' || score.server === 'droid' || score.droid_mods !== undefined));
    const canRender = !isDroid && score &&
        (score.mode === 'osu' || score.ruleset_id === 0) &&
        (score.id !== undefined && score.id !== null) &&
        score.replay === true;

    const row2 = new ActionRowBuilder();
    if (canRender) {
        row2.addComponents(
            new ButtonBuilder()
                .setCustomId('rs_render')
                .setLabel('🎬')
                .setStyle(ButtonStyle.Primary)
                .setDisabled(renderDisabled)
        );
    }

    if (!isDroid) {
        const toggleLabel = scoreMode === 'lazer' ? 'Classic 🎮' : 'Lazer 🌐';
        const toggleId = `rs_toggle_score_${scoreMode}`;
        row2.addComponents(
            new ButtonBuilder()
                .setCustomId(toggleId)
                .setLabel(toggleLabel)
                .setStyle(ButtonStyle.Secondary)
        );
    }

    return row2.components.length > 0 ? [row1, row2] : [row1];
}

/**
 * Genera la fila de botones de paginación para Compare Single, añadiendo el botón de renderizar si procede.
 */
function buildCompareSingleButtonsRow(current, total, score, renderDisabled = false, scoreMode = 'classic') {
    const row1 = buildPaginationRow({
        prefix: 'c_single',
        current,
        total,
        oneIndexed: true,
        customSuffixes: { first: 'first', prev: 'prev', next: 'next', last: 'last' }
    });

    const isDroid = Boolean(score && (score.user?.server === 'droid' || score.server === 'droid' || score.droid_mods !== undefined));
    const canRender = !isDroid && score &&
        (score.mode === 'osu' || score.ruleset_id === 0) &&
        (score.id !== undefined && score.id !== null) &&
        score.replay === true;

    const row2 = new ActionRowBuilder();
    if (canRender) {
        row2.addComponents(
            new ButtonBuilder()
                .setCustomId('c_single_render')
                .setLabel('🎬')
                .setStyle(ButtonStyle.Primary)
                .setDisabled(renderDisabled)
        );
    }

    if (!isDroid) {
        const toggleLabel = scoreMode === 'lazer' ? 'Classic 🎮' : 'Lazer 🌐';
        const toggleId = `c_single_toggle_score_${scoreMode}`;
        row2.addComponents(
            new ButtonBuilder()
                .setCustomId(toggleId)
                .setLabel(toggleLabel)
                .setStyle(ButtonStyle.Secondary)
        );
    }

    return row2.components.length > 0 ? [row1, row2] : [row1];
}

/**
 * Genera la fila de botones de paginación para Top Single Play, añadiendo el botón de renderizar y de alternar modo.
 */
function buildTopSingleButtonsRow(current, total, score, renderDisabled = false, scoreMode = 'classic') {
    const row1 = buildPaginationRow({
        prefix: 'top',
        current,
        total,
        oneIndexed: true,
        customSuffixes: { first: 'first', prev: 'prev', next: 'next', last: 'last' }
    });

    const isDroid = Boolean(score && (score.user?.server === 'droid' || score.server === 'droid' || score.droid_mods !== undefined));
    const canRender = !isDroid && score &&
        (score.mode === 'osu' || score.ruleset_id === 0) &&
        (score.id !== undefined && score.id !== null) &&
        score.replay === true;

    const row2 = new ActionRowBuilder();
    if (canRender) {
        row2.addComponents(
            new ButtonBuilder()
                .setCustomId('top_render')
                .setLabel('🎬')
                .setStyle(ButtonStyle.Primary)
                .setDisabled(renderDisabled)
        );
    }

    if (!isDroid) {
        const toggleLabel = scoreMode === 'lazer' ? 'Classic 🎮' : 'Lazer 🌐';
        const toggleId = `top_toggle_score_${scoreMode}`;
        row2.addComponents(
            new ButtonBuilder()
                .setCustomId(toggleId)
                .setLabel(toggleLabel)
                .setStyle(ButtonStyle.Secondary)
        );
    }

    return row2.components.length > 0 ? [row1, row2] : [row1];
}

const GAMEMODE_DISPLAY_NAMES = {
    'osu': 'std',
    'taiko': 'taiko',
    'fruits': 'catch',
    'mania': 'mania'
};

function getDisplayGamemode(mode, server) {
    if (server === 'droid' || mode === 'droid') return 'droid';
    if (!mode) return 'std';
    const m = String(mode).toLowerCase();
    return GAMEMODE_DISPLAY_NAMES[m] || (m === 'ctb' ? 'catch' : m);
}

/**
 * Detecta si los mods incluyen modificadores personalizados o exclusivos de osu!lazer
 * que no son soportados por herramientas/APIs clásicas como Huismetbenen (ej. DA, HT/DT con velocidad personalizada).
 */
function hasLazerCustomMods(mods) {
    if (!mods) return false;
    if (typeof mods === 'string') {
        const upper = mods.toUpperCase();
        if (upper.includes('DA')) return true;
        return false;
    }
    if (Array.isArray(mods)) {
        for (const m of mods) {
            if (typeof m === 'string') {
                if (m.toUpperCase() === 'DA') return true;
                continue;
            }
            if (typeof m === 'object' && m !== null) {
                const acr = (m.acronym || '').toUpperCase();
                if (acr === 'DA') return true;
                if (m.settings) {
                    if (m.settings.speed_change !== undefined) {
                        if ((acr === 'HT' && m.settings.speed_change !== 0.75) ||
                            ((acr === 'DT' || acr === 'NC') && m.settings.speed_change !== 1.5)) {
                            return true;
                        }
                    }
                    if (m.settings.circle_size !== undefined || 
                        m.settings.approach_rate !== undefined || 
                        m.settings.overall_difficulty !== undefined || 
                        m.settings.drain_rate !== undefined) {
                        return true;
                    }
                }
            }
        }
    }
    return false;
}

/**
 * Calcula las estadísticas modificadas del beatmap con los mods y genera la línea formateada
 * con indicadores de aumento (▲) o disminución (▼).
 * Ej: `CS 5.2▲ | AR 10▲ | OD 10▲ | HP 7▲ | BPM 180`
 */
function getBeatmapStatsLine(beatmap = {}, mods = [], mode = 'osu', locale = 'es') {
    const BeatmapModel = require('../models/BeatmapModel.js');
    const stats = BeatmapModel.getBeatmapAdjustedStats(beatmap, mods, mode);

    const formatStat = (label, originalBaseVal, modVal, decimals = 1) => {
        const diff = modVal - originalBaseVal;
        let prefix = '';
        if (diff > 0.01) prefix = '▲ ';
        else if (diff < -0.01) prefix = '▼ ';

        const hasDecimals = decimals > 0 && Math.abs(modVal % 1) > 0.001;
        const valStr = hasDecimals ? formatDecimal(modVal, locale, decimals) : Math.round(modVal).toString();
        return `${prefix}${label} ${valStr}`;
    };

    const csDecimals = (mode === 'mania' || mode === 3) ? 0 : 1;
    const csStr = formatStat('CS', stats.baseCs, stats.cs, csDecimals);
    const arStr = formatStat('AR', stats.baseAr, stats.ar, 1);
    const odStr = formatStat('OD', stats.baseOd, stats.od, 1);
    const hpStr = formatStat('HP', stats.baseHp, stats.hp, 1);
    const bpmStr = formatStat('BPM', stats.baseBpm, stats.bpm, 0);

    const totalLength = Number(beatmap.total_length || beatmap.hit_length || 0);
    let durationPart = '';
    if (totalLength > 0) {
        const clockRate = stats.clockRate || 1.0;
        const adjustedLength = clockRate > 0 ? Math.round(totalLength / clockRate) : totalLength;
        const mins = Math.floor(adjustedLength / 60);
        const secs = adjustedLength % 60;
        durationPart = `${mins}:${secs.toString().padStart(2, '0')} | `;
    }

    return `\`${durationPart}${csStr} | ${arStr} | ${odStr} | ${hpStr} | ${bpmStr}\``;
}

/**
 * Retorna el texto del filtro de ordenamiento activo para colocar en la lista de active_filters del embed.
 * @param {Object} parsed_args 
 * @param {string} locale 
 * @returns {string|null}
 */
function getActiveSortFilter(parsed_args = {}, locale = 'es') {
    const { t } = require('../utils/i18n.js');
    const isRev = Boolean(parsed_args.reverseSort);
    const revSuffix = isRev ? ` (${t(locale, 'top.filter_reverse_suffix')})` : '';

    if (parsed_args.recentSort) return `${t(locale, 'top.filter_recent_sort_short')}${revSuffix}`;
    if (parsed_args.comboSort) return `${t(locale, 'top.filter_combo_sort_short')}${revSuffix}`;
    if (parsed_args.accSort) return `${t(locale, 'top.filter_acc_sort_short')}${revSuffix}`;
    if (parsed_args.bpmSort) return `${t(locale, 'top.filter_bpm_sort_short')}${revSuffix}`;
    if (parsed_args.csSort) return `${t(locale, 'top.filter_cs_sort_short')}${revSuffix}`;
    if (parsed_args.arSort) return `${t(locale, 'top.filter_ar_sort_short')}${revSuffix}`;
    if (parsed_args.odSort) return `${t(locale, 'top.filter_od_sort_short')}${revSuffix}`;
    if (parsed_args.hpSort) return `${t(locale, 'top.filter_hp_sort_short')}${revSuffix}`;
    if (parsed_args.durationSort) return `${t(locale, 'top.filter_duration_sort_short')}${revSuffix}`;
    if (isRev) return t(locale, 'top.filter_reverse_sort_short');
    return null;
}

/**
 * Retorna la etiqueta formateada del atributo por el cual se ordenó la jugada (ej: "270 BPM", "CS 6,5", "3:45").
 * Retorna null si no se ordenó por ningún atributo de dificultad (BPM, CS, AR, OD, HP, Duración).
 * @param {Object} score 
 * @param {Object} parsed_args 
 * @param {string|number} mode 
 * @param {string} locale 
 * @returns {string|null}
 */
function getSortAttributeBadge(score, parsed_args = {}, mode = 'osu', locale = 'es') {
    if (!score || (!parsed_args.bpmSort && !parsed_args.csSort && !parsed_args.arSort && !parsed_args.odSort && !parsed_args.hpSort && !parsed_args.durationSort)) {
        return null;
    }
    const BeatmapModel = require('../models/BeatmapModel.js');
    const attrStats = score._adjustedStats || (score._adjustedStats = BeatmapModel.getBeatmapAdjustedStats(score.beatmap, score.mods, mode));
    if (parsed_args.bpmSort) return `${attrStats.bpm} BPM`;
    if (parsed_args.csSort) {
        const csDecimals = (mode === 'mania' || mode === 3) ? 0 : 1;
        return `CS ${formatDecimal(attrStats.cs, locale, csDecimals)}`;
    }
    if (parsed_args.arSort) return `AR ${formatDecimal(attrStats.ar, locale, 1)}`;
    if (parsed_args.odSort) return `OD ${formatDecimal(attrStats.od, locale, 1)}`;
    if (parsed_args.hpSort) return `HP ${formatDecimal(attrStats.hp, locale, 1)}`;
    if (parsed_args.durationSort) {
        const totalLength = Number(score.beatmap?.total_length || score.beatmap?.hit_length || 0);
        const clockRate = attrStats.clockRate || 1.0;
        const duration = totalLength / clockRate;
        const s = Math.round(duration);
        const mins = Math.floor(s / 60);
        const secs = s % 60;
        return `${mins}:${secs.toString().padStart(2, '0')}`;
    }
    return null;
}

module.exports = {
    getEmbedColor,
    getFormattedScore,
    getGradeEmoji,
    formatMods,
    getStatsString,
    getPlainStatsString,
    buildAnsiBlock,
    hexToAnsiColor,
    getFlagEmoji,
    buildPaginationRow,
    buildRecentButtonsRow,
    buildCompareSingleButtonsRow,
    buildTopSingleButtonsRow,
    getDifficultyEmoji,
    isLovedScore,
    getDisplayGamemode,
    getBeatmapStatsLine,
    hasLazerCustomMods,
    formatNumber,
    formatDecimal,
    getActiveSortFilter,
    getSortAttributeBadge,
    isLazerScore
};

