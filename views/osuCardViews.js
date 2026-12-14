const fs = require("fs");
const path = require("path");
const axios = require("axios");
const { EmbedBuilder } = require("discord.js");
const { createCanvas, loadImage, registerFont } = require("canvas");
const { getEmbedColor } = require("./osuViewHelpers.js");
const { getSupabaseClient } = require("../db/database.js");
const OsuScoreModel = require("../models/OsuScoreModel.js");
const BirthdayModel = require("../models/BirthdayModel.js");
const { renderQueue } = require("../utils/RenderQueue.js");

// Cargar plantilla base predeterminada de Sengo
const TEMPLATE_DEFAULT_PATH = path.join(__dirname, "templates", "yo_card_default.json");
let cachedDefaultTemplate = null;

function getDefaultTemplate() {
    if (!cachedDefaultTemplate) {
        try {
            cachedDefaultTemplate = JSON.parse(fs.readFileSync(TEMPLATE_DEFAULT_PATH, "utf8"));
        } catch (e) {
            console.error("[CARD-VIEW] Error al leer plantilla base yo_card_default.json:", e.message);
            cachedDefaultTemplate = {};
        }
    }
    return JSON.parse(JSON.stringify(cachedDefaultTemplate));
}

// Registrar fuentes del sistema para coincidir con la tipografía
const winFonts = "C:/Windows/Fonts";
if (fs.existsSync(path.join(winFonts, "segoeui.ttf"))) {
    registerFont(path.join(winFonts, "segoeui.ttf"), { family: "SegoeCustom", weight: "normal", style: "normal" });
    registerFont(path.join(winFonts, "segoeuib.ttf"), { family: "SegoeCustom", weight: "bold", style: "normal" });
    registerFont(path.join(winFonts, "segoeuii.ttf"), { family: "SegoeCustom", weight: "normal", style: "italic" });
    registerFont(path.join(winFonts, "segoeuiz.ttf"), { family: "SegoeCustom", weight: "bold", style: "italic" });
}
if (fs.existsSync(path.join(winFonts, "arial.ttf"))) {
    registerFont(path.join(winFonts, "arial.ttf"), { family: "ArialCustom", weight: "normal", style: "normal" });
    registerFont(path.join(winFonts, "arialbd.ttf"), { family: "ArialCustom", weight: "bold", style: "normal" });
    registerFont(path.join(winFonts, "ariali.ttf"), { family: "ArialCustom", weight: "normal", style: "italic" });
    registerFont(path.join(winFonts, "arialbi.ttf"), { family: "ArialCustom", weight: "bold", style: "italic" });
}

const DEFAULT_FONT_STACK = '"Outfit", "SegoeCustom", "ArialCustom", "Segoe UI", Arial, sans-serif';

// Mapeo oficial de colores para badges de mods de osu!lazer
const MOD_COLORS = {
    'EZ': { bg: '#56c9a8', fg: '#002b1f' },
    'NF': { bg: '#56c9a8', fg: '#002b1f' },
    'HT': { bg: '#56c9a8', fg: '#002b1f' },
    'DC': { bg: '#56c9a8', fg: '#002b1f' },
    'DT': { bg: '#fa4277', fg: '#ffffff' },
    'NC': { bg: '#fa4277', fg: '#ffffff' },
    'HD': { bg: '#a3e635', fg: '#1a2e00' },
    'HR': { bg: '#ff3b5c', fg: '#ffffff' },
    'FL': { bg: '#f59e0b', fg: '#331a00' },
    'SD': { bg: '#fa4277', fg: '#ffffff' },
    'PF': { bg: '#fa4277', fg: '#ffffff' },
    'BL': { bg: '#fa4277', fg: '#ffffff' },
    'ST': { bg: '#fa4277', fg: '#ffffff' },
    'CL': { bg: '#705988', fg: '#ffffff' },
    'RX': { bg: '#00b8ff', fg: '#002233' },
    'AP': { bg: '#00b8ff', fg: '#002233' },
    'SO': { bg: '#00b8ff', fg: '#002233' },
    'AT': { bg: '#00b8ff', fg: '#002233' },
    'CN': { bg: '#00b8ff', fg: '#002233' },
    'V2': { bg: '#bf55ec', fg: '#ffffff' },
    'SV2': { bg: '#bf55ec', fg: '#ffffff' },
    'MR': { bg: '#bf55ec', fg: '#ffffff' },
    'TD': { bg: '#00b8ff', fg: '#002233' },
    // Mods específicos de osu!droid y estado Nomod
    'PR': { bg: '#3b82f6', fg: '#ffffff' },
    'RV6': { bg: '#8b5cf6', fg: '#ffffff' },
    'RV': { bg: '#8b5cf6', fg: '#ffffff' },
    'CS': { bg: '#ec4899', fg: '#ffffff' },
    'SU': { bg: '#06b6d4', fg: '#ffffff' },
    'NM': { bg: '#64748b', fg: '#ffffff' }
};

/**
 * Obtiene el conteo de los mods más utilizados en las mejores jugadas (topScores).
 * @param {Array} scores - Lista de jugadas del usuario
 * @param {number} limit - Cantidad máxima de mods a devolver (por defecto 4)
 * @returns {Array<{ mod: string, count: number }>}
 */
function getTopUsedMods(scores = [], limit = 4) {
    if (!Array.isArray(scores) || scores.length === 0) return [];
    const counts = {};
    const EXCLUDED_MODS = new Set(["RV6", "RV"]);

    for (const s of scores) {
        let modList = [];
        if (Array.isArray(s.mods) && s.mods.length > 0) {
            modList = s.mods.map(m => (typeof m === "string" ? m : m?.acronym)).filter(Boolean);
        } else if (Array.isArray(s.droid_mods) && s.droid_mods.length > 0) {
            modList = s.droid_mods.map(m => (typeof m === "string" ? m : m?.acronym)).filter(Boolean);
        } else if (typeof s.mods === "string" && s.mods.length > 0) {
            const matches = s.mods.match(/[A-Z]{2}[0-9]?/gi);
            if (matches) modList = matches;
        }

        // Excluir mods técnicos de replay como RV6 / RV
        modList = modList.filter(m => !EXCLUDED_MODS.has(String(m).toUpperCase()));

        // En osu!droid no hay separación de servidores/clientes (Bancho vs Lazer), no se denota CL
        const isDroidScore = s.user?.server === 'droid' || s.server === 'droid' || s.droid_mods !== undefined;
        if (isDroidScore) {
            modList = modList.filter(m => String(m).toUpperCase() !== 'CL');
        }

        if (modList.length === 0) {
            counts["NM"] = (counts["NM"] || 0) + 1;
        } else {
            const unique = new Set(modList.map(m => String(m).toUpperCase()));
            for (const m of unique) {
                counts[m] = (counts[m] || 0) + 1;
            }
        }
    }

    return Object.entries(counts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit)
        .map(([mod, count]) => ({ mod, count }));
}

// Caché en memoria para imágenes remotas (evita re-descargas repetidas en Render)
const imageMemoryCache = new Map();
const MAX_IMAGE_CACHE_SIZE = 120;
const IMAGE_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutos para avatares/covers

/**
 * Descarga una imagen remota de forma segura y devuelve un Image object de canvas.
 * Utiliza caché en memoria LRU para optimizar tiempo y CPU en Render.
 */
async function fetchImageSafe(url) {
    if (!url || typeof url !== "string") return null;

    const now = Date.now();
    const isStaticFlag = url.includes("flagcdn.com");
    const cached = imageMemoryCache.get(url);

    if (cached && (isStaticFlag || (now - cached.timestamp) < IMAGE_CACHE_TTL_MS)) {
        return cached.img;
    }

    try {
        const res = await axios.get(url, {
            responseType: "arraybuffer",
            timeout: 6000,
            headers: { "User-Agent": "Sengo/CardGenerator" }
        });
        const img = await loadImage(Buffer.from(res.data));

        if (imageMemoryCache.size >= MAX_IMAGE_CACHE_SIZE) {
            const oldestKey = imageMemoryCache.keys().next().value;
            imageMemoryCache.delete(oldestKey);
        }
        imageMemoryCache.set(url, { img, timestamp: now });

        return img;
    } catch {
        return null;
    }
}

/**
 * Recorta y dibuja una imagen en modo Cover sin deformarla.
 */
function drawImageCover(ctx, img, x, y, w, h, alignY = 0.5) {
    if (!img) return;
    const imgRatio = img.width / img.height;
    const targetRatio = w / h;
    let sw, sh, sx, sy;

    if (imgRatio > targetRatio) {
        sh = img.height;
        sw = img.height * targetRatio;
        sx = (img.width - sw) / 2;
        sy = 0;
    } else {
        sw = img.width;
        sh = img.width / targetRatio;
        sx = 0;
        sy = (img.height - sh) * alignY;
    }

    ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
}

function drawImageFit(ctx, img, x, y, w, h, fit = "cover", alignY = 0.5) {
    if (!img) return;
    if (fit === "contain") {
        const imgRatio = img.width / img.height;
        const targetRatio = w / h;
        let dw, dh, dx, dy;
        if (imgRatio > targetRatio) {
            dw = w;
            dh = w / imgRatio;
            dx = x;
            dy = y + (h - dh) * alignY;
        } else {
            dh = h;
            dw = h * imgRatio;
            dx = x + (w - dw) / 2;
            dy = y;
        }
        ctx.drawImage(img, dx, dy, dw, dh);
    } else {
        drawImageCover(ctx, img, x, y, w, h, alignY);
    }
}

/**
 * Dibuja rectángulos con esquinas redondeadas.
 */
function roundRect(ctx, x, y, width, height, radius, fill = false, stroke = false) {
    if (typeof radius === "number") {
        radius = { tl: radius, tr: radius, br: radius, bl: radius };
    }
    ctx.beginPath();
    ctx.moveTo(x + radius.tl, y);
    ctx.lineTo(x + width - radius.tr, y);
    ctx.quadraticCurveTo(x + width, y, x + width, y + radius.tr);
    ctx.lineTo(x + width, y + height - radius.br);
    ctx.quadraticCurveTo(x + width, y + height, x + width - radius.br, y + height);
    ctx.lineTo(x + radius.bl, y + height);
    ctx.quadraticCurveTo(x, y + height, x, y + height - radius.bl);
    ctx.lineTo(x, y + radius.tl);
    ctx.quadraticCurveTo(x, y, x + radius.tl, y);
    ctx.closePath();
    if (fill) ctx.fill();
    if (stroke) ctx.stroke();
}

/**
 * Consulta datos del ecosistema de Sengo (DB Turso & Supabase) de forma ultra rápida.
 */
async function fetchSengoData(userId, countryCode) {
    const data = {
        isLinked: false,
        skinName: null,
        birthday: null,
        nationalTopsCount: 0,
        snipesMade: 0,
        snipesReceived: 0,
        topScore: null
    };

    try {
        const supabase = getSupabaseClient();
        const userPromise = (async () => {
            if (!supabase) return null;
            const { data } = await supabase.from("users").select("discord_id, skin_name, skins").eq("osu_id", String(userId)).maybeSingle();
            return data;
        })().catch(() => null);

        const topsCountPromise = OsuScoreModel.getUserNationalTopsCount(userId, 0, countryCode || "VE").catch(() => 0);
        const snipesPromise = OsuScoreModel.getUserSnipesHistory(userId).catch(() => null);

        const [sUser, topsCount, snipesHistory] = await Promise.all([
            userPromise,
            topsCountPromise,
            snipesPromise
        ]);

        if (sUser) {
            data.isLinked = true;
            data.skinName = sUser.skin_name || (sUser.skins && sUser.skins.osu ? sUser.skins.osu.name : null);

            if (sUser.discord_id) {
                const bday = BirthdayModel.getUserBirthday(sUser.discord_id);
                if (bday && bday.day && bday.month) {
                    const months = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];
                    data.birthday = `${String(bday.day).padStart(2, "0")} ${months[bday.month - 1] || bday.month}`;
                }
            }
        }

        data.nationalTopsCount = typeof topsCount === "number" ? topsCount : 0;

        if (snipesHistory) {
            data.snipesMade = (snipesHistory.made || []).length;
            data.snipesReceived = (snipesHistory.received || []).length;
        }
    } catch (e) {
        console.warn("[CARD] Error al consultar datos de Sengo:", e.message);
    }

    return data;
}

/**
 * Calcula el AR efectivo tomando en cuenta modificaciones de tiempo y escalado de mods.
 */
function calculateEffectiveAR(baseAR, mods) {
    let ar = baseAR;
    const list = Array.isArray(mods)
        ? mods.map(m => (typeof m === "string" ? m : m.acronym || "")).filter(Boolean)
        : (typeof mods === "string" ? mods.match(/.{1,2}/g) || [] : []);
    const set = new Set(list.map(m => m.toUpperCase()));

    if (set.has("HR")) ar = Math.min(10.0, ar * 1.4);
    if (set.has("EZ")) ar = ar * 0.5;

    if (set.has("DT") || set.has("NC")) {
        let ms = ar <= 5 ? 1800 - 120 * ar : 1200 - 150 * (ar - 5);
        ms = ms / 1.5;
        if (ms >= 1200) {
            ar = (1800 - ms) / 120;
        } else {
            ar = 5 + (1200 - ms) / 150;
        }
    } else if (set.has("HT") || set.has("DC")) {
        let ms = ar <= 5 ? 1800 - 120 * ar : 1200 - 150 * (ar - 5);
        ms = ms / 0.75;
        if (ms >= 1200) {
            ar = (1800 - ms) / 120;
        } else {
            ar = 5 + (1200 - ms) / 150;
        }
    }
    return ar;
}

// ponytail: Lógica analítica y cálculo cinético extraídos a models/SkillsModel.js conforme a arquitectura MVC
const {
    mapToSkillCurve,
    estimateAccPP,
    calculateTaikoSkillsForScore,
    calculateCatchSkillsForScore,
    calculateManiaSkillsForScore,
    analyzeSkills,
    analyzeSkillsBreakdown
} = require("../models/SkillsModel.js");

/**
 * Genera el título dinámico de 2 líneas con soporte de localización
 */
function generateCardTitle(skills, modStats, pp, user, sengoData, locale = "es", mode = "osu") {
    const isEs = locale === "es";
    const skillKeys = skills.skillKeys || Object.keys(skills).filter(k => typeof skills[k] === "number");
    const skillVals = skillKeys.map(k => skills[k] || 0);
    const maxSkill = Math.max(0, ...skillVals);

    let prefix = isEs ? "Novato" : "Novice";
    if (maxSkill >= 96 || pp > 25000) prefix = isEs ? "Dios" : "God";
    else if (maxSkill >= 90 || pp > 16000) prefix = isEs ? "Legendario" : "Legendary";
    else if (maxSkill >= 85 || pp > 11000) prefix = isEs ? "Maestro" : "Master";
    else if (maxSkill >= 78 || pp > 7500) prefix = isEs ? "Experto" : "Expert";
    else if (maxSkill >= 68 || pp > 4500) prefix = isEs ? "Profesional" : "Professional";
    else if (maxSkill >= 58 || pp > 2800) prefix = isEs ? "Veterano" : "Seasoned";
    else if (maxSkill >= 48 || pp > 1500) prefix = isEs ? "Avanzado" : "Advanced";
    else if (maxSkill >= 35 || pp > 700) prefix = isEs ? "Intermedio" : "Intermediate";

    let descriptor = isEs ? "Versátil" : "Versatile";
    if (modStats.DT >= 50 && modStats.HD >= 50) descriptor = isEs ? "Veloz Abusador de HD" : "Speedy HD-Abusing";
    else if (modStats.HR >= 40 && modStats.HD >= 40) descriptor = isEs ? "Preciso Abusador de HD" : "Ant-Clicking HD-Abusing";
    else if (modStats.NM >= 55) descriptor = isEs ? "Anti-Mods" : "Mod-Hating";
    else if (modStats.DT >= 40) descriptor = isEs ? "Veloz" : "Speedy";
    else if (modStats.HR >= 35) descriptor = isEs ? "Preciso" : "Ant-Clicking";
    else if (modStats.HD >= 45) descriptor = isEs ? "Abusador de HD" : "HD abusing";
    else if (modStats.FL >= 5) descriptor = isEs ? "Ciego" : "Blindsighted";
    else if (modStats.EZ >= 10) descriptor = isEs ? "Paciente" : "Patient";
    else if (modStats.HT >= 5) descriptor = isEs ? "Desacelerado" : "Decelerated";
    else if (modStats.NM <= 15) descriptor = isEs ? "Amante de Mods" : "Mod-Loving";

    let suffix = isEs ? "Todoterreno" : "All-Rounder";
    const rankedMaps = Number(user.ranked_and_approved_beatmapset_count || 0);
    const snipesCount = Number(sengoData?.nationalTopsCount || 0);

    if (snipesCount >= 500) {
        suffix = isEs ? "Némesis Nacional" : "National Nemesis";
    } else if (snipesCount >= 200) {
        suffix = isEs ? "Amenaza de Snipes" : "Snipe Menace";
    } else if (rankedMaps >= 10) {
        suffix = isEs ? "Creador de Beatmaps" : "Beatmap Crafter";
    } else if (mode === "taiko") {
        if (skills.stamina >= skills.color && skills.stamina >= skills.rhythm && skills.stamina >= skills.acc) {
            suffix = isEs ? "Baterista Incansable" : "Relentless Drummer";
        } else if (skills.color >= skills.stamina && skills.color >= skills.rhythm && skills.color >= skills.acc) {
            suffix = isEs ? "Maestro del Switching" : "Switching Master";
        } else if (skills.rhythm >= skills.stamina && skills.rhythm >= skills.color && skills.rhythm >= skills.acc) {
            suffix = isEs ? "Metrónomo Viviente" : "Living Metronome";
        } else {
            suffix = isEs ? "Ritmo Encarnado" : "Rhythm-Incarnate";
        }
    } else if (mode === "fruits") {
        if (skills.movement >= skills.speed && skills.movement >= skills.acc && skills.movement >= skills.reading) {
            suffix = isEs ? "Velocista del Plato" : "Plate Sprinter";
        } else if (skills.speed >= skills.movement && skills.speed >= skills.acc && skills.speed >= skills.reading) {
            suffix = isEs ? "Demonio de Hyperdashes" : "Hyperdash Demon";
        } else if (skills.reading >= skills.movement && skills.reading >= skills.speed && skills.reading >= skills.acc) {
            suffix = isEs ? "Lector de Frutas" : "Fruit Reader";
        } else {
            suffix = isEs ? "Recolector Impecable" : "Flawless Catcher";
        }
    } else if (mode === "mania") {
        if (skills.jack >= skills.stream && skills.jack >= skills.acc && skills.jack >= skills.tech) {
            suffix = isEs ? "Triturador de Acordes" : "Chord Crusher";
        } else if (skills.stream >= skills.jack && skills.stream >= skills.acc && skills.stream >= skills.tech) {
            suffix = isEs ? "Mecanógrafo Veloz" : "Speedtypist";
        } else if (skills.tech >= skills.jack && skills.tech >= skills.stream && skills.tech >= skills.acc) {
            suffix = isEs ? "Virtuoso de Long Notes" : "LN Virtuoso";
        } else {
            suffix = isEs ? "Dios de la Precisión" : "Timing God";
        }
    } else {
        // osu! Standard
        if (skills.aim >= skills.speed && skills.aim >= skills.acc && skills.aim >= skills.reading) {
            suffix = isEs ? "Cazador de Círculos" : "Whack-A-Mole";
        } else if (skills.speed >= skills.aim && skills.speed >= skills.acc && skills.speed >= skills.reading) {
            suffix = isEs ? "Mecanógrafo Veloz" : "speedtypist";
        } else if (skills.reading >= skills.aim && skills.reading >= skills.speed && skills.reading >= skills.acc) {
            suffix = isEs ? "Demonio de Lectura" : "Sightread Demon";
        } else {
            suffix = isEs ? "Ritmo Encarnado" : "Rhythm-Incarnate";
        }
    }

    return {
        line1: `${prefix} ${descriptor}`,
        line2: suffix
    };
}

/**
 * Obtiene los pinned scores del usuario de osu! o fallback a su jugada top #1
 */
async function fetchPinnedScore(userId, topScores, mode = "osu", server = "bancho") {
    const OsuScoreModel = require("../models/OsuScoreModel.js");
    return OsuScoreModel.fetchPinnedScore(userId, topScores, mode, server);
}

/**
 * Color de la letra de rango
 * - Rango X/SS: Dorado (#facc15). Solo es plateado (#e2e8f0) si se juega con HD o FL (XH).
 * - Rango S: Dorado (#facc15). Solo es plateado (#e2e8f0) si se juega con HD o FL (SH).
 */
function getGradeColor(grade, mods = []) {
    const g = (grade || "A").toUpperCase();
    const hasSilverMod = Array.isArray(mods)
        ? mods.some(m => {
            const acronym = (typeof m === "string" ? m : m?.acronym || "").toUpperCase();
            return acronym === "HD" || acronym === "FL";
        })
        : (typeof mods === "string" ? (mods.includes("HD") || mods.includes("FL")) : false);

    // Rango SS / X
    if (g === "XH" || g === "SSH" || ((g === "SS" || g === "X") && hasSilverMod)) {
        return "#e2e8f0"; // Plateado (con HD o FL)
    }
    if (g === "SS" || g === "X") {
        return "#facc15"; // Dorado (sin HD ni FL)
    }

    // Rango S
    if (g === "SH" || (g === "S" && hasSilverMod)) {
        return "#e2e8f0"; // Plateado (con HD o FL)
    }
    if (g === "S") {
        return "#facc15"; // Dorado (sin HD ni FL)
    }

    if (g === "A") return "#22c55e";
    if (g === "B") return "#3b82f6";
    if (g === "C") return "#a855f7";
    return "#ef4444";
}

// Espectro de dificultad de osu! basado en especificaciones oficiales
const difficultySpectrum = [
    { stars: 0.0, color: '#3884F7' }, // Light Blue
    { stars: 1.5, color: '#38BAF7' }, // Cyan
    { stars: 2.0, color: '#4FFF30' }, // Neon Green
    { stars: 2.8, color: '#F7E638' }, // Yellow
    { stars: 3.8, color: '#F78A38' }, // Orange
    { stars: 4.7, color: '#F7386C' }, // Pink / Magenta
    { stars: 5.5, color: '#AF38F7' }, // Purple
    { stars: 6.5, color: '#5C5BF7' }, // Blue / Violet
    { stars: 7.5, color: '#1A1899' }, // Dark Blue
    { stars: 9.0, color: '#54505F' }  // Carbón Grafito / Dark Charcoal
];

function getDifficultyColor(stars) {
    if (stars < 0.1) return '#aaaaaa';
    const maxSpec = difficultySpectrum[difficultySpectrum.length - 1];
    if (stars >= maxSpec.stars) return maxSpec.color;
    let lower = difficultySpectrum[0];
    let upper = difficultySpectrum[difficultySpectrum.length - 1];
    for (let i = 0; i < difficultySpectrum.length - 1; i++) {
        if (stars >= difficultySpectrum[i].stars && stars <= difficultySpectrum[i + 1].stars) {
            lower = difficultySpectrum[i];
            upper = difficultySpectrum[i + 1];
            break;
        }
    }
    const r1 = parseInt(lower.color.slice(1, 3), 16);
    const g1 = parseInt(lower.color.slice(3, 5), 16);
    const b1 = parseInt(lower.color.slice(5, 7), 16);
    const r2 = parseInt(upper.color.slice(1, 3), 16);
    const g2 = parseInt(upper.color.slice(3, 5), 16);
    const b2 = parseInt(upper.color.slice(5, 7), 16);
    const range = upper.stars - lower.stars;
    const factor = range > 0 ? (stars - lower.stars) / range : 0;
    const r = Math.round(r1 + (r2 - r1) * factor);
    const g = Math.round(g1 + (g2 - g1) * factor);
    const b = Math.round(b1 + (b2 - b1) * factor);
    const hex = (x) => x.toString(16).padStart(2, '0');
    return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function getDifficultyOutlineColor(stars) {
    return 'rgba(0, 0, 0, 0.85)';
}

/**
 * Dibuja un texto personalizado aplicando tamaño, estilo, peso, efectos de sombra o glow, y auto-fit si aplica.
 */
function drawCustomText(ctx, fontConfig, text, x, y, align = "left", globalFontFamily = DEFAULT_FONT_STACK, maxWidth = null, overrideStyle = null) {
    if (!fontConfig || text == null) return;
    const strText = String(text);
    ctx.save();

    if (fontConfig.effectType && fontConfig.effectType !== "none") {
        const opacity = fontConfig.effectOpacity != null ? fontConfig.effectOpacity : 1.0;
        let shadowCol = fontConfig.effectColor || "#c084fc";
        if (shadowCol.startsWith("#") && shadowCol.length === 7) {
            const r = parseInt(shadowCol.slice(1, 3), 16) || 0;
            const g = parseInt(shadowCol.slice(3, 5), 16) || 0;
            const b = parseInt(shadowCol.slice(5, 7), 16) || 0;
            ctx.shadowColor = `rgba(${r}, ${g}, ${b}, ${opacity})`;
        } else {
            ctx.shadowColor = shadowCol;
        }

        ctx.shadowBlur = fontConfig.effectBlur || 0;

        if (fontConfig.effectType === "shadow") {
            ctx.shadowOffsetX = fontConfig.effectOffsetX != null ? fontConfig.effectOffsetX : 0;
            ctx.shadowOffsetY = fontConfig.effectOffsetY != null ? fontConfig.effectOffsetY : 3;
        } else {
            ctx.shadowOffsetX = 0;
            ctx.shadowOffsetY = 0;
        }
    }

    ctx.fillStyle = overrideStyle?.color || fontConfig.color || "#ffffff";
    const italic = fontConfig.style === "italic" ? "italic " : "";
    const weight = fontConfig.weight ? `${fontConfig.weight} ` : "";
    let fontSize = fontConfig.size || 20;

    // Auto-fit para nombres largos si está habilitado
    if (fontConfig.autoFit && maxWidth) {
        ctx.font = `${italic}${weight}${fontSize}px ${globalFontFamily}`;
        let textWidth = ctx.measureText(strText).width;
        const minSize = fontConfig.minSize || 16;
        while (textWidth > maxWidth && fontSize > minSize) {
            fontSize -= 1;
            ctx.font = `${italic}${weight}${fontSize}px ${globalFontFamily}`;
            textWidth = ctx.measureText(strText).width;
        }
    }

    ctx.font = `${italic}${weight}${fontSize}px ${globalFontFamily}`;
    ctx.textAlign = align;

    // Delineado / contorno opcional antes del relleno
    if (overrideStyle?.outlineColor) {
        ctx.save();
        ctx.strokeStyle = overrideStyle.outlineColor;
        ctx.lineWidth = overrideStyle.outlineWidth || 2.8;
        ctx.lineJoin = "round";
        ctx.miterLimit = 2;
        ctx.strokeText(strText, x, y);
        ctx.restore();
    }

    ctx.fillText(strText, x, y);
    ctx.restore();
}

/**
 * Dibuja los patrones de fondo soportados exactamente como en el editor
 */
function drawPattern(ctx, patternType, patternColor, patternOpacity, patternSpacing, patternWidth, width, height) {
    if (!patternType || patternType === "none" || patternOpacity <= 0) return;

    ctx.save();
    const sp = patternSpacing || 20;
    const pWidth = patternWidth || 1.4;
    ctx.fillStyle = patternColor;
    ctx.strokeStyle = patternColor;
    ctx.globalAlpha = patternOpacity;
    ctx.lineWidth = pWidth;

    if (patternType === "staggered_dots" || patternType === "milin_dots") {
        const rowH = sp * 0.866;
        let rowIndex = 0;
        ctx.beginPath();
        for (let y = pWidth; y < height + rowH; y += rowH, rowIndex++) {
            const offsetX = (rowIndex % 2 === 1) ? sp / 2 : 0;
            for (let x = offsetX; x < width + sp; x += sp) {
                ctx.moveTo(x + pWidth, y);
                ctx.arc(x, y, pWidth, 0, Math.PI * 2);
            }
        }
        ctx.fill();
    } else if (patternType === "dots") {
        ctx.beginPath();
        for (let x = sp / 2; x < width; x += sp) {
            for (let y = sp / 2; y < height; y += sp) {
                ctx.moveTo(x + pWidth, y);
                ctx.arc(x, y, pWidth, 0, Math.PI * 2);
            }
        }
        ctx.fill();
    } else if (patternType === "grid") {
        for (let x = 0; x < width; x += sp) {
            ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, height); ctx.stroke();
        }
        for (let y = 0; y < height; y += sp) {
            ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(width, y); ctx.stroke();
        }
    } else if (patternType === "diamonds") {
        for (let x = -height; x < width + height; x += sp * 1.4) {
            ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x + height, height); ctx.stroke();
            ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x - height, height); ctx.stroke();
        }
    } else if (patternType === "stripes") {
        for (let x = -height; x < width; x += sp) {
            ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x + height, height); ctx.stroke();
        }
    } else if (patternType === "crosses") {
        const arm = sp * 0.28;
        for (let x = sp / 2; x < width; x += sp) {
            for (let y = sp / 2; y < height; y += sp) {
                ctx.beginPath();
                ctx.moveTo(x - arm, y); ctx.lineTo(x + arm, y);
                ctx.moveTo(x, y - arm); ctx.lineTo(x, y + arm);
                ctx.stroke();
            }
        }
    } else if (patternType === "hexagons") {
        const r = sp * 0.6;
        const hHex = r * Math.sqrt(3);
        for (let y = 0, row = 0; y < height + hHex; y += hHex * 0.75, row++) {
            const off = (row % 2 === 1) ? r * 1.5 : 0;
            for (let x = -r + off; x < width + r; x += r * 3) {
                ctx.beginPath();
                for (let a = 0; a < 6; a++) {
                    const angle = (a * 60) * Math.PI / 180;
                    const hx = x + r * Math.cos(angle);
                    const hy = y + r * Math.sin(angle);
                    if (a === 0) ctx.moveTo(hx, hy); else ctx.lineTo(hx, hy);
                }
                ctx.closePath();
                ctx.stroke();
            }
        }
    } else if (patternType === "waves") {
        for (let y = sp; y < height; y += sp) {
            ctx.beginPath();
            for (let x = 0; x <= width; x += 10) {
                const wy = y + Math.sin(x * 0.025) * (sp * 0.25);
                if (x === 0) ctx.moveTo(x, wy); else ctx.lineTo(x, wy);
            }
            ctx.stroke();
        }
    } else if (patternType === "triangles") {
        const th = sp * 0.866;
        for (let y = 0; y < height + th; y += th) {
            for (let x = 0; x < width + sp; x += sp) {
                ctx.beginPath();
                ctx.moveTo(x, y + th);
                ctx.lineTo(x + sp / 2, y);
                ctx.lineTo(x + sp, y + th);
                ctx.closePath();
                ctx.stroke();
            }
        }
    } else if (patternType === "scanlines") {
        ctx.lineWidth = 1;
        for (let y = 0; y < height; y += 4) {
            ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(width, y); ctx.stroke();
        }
    }
    ctx.restore();
}

/**
 * Dibuja la viñeta / sombra de fondo con difuminado (feathering) exacto
 */
function drawVignette(ctx, mode, spreadPct, opacity, color, featherPct, width, height) {
    if (!mode || mode === "none" || opacity <= 0) return;

    ctx.save();
    const vColor = color || "#000000";
    const vOp = opacity != null ? opacity : 0.6;
    const vSpread = (spreadPct != null ? spreadPct : 13) / 100;
    const vFeather = (featherPct != null ? featherPct : 34) / 100;

    let r = 0, g = 0, b = 0;
    if (vColor.startsWith("#") && vColor.length === 7) {
        r = parseInt(vColor.slice(1, 3), 16) || 0;
        g = parseInt(vColor.slice(3, 5), 16) || 0;
        b = parseInt(vColor.slice(5, 7), 16) || 0;
    }
    const colorSolid = `rgba(${r}, ${g}, ${b}, ${vOp})`;
    const colorMid = `rgba(${r}, ${g}, ${b}, ${vOp * (1 - vFeather * 0.55)})`;
    const colorTransparent = `rgba(${r}, ${g}, ${b}, 0)`;
    const midStop = Math.max(0.1, Math.min(0.9, 1.0 - vFeather * 0.5));

    if (mode === "top_bottom") {
        const topH = Math.max(20, height * vSpread);
        // Sombra superior
        const gradTop = ctx.createLinearGradient(0, 0, 0, topH);
        gradTop.addColorStop(0, colorSolid);
        gradTop.addColorStop(midStop, colorMid);
        gradTop.addColorStop(1, colorTransparent);
        ctx.fillStyle = gradTop;
        ctx.fillRect(0, 0, width, topH);

        // Sombra inferior
        const gradBot = ctx.createLinearGradient(0, height, 0, height - topH);
        gradBot.addColorStop(0, colorSolid);
        gradBot.addColorStop(midStop, colorMid);
        gradBot.addColorStop(1, colorTransparent);
        ctx.fillStyle = gradBot;
        ctx.fillRect(0, height - topH, width, topH);
    } else if (mode === "radial") {
        const rMax = Math.hypot(width / 2, height / 2);
        const rMin = Math.max(0, rMax * (1 - vSpread));
        const radGrad = ctx.createRadialGradient(width / 2, height / 2, rMin, width / 2, height / 2, rMax);
        radGrad.addColorStop(0, colorTransparent);
        radGrad.addColorStop(Math.min(0.9, 0.4 + 0.5 * (1 - vFeather)), colorMid);
        radGrad.addColorStop(1, colorSolid);
        ctx.fillStyle = radGrad;
        ctx.fillRect(0, 0, width, height);
    } else if (mode === "top_only") {
        const topH = Math.max(20, height * vSpread);
        const gradTop = ctx.createLinearGradient(0, 0, 0, topH);
        gradTop.addColorStop(0, colorSolid);
        gradTop.addColorStop(midStop, colorMid);
        gradTop.addColorStop(1, colorTransparent);
        ctx.fillStyle = gradTop;
        ctx.fillRect(0, 0, width, topH);
    } else if (mode === "bottom_only") {
        const botH = Math.max(20, height * vSpread);
        const gradBot = ctx.createLinearGradient(0, height, 0, height - botH);
        gradBot.addColorStop(0, colorSolid);
        gradBot.addColorStop(midStop, colorMid);
        gradBot.addColorStop(1, colorTransparent);
        ctx.fillStyle = gradBot;
        ctx.fillRect(0, height - botH, width, botH);
    } else if (mode === "sides") {
        const sideW = Math.max(20, (width / 2) * vSpread);
        const gradL = ctx.createLinearGradient(0, 0, sideW, 0);
        gradL.addColorStop(0, colorSolid);
        gradL.addColorStop(midStop, colorMid);
        gradL.addColorStop(1, colorTransparent);
        ctx.fillStyle = gradL;
        ctx.fillRect(0, 0, sideW, height);

        const gradR = ctx.createLinearGradient(width, 0, width - sideW, 0);
        gradR.addColorStop(0, colorSolid);
        gradR.addColorStop(midStop, colorMid);
        gradR.addColorStop(1, colorTransparent);
        ctx.fillStyle = gradR;
        ctx.fillRect(width - sideW, 0, sideW, height);
    } else if (mode === "corners") {
        const rCorner = Math.max(50, (height * 0.85) * vSpread);
        const corners = [
            [0, 0], [width, 0], [0, height], [width, height]
        ];
        for (const [cx, cy] of corners) {
            const cGrad = ctx.createRadialGradient(cx, cy, 0, cx, cy, rCorner);
            cGrad.addColorStop(0, colorSolid);
            cGrad.addColorStop(1 - vFeather * 0.4, colorMid);
            cGrad.addColorStop(1, colorTransparent);
            ctx.fillStyle = cGrad;
            ctx.fillRect(cx === 0 ? 0 : width - rCorner, cy === 0 ? 0 : height - rCorner, rCorner, rCorner);
        }
    }
    ctx.restore();
}

// Caché de tarjetas generadas en memoria (1 hora de TTL, máx 60 tarjetas en RAM ~ 35MB)
const cardBufferCache = new Map();
const CARD_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hora
const MAX_CARD_CACHE_SIZE = 60;

function setWithLimit(map, key, value, limit = 60) {
    if (map.size >= limit && !map.has(key)) {
        const firstKey = map.keys().next().value;
        map.delete(firstKey);
    }
    map.set(key, value);
}

function clearCardCache(userId) {
    if (userId) {
        for (const key of cardBufferCache.keys()) {
            if (key.startsWith(`user:${userId}:`)) {
                cardBufferCache.delete(key);
            }
        }
    }
}

// Presets de disposición (Canvas + Tarjetas ajustadas por defecto para cada formato)
const LAYOUT_PRESETS = {
    standard: {
        name: "Estándar Completo",
        canvas: { width: 1300, height: 720 },
        cards: {
            header: { visible: true, circleX: 870, circleY: 38 },
            leftCol: { visible: true, format: "full", x: 77, y: 100, w: 270, h: 445, customBg: null, customRadius: 14 },
            rankBox: { visible: true, x: 368, y: 100, w: 270, h: 270, customBg: null, customRadius: 14 },
            playBox: { visible: true, x: 659, y: 100, w: 575, h: 270, customBg: null, customRadius: 14 },
            statsBox: { visible: true, format: "full", x: 368, y: 390, w: 865, h: 155, customBg: null, customRadius: 14 },
            sengoBox: { visible: true, x: 79, y: 565, w: 1156, h: 75, customBg: null, customRadius: 14 },
            footer: { visible: true }
        },
        leftCol: { avatarH: 265, avatarAlignY: 0.2, avatarShadow: true, avatarFit: "cover" },
        statsBox: { pillarW: 24, pillarH: 65 }
    },
    compact: {
        name: "Compacto 2 Filas",
        canvas: { width: 1300, height: 610 },
        cards: {
            header: { visible: true },
            leftCol: { visible: true, format: "full", x: 77, y: 110, w: 270, h: 435, customBg: null, customRadius: 14 },
            rankBox: { visible: true, x: 368, y: 110, w: 270, h: 270, customBg: null, customRadius: 14 },
            playBox: { visible: true, x: 659, y: 110, w: 575, h: 270, customBg: null, customRadius: 14 },
            statsBox: { visible: true, format: "compact", x: 368, y: 400, w: 865, h: 145, customBg: null, customRadius: 14 },
            sengoBox: { visible: false },
            footer: { visible: true }
        },
        leftCol: { avatarH: 265, avatarAlignY: 0.2, avatarShadow: true, avatarFit: "cover" },
        statsBox: { pillarW: 24, pillarH: 70 }
    },
    single_row: {
        name: "1 Sola Línea",
        canvas: { width: 1300, height: 450 },
        cards: {
            header: { visible: true },
            leftCol: { visible: true, format: "compact", x: 25, y: 120, w: 270, h: 270, customBg: null, customRadius: 14 },
            rankBox: { visible: true, x: 315, y: 120, w: 320, h: 270, customBg: null, customRadius: 14 },
            playBox: { visible: false },
            statsBox: { visible: true, format: "compact", x: 655, y: 120, w: 620, h: 270, customBg: null, customRadius: 14 },
            sengoBox: { visible: false },
            footer: { visible: true }
        },
        leftCol: { avatarH: 270, avatarAlignY: 0.2, avatarShadow: true, avatarFit: "cover" },
        statsBox: { pillarW: 24, pillarH: 80 }
    },
    ultra: {
        name: "Ultra-Compacto",
        canvas: { width: 1200, height: 560 },
        cards: {
            header: { visible: true },
            leftCol: { visible: true, format: "compact", x: 30, y: 110, w: 250, h: 375, customBg: null, customRadius: 14 },
            rankBox: { visible: true, x: 300, y: 110, w: 270, h: 235, customBg: null, customRadius: 14 },
            playBox: { visible: true, x: 590, y: 110, w: 580, h: 235, customBg: null, customRadius: 14 },
            statsBox: { visible: true, format: "compact", x: 300, y: 360, w: 870, h: 125, customBg: null, customRadius: 14 },
            sengoBox: { visible: false },
            footer: { visible: true }
        },
        leftCol: { avatarH: 375, avatarAlignY: 0.2, avatarShadow: true, avatarFit: "cover" },
        statsBox: { pillarW: 24, pillarH: 60 }
    },
    single_row_play: {
        name: "1 Línea + Play",
        canvas: { width: 1400, height: 450 },
        cards: {
            header: { visible: true },
            leftCol: { visible: true, format: "compact", x: 25, y: 120, w: 270, h: 270, customBg: null, customRadius: 14 },
            rankBox: { visible: true, x: 315, y: 120, w: 335, h: 270, customBg: null, customRadius: 14 },
            playBox: { visible: true, x: 670, y: 120, w: 705, h: 270, customBg: null, customRadius: 14 },
            statsBox: { visible: false },
            sengoBox: { visible: false },
            footer: { visible: true }
        },
        leftCol: { avatarH: 270, avatarAlignY: 0.2, avatarShadow: true, avatarFit: "cover" },
        statsBox: { pillarW: 24, pillarH: 65 }
    },
    single_row_all: {
        name: "1 Fila Todo en Uno (Panorámica)",
        canvas: { width: 1680, height: 460 },
        cards: {
            header: { visible: true },
            leftCol: { visible: true, format: "compact", x: 20, y: 125, w: 270, h: 270, customBg: null, customRadius: 14 },
            rankBox: { visible: true, x: 310, y: 125, w: 320, h: 270, customBg: null, customRadius: 14 },
            playBox: { visible: true, x: 650, y: 125, w: 560, h: 270, customBg: null, customRadius: 14 },
            statsBox: { visible: true, format: "compact", x: 1230, y: 125, w: 430, h: 270, customBg: null, customRadius: 14 },
            sengoBox: { visible: false },
            footer: { visible: true }
        },
        leftCol: { avatarH: 270, avatarAlignY: 0.2, avatarShadow: true, avatarFit: "cover" },
        statsBox: { pillarW: 20, pillarH: 80 }
    },
    mini_card: {
        name: "Mini Tarjeta Móvil",
        canvas: { width: 640, height: 660 },
        cards: {
            header: { visible: true },
            leftCol: { visible: true, format: "compact", x: 20, y: 105, w: 240, h: 240, customBg: null, customRadius: 14 },
            rankBox: { visible: true, x: 280, y: 105, w: 340, h: 240, customBg: null, customRadius: 14 },
            playBox: { visible: false },
            statsBox: { visible: true, format: "compact", x: 20, y: 365, w: 600, h: 250, customBg: null, customRadius: 14 },
            sengoBox: { visible: false },
            footer: { visible: true }
        },
        leftCol: { avatarH: 240, avatarAlignY: 0.2, avatarShadow: true, avatarFit: "cover" },
        statsBox: { pillarW: 26, pillarH: 90 }
    },
    droid: {
        name: "osu!droid Oficial",
        canvas: { width: 1300, height: 610 },
        cards: {
            header: { visible: true },
            leftCol: { visible: true, format: "full", x: 77, y: 110, w: 270, h: 435, customBg: null, customRadius: 14 },
            rankBox: { visible: true, x: 368, y: 110, w: 270, h: 270, customBg: null, customRadius: 14 },
            playBox: { visible: true, x: 659, y: 110, w: 575, h: 270, customBg: null, customRadius: 14 },
            statsBox: { visible: true, format: "full", x: 368, y: 395, w: 865, h: 150, customBg: null, customRadius: 14 },
            sengoBox: { visible: false },
            footer: { visible: true }
        },
        leftCol: { avatarH: 265, avatarAlignY: 0.2, avatarShadow: true, avatarFit: "cover" },
        statsBox: { pillarW: 24, pillarH: 65 }
    }
};

function applyLayoutPresetToConfig(config, presetKey) {
    let key = String(presetKey).toLowerCase().replace(/[-\s]/g, "_");
    if (key === "1_linea" || key === "linea" || key === "one_line" || key === "single" || key === "1linea" || key === "fila") key = "single_row";
    if (key === "play_line" || key === "linea_play" || key === "playline" || key === "single_play") key = "single_row_play";
    if (key === "panoramica" || key === "panorama" || key === "all_line" || key === "linea_completa" || key === "all" || key === "lineatodo") key = "single_row_all";
    if (key === "mini" || key === "mobile" || key === "movil" || key === "cuadrada") key = "mini_card";
    if (key === "compacto") key = "compact";
    if (key === "full" || key === "default" || key === "standar") key = "standard";
    if (key === "droid" || key === "osudroid" || key === "osu_droid" || key === "droid_card") key = "droid";
    const preset = LAYOUT_PRESETS[key];
    if (!preset) return;
    config.canvas = { ...preset.canvas };
    config.cards = JSON.parse(JSON.stringify(preset.cards));
    if (preset.leftCol) config.leftCol = { ...(config.leftCol || {}), ...preset.leftCol };
    if (preset.statsBox) config.statsBox = { ...(config.statsBox || {}), ...preset.statsBox };
}

async function renderOsuCard(user, topScores = [], options = {}) {
    const locale = options?.locale || user?.locale || "es";
    let mode = (options?.mode || user?.playmode || "osu").toLowerCase();
    if (mode === "std") mode = "osu";
    if (mode === "catch" || mode === "ctb") mode = "fruits";

    const defaultPreset = user?.server === "droid" ? "droid" : "standard";
    const presetKey = options?.preset || options?.templateConfig?.preset || defaultPreset;
    const cacheKey = `user:${user.id}:${mode}:${locale}:${presetKey}`;

    if (!options?.forceRefresh) {
        const cached = cardBufferCache.get(cacheKey);
        if (cached && (Date.now() - cached.timestamp) < CARD_CACHE_TTL_MS) {
            return cached.buffer;
        }
    }

    // Limitar concurrencia mediante renderQueue para proteger la memoria RAM en Render.com
    return renderQueue.add(async () => {
        if (!options?.forceRefresh) {
            const cached = cardBufferCache.get(cacheKey);
            if (cached && (Date.now() - cached.timestamp) < CARD_CACHE_TTL_MS) {
                return cached.buffer;
            }
        }
        return _renderOsuCardCanvas(user, topScores, options, locale, mode, cacheKey);
    });
}

async function _renderOsuCardCanvas(user, topScores, options, locale, mode, cacheKey) {
    const isEs = locale === "es";
    const numLocale = isEs ? "de-DE" : "en-US";
    const config = options?.templateConfig || getDefaultTemplate();
    const defaultPreset = user?.server === "droid" ? "droid" : "standard";
    const effectivePreset = options?.preset || config.preset || defaultPreset;
    if (effectivePreset) {
        applyLayoutPresetToConfig(config, effectivePreset);
    }
    const width = options?.canvasWidth || config.canvas?.width || 1300;
    const height = options?.canvasHeight || config.canvas?.height || 720;

    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext("2d");

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";

    const countryCode = (user.country_code || user.country?.code || "VE").toUpperCase();
    const stats = user.statistics || {};
    const level = stats.level || { current: 100, progress: 0 };
    const globalRank = stats.global_rank ? `${Number(stats.global_rank).toLocaleString(numLocale)}` : "-";
    const countryRank = stats.rank?.country ? `${Number(stats.rank.country).toLocaleString(numLocale)}` : "-";
    const pp = Number(stats.pp || 0);
    const medalsCount = user.user_achievements ? user.user_achievements.length : 0;
    const totalMedals = 352;
    const medalsPct = Math.round((medalsCount / totalMedals) * 100);

    const isDroidServer = user?.server === "droid" || topScores?.[0]?.user?.server === "droid" || topScores?.[0]?.droid_mods != null;
    const [sengoData, pinnedPlayRaw, droidSkillData] = await Promise.all([
        fetchSengoData(user.id, countryCode),
        options?.pinnedPlay ? Promise.resolve(options.pinnedPlay) : fetchPinnedScore(user.id, topScores, mode, user.server || "bancho"),
        isDroidServer && Array.isArray(topScores) && topScores.length > 0
            ? analyzeSkillsBreakdown(topScores, mode, {
                userId: user.id,
                server: "droid",
                forceRefresh: Boolean(options?.forceRefresh)
            }).catch(() => null)
            : Promise.resolve(null)
    ]);
    const pinnedPlay = options?.pinnedPlay || pinnedPlayRaw;
    const skillData = droidSkillData || analyzeSkills(topScores, false, mode);
    const dynamicTitle = generateCardTitle(skillData, skillData.modStats, pp, user, sengoData, locale, mode);

    const theme = config.theme || {};
    const cards = config.cards || {};
    const fonts = config.fonts || {};
    const fontFamily = DEFAULT_FONT_STACK;

    // 1. FONDO PRINCIPAL
    ctx.fillStyle = theme.bgColor || "#27152c";
    ctx.fillRect(0, 0, width, height);

    const profileCoverUrl = user.cover_url || user.cover?.url || user.cover?.custom_url || theme.profileCoverUrl;
    const activeBgUrl = theme.useProfileCover && profileCoverUrl ? profileCoverUrl : theme.bgImageUrl;
    const flagUrl = `https://flagcdn.com/w160/${countryCode.toLowerCase()}.png`;
    const coverUrl = pinnedPlay?.beatmapset?.covers?.["cover@2x"] || pinnedPlay?.beatmapset?.covers?.cover || "https://jeiden.s-ul.eu/3ssHl9Gd";

    // Descarga paralela en segundo plano de todos los assets requeridos y cálculo de Star Rating con mods físicos
    const srPromise = (async () => {
        if (options?.overrideSR != null) {
            return {
                stars: Number(options.overrideSR),
                maxCombo: options?.overrideMaxCombo != null ? Number(options.overrideMaxCombo) : null
            };
        }
        if (!pinnedPlay?.beatmap?.id) return null;
        try {
            const BeatmapModel = require("../models/BeatmapModel.js");
            const ppEngine = require("../utils/ppEngine.js");
            const mapObj = await BeatmapModel.getBeatmap_osu(
                pinnedPlay.beatmapset?.id || pinnedPlay.beatmap.beatmapset_id,
                pinnedPlay.beatmap.id,
                pinnedPlay.beatmap
            );
            if (mapObj) {
                const engine = ppEngine.getEngine();
                const rulesetMap = { 0: 'osu', 1: 'taiko', 2: 'fruits', 3: 'mania' };
                const playMode = pinnedPlay.mode || (pinnedPlay.ruleset_id !== undefined ? rulesetMap[pinnedPlay.ruleset_id] : null) || mode || user.playmode || 'osu';
                const gameModeMap = {
                    'osu': engine.GameMode.Osu,
                    'taiko': engine.GameMode.Taiko,
                    'fruits': engine.GameMode.Catch,
                    'mania': engine.GameMode.Mania,
                    0: engine.GameMode.Osu,
                    1: engine.GameMode.Taiko,
                    2: engine.GameMode.Catch,
                    3: engine.GameMode.Mania
                };
                const activeMode = gameModeMap[playMode] !== undefined ? gameModeMap[playMode] : engine.GameMode.Osu;
                if (mapObj.mode !== activeMode) {
                    mapObj.convert(activeMode);
                }

                const rawPlayMods = Array.isArray(pinnedPlay.mods)
                    ? pinnedPlay.mods
                    : (typeof pinnedPlay.mods === "string" ? pinnedPlay.mods.match(/.{1,2}/g) || [] : []);
                // HD, DT, HT, HR, EZ alteran el Star Rating en osu!lazer; FL se excluye por disparar el strain exponencial de memorización
                const srMods = rawPlayMods.filter(m => {
                    const acronym = (typeof m === "string" ? m : m?.acronym || "").toUpperCase();
                    return !["FL", "NF", "SO", "TD", "SD", "PF", "CL", "RX", "AP", "CS", "PR", "RV", "SU", "RE", "SC", "S2"].includes(acronym);
                });
                let explicitClockRate = null;
                let droidRateMultiplier = null;
                let hasDT = false;
                let hasHT = false;
                for (const m of rawPlayMods) {
                    const acr = (typeof m === "string" ? m : m?.acronym || "").toUpperCase();
                    if (acr === "DT" || acr === "NC") hasDT = true;
                    if (acr === "HT" || acr === "DC") hasHT = true;
                    if (typeof m === "object" && m !== null) {
                        if (m.settings?.speed_change != null) explicitClockRate = Number(m.settings.speed_change);
                        else if (m.settings?.clock_rate != null) explicitClockRate = Number(m.settings.clock_rate);
                        else if (m.settings?.rateMultiplier != null) droidRateMultiplier = Number(m.settings.rateMultiplier);
                    }
                }
                if (droidRateMultiplier !== null && Number.isFinite(droidRateMultiplier) && droidRateMultiplier > 0) {
                    explicitClockRate = (hasDT ? 1.5 : (hasHT ? 0.75 : 1.0)) * droidRateMultiplier;
                }
                const diffOptions = { mods: srMods, lazer: true };
                if (explicitClockRate !== null && !isNaN(explicitClockRate) && explicitClockRate > 0) {
                    diffOptions.clockRate = explicitClockRate;
                }
                const diffAttrs = new engine.Difficulty(diffOptions).calculate(mapObj);
                const stars = diffAttrs?.stars;
                const maxCombo = diffAttrs?.maxCombo;
                const mapAttrs = {
                    cs: mapObj.cs,
                    ar: mapObj.ar,
                    od: mapObj.od,
                    hp: mapObj.hp,
                    bpm: mapObj.bpm
                };
                mapObj.free();
                return {
                    stars: (typeof stars === "number" && !isNaN(stars) && stars >= 0) ? stars : null,
                    maxCombo: (typeof maxCombo === "number" && !isNaN(maxCombo) && maxCombo > 0) ? maxCombo : null,
                    mapAttrs
                };
            }
        } catch (_) {}
        return null;
    })();

    const [bgImg, avatarImg, flagImg, mapCoverImg, playDiffData] = await Promise.all([
        fetchImageSafe(activeBgUrl),
        fetchImageSafe(user.avatar_url || (user.id ? `https://a.ppy.sh/${user.id}` : null)),
        fetchImageSafe(flagUrl),
        fetchImageSafe(coverUrl),
        srPromise
    ]);
    const calculatedPlaySR = (typeof playDiffData === "number")
        ? playDiffData
        : (playDiffData?.stars != null ? playDiffData.stars : null);
    const calculatedMaxCombo = playDiffData?.maxCombo != null ? playDiffData.maxCombo : null;

    // 1. FONDO PRINCIPAL
    ctx.fillStyle = theme.bgColor || "#27152c";
    ctx.fillRect(0, 0, width, height);

    if (bgImg) {
        ctx.save();
        ctx.globalAlpha = theme.bgImageOpacity != null ? theme.bgImageOpacity : 0.5;
        drawImageCover(ctx, bgImg, 0, 0, width, height);
        ctx.restore();

        // Degradado de mezcla sobre la imagen
        if (theme.bgGradientMode && theme.bgGradientMode !== "none") {
            ctx.save();
            ctx.globalAlpha = theme.bgGradientIntensity || 0.75;
            if (theme.bgGradientMode === "radial") {
                const radGrad = ctx.createRadialGradient(width / 2, height / 2, 180, width / 2, height / 2, width / 1.5);
                radGrad.addColorStop(0, "rgba(0,0,0,0)");
                radGrad.addColorStop(0.65, "rgba(0,0,0,0.35)");
                radGrad.addColorStop(1, theme.bgColor);
                ctx.fillStyle = radGrad;
            } else if (theme.bgGradientMode === "vertical") {
                const vertGrad = ctx.createLinearGradient(0, 0, 0, height);
                vertGrad.addColorStop(0, "rgba(0,0,0,0.1)");
                vertGrad.addColorStop(0.5, "rgba(0,0,0,0.4)");
                vertGrad.addColorStop(1, theme.bgColor);
                ctx.fillStyle = vertGrad;
            } else if (theme.bgGradientMode === "horizontal") {
                const horizGrad = ctx.createLinearGradient(0, 0, width, 0);
                horizGrad.addColorStop(0, theme.bgColor);
                horizGrad.addColorStop(0.3, "rgba(0,0,0,0.2)");
                horizGrad.addColorStop(0.7, "rgba(0,0,0,0.2)");
                horizGrad.addColorStop(1, theme.bgColor);
                ctx.fillStyle = horizGrad;
            }
            ctx.fillRect(0, 0, width, height);
            ctx.restore();
        }
    }

    // Patrón de fondo
    drawPattern(
        ctx,
        theme.patternType,
        theme.patternColor || "#ffc8ff",
        theme.patternOpacity != null ? theme.patternOpacity : 0.11,
        theme.patternSpacing || 20,
        theme.patternWidth || 3.9,
        width,
        height
    );

    // Viñeta de fondo
    drawVignette(
        ctx,
        theme.bgVignetteMode || "top_bottom",
        theme.bgVignetteSpread != null ? theme.bgVignetteSpread : 13,
        theme.bgVignetteOpacity != null ? theme.bgVignetteOpacity : 0.6,
        theme.bgVignetteColor || "#000000",
        theme.bgVignetteFeather != null ? theme.bgVignetteFeather : 34,
        width,
        height
    );

    // Helper para dibujar tarjetas individuales
    function drawCardBox(boxConfig) {
        if (!boxConfig) return;
        const bg = boxConfig.customBg || theme.cardColor || "#170c1a";
        const radius = boxConfig.customRadius != null ? boxConfig.customRadius : (theme.cardRadius || 14);

        ctx.save();
        if (theme.cardShadowBlur > 0) {
            ctx.shadowColor = `rgba(0, 0, 0, ${theme.cardShadowOpacity != null ? theme.cardShadowOpacity : 0.7})`;
            ctx.shadowBlur = theme.cardShadowBlur || 21;
            ctx.shadowOffsetY = theme.cardShadowY != null ? theme.cardShadowY : 4;
            ctx.shadowOffsetX = 0;
        }
        ctx.fillStyle = bg;
        roundRect(ctx, boxConfig.x, boxConfig.y, boxConfig.w, boxConfig.h, radius, true, false);
        ctx.restore();

        // Borde si está configurado
        if (theme.cardBorderColor && theme.cardBorderColor !== "transparent") {
            ctx.save();
            ctx.strokeStyle = theme.cardBorderColor;
            ctx.lineWidth = 1.5;
            roundRect(ctx, boxConfig.x, boxConfig.y, boxConfig.w, boxConfig.h, radius, false, true);
            ctx.restore();
        }
    }

    // 2. CABECERA: TÍTULO SUPERIOR + HITCIRCLE
    if (cards.header?.visible !== false) {
        const hasRoomForCircle = width >= 800;
        const titleX = hasRoomForCircle ? Math.round(width / 2 - 120) : Math.round(width / 2);
        const circleX = (config.header?.circleX && width === 1300) ? config.header.circleX : (hasRoomForCircle ? Math.round(width / 2 + 190) : -999);
        const circleY = config.header?.circleY || 38;

        drawCustomText(ctx, fonts.headerTitle1, dynamicTitle.line1, titleX, 42, "center", fontFamily);
        drawCustomText(ctx, fonts.headerTitle2, dynamicTitle.line2, titleX, 78, "center", fontFamily);

        if (hasRoomForCircle && circleX > 0) {
            // Hitcircle de osu!
            ctx.save();
            ctx.shadowColor = "rgba(0, 0, 0, 0.85)";
            ctx.shadowBlur = 12;
            ctx.shadowOffsetY = 3;
            ctx.shadowOffsetX = 0;

            ctx.strokeStyle = "#d1d5db";
            ctx.lineWidth = 6;
            ctx.beginPath();
            ctx.arc(circleX, circleY, 32, 0, Math.PI * 2);
            ctx.stroke();

            ctx.fillStyle = "#cbd5e1";
            ctx.beginPath();
            ctx.arc(circleX, circleY, 18, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
        }
    }

    // 3. COLUMNA IZQUIERDA UNIFICADA (AVATAR + NIVEL + MEDALLAS)
    if (cards.leftCol?.visible !== false) {
        const lc = cards.leftCol;
        drawCardBox(lc);

        const isCompact = lc.format === "compact";
        const avatarRadius = lc.customRadius != null ? lc.customRadius : (theme.cardRadius || 14);
        const avatarH = isCompact ? lc.h : (config.leftCol?.avatarH || 265);

        ctx.save();
        if (isCompact) {
            roundRect(ctx, lc.x, lc.y, lc.w, avatarH, avatarRadius);
        } else {
            roundRect(ctx, lc.x, lc.y, lc.w, avatarH, { tl: avatarRadius, tr: avatarRadius, bl: 0, br: 0 });
        }
        ctx.clip();

        if (avatarImg) {
            const avatarFit = config.leftCol?.avatarFit || "cover";
            drawImageFit(ctx, avatarImg, lc.x, lc.y, lc.w, avatarH, avatarFit, config.leftCol?.avatarAlignY || 0.2);
        }

        if (config.leftCol?.avatarShadow !== false) {
            const innerGrad = ctx.createLinearGradient(0, lc.y, 0, lc.y + avatarH);
            innerGrad.addColorStop(0, "rgba(0, 0, 0, 0.25)");
            innerGrad.addColorStop(0.15, "rgba(0, 0, 0, 0)");
            innerGrad.addColorStop(0.85, "rgba(0, 0, 0, 0)");
            innerGrad.addColorStop(1, "rgba(0, 0, 0, 0.4)");
            ctx.fillStyle = innerGrad;
            ctx.fillRect(lc.x, lc.y, lc.w, avatarH);
        }
        ctx.restore();

        if (!isCompact) {
            // Nivel
            const levelTextY = lc.y + avatarH + 42;
            drawCustomText(ctx, fonts.levelText, `lvl ${level.current || 100}`, lc.x + (lc.w / 2), levelTextY, "center", fontFamily);

            const lvlBarX = lc.x + 15;
            const lvlBarW = lc.w - 30;
            const lvlBarY = levelTextY + 12;
            const lvlProg = Math.min(100, Math.max(0, level.progress || 0));

            ctx.fillStyle = "#2e253c";
            roundRect(ctx, lvlBarX, lvlBarY, lvlBarW, 8, 4, true);
            ctx.fillStyle = "#ffffff";
            roundRect(ctx, lvlBarX, lvlBarY, Math.max(8, (lvlBarW * lvlProg) / 100), 8, 4, true);

            // Medallas / Servidor alternativo (Top 4 Mods para osu!droid)
            if (user.server === 'droid') {
                const topMods = getTopUsedMods(topScores, 4);
                const medalsTextY = lvlBarY + 34;
                const headerTitle = isEs ? "Top 4 Mods" : "Top 4 Mods";
                drawCustomText(ctx, { ...fonts.medalsText, size: 18 }, headerTitle, lc.x + (lc.w / 2), medalsTextY, "center", fontFamily);

                const tilesY = medalsTextY + 12;
                const tileW = 54;
                const tileH = 46;
                const gap = 8;
                const countPlays = topScores.length || 50;

                const displayMods = topMods.length > 0 ? topMods : [{ mod: "NM", count: 0 }];
                const totalTilesW = displayMods.length * tileW + (displayMods.length - 1) * gap;
                const startX = lvlBarX + (lvlBarW - totalTilesW) / 2;

                displayMods.forEach((item, idx) => {
                    const tx = startX + idx * (tileW + gap);
                    const modColor = MOD_COLORS[item.mod] || { bg: "#705988", fg: "#ffffff" };

                    // 1. Fondo de la tarjeta del mod
                    ctx.save();
                    ctx.fillStyle = "#1e142b";
                    roundRect(ctx, tx, tilesY, tileW, tileH, 6, true);
                    ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
                    ctx.lineWidth = 1;
                    roundRect(ctx, tx, tilesY, tileW, tileH, 6, false, true);

                    // 2. Badge del mod (pastilla)
                    const badgeW = Math.min(tileW - 8, item.mod.length > 2 ? 46 : 38);
                    const badgeH = 17;
                    const badgeX = tx + (tileW - badgeW) / 2;
                    const badgeY = tilesY + 5;
                    ctx.fillStyle = modColor.bg;
                    roundRect(ctx, badgeX, badgeY, badgeW, badgeH, 4, true);

                    // Texto del mod
                    const modFontSize = item.mod.length > 2 ? 10 : 11;
                    drawCustomText(ctx, { size: modFontSize, weight: "bold", style: "normal", color: modColor.fg }, item.mod, tx + (tileW / 2), badgeY + 13, "center", fontFamily);

                    // 3. Conteo numérico de jugadas
                    drawCustomText(ctx, { size: 14, weight: "bold", style: "normal", color: "#ffffff" }, String(item.count), tx + (tileW / 2), tilesY + 36, "center", fontFamily);

                    // 4. Mini barra de progreso proporcional
                    const progW = Math.max(3, Math.min(tileW - 8, Math.round(((item.count / countPlays) * (tileW - 8)))));
                    ctx.fillStyle = modColor.bg;
                    roundRect(ctx, tx + 4, tilesY + tileH - 4, progW, 2, 1, true);

                    ctx.restore();
                });
            } else {
                const medalsTextY = lvlBarY + 58;
                const medalsLabel = isEs ? "Medallas" : "Medals";
                drawCustomText(ctx, fonts.medalsText, `${medalsLabel} ${medalsPct}% ${medalsCount}/${totalMedals}`, lc.x + (lc.w / 2), medalsTextY, "center", fontFamily);

                const medalBarY = medalsTextY + 12;
                ctx.fillStyle = "#2e253c";
                roundRect(ctx, lvlBarX, medalBarY, lvlBarW, 8, 4, true);

                const medalGrad = ctx.createLinearGradient(lvlBarX, 0, lvlBarX + lvlBarW, 0);
                medalGrad.addColorStop(0, "#60a5fa");
                medalGrad.addColorStop(0.5, "#ec4899");
                medalGrad.addColorStop(1, "#a855f7");
                ctx.fillStyle = medalGrad;
                roundRect(ctx, lvlBarX, medalBarY, Math.max(8, (lvlBarW * medalsPct) / 100), 8, 4, true);
            }
        }
    }

    // 4. BLOQUE CENTRO-IZQUIERDA: TARJETA DE PERFIL Y RANKINGS
    if (cards.rankBox?.visible !== false) {
        const rb = cards.rankBox;
        drawCardBox(rb);

        const flagW = config.rankBox?.flagW || 84;
        const flagH = config.rankBox?.flagH || 56;
        const flagX = rb.x + 16;
        const flagY = rb.y + 16;

        if (flagImg) {
            ctx.save();
            roundRect(ctx, flagX, flagY, flagW, flagH, 8);
            ctx.clip();
            ctx.drawImage(flagImg, flagX, flagY, flagW, flagH);
            ctx.restore();
        }

        // Nombre de usuario con auto-fit
        const maxUsernameW = rb.w - flagW - 32;
        drawCustomText(ctx, fonts.username, user.username, rb.x + 112, flagY + 43, "left", fontFamily, maxUsernameW);

        // Global Rank & Country Rank con ajuste vertical dinamico
        const rankH = rb.h || 270;
        const rScale = rankH < 265 ? (rankH / 270) : 1.0;
        const rankCenterX = rb.x + (rb.w / 2);
        drawCustomText(ctx, fonts.globalRankLabel, isEs ? "Rango Global" : "Global Rank", rankCenterX, rb.y + Math.round(115 * rScale), "center", fontFamily);
        drawCustomText(ctx, fonts.globalRankVal, globalRank, rankCenterX, rb.y + Math.round(168 * rScale), "center", fontFamily);

        drawCustomText(ctx, fonts.countryRankLabel, isEs ? "País" : "Country", rankCenterX, rb.y + Math.round(208 * rScale), "center", fontFamily);
        drawCustomText(ctx, fonts.countryRankVal, countryRank, rankCenterX, rb.y + Math.round(254 * rScale), "center", fontFamily);
    }

    // 5. BLOQUE SUPERIOR DERECHO: PINNED PLAY / TOP PLAY CARD
    if (cards.playBox?.visible !== false) {
        const pb = cards.playBox;
        const playRadius = pb.customRadius != null ? pb.customRadius : (theme.cardRadius || 14);

        // 1. Sombra y fondo base de playBox
        ctx.save();
        if (theme.cardShadowBlur > 0 && (theme.cardShadowOpacity || 0.7) > 0) {
            ctx.shadowColor = `rgba(0, 0, 0, ${theme.cardShadowOpacity != null ? theme.cardShadowOpacity : 0.7})`;
            ctx.shadowBlur = theme.cardShadowBlur || 21;
            ctx.shadowOffsetY = theme.cardShadowY != null ? theme.cardShadowY : 4;
        }
        ctx.fillStyle = pb.customBg || theme.cardColor || "#170c1a";
        roundRect(ctx, pb.x, pb.y, pb.w, pb.h, playRadius, true);
        ctx.restore();

        // 2. Imagen del beatmap con gradiente recortada
        ctx.save();
        roundRect(ctx, pb.x, pb.y, pb.w, pb.h, playRadius);
        ctx.clip();

        if (mapCoverImg) {
            drawImageCover(ctx, mapCoverImg, pb.x, pb.y, pb.w, pb.h, 0.3);
        } else {
            ctx.fillStyle = "#170c1a";
            ctx.fillRect(pb.x, pb.y, pb.w, pb.h);
        }

        const gradStop = config.playBox?.gradStop || 0.4;
        const playGrad = ctx.createLinearGradient(pb.x, 0, pb.x + pb.w, 0);
        playGrad.addColorStop(0, "rgba(15, 8, 20, 0.94)");
        playGrad.addColorStop(gradStop, "rgba(15, 8, 20, 0.70)");
        playGrad.addColorStop(0.70, "rgba(15, 8, 20, 0.35)");
        playGrad.addColorStop(1, "rgba(15, 8, 20, 0.15)");
        ctx.fillStyle = playGrad;
        ctx.fillRect(pb.x, pb.y, pb.w, pb.h);

        const mapTitle = pinnedPlay?.beatmapset?.title || "Ange du Blanc Pur";
        const mapArtist = pinnedPlay?.beatmapset?.artist || "ke-ji feat. Nanahira";
        const rawDiff = pinnedPlay?.beatmap?.version || "BMD's Absolution";
        const effectiveSRNumber = (calculatedPlaySR != null && !isNaN(calculatedPlaySR) && calculatedPlaySR >= 0)
            ? calculatedPlaySR
            : (pinnedPlay?.beatmap?.difficulty_rating != null && !isNaN(Number(pinnedPlay.beatmap.difficulty_rating))
                ? Number(pinnedPlay.beatmap.difficulty_rating)
                : (pinnedPlay ? 0 : 7.68));
        const mapSR = Number(effectiveSRNumber).toFixed(2);
        const cleanDiff = rawDiff.replace(/\s*\d+\.?\d*★?\s*$/, "").trim() || rawDiff;
        const srText = `${mapSR}★`;
        const scoreVal = pinnedPlay ? Number(pinnedPlay.total_score || pinnedPlay.score || 0).toLocaleString(numLocale) : "32.219.611";
        const scoreAcc = pinnedPlay ? (Number(pinnedPlay.accuracy != null ? pinnedPlay.accuracy : 0.96) * 100).toFixed(2) : "96.12";
        const mapMaxCombo = calculatedMaxCombo
            || pinnedPlay?.beatmap?.max_combo
            || pinnedPlay?.beatmap_max_combo
            || (pinnedPlay ? null : 1770);
        const playerCombo = pinnedPlay ? (pinnedPlay.max_combo ?? 0) : 262;
        const scoreCombo = mapMaxCombo ? `${playerCombo}x/${mapMaxCombo}x` : `${playerCombo}x`;
        const scoreGrade = pinnedPlay?.rank || "S";

        drawCustomText(ctx, fonts.playTitle, `${mapTitle} by ${mapArtist}`.slice(0, 48), pb.x + 16, pb.y + 34, "left", fontFamily);

        // Fuentes independientes para Dificultad y SR pero alineadas consecutivamente
        const diffFont = fonts.playDiff || { size: 23, weight: "bold", style: "italic", color: "#ffffff" };
        const srFont = fonts.playSR || diffFont;

        // Medir ancho requerido para el badge de SR
        const srValText = Number(effectiveSRNumber).toFixed(2);
        const srPadX = 8;
        const srGap = 4;
        const srPillH = 24;
        const srPillR = 12;

        ctx.save();
        ctx.font = `bold 15px ${fontFamily}`;
        const starW = ctx.measureText("★").width;
        const numW = ctx.measureText(srValText).width;

        const srPillW = Math.round(srPadX + starW + srGap + numW + srPadX);

        // Truncar nombre de dificultad si es muy largo para asegurar espacio al badge de SR
        const dItalic = diffFont.style === "italic" ? "italic " : "";
        const dWeight = diffFont.weight ? `${diffFont.weight} ` : "";
        const dSize = diffFont.size || 23;
        ctx.font = `${dItalic}${dWeight}${dSize}px ${fontFamily}`;
        const maxDiffWidth = pb.w - srPillW - 44;
        let displayDiff = cleanDiff;
        while (displayDiff.length > 3 && ctx.measureText(displayDiff + "...").width > maxDiffWidth) {
            displayDiff = displayDiff.slice(0, -1);
        }
        if (displayDiff !== cleanDiff) displayDiff += "...";
        const diffWidth = ctx.measureText(displayDiff).width;
        ctx.restore();

        // 1. Dibujar nombre de dificultad
        drawCustomText(ctx, diffFont, displayDiff, pb.x + 16, pb.y + 76, "left", fontFamily);

        // 2. Dibujar Badge/Pill de SR con fondo dinámico según dificultad
        const pillX = pb.x + 16 + diffWidth + 10;
        const pillY = pb.y + 54;
        const pillBg = getDifficultyColor(effectiveSRNumber);
        const isDarkText = effectiveSRNumber < 6.5;
        const textColor = isDarkText ? "#000000" : "#ffffff";
        const starColor = isDarkText ? "#000000" : "#facc15";

        ctx.save();
        ctx.fillStyle = pillBg;
        roundRect(ctx, pillX, pillY, srPillW, srPillH, srPillR, true);

        ctx.font = `bold 15px ${fontFamily}`;
        ctx.textBaseline = "middle";
        const textMidY = pillY + (srPillH / 2) + 0.5;

        // Estrella
        ctx.fillStyle = starColor;
        ctx.textAlign = "left";
        ctx.fillText("★", pillX + srPadX, textMidY);

        // Número de SR
        ctx.fillStyle = textColor;
        ctx.fillText(srValText, pillX + srPadX + starW + srGap, textMidY);
        ctx.restore();

        // Badges de mods estilo lazer
        const rawPlayMods = Array.isArray(pinnedPlay?.mods)
            ? pinnedPlay.mods
            : (typeof pinnedPlay?.mods === "string" ? pinnedPlay.mods.match(/.{1,2}/g) || [] : ["HD", "DT"]);
        const displayMods = rawPlayMods.map(m => (typeof m === "string" ? m : m.acronym || "")).filter(Boolean);

        // Cálculo de estadísticas modificadas con mods (BPM, OD, CS, AR, HP, Duración)
        const BeatmapModel = require("../models/BeatmapModel.js");
        const baseBeatmapData = {
            cs: playDiffData?.mapAttrs?.cs ?? pinnedPlay?.beatmap?.cs ?? (pinnedPlay ? 4.0 : 4.0),
            ar: playDiffData?.mapAttrs?.ar ?? pinnedPlay?.beatmap?.ar ?? (pinnedPlay ? 9.6 : 9.6),
            accuracy: playDiffData?.mapAttrs?.od ?? pinnedPlay?.beatmap?.accuracy ?? pinnedPlay?.beatmap?.od ?? (pinnedPlay ? 9.6 : 9.6),
            drain: playDiffData?.mapAttrs?.hp ?? pinnedPlay?.beatmap?.drain ?? pinnedPlay?.beatmap?.hp ?? (pinnedPlay ? 6.0 : 6.0),
            bpm: playDiffData?.mapAttrs?.bpm || pinnedPlay?.beatmap?.bpm || pinnedPlay?.beatmapset?.bpm || 178,
            total_length: pinnedPlay?.beatmap?.total_length || pinnedPlay?.beatmap?.hit_length || (pinnedPlay ? 0 : 132)
        };
        const rulesetMap = { 0: 'osu', 1: 'taiko', 2: 'fruits', 3: 'mania' };
        const playRuleset = pinnedPlay?.mode || (pinnedPlay?.ruleset_id !== undefined ? rulesetMap[pinnedPlay.ruleset_id] : null) || mode || user.playmode || 'osu';
        const convertedStats = BeatmapModel.getBeatmapAdjustedStats(baseBeatmapData, rawPlayMods, playRuleset);

        const totalLength = Number(baseBeatmapData.total_length || 0);
        let durationStr = "";
        if (totalLength > 0) {
            const clockRate = convertedStats.clockRate || 1.0;
            const adjustedLength = clockRate > 0 ? Math.round(totalLength / clockRate) : totalLength;
            const mins = Math.floor(adjustedLength / 60);
            const secs = adjustedLength % 60;
            durationStr = `${mins}:${secs.toString().padStart(2, "0")}`;
        }

        const statItems = [];
        const fmtVal = (val, maxDec = 1) => {
            if (val == null || isNaN(val)) return "-";
            const num = Number(val);
            return Math.abs(num % 1) > 0.05 ? num.toFixed(maxDec) : Math.round(num).toString();
        };

        if (playRuleset === 'taiko') {
            statItems.push({ label: 'OD', val: fmtVal(convertedStats.od) });
            statItems.push({ label: 'HP', val: fmtVal(convertedStats.hp) });
        } else if (playRuleset === 'mania') {
            const keyCount = Math.round(convertedStats.cs || 4);
            statItems.push({ label: 'CS', val: `${keyCount}K` });
            statItems.push({ label: 'OD', val: fmtVal(convertedStats.od) });
            statItems.push({ label: 'HP', val: fmtVal(convertedStats.hp) });
        } else if (playRuleset === 'fruits') {
            statItems.push({ label: 'CS', val: fmtVal(convertedStats.cs) });
            statItems.push({ label: 'AR', val: fmtVal(convertedStats.ar) });
            statItems.push({ label: 'HP', val: fmtVal(convertedStats.hp) });
        } else {
            // osu! standard
            statItems.push({ label: 'CS', val: fmtVal(convertedStats.cs) });
            statItems.push({ label: 'AR', val: fmtVal(convertedStats.ar) });
            statItems.push({ label: 'OD', val: fmtVal(convertedStats.od) });
            statItems.push({ label: 'HP', val: fmtVal(convertedStats.hp) });
        }

        statItems.push({ label: 'BPM', val: `${Math.round(convertedStats.bpm || 0)}` });
        if (durationStr && durationStr !== '0:00') {
            statItems.push({ label: '', val: durationStr });
        }

        // Grade S/A
        const isShortBox = pb.h < 260;
        const gradeFont = { ...fonts.playGrade, color: getGradeColor(scoreGrade, displayMods) };
        const displayGrade = (scoreGrade === "XH" || scoreGrade === "SSH") ? "X" : (scoreGrade === "SH" ? "S" : scoreGrade);
        drawCustomText(ctx, gradeFont, displayGrade, pb.x + 80, pb.y + (isShortBox ? 155 : 168), "center", fontFamily);

        let modX = pb.x + 20;
        const modW = 54;
        const modH = isShortBox ? 28 : 32;
        const modY = pb.y + (isShortBox ? 175 : 198);

        for (let i = 0; i < Math.min(rawPlayMods.length, 4); i++) {
            const rawMod = rawPlayMods[i];
            const cleanMod = (typeof rawMod === "string" ? rawMod : rawMod?.acronym || "").toUpperCase();
            if (!cleanMod) continue;

            let badgeText = cleanMod;
            if (typeof rawMod === "object" && rawMod?.settings?.speed_change != null) {
                const sc = Number(rawMod.settings.speed_change);
                if ((cleanMod === "HT" && sc !== 0.75) || ((cleanMod === "DT" || cleanMod === "NC") && sc !== 1.5)) {
                    badgeText = `${cleanMod} ${sc}x`;
                }
            } else if (cleanMod === "CS" && typeof rawMod === "object" && rawMod?.settings?.rateMultiplier != null) {
                const rm = Number(rawMod.settings.rateMultiplier);
                if (Number.isFinite(rm) && rm > 0) {
                    badgeText = `CS ${rm}x`;
                }
            }

            const colors = MOD_COLORS[cleanMod] || { bg: "#fa4277", fg: "#ffffff" };

            ctx.save();
            ctx.font = `bold ${isShortBox ? 14 : 16}px ${fontFamily}`;
            const textWidth = ctx.measureText(badgeText).width;
            const currentModW = Math.max(modW, Math.round(textWidth + 14));

            ctx.fillStyle = colors.bg;
            roundRect(ctx, modX, modY, currentModW, modH, 8, true);

            ctx.fillStyle = colors.fg;
            ctx.textAlign = "center";
            ctx.fillText(badgeText, modX + (currentModW / 2), modY + (modH / 2) + (isShortBox ? 5 : 6));
            ctx.restore();

            modX += currentModW + 8;
        }

        drawCustomText(ctx, fonts.playStats, `${scoreAcc}%`, pb.x + pb.w - 16, pb.y + (isShortBox ? 114 : 122), "right", fontFamily);
        drawCustomText(ctx, fonts.playStats, `${scoreCombo}`, pb.x + pb.w - 16, pb.y + (isShortBox ? 150 : 164), "right", fontFamily);
        const playScoreFont = { ...(fonts.playScore || {}), autoFit: true, minSize: 16 };
        const maxPlayScoreW = Math.max(180, pb.w - 295);
        drawCustomText(ctx, playScoreFont, `${scoreVal} ${isEs ? 'Puntuación' : 'Score'}`, pb.x + pb.w - 16, pb.y + (isShortBox ? 186 : 206), "right", fontFamily, maxPlayScoreW);

        // 4. Barra de estadísticas convertidas del beatmap con mods
        if (statItems.length > 0) {
            const mapStatsFont = fonts.playMapStats || {
                size: isShortBox ? 12 : 14,
                weight: "bold",
                style: "normal",
                color: "#ffffff"
            };
            const fSize = isShortBox ? Math.min(mapStatsFont.size || 14, 12) : (mapStatsFont.size || 14);
            const fWeight = mapStatsFont.weight ? `${mapStatsFont.weight} ` : "bold ";
            const fStyle = mapStatsFont.style === "italic" ? "italic " : "";
            ctx.save();
            ctx.font = `${fStyle}${fWeight}${fSize}px ${fontFamily}`;

            const labelColor = mapStatsFont.labelColor || "#a78bfa";
            const valColor = mapStatsFont.color || "#ffffff";
            const bulletColor = "#64748b";
            const bulletChar = "•";
            const bulletW = ctx.measureText(bulletChar).width;
            const itemGap = isShortBox ? 10 : 14;

            let totalRowW = 0;
            const itemWidths = statItems.map((item, idx) => {
                const lWidth = item.label ? ctx.measureText(item.label + " ").width : 0;
                const vWidth = ctx.measureText(item.val).width;
                const iWidth = lWidth + vWidth;
                totalRowW += iWidth + (idx < statItems.length - 1 ? bulletW + itemGap * 2 : 0);
                return { lWidth, vWidth, iWidth };
            });

            let drawX = Math.round(pb.x + (pb.w - totalRowW) / 2);
            if (drawX < pb.x + 16) {
                drawX = pb.x + 16;
            }
            const drawY = pb.y + (isShortBox ? 222 : 252);

            ctx.shadowColor = "rgba(0, 0, 0, 0.85)";
            ctx.shadowBlur = 4;
            ctx.shadowOffsetX = 0;
            ctx.shadowOffsetY = 2;

            statItems.forEach((item, idx) => {
                if (item.label) {
                    ctx.fillStyle = labelColor;
                    ctx.fillText(item.label, drawX, drawY);
                    drawX += itemWidths[idx].lWidth;
                }
                ctx.fillStyle = valColor;
                ctx.fillText(item.val, drawX, drawY);
                drawX += itemWidths[idx].vWidth;

                if (idx < statItems.length - 1) {
                    drawX += itemGap;
                    ctx.fillStyle = bulletColor;
                    ctx.fillText(bulletChar, drawX, drawY);
                    drawX += bulletW + itemGap;
                }
            });
            ctx.restore();
        }

        ctx.restore();

        // 3. Borde morado de playBox coincidente con theme.cardBorderColor
        if (theme.cardBorderColor && theme.cardBorderColor !== "transparent") {
            ctx.save();
            ctx.strokeStyle = theme.cardBorderColor;
            ctx.lineWidth = 1.5;
            roundRect(ctx, pb.x, pb.y, pb.w, pb.h, playRadius, false, true);
            ctx.restore();
        }
    }

    // 6. BLOQUE MEDIO: ESTADÍSTICAS Y 4 BARRAS DE SKILLS
    if (cards.statsBox?.visible !== false) {
        const sb = cards.statsBox;
        drawCardBox(sb);

        const isCompact = sb.format === "compact";

        const defaultFullOffsets = [425, 538, 651, 764];

        if (!isCompact) {
            const rankedScoreVal = Number(stats.ranked_score || stats.total_score || 0).toLocaleString(numLocale);
            const rankedScoreLabel = user.server === 'droid'
                ? (isEs ? "Puntuación Total" : "Total Score")
                : (isEs ? "Puntuación Ranked" : "Ranked Score");
            const accLabel = isEs ? "Precisión" : "Accuracy";
            const playcountLabel = isEs ? "Partidas" : "Playcount";
            const statLabelFont = { ...(fonts.statsLabels || {}), autoFit: true, minSize: 13 };
            const maxStatLabelW = Math.max(180, defaultFullOffsets[0] - 82);

            drawCustomText(ctx, statLabelFont, `${rankedScoreLabel}: ${rankedScoreVal}`, sb.x + 24, sb.y + 42, "left", fontFamily, maxStatLabelW);
            drawCustomText(ctx, statLabelFont, `${accLabel}: ${Number(stats.hit_accuracy || 98.12).toFixed(2)}%`, sb.x + 24, sb.y + 88, "left", fontFamily, maxStatLabelW);
            drawCustomText(ctx, statLabelFont, `${playcountLabel}: ${Number(stats.play_count || 0).toLocaleString(numLocale)}`, sb.x + 24, sb.y + 134, "left", fontFamily, maxStatLabelW);
        }

        let rawSkills = [];
        if (mode === "taiko") {
            rawSkills = [
                { label: "ACC", val: skillData.acc },
                { label: "STAMINA", val: skillData.stamina },
                { label: "COLOR", val: skillData.color },
                { label: "RHYTHM", val: skillData.rhythm }
            ];
        } else if (mode === "fruits") {
            rawSkills = [
                { label: "ACC", val: skillData.acc },
                { label: "MOVEMENT", val: skillData.movement },
                { label: "SPEED", val: skillData.speed },
                { label: "READING", val: skillData.reading }
            ];
        } else if (mode === "mania") {
            rawSkills = [
                { label: "ACC", val: skillData.acc },
                { label: "STREAM", val: skillData.stream },
                { label: "JACK", val: skillData.jack },
                { label: "TECH", val: skillData.tech }
            ];
        } else {
            rawSkills = [
                { label: "ACC", val: skillData.acc },
                { label: "AIM", val: skillData.aim },
                { label: "SPEED", val: skillData.speed },
                { label: "READING", val: skillData.reading }
            ];
        }

        const skillsList = rawSkills.map((s, idx) => {
            let x;
            if (isCompact) {
                x = sb.x + (sb.w * (idx + 0.5) / rawSkills.length);
            } else {
                x = sb.x + (defaultFullOffsets[idx] || (380 + idx * 120));
            }
            return { ...s, x };
        });

        const pillarW = config.statsBox?.pillarW || 24;
        const pillarH = config.statsBox?.pillarH || (isCompact && sb.h >= 240 ? 80 : 65);
        const pillarY = isCompact ? Math.round(sb.y + (sb.h / 2) - (pillarH / 2) + 2) : sb.y + 38;
        const valY = isCompact ? pillarY - 12 : sb.y + 28;
        const labelY = isCompact ? pillarY + pillarH + 24 : sb.y + 134;

        skillsList.forEach(s => {
            drawCustomText(ctx, fonts.skillValues, String(s.val), s.x, valY, "center", fontFamily);

            ctx.fillStyle = "#2e233d";
            roundRect(ctx, s.x - (pillarW / 2), pillarY, pillarW, pillarH, 4, true);

            const fillRatio = Math.min(1, Math.max(0.08, s.val / 100));
            const fillH = pillarH * fillRatio;
            ctx.fillStyle = "#ffffff";
            roundRect(ctx, s.x - (pillarW / 2), pillarY + pillarH - fillH, pillarW, fillH, 4, true);

            drawCustomText(ctx, fonts.skillLabels, s.label, s.x, labelY, "center", fontFamily);
        });
    }

    // 7. BLOQUE INFERIOR: ECOSISTEMA SENGO Y LOCAL STATS
    if (cards.sengoBox?.visible !== false) {
        const sgb = cards.sengoBox;
        drawCardBox(sgb);

        const sengoHeaderLabel = isEs ? "Ecosistema Sengo y estadísticas locales" : "Sengo ecosystem & local stats";
        drawCustomText(ctx, fonts.sengoHeader, sengoHeaderLabel, sgb.x + (sgb.w / 2), sgb.y + 26, "center", fontFamily);

        const bdayStr = sengoData.birthday ? `${sengoData.birthday}` : (isEs ? "Desconocido" : "unknown");
        const skinStr = sengoData.skinName ? `${sengoData.skinName}` : (isEs ? "Desconocida" : "Unknown");
        const topPPStr = skillData.topPlayPP ? `${skillData.topPlayPP}` : "0";
        const snipesCount = sengoData.nationalTopsCount || "0";
        const snipesMade = sengoData.snipesMade || "0";
        const bdayLabel = isEs ? "Cumpleaños" : "Birthday";
        const topsLabel = isEs ? "N° Tops nacionales" : "National Tops";

        const sengoText = `${topsLabel}: ${snipesCount} ${countryCode}        Top pp: ${topPPStr}        ${bdayLabel}: ${bdayStr}        Snipes: ${snipesMade}        Skin: ${skinStr}`;
        drawCustomText(ctx, fonts.sengoContent, sengoText, sgb.x + (sgb.w / 2), sgb.y + 58, "center", fontFamily);
    }

    // 8. FOOTER: BRANDING & FECHA
    if (cards.footer?.visible !== false) {
        const today = new Date().toISOString().split("T")[0];
        const MODE_NAMES = {
            osu: "osu!",
            taiko: "osu!taiko",
            fruits: "osu!catch",
            mania: "osu!mania"
        };
        const footerTitle = mode !== "osu" ? `Sengo • ${MODE_NAMES[mode] || mode}` : (user.server === 'droid' ? `Sengo • osu!droid • #${user.id}` : (user.server === 'gatari' ? "Sengo • Gatari" : "Sengo"));
        const footerY = height - 22;
        const footerCenterX = Math.round(width / 2);
        drawCustomText(ctx, fonts.footerBrand, footerTitle, footerCenterX - 35, footerY, "right", fontFamily);
        drawCustomText(ctx, fonts.footerDate, today, footerCenterX + 15, footerY, "left", fontFamily);
    }

    const buffer = canvas.toBuffer("image/png");
    setWithLimit(cardBufferCache, cacheKey, { buffer, timestamp: Date.now() }, MAX_CARD_CACHE_SIZE);
    return buffer;
}

/**
 * Genera el embed de Discord para la tarjeta.
 */
function doOsuCardEmbed(message, imageName = "card.png") {
    const embedColor = getEmbedColor(message);
    return new EmbedBuilder()
        .setColor(embedColor)
        .setImage(`attachment://${imageName}`);
}

module.exports = {
    renderOsuCard,
    doOsuCardEmbed,
    clearCardCache,
    analyzeSkills,
    analyzeSkillsBreakdown,
    generateCardTitle,
    getTopUsedMods,
    difficultySpectrum,
    getDifficultyColor,
    getDifficultyOutlineColor,
    LAYOUT_PRESETS,
    applyLayoutPresetToConfig
};
