'use strict';
/**
 * Parseo de skins de osu!droid (.osk/.zip) sin dependencias externas.
 * - Lector ZIP mínimo (directorio central, stored/deflate, ZIP64 básico).
 * - Metadatos de skin.ini y skin.json (HUD v2, combo colors, fonts, slider).
 * - Inventario de texturas/sonidos, animaciones y candidatos a vista previa.
 * - Lectura puntual de una entrada (para servir texturas al navegador).
 */
const zlib = require('node:zlib');

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_LOC_SIG = 0x07064b50;

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
// El renderer (find_file en skin.rs) solo busca texturas con .png/.jpg/.jpeg.
const RENDERER_IMG_EXT = new Set(['.png', '.jpg', '.jpeg']);
const IGNORED_IMG_EXT = new Set(['.gif', '.webp', '.bmp', '.tga', '.svg', '.dds']);
const AUDIO_EXT = new Set(['.mp3', '.ogg', '.wav', '.m4a', '.flac']);
const TEXT_LIMIT = 512 * 1024; // skin.ini / skin.json
const IMAGE_LIMIT = 12 * 1024 * 1024; // textura servida al navegador

// Límites anti zip-bomb / abuso (se aplican al subir y al parsear).
const MAX_ENTRIES = 4000;
const MAX_TOTAL_UNCOMPRESSED = 300 * 1024 * 1024; // 300 MB declarados en el zip
const MAX_ENTRY_SIZE = 48 * 1024 * 1024; // 48 MB por archivo
const MAX_INFLATE = 48 * 1024 * 1024; // tope duro de descompresión por entrada
const MAX_IMAGE_DIM = 8192;
const MAX_IMAGE_PIXELS = 16 * 1024 * 1024; // 16 MP por textura
const VALIDATE_IMAGE_BUDGET = 192 * 1024 * 1024; // tope de bytes descomprimidos al validar imágenes
const VALIDATE_IMAGE_MAX = 600;
// Versión de las reglas de compatibilidad; al cambiar se reanalizan los metas guardados.
const COMPAT_VERSION = 2;
// Extensiones que nunca deben entrar a una skin (se ejecutan o son activas en un navegador).
const DANGEROUS_EXT = new Set([
    'exe', 'dll', 'bat', 'cmd', 'com', 'scr', 'pif', 'ps1', 'psm1', 'vbs', 'vbe', 'js', 'jse', 'wsf',
    'wsh', 'lnk', 'msi', 'msp', 'hta', 'cpl', 'reg', 'jar', 'svg', 'html', 'htm', 'xhtml', 'php', 'asp',
    'aspx', 'jsp', 'sh', 'py', 'pl', 'vba', 'docm', 'xlsm',
]);
const RESERVED_WIN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

// Texturas que el renderer precarga (render/mod.rs `names`). Si la skin no las trae,
// se usa la skin base de droid (assets/droid-default/gfx).
const RENDER_TEXTURES = [
    'hitcircle',
    'hitcircleoverlay',
    'approachcircle',
    'cursor',
    'cursortrail',
    ...Array.from({ length: 10 }, (_, i) => `sliderb${i}`),
    'sliderfollowcircle',
    'sliderborder',
    'slidertrack',
    'reversearrow',
    ...Array.from({ length: 10 }, (_, i) => `default-${i}`),
    'spinner-background',
    'spinner-approachcircle',
    'spinner-circle',
    'spinner-metre',
    'spinner-spin',
    'spinner-clear',
    'hit0',
    'hit50',
    'hit100',
    'hit100k',
    'hit300',
    'hit300g',
    'hit300k',
    'lighting',
    'sliderscorepoint',
    'flashlight_cursor',
    'flashlight_dim_layer',
    ...Array.from({ length: 10 }, (_, i) => `score-${i}`),
    'score-comma',
    'score-dot',
    'score-percent',
    'score-x',
    'ranking-panel',
    'ranking-title',
    'ranking-maxcombo',
    'ranking-accuracy',
    'ranking-perfect',
    'ranking-A',
    'ranking-B',
    'ranking-C',
    'ranking-D',
    'ranking-S',
    'ranking-SH',
    'ranking-X',
    'ranking-XH',
];

// Subconjunto imprescindible para que un render estándar se vea completo (lo demás es HUD
// opcional, spinner, ranking o efectos que pueden caer a la skin base sin notarse).
// Los dígitos se añaden según los prefijos de fuentes de la skin (HitCirclePrefix/ScorePrefix/ComboPrefix).
const CORE_BASE_TEXTURES = [
    'hitcircle',
    'hitcircleoverlay',
    'approachcircle',
    'cursor',
    'cursortrail',
    'sliderb0',
    'sliderfollowcircle',
    'reversearrow',
    'hit0',
    'hit50',
    'hit100',
    'hit300',
];

// Claves de skin.ini que parse_ini de skin.rs sí aplica.
const INI_SUPPORTED_KEYS = {
    general: new Set(['cursormiddle', 'cursorcentre', 'cursorrotate', 'cursortrailrotate', 'cursortrailexpand', 'allowslidersnakein', 'animationframerate', 'sliderballflip']),
    fonts: new Set(['scoreprefix', 'comboprefix', 'scoreoverlap', 'combooverlap', 'hitcircleprefix', 'hitcircleoverlap']),
    colours: new Set(['combo1', 'combo2', 'combo3', 'combo4', 'combo5', 'combo6', 'combo7', 'combo8', 'sliderborder', 'slidertrackoverride']),
};
const INI_META_KEYS = new Set(['name', 'author', 'version']);

function skinError(message) {
    const e = new Error(message);
    e.status = 400;
    return e;
}

function extOf(name) {
    const i = name.lastIndexOf('.');
    return i >= 0 ? name.slice(i).toLowerCase() : '';
}

function decodeName(bytes, flags) {
    if (flags & 0x800) return Buffer.from(bytes).toString('utf8');
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return Buffer.from(bytes).toString('latin1');
    }
}

/** Componente de ruta seguro para extraer en Windows/Linux (sin ADS, dispositivos ni rarezas). */
function safeNameComponent(p) {
    if (!p || p.length > 200) return false;
    if (p === '.' || p === '..') return false;
    if (/[\x00-\x1f\x7f]/.test(p)) return false;
    if (/[<>:"|?*]/.test(p)) return false;
    if (/[ .]$/.test(p)) return false;
    if (RESERVED_WIN.test(p)) return false;
    return true;
}

function normalizeEntryName(name) {
    let n = String(name || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (n.startsWith('/')) n = n.slice(1);
    if (!n || n.endsWith('/')) return null;
    if (n.length > 400) return null;
    const parts = n.split('/');
    if (parts.length > 16) return null;
    if (parts.some((p) => p === '..' || p === '.')) return null;
    if (parts.some((p) => p.toLowerCase() === '__macosx')) return null;
    const base = parts[parts.length - 1];
    if (!base || base === '.DS_Store' || base.toLowerCase() === 'thumbs.db') return null;
    if (!parts.every(safeNameComponent)) return null;
    return n;
}

/** Lee el directorio central de un ZIP en memoria. */
function readZipEntries(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 22) throw skinError('el archivo no es un .osk/.zip válido');
    let eocd = -1;
    const min = Math.max(0, buf.length - 65557);
    for (let i = buf.length - 22; i >= min; i--) {
        if (buf.readUInt32LE(i) === EOCD_SIG) {
            eocd = i;
            break;
        }
    }
    if (eocd < 0) throw skinError('el archivo no es un .osk/.zip válido');
    let count = buf.readUInt16LE(eocd + 10);
    let cdSize = buf.readUInt32LE(eocd + 12);
    let cdOff = buf.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {
        const loc = eocd - 20;
        if (loc >= 0 && buf.readUInt32LE(loc) === ZIP64_LOC_SIG) {
            const e64 = Number(buf.readBigUInt64LE(loc + 8));
            if (e64 >= 0 && e64 + 56 <= buf.length && buf.readUInt32LE(e64) === ZIP64_EOCD_SIG) {
                count = Number(buf.readBigUInt64LE(e64 + 32));
                cdSize = Number(buf.readBigUInt64LE(e64 + 40));
                cdOff = Number(buf.readBigUInt64LE(e64 + 48));
            }
        }
    }
    if (cdOff < 0 || cdOff + cdSize > buf.length) throw skinError('el archivo no es un .osk/.zip válido');
    if (!Number.isFinite(count) || count > MAX_ENTRIES * 4) throw skinError('el .osk/.zip tiene demasiados archivos');
    const entries = [];
    let totalDeclared = 0;
    let p = cdOff;
    for (let i = 0; i < count; i++) {
        if (p + 46 > buf.length || buf.readUInt32LE(p) !== CD_SIG) break;
        const flags = buf.readUInt16LE(p + 8);
        const method = buf.readUInt16LE(p + 10);
        let csize = buf.readUInt32LE(p + 20);
        let usize = buf.readUInt32LE(p + 24);
        const fnLen = buf.readUInt16LE(p + 28);
        const exLen = buf.readUInt16LE(p + 30);
        const cmLen = buf.readUInt16LE(p + 32);
        let loff = buf.readUInt32LE(p + 42);
        const name = decodeName(buf.subarray(p + 46, p + 46 + fnLen), flags);
        // Extra ZIP64: tamaños/offset a 64 bits si los campos de 32 están llenos.
        let ex = p + 46 + fnLen;
        const exEnd = ex + exLen;
        while (ex + 4 <= exEnd) {
            const id = buf.readUInt16LE(ex);
            const sz = buf.readUInt16LE(ex + 2);
            if (id === 0x0001) {
                let q = ex + 4;
                if (usize === 0xffffffff && q + 8 <= ex + 4 + sz) {
                    usize = Number(buf.readBigUInt64LE(q));
                    q += 8;
                }
                if (csize === 0xffffffff && q + 8 <= ex + 4 + sz) {
                    csize = Number(buf.readBigUInt64LE(q));
                    q += 8;
                }
                if (loff === 0xffffffff && q + 8 <= ex + 4 + sz) {
                    loff = Number(buf.readBigUInt64LE(q));
                    q += 8;
                }
                break;
            }
            ex += 4 + sz;
        }
        const norm = normalizeEntryName(name);
        if (norm) {
            if (entries.length >= MAX_ENTRIES) throw skinError(`el .osk/.zip tiene demasiados archivos (máximo ${MAX_ENTRIES})`);
            if (!Number.isFinite(usize) || usize < 0 || !Number.isFinite(csize) || csize < 0) throw skinError('zip corrupto');
            if (usize > MAX_ENTRY_SIZE) throw skinError(`archivo demasiado grande en el .osk/.zip: ${norm}`);
            totalDeclared += usize;
            if (totalDeclared > MAX_TOTAL_UNCOMPRESSED) throw skinError('el .osk/.zip descomprimido es demasiado grande');
            entries.push({ name: norm, flags, method, csize, usize, loff });
        }
        p += 46 + fnLen + exLen + cmLen;
    }
    if (!entries.length) throw skinError('el .osk/.zip está vacío o no tiene archivos');
    return entries;
}

function readEntryData(buf, entry, limit) {
    if (entry.flags & 0x1) throw skinError('el .osk/.zip está cifrado');
    const cap = Math.min(limit || MAX_INFLATE, MAX_INFLATE);
    if (entry.usize > cap) throw skinError('entrada demasiado grande en el .osk/.zip');
    const p = entry.loff;
    if (p < 0 || p + 30 > buf.length || buf.readUInt32LE(p) !== LFH_SIG) throw skinError('zip corrupto');
    const fnLen = buf.readUInt16LE(p + 26);
    const exLen = buf.readUInt16LE(p + 28);
    const start = p + 30 + fnLen + exLen;
    const end = start + entry.csize;
    if (end > buf.length) throw skinError('zip corrupto');
    const data = buf.subarray(start, end);
    if (entry.method === 0) {
        if (data.length > cap) throw skinError('entrada demasiado grande en el .osk/.zip');
        return Buffer.from(data);
    }
    if (entry.method === 8) {
        try {
            // maxOutputLength evita que un zip-bomb expanda GB antes de comprobar el tamaño.
            const out = zlib.inflateRawSync(data, { maxOutputLength: cap });
            if (out.length > cap) throw skinError('entrada demasiado grande en el .osk/.zip');
            return out;
        } catch (e) {
            if (e.status) throw e;
            if (e.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|larger than/i.test(String(e.message || ''))) {
                throw skinError('entrada demasiado grande en el .osk/.zip');
            }
            throw skinError('zip corrupto');
        }
    }
    throw skinError(`método de compresión no soportado (${entry.method})`);
}

/** Dimensiones de una imagen PNG/JPEG sin decodificarla (null si no se reconoce). */
function imageDims(b) {
    if (!b || b.length < 24) return null;
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
        if (b.toString('ascii', 12, 16) !== 'IHDR') return null;
        return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
    }
    if (b[0] === 0xff && b[1] === 0xd8) {
        let i = 2;
        while (i + 8 < b.length) {
            if (b[i] !== 0xff) {
                i++;
                continue;
            }
            const m = b[i + 1];
            if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
                i += 2;
                continue;
            }
            if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
                return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
            }
            const len = b.readUInt16BE(i + 2);
            if (len < 2) break;
            i += 2 + len;
        }
    }
    return null;
}

/**
 * Valida que las imágenes del zip no sean bombas (dimensiones/píxeles) y que no haya
 * archivos ejecutables/activos. Devuelve el nº de imágenes validadas.
 */
function validateArchive(buf, entries) {
    let validated = 0;
    let budget = VALIDATE_IMAGE_BUDGET;
    for (const e of entries) {
        const ext = extOf(e.name).slice(1);
        if (DANGEROUS_EXT.has(ext)) {
            throw skinError(`la skin contiene un archivo no permitido (${e.name})`);
        }
        if (!RENDERER_IMG_EXT.has('.' + ext) || validated >= VALIDATE_IMAGE_MAX) continue;
        if (e.usize > budget) continue;
        let raw;
        try {
            raw = readEntryData(buf, e, Math.min(Math.max(e.usize, 1024), budget));
        } catch (err) {
            if (err && err.status === 400) throw err;
            continue;
        }
        budget -= raw.length;
        validated++;
        const d = imageDims(raw);
        if (d) {
            if (!d.width || !d.height || d.width > MAX_IMAGE_DIM || d.height > MAX_IMAGE_DIM || d.width * d.height > MAX_IMAGE_PIXELS) {
                throw skinError(`textura demasiado grande (${e.name}: ${d.width}x${d.height}); máximo ${MAX_IMAGE_DIM}x${MAX_IMAGE_DIM} y ${Math.round(MAX_IMAGE_PIXELS / 1e6)} MP`);
            }
        }
    }
    return validated;
}

/** Lee una entrada concreta del zip (por su ruta interna) o null si no existe. */
function readEntryBuffer(buf, entryName, limit = IMAGE_LIMIT) {
    const entries = readZipEntries(buf);
    const want = normalizeEntryName(entryName);
    if (!want) return null;
    const entry = entries.find((e) => e.name === want) || entries.find((e) => e.name.toLowerCase() === want.toLowerCase());
    if (!entry) return null;
    return readEntryData(buf, entry, limit);
}

/** Parsea skin.ini a secciones { [sectionLower]: { [keyLower]: value } } con claves originales. */
function parseIni(text) {
    const sections = {};
    const order = [];
    let cur = '';
    for (const rawLine of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('//') || line.startsWith(';')) continue;
        if (line.startsWith('[') && line.endsWith(']')) {
            cur = line.slice(1, -1).trim().toLowerCase();
            if (!sections[cur]) {
                sections[cur] = {};
                order.push(cur);
            }
            continue;
        }
        const i = line.indexOf(':');
        if (i < 0) continue;
        const k = line.slice(0, i).trim().toLowerCase();
        // Las skins (sobre todo de stable) suelen llevar comentarios en línea: `Combo1: 255, 0, 0 // rojo`.
        const rawVal = line.slice(i + 1);
        const c = rawVal.indexOf('//');
        const v = (c >= 0 ? rawVal.slice(0, c) : rawVal).trim();
        if (!cur) {
            sections.general = sections.general || {};
            if (!order.includes('general')) order.push('general');
            sections.general[k] = v;
        } else {
            sections[cur][k] = v;
        }
    }
    return { sections, order };
}

function normHexColor(value) {
    if (typeof value !== 'string') return null;
    let v = value.trim().replace(/^#/, '');
    if (/^[0-9a-f]{8}$/i.test(v)) v = v.slice(0, 6); // #aarrggbb de droid → rgb
    if (/^[0-9a-f]{6}$/i.test(v)) return `#${v.toLowerCase()}`;
    if (/^[0-9a-f]{3}$/i.test(v)) return `#${v.split('').map((c) => c + c).join('').toLowerCase()}`;
    return null;
}

function rgbCsvToHex(raw) {
    if (typeof raw !== 'string') return null;
    const nums = raw.split(',').map((s) => Number(s.trim()));
    if (nums.length < 3 || !nums.slice(0, 3).every((n) => Number.isFinite(n))) return null;
    return `#${nums
        .slice(0, 3)
        .map((n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0'))
        .join('')}`;
}

function colorsFromIni(ini) {
    const col = ini.sections['colours'] || {};
    const out = [];
    for (let i = 1; i <= 8; i++) {
        const hex = rgbCsvToHex(col[`combo${i}`]);
        if (hex) out.push(hex);
    }
    return out;
}

function colorsFromJson(json) {
    const cc = json && json.ComboColor;
    const arr = cc && Array.isArray(cc.colors) ? cc.colors : null;
    if (!arr) return [];
    return arr.map(normHexColor).filter(Boolean);
}

function numOrNull(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

const PREVIEW_CANDIDATES = [
    { label: 'Hit circle', names: ['hitcircle'] },
    { label: 'Hit circle overlay', names: ['hitcircleoverlay'] },
    { label: 'Approach circle', names: ['approachcircle'] },
    { label: 'Cursor', names: ['cursor'] },
    { label: 'Cursor trail', names: ['cursortrail'] },
    { label: 'Slider ball', names: ['sliderb0', 'sliderb'] },
    { label: 'Slider follow', names: ['sliderfollowcircle'] },
    { label: 'Reverse arrow', names: ['reversearrow'] },
    { label: 'Hit 300', names: ['hit300'] },
    { label: 'Hit 100', names: ['hit100'] },
    { label: 'Hit 50', names: ['hit50'] },
    { label: 'Miss', names: ['hit0'] },
    { label: 'Follow point', names: ['followpoint', 'followpoint-0'] },
    { label: 'Combo digits', names: ['default-0', 'default'] },
    { label: 'Score digits', names: ['score-0', 'score'] },
    { label: 'Slider border', names: ['sliderborder'] },
];

function findEntryByStem(byStem, names) {
    for (const n of names) {
        for (const cand of [`${n}`, `${n}@2x`]) {
            const hit = byStem.get(cand.toLowerCase());
            if (hit) return hit;
        }
    }
    return null;
}

/**
 * Parsea una skin desde memoria.
 * @returns {object} metadatos serializables a JSON
 */
function parseSkinBuffer(buf, filename = 'skin') {
    const entries = readZipEntries(buf);
    validateArchive(buf, entries);
    const byLower = new Map();
    for (const e of entries) if (!byLower.has(e.name.toLowerCase())) byLower.set(e.name.toLowerCase(), e);

    // Raíz de la skin: carpeta del skin.ini/skin.json (el más superficial) o carpeta común.
    const cfgCandidates = entries
        .filter((e) => /(^|\/)(skin\.ini|skin\.json)$/i.test(e.name))
        .sort((a, b) => a.name.split('/').length - b.name.split('/').length || a.name.length - b.name.length);
    let root = '';
    if (cfgCandidates.length) {
        const first = cfgCandidates[0].name;
        const slash = first.lastIndexOf('/');
        root = slash >= 0 ? first.slice(0, slash + 1) : '';
    } else {
        const firstSeg = entries[0].name.split('/')[0];
        if (entries.every((e) => e.name.includes('/') && e.name.split('/')[0] === firstSeg)) root = `${firstSeg}/`;
    }

    const inRoot = entries.filter((e) => !root || e.name.startsWith(root));
    const relEntries = inRoot.map((e) => ({ ...e, rel: root ? e.name.slice(root.length) : e.name }));
    const relByLower = new Map();
    for (const e of relEntries) if (!relByLower.has(e.rel.toLowerCase())) relByLower.set(e.rel.toLowerCase(), e);

    const readText = (relName) => {
        const e = relByLower.get(relName.toLowerCase());
        if (!e) return null;
        try {
            return readEntryData(buf, e, TEXT_LIMIT).toString('utf8');
        } catch {
            return null;
        }
    };

    const iniText = readText('skin.ini');
    const jsonText = readText('skin.json');
    const ini = iniText != null ? parseIni(iniText) : null;
    let json = null;
    let jsonError = null;
    if (jsonText != null) {
        try {
            json = JSON.parse(jsonText.replace(/^\uFEFF/, ''));
            if (!json || typeof json !== 'object' || Array.isArray(json)) {
                jsonError = 'no es un objeto JSON';
                json = null;
            }
        } catch (e) {
            jsonError = e.message;
            json = null;
        }
    }

    // Inventario de archivos.
    let images = 0;
    let sounds = 0;
    let other = 0;
    let imagesIgnored = 0;
    let subfolderImages = 0;
    const modeCounts = { taiko: 0, mania: 0, catch: 0 };
    const imageEntries = [];
    const byStem = new Map(); // solo formatos que el renderer lee (.png/.jpg/.jpeg)
    const allImageStems = [];
    const soundNames = [];
    for (const e of relEntries) {
        const ext = extOf(e.rel);
        if (IMAGE_EXT.has(ext)) {
            images++;
            if (e.rel.includes('/')) subfolderImages++;
            if (imageEntries.length < 600) imageEntries.push(e.name);
            const stem = e.rel.slice(0, e.rel.length - ext.length).toLowerCase();
            allImageStems.push(stem);
            if (IGNORED_IMG_EXT.has(ext)) {
                imagesIgnored++;
                continue;
            }
            if (RENDERER_IMG_EXT.has(ext) && !byStem.has(stem)) byStem.set(stem, e.name);
            const m = /^(taiko|mania|fruit|catch)[-_]/.exec(stem);
            if (m) modeCounts[m[1] === 'fruit' || m[1] === 'catch' ? 'catch' : m[1]]++;
        } else if (AUDIO_EXT.has(ext)) {
            sounds++;
            const stem = e.rel.slice(0, e.rel.length - ext.length).toLowerCase();
            if (!stem.includes('/')) soundNames.push(stem);
        } else if (!/(^|\/)(skin\.ini|skin\.json|skin\.txt)$/i.test(e.rel) && !e.rel.includes('/')) {
            other++;
        }
    }

    // Animaciones: grupos `<base>-N` con 2+ frames.
    const animMap = new Map();
    for (const e of relEntries) {
        const ext = extOf(e.rel);
        if (!IMAGE_EXT.has(ext)) continue;
        const stem = e.rel.slice(0, e.rel.length - ext.length);
        if (stem.includes('/')) continue;
        const m = /^(.*)-(\d+)$/.exec(stem);
        if (!m) continue;
        const base = m[1].toLowerCase();
        if (!animMap.has(base)) animMap.set(base, new Set());
        animMap.get(base).add(Number(m[2]));
    }
    const animations = [...animMap.entries()]
        .filter(([, set]) => set.size >= 2)
        .map(([base, set]) => ({ name: base, frames: set.size }))
        .sort((a, b) => b.frames - a.frames)
        .slice(0, 24);

    const previews = [];
    for (const cand of PREVIEW_CANDIDATES) {
        const hit = findEntryByStem(byStem, cand.names);
        if (hit) previews.push({ label: cand.label, entry: hit });
    }

    // Metadatos de skin.ini.
    const iniGeneral = (ini && ini.sections.general) || {};
    const iniMeta = (ini && (ini.sections.metadata || ini.sections.general)) || {};
    const iniFonts = (ini && ini.sections.fonts) || {};
    const iniColours = (ini && ini.sections.colours) || {};
    const iniSummary = ini
        ? {
              sections: ini.order,
              animation_framerate: numOrNull(iniGeneral.animationframerate),
              cursor_middle: (iniGeneral.cursorcentre ?? iniGeneral.cursormiddle) != null ? (iniGeneral.cursorcentre ?? iniGeneral.cursormiddle) === '1' : null,
              slider_ball_flip: iniGeneral.sliderballflip != null ? iniGeneral.sliderballflip !== '0' : null,
              cursor_rotate: iniGeneral.cursorrotate != null ? iniGeneral.cursorrotate !== '0' : null,
              cursor_trail_rotate: iniGeneral.cursortrailrotate != null ? iniGeneral.cursortrailrotate === '1' : null,
              cursor_trail_expand: iniGeneral.cursortrailexpand != null ? iniGeneral.cursortrailexpand === '1' : null,
              allow_slider_snake_in: iniGeneral.allowslidersnakein != null ? iniGeneral.allowslidersnakein === '1' : null,
              fonts: {
                  hitcircle_prefix: iniFonts.hitcircleprefix || null,
                  hitcircle_overlap: numOrNull(iniFonts.hitcircleoverlap),
                  score_prefix: iniFonts.scoreprefix || null,
                  score_overlap: numOrNull(iniFonts.scoreoverlap),
                  combo_prefix: iniFonts.comboprefix || null,
                  combo_overlap: numOrNull(iniFonts.combooverlap),
              },
              slider: {
                  border: rgbCsvToHex(iniColours.sliderborder || ''),
                  track: !!iniColours.slidertrackoverride,
              },
          }
        : null;

    // Metadatos de skin.json (droid): HUD v2, fonts, colores, slider.
    let hudElements = [];
    let jsonSummary = null;
    if (json) {
        if (Array.isArray(json.HUD)) {
            hudElements = json.HUD.filter((h) => h && typeof h.type === 'string').map((h) => h.type);
        }
        const f = json.Fonts && typeof json.Fonts === 'object' ? json.Fonts : {};
        const s = json.Slider && typeof json.Slider === 'object' ? json.Slider : {};
        const u = json.Utils && typeof json.Utils === 'object' ? json.Utils : {};
        jsonSummary = {
            hud: hudElements,
            combo_force_override: !!(json.ComboColor && json.ComboColor.forceOverride),
            fonts: {
                hitcircle_prefix: f.hitCirclePrefix || null,
                hitcircle_overlap: numOrNull(f.hitCircleOverlap),
                score_prefix: f.scorePrefix || null,
                score_overlap: numOrNull(f.scoreOverlap),
                combo_prefix: f.comboPrefix || null,
                combo_overlap: numOrNull(f.comboOverlap),
            },
            slider: {
                follow_combo_color: s.sliderFollowComboColor != null ? !!s.sliderFollowComboColor : null,
                border: normHexColor(s.sliderBorderColor || ''),
                body: normHexColor(s.sliderBodyColor || ''),
                body_base_alpha: numOrNull(s.sliderBodyBaseAlpha),
                hint_enable: s.sliderHintEnable != null ? !!s.sliderHintEnable : null,
                hint_width: numOrNull(s.sliderHintWidth),
                hint_alpha: numOrNull(s.sliderHintAlpha),
                hint_show_min_length: numOrNull(s.sliderHintShowMinLength),
            },
            utils: {
                combo_text_scale: numOrNull(u.comboTextScale),
                limit_combo_text_length: u.limitComboTextLength != null ? !!u.limitComboTextLength : null,
                disable_kiai: u.disableKiai != null ? !!u.disableKiai : null,
            },
        };
    }

    const comboColors = json ? colorsFromJson(json) : [];
    const iniColors = ini ? colorsFromIni(ini) : [];
    const colors = comboColors.length ? comboColors : iniColors;

    // Fuentes efectivas como el renderer/droid: skin.ini primero y skin.json pisa las claves
    // presentes (mergeMissing de droid rellena lo que falte en skin.json).
    const jf = (jsonSummary && jsonSummary.fonts) || null;
    const inf = (iniSummary && iniSummary.fonts) || null;
    const cleanPrefix = (raw) => {
        let s = String(raw == null ? '' : raw).trim().replace(/\\/g, '');
        if (!s || s.length > 160 || s.includes(':') || s.includes('\\')) return null;
        const segs = s.split('/');
        if (segs.some((seg) => !seg || seg === '.' || seg === '..' || !/^[A-Za-z0-9_\-. @]+$/.test(seg))) return null;
        return s;
    };
    // Como el renderer: un prefijo inválido se reemplaza por su default (no se cae al de skin.ini).
    const pickPrefix = (k, def) => {
        if (jf && jf[k] != null) return cleanPrefix(jf[k]) || def;
        if (inf && inf[k] != null) return cleanPrefix(inf[k]) || def;
        return def;
    };
    const pickNum = (k, def) => {
        if (jf && jf[k] != null) return jf[k];
        if (inf && inf[k] != null) return inf[k];
        return def;
    };
    const fonts = {
        hitcircle_prefix: pickPrefix('hitcircle_prefix', 'default'),
        hitcircle_overlap: pickNum('hitcircle_overlap', -2),
        score_prefix: pickPrefix('score_prefix', 'score'),
        score_overlap: pickNum('score_overlap', 0),
        combo_prefix: pickPrefix('combo_prefix', 'score'),
        combo_overlap: pickNum('combo_overlap', 0),
    };
    const jsonFonts = jsonSummary ? { ...jsonSummary.fonts } : null;
    if (jsonFonts) {
        for (const k of ['hitcircle_prefix', 'score_prefix', 'combo_prefix']) {
            if (jsonFonts[k] != null) jsonFonts[k] = cleanPrefix(jsonFonts[k]) || (k === 'hitcircle_prefix' ? 'default' : 'score');
        }
    }

    let format = 'none';
    if (json && ini) format = 'mixed';
    else if (json) format = 'json';
    else if (ini) format = 'ini';

    const warnings = [];
    if (format === 'none') warnings.push('No tiene skin.ini ni skin.json: se usarán las texturas presentes y la skin base para lo que falte.');
    if (jsonError) warnings.push(`skin.json inválido: ${jsonError}`);
    if (!images) warnings.push('No hay texturas de imagen en la skin.');

    // ------------------------------------------------------------------
    // Compatibilidad con el renderer: texturas que leerá, qué falta y qué se ignora.
    // ------------------------------------------------------------------
    // Alias que el renderer resuelve (slider.rs: sliderb0..N o el sprite único sliderb).
    const TEX_ALIASES = {};
    for (let i = 0; i < 10; i++) TEX_ALIASES[`sliderb${i}`] = ['sliderb'];
    // skin.rs resolve_hd: usa `<name>@2x` (HD, mitad de tamaño lógico) si existe para cualquier
    // textura; los prefijos de fuentes pueden ser rutas relativas dentro de la skin.
    const hasStem = (n) => byStem.has(n) || byStem.has(`${n}@2x`);
    const hasRenderTex = (name) => {
        const n = String(name).toLowerCase();
        if (hasStem(n)) return true;
        const aliases = TEX_ALIASES[n];
        return !!aliases && aliases.some(hasStem);
    };
    // Prefijos de dígitos que el renderer usará (con los defaults de droid si la skin no los define):
    // HitCirclePrefix -> números del círculo; ScorePrefix -> score; ComboPrefix -> combo.
    const fontPrefix = {
        hitcircle: fonts.hitcircle_prefix.toLowerCase(),
        score: fonts.score_prefix.toLowerCase(),
        combo: fonts.combo_prefix.toLowerCase(),
    };
    const uniquePrefixes = [...new Set(Object.values(fontPrefix))];
    const coreAll = [...CORE_BASE_TEXTURES];
    for (const prefix of uniquePrefixes) for (let i = 0; i < 10; i++) coreAll.push(`${prefix}-${i}`);

    const providedNames = RENDER_TEXTURES.filter(hasRenderTex);
    const missingNames = RENDER_TEXTURES.filter((n) => !hasRenderTex(n));
    const coreProvided = coreAll.filter(hasRenderTex);
    const coreMissing = coreAll.filter((n) => !hasRenderTex(n));
    const coverage = Math.round((providedNames.length / RENDER_TEXTURES.length) * 100);

    // Hitsounds estándar de osu!/droid (hitsounds.rs): {normal,soft,drum}-hit{normal,whistle,finish,clap}[N],
    // {set}-slidertick, {set}-sliderslide y combobreak.
    const standardSoundRe = /^(normal|soft|drum)-(hitnormal|hitwhistle|hitfinish|hitclap|slidertick|sliderslide)\d*$|^combobreak$/;
    const standardSounds = soundNames.filter((n) => standardSoundRe.test(n));
    const soundSets = [...new Set(standardSounds.map((n) => n.split('-')[0]).filter((s) => ['normal', 'soft', 'drum'].includes(s)))];

    // Ajustes de skin.ini que parse_ini de skin.rs no lee.
    const iniIgnoredKeys = [];
    const iniIgnoredSections = [];
    if (ini) {
        for (const sec of ini.order) {
            const allowed = INI_SUPPORTED_KEYS[sec];
            if (allowed) {
                for (const k of Object.keys(ini.sections[sec])) {
                    // Solo claves con pinta de ajuste (descarta adornos ASCII de cabeceras).
                    if (!allowed.has(k) && !INI_META_KEYS.has(k) && /^[a-z0-9_]+$/.test(k)) iniIgnoredKeys.push(`${sec}.${k}`);
                }
            } else if (sec !== 'metadata') {
                iniIgnoredSections.push(sec);
            }
        }
    }

    // Dígitos de fuentes (prefijo + 0..9) que el renderer buscará (prefijos únicos).
    const prefixChecks = [];
    for (const prefix of uniquePrefixes) {
        let n = 0;
        for (let i = 0; i < 10; i++) if (hasRenderTex(`${prefix}-${i}`)) n++;
        if (n < 10) prefixChecks.push({ prefix, found: n });
    }

    // ¿Es una skin o un zip cualquiera? Evidencia: skin.ini/skin.json, texturas conocidas o hitsounds.
    const hasConfig = !!ini || !!json;
    const recognizedStem = allImageStems.some((s) =>
        /^(hitcircle|approachcircle|cursor|cursortrail|slider|followpoint|reversearrow|hit[0-9]|default-|score|scorebar|combo|spinner|ranking|menu-|selection-|inputoverlay|lighting|flashlight|taiko-|mania-|fruit-|pause|play-|star)/.test(s)
    );
    const isSkin = hasConfig || providedNames.length > 0 || recognizedStem || standardSounds.length > 0;
    if (!isSkin) {
        throw skinError('el archivo es un zip, pero no parece una skin de osu!/droid (sin skin.ini, skin.json ni texturas reconocidas)');
    }

    let kind = 'textures';
    if (json && ini) kind = 'mixed';
    else if (json) kind = 'droid';
    else if (ini) kind = 'stable';
    const kindLabel = {
        droid: 'osu!droid (skin.json)',
        stable: 'osu!stable (skin.ini)',
        mixed: 'osu!droid + skin.ini',
        textures: 'solo texturas',
    }[kind];

    const modeIgnoredTotal = modeCounts.taiko + modeCounts.mania + modeCounts.catch;
    const notes = [];
    if (kind === 'stable') {
        notes.push('Skin de osu!stable (solo skin.ini): el renderer aplica colores de combo, fuentes, flags de cursor y AnimationFramerate. Al no traer HUD v2 (skin.json), el HUD usa el diseño por defecto de droid.');
    } else if (kind === 'droid') {
        notes.push(
            hudElements.length
                ? 'Skin de osu!droid (skin.json): se aplican HUD v2, fuentes, slider y colores de combo.'
                : 'Skin de osu!droid (skin.json) sin HUD definido: se aplican fuentes/slider/colores y el HUD por defecto de droid.'
        );
    } else if (kind === 'mixed') {
        notes.push(
            hudElements.length
                ? 'Skin con skin.json y skin.ini: manda skin.json en fuentes/colores/HUD; skin.ini aporta el resto de ajustes.'
                : 'Skin con skin.json (sin HUD) y skin.ini: se aplican fuentes/colores/slider y el HUD por defecto de droid.'
        );
    } else {
        notes.push('Solo texturas (sin skin.ini ni skin.json): se aplican con la configuración por defecto de droid.');
    }
    if (coreMissing.length) {
        notes.push(
            `Faltan ${coreMissing.length} de ${coreAll.length} texturas base (${coreMissing.slice(0, 8).join(', ')}${coreMissing.length > 8 ? '…' : ''}): se usarán las de la skin base de droid.`
        );
    } else {
        notes.push(`Texturas base completas (${coreAll.length}/${coreAll.length}).`);
    }
    if (prefixChecks.length) {
        notes.push(`Dígitos de fuente incompletos: ${prefixChecks.map((p) => `${p.prefix} (${p.found}/10)`).join(', ')}; los que falten salen de la skin base.`);
    }
    if (imagesIgnored) notes.push(`${imagesIgnored} imágenes en formatos que el renderer no busca (.gif/.webp/.bmp/.svg/etc.): se ignoran; solo lee .png/.jpg.`);
    if (subfolderImages) notes.push(`${subfolderImages} imágenes están en subcarpetas: el renderer solo las usa si un prefijo de fuentes apunta a esa ruta relativa (HitCirclePrefix/ScorePrefix/ComboPrefix, p. ej. numbers/default/default) o si están junto a la skin; el resto se ignora.`);
    if (imageEntries.some((e) => /@2x\.(png|jpe?g)$/i.test(e))) notes.push('Hay texturas @2x: se usan como versión HD a la mitad de tamaño lógico (como osu!stable/droid).');
    if (modeIgnoredTotal) notes.push(`${modeIgnoredTotal} texturas de taiko/mania/catch se ignoran: el renderer solo dibuja osu! standard.`);
    if (iniIgnoredKeys.length) notes.push(`Claves de skin.ini que el renderer no usa: ${iniIgnoredKeys.slice(0, 10).join(', ')}${iniIgnoredKeys.length > 10 ? '…' : ''}.`);
    if (iniIgnoredSections.length) notes.push(`Secciones de skin.ini ignoradas: ${iniIgnoredSections.map((s) => `[${s}]`).join(', ')}.`);
    if (standardSounds.length) notes.push(`Sonidos de skin: ${standardSounds.length} muestras (${soundSets.join('/') || 'hitsounds'}); el resto se toman del pack por defecto.`);

    const compat = {
        version: COMPAT_VERSION,
        is_skin: isSkin,
        kind,
        label: kindLabel,
        textures_expected: RENDER_TEXTURES.length,
        textures_provided: providedNames.length,
        coverage,
        missing: missingNames,
        core_total: coreAll.length,
        core_provided: coreProvided.length,
        core_missing: coreMissing,
        images_ignored: imagesIgnored,
        subfolder_images: subfolderImages,
        at2x_ignored: 0,
        modes_ignored: modeCounts,
        ini_ignored_keys: iniIgnoredKeys,
        ini_ignored_sections: iniIgnoredSections,
        sounds: { standard: standardSounds.length, sets: soundSets },
        notes,
    };

    const meta = {
        format,
        folder: root.replace(/\/$/, ''),
        name: (iniMeta.name || (json && (json.Name || json.name)) || '').toString().trim() || null,
        author: (iniMeta.author || (json && (json.Author || json.author)) || '').toString().trim() || null,
        version: (iniMeta.version || (json && (json.Version || json.version)) || '').toString().trim() || null,
        combo_colors: colors,
        hud_elements: hudElements,
        animations,
        fonts,
        ini: iniSummary,
        json: jsonSummary && { ...jsonSummary, fonts: jsonFonts },
        counts: { files: relEntries.length, images, sounds, other },
        previews,
        images: imageEntries,
        warnings,
        compat,
    };
    return meta;
}

function parseSkinFile(filePath, filename) {
    const fs = require('node:fs');
    const buf = fs.readFileSync(filePath);
    return parseSkinBuffer(buf, filename || filePath);
}

module.exports = { COMPAT_VERSION, parseSkinBuffer, parseSkinFile, readEntryBuffer, readZipEntries, normalizeEntryName, imageDims };
