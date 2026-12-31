'use strict';
/**
 * Opciones de render: esquema, normalización, preset JSON para el renderer y args CLI.
 * El objeto de opciones es el mismo que acepta --preset-file (video/gameplay/hud/audio/trim)
 * más campos propios del Studio: skin_id, mods, rate.
 */

const DEFAULT_OPTIONS = {
    video: {
        width: 1280,
        height: 720,
        fps: 60,
        crf: 20,
        preset: 'ultrafast',
        encoder: 'auto',
        backend: 'auto',
        threads: 'auto',
        motion_blur: 0,
        audio_bitrate: '128k',
    },
    gameplay: {
        bg_brightness: 0.25,
        cursor_size: 0.5,
        show_cursor_trail: true,
        hit_lighting: true,
        hit_effects: true,
        burst_effects: true,
        circle_radius_scale: 1.0,
        fade_ms: 300,
        combo_colors: [],
    },
    hud: {
        enabled: true,
        scale: 1.0,
        score: true,
        accuracy: true,
        combo: true,
        progress: true,
        ur: true,
        avg_offset: true,
        hit_error: true,
        pp: true,
        health: true,
        results: true,
        results_duration: 10,
    },
    audio: {
        offset: 0,
        volume: 1.0,
        hitsounds: true,
        hitsound_volume: 1.0,
        beatmap_hitsounds: false,
        bitrate: '128k',
    },
    trim: { start: null, end: null, fade_in: false, fade_out: false },
    skin_id: null,
    mods: null,
    rate: 1.0,
};

/** Presets de resolución/fps rápidos para la tabla de estimado y el selector. */
const RESOLUTION_PRESETS = [
    { key: '720p30', label: '720p · 30', width: 1280, height: 720, fps: 30 },
    { key: '720p60', label: '720p · 60', width: 1280, height: 720, fps: 60 },
    { key: '720p120', label: '720p · 120', width: 1280, height: 720, fps: 120 },
    { key: '1080p30', label: '1080p · 30', width: 1920, height: 1080, fps: 30 },
    { key: '1080p60', label: '1080p · 60', width: 1920, height: 1080, fps: 60 },
    { key: '1080p120', label: '1080p · 120', width: 1920, height: 1080, fps: 120 },
    { key: '1440p60', label: '1440p · 60', width: 2560, height: 1440, fps: 60 },
    { key: '1440p120', label: '1440p · 120', width: 2560, height: 1440, fps: 120 },
];

/** Bitrates AAC ofrecidos en la UI (de menor a mayor; 192k es el máximo). */
const AUDIO_BITRATES = ['64k', '96k', '128k', '160k', '192k'];
/** Submuestras que activa el toggle de motion blur (off = 0). */
const MOTION_BLUR_ON = 4;

const SCHEMA = [
    { group: 'Video', path: 'video.width', label: 'Ancho', type: 'number', min: 64, max: 3840, step: 2, help: 'Ancho del vídeo en píxeles (par). 1920 = 1080p, 2560 = 1440p.' },
    { group: 'Video', path: 'video.height', label: 'Alto', type: 'number', min: 64, max: 2160, step: 2, help: 'Alto del vídeo en píxeles (par). 1080 = 1080p, 1440 = 1440p.' },
    { group: 'Video', path: 'video.fps', label: 'FPS', type: 'number', min: 15, max: 240, step: 1, help: 'Fotogramas por segundo de salida (15–240). Más fps = más frames y más tiempo de render.' },
    { group: 'Video', path: 'video.motion_blur', label: 'Motion blur', type: 'toggle-number', onValue: MOTION_BLUR_ON, offValue: 0, help: `Activa o desactiva el motion blur por acumulación temporal (${MOTION_BLUR_ON} submuestras por frame, obturador 360°). Multiplica el tiempo de render.` },

    { group: 'Gameplay', path: 'gameplay.bg_brightness', label: 'Brillo del fondo', type: 'range', min: 0, max: 1, step: 0.01, help: 'Brillo del fondo del mapa (0 = negro, 0.25 = oscurecido como droid, 1 = original).' },
    { group: 'Gameplay', path: 'gameplay.cursor_size', label: 'Tamaño del cursor', type: 'range', min: 0.1, max: 2, step: 0.05, help: 'Escala del cursor (0.5 = tamaño por defecto de droid).' },
    { group: 'Gameplay', path: 'gameplay.show_cursor_trail', label: 'Estela del cursor', type: 'bool', help: 'Estela que deja el cursor al moverse.' },
    { group: 'Gameplay', path: 'gameplay.hit_lighting', label: 'Hit lighting', type: 'bool', help: 'Brillo aditivo que ilumina los círculos al golpear.' },
    { group: 'Gameplay', path: 'gameplay.hit_effects', label: 'Hit effects y ticks', type: 'bool', help: 'Animaciones de hit bursts (300/100/50/0) y ticks de sliders.' },
    { group: 'Gameplay', path: 'gameplay.burst_effects', label: 'Animación de burst (círculos)', type: 'bool', help: 'Animación al golpear un círculo o slider (crece y se desvanece).' },
    { group: 'Gameplay', path: 'gameplay.circle_radius_scale', label: 'Escala del radio', type: 'range', min: 0.5, max: 1.5, step: 0.01, help: 'Multiplicador del radio de los círculos.' },
    { group: 'Gameplay', path: 'gameplay.fade_ms', label: 'Fade inicio/fin (ms)', type: 'number', min: 0, max: 2000, step: 50, help: 'Fade global a negro al inicio y al final del vídeo (ms).' },
    { group: 'Gameplay', path: 'gameplay.combo_colors', label: 'Colores de combo (#rrggbb separados por coma)', type: 'colorlist', help: 'Colores de combo personalizados (#rrggbb separados por coma). Vacío = los de la skin/mapa.' },

    { group: 'HUD', path: 'hud.enabled', label: 'HUD activado', type: 'bool', help: 'Muestra u oculta todo el HUD (score, combo, accuracy…).' },
    { group: 'HUD', path: 'hud.scale', label: 'Escala del HUD', type: 'range', min: 0.5, max: 2, step: 0.05, help: 'Escala del HUD respecto al tamaño normal de droid (1 = normal).' },
    { group: 'HUD', path: 'hud.score', label: 'Score', type: 'bool', help: 'Contador de score.' },
    { group: 'HUD', path: 'hud.accuracy', label: 'Accuracy', type: 'bool', help: 'Porcentaje de accuracy.' },
    { group: 'HUD', path: 'hud.combo', label: 'Combo', type: 'bool', help: 'Contador de combo.' },
    { group: 'HUD', path: 'hud.progress', label: 'Progreso', type: 'bool', help: 'Barra de progreso de la canción.' },
    { group: 'HUD', path: 'hud.ur', label: 'UR', type: 'bool', help: 'Unstable rate (dispersión de los golpes).' },
    { group: 'HUD', path: 'hud.avg_offset', label: 'Avg offset', type: 'bool', help: 'Offset medio de los golpes.' },
    { group: 'HUD', path: 'hud.hit_error', label: 'Hit error', type: 'bool', help: 'Medidor de error de golpe (hit error meter).' },
    { group: 'HUD', path: 'hud.pp', label: 'PP (dpp)', type: 'bool', help: 'PP progresivo (dpp) calculado con el motor de osu!droid (necesita Node).' },
    { group: 'HUD', path: 'hud.health', label: 'Barra de salud', type: 'bool', help: 'Barra de salud de droid (scorebar).' },
    { group: 'HUD', path: 'hud.results', label: 'Card final de resultados', type: 'bool', help: 'Pantalla de resultados tipo droid al final del vídeo si la play se completó (no en fails).' },
    { group: 'HUD', path: 'hud.results_duration', label: 'Duración de la card (s)', type: 'number', min: 0.2, max: 60, step: 0.5, help: 'Segundos que la card final queda en pantalla antes del ease-out a negro.' },

    { group: 'Audio', path: 'audio.offset', label: 'Offset de audio (ms)', type: 'number', min: -2000, max: 2000, step: 5, help: 'Desplaza el audio respecto al vídeo (ms; positivo = audio más tarde).' },
    { group: 'Audio', path: 'audio.volume', label: 'Volumen', type: 'range', min: 0, max: 2, step: 0.05, help: 'Volumen de la música (1 = original).' },
    { group: 'Audio', path: 'audio.hitsounds', label: 'Hitsounds', type: 'bool', help: 'Mezcla los hitsounds del replay (normal/whistle/finish/clap, ticks, spinner…).' },
    { group: 'Audio', path: 'audio.hitsound_volume', label: 'Volumen hitsounds', type: 'range', min: 0, max: 2, step: 0.05, help: 'Volumen de los hitsounds.' },
    { group: 'Audio', path: 'audio.beatmap_hitsounds', label: 'Usar hitsounds del mapa', type: 'bool', help: 'Si está activo, prioriza los hitsounds propios del beatmap sobre los de la skin.' },
    { group: 'Audio', path: 'audio.bitrate', label: 'Bitrate de audio', type: 'enum-range', options: AUDIO_BITRATES, help: 'Calidad del audio AAC: de 64k (más ligero) a 192k (mejor calidad).' },

    { group: 'Recorte', path: 'trim.start', label: 'Inicio (ms de mapa, vacío = todo)', type: 'nullable-number', min: 0, step: 50, help: 'Inicio del recorte en ms de tiempo de mapa (vacío = desde el principio con el lead-in).' },
    { group: 'Recorte', path: 'trim.end', label: 'Fin (ms de mapa, vacío = todo)', type: 'nullable-number', min: 0, step: 50, help: 'Fin del recorte en ms de tiempo de mapa (vacío = hasta el final del mapa).' },

    { group: 'Extras', path: 'mods', label: 'Mods (sobrescribe el replay, ej: HD HR)', type: 'nullable-text', help: 'Fuerza mods sobre los del replay (ej. HD HR). Vacío = los que trae el replay.' },
    { group: 'Extras', path: 'rate', label: 'Rate extra', type: 'number', min: 0.5, max: 2, step: 0.01, help: 'Multiplicador de velocidad extra (se combina con DT/HT del replay).' },
];

function clone(v) {
    return JSON.parse(JSON.stringify(v));
}

function getPath(obj, p) {
    return p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function setPath(obj, p, val) {
    const keys = p.split('.');
    let cur = obj;
    for (let i = 0; i < keys.length - 1; i++) {
        if (cur[keys[i]] == null || typeof cur[keys[i]] !== 'object') cur[keys[i]] = {};
        cur = cur[keys[i]];
    }
    cur[keys[keys.length - 1]] = val;
}

function mergeDeep(base, patch) {
    const out = clone(base);
    if (!patch || typeof patch !== 'object') return out;
    for (const [k, v] of Object.entries(patch)) {
        if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
            out[k] = mergeDeep(out[k], v);
        } else if (v !== undefined) {
            out[k] = Array.isArray(v) ? clone(v) : v;
        }
    }
    return out;
}

/** Lleva un bitrate libre ('256k', '128000', 192…) al valor ofrecido más cercano (64k..192k). */
function snapAudioBitrate(v) {
    const s = String(v == null ? '' : v).trim().toLowerCase();
    if (AUDIO_BITRATES.includes(s)) return s;
    const n = parseFloat(s);
    if (!Number.isFinite(n)) return '128k';
    let best = '128k';
    for (const b of AUDIO_BITRATES) {
        if (Math.abs(parseFloat(b) - n) < Math.abs(parseFloat(best) - n)) best = b;
    }
    return best;
}

/** Completa valores por defecto y aplica rangos válidos. Lanza Error si algo no es válido. */
function normalize(input, { strict = true } = {}) {
    const o = mergeDeep(DEFAULT_OPTIONS, input || {});
    const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
    const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

    for (const key of ['width', 'height']) {
        let v = Math.round(num(o.video[key], DEFAULT_OPTIONS.video[key]));
        if (v % 2 !== 0) v += 1; // NV12 / H.264 necesitan dimensiones pares
        if (v < 64 || v > 4096) throw new Error(`${key} fuera de rango (64..4096)`);
        o.video[key] = v;
    }
    for (const [key, a, b] of [['fps', 15, 240], ['crf', 0, 51], ['motion_blur', 0, 8]]) {
        const v = Math.round(num(o.video[key], DEFAULT_OPTIONS.video[key]));
        if (v < a || v > b) {
            if (strict) throw new Error(`video.${key} fuera de rango (${a}..${b})`);
            o.video[key] = clamp(v, a, b);
        } else o.video[key] = v;
    }
    if (!['auto', 'x264', 'nvenc', 'amf', 'qsv'].includes(o.video.encoder)) throw new Error('video.encoder inválido');
    if (!['auto', 'gpu', 'cpu'].includes(o.video.backend)) throw new Error('video.backend inválido');
    // Preset de x264 en lista blanca: nunca se pasa al ffmpeg un string arbitrario del preset.
    const x264Presets = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow', 'placebo'];
    const presetIn = String(o.video.preset || '').trim().toLowerCase();
    o.video.preset = x264Presets.includes(presetIn) ? presetIn : 'ultrafast';
    o.video.threads = o.video.threads === 'auto' || o.video.threads == null || o.video.threads === '' ? 'auto' : clamp(Math.round(num(o.video.threads, 0)), 1, 64);
    o.video.audio_bitrate = String(o.video.audio_bitrate || '128k');

    o.gameplay.bg_brightness = clamp(num(o.gameplay.bg_brightness, 0.25), 0, 1);
    o.gameplay.cursor_size = clamp(num(o.gameplay.cursor_size, 0.5), 0.1, 2);
    o.gameplay.circle_radius_scale = clamp(num(o.gameplay.circle_radius_scale, 1), 0.5, 1.5);
    o.gameplay.fade_ms = clamp(num(o.gameplay.fade_ms, 300), 0, 2000);
    o.gameplay.combo_colors = Array.isArray(o.gameplay.combo_colors) ? o.gameplay.combo_colors.filter((c) => /^#[0-9a-fA-F]{6}$/.test(String(c))) : [];
    for (const k of ['show_cursor_trail', 'hit_lighting', 'hit_effects', 'burst_effects']) o.gameplay[k] = !!o.gameplay[k];

    o.hud.scale = clamp(num(o.hud.scale, 1), 0.5, 2);
    o.hud.results_duration = clamp(num(o.hud.results_duration, 10), 0.2, 60);
    for (const k of ['enabled', 'score', 'accuracy', 'combo', 'progress', 'ur', 'avg_offset', 'hit_error', 'pp', 'health', 'results']) o.hud[k] = !!o.hud[k];

    o.audio.offset = clamp(num(o.audio.offset, 0), -5000, 5000);
    o.audio.volume = clamp(num(o.audio.volume, 1), 0, 2);
    o.audio.hitsound_volume = clamp(num(o.audio.hitsound_volume, 1), 0, 2);
    o.audio.hitsounds = !!o.audio.hitsounds;
    o.audio.beatmap_hitsounds = !!o.audio.beatmap_hitsounds;
    // Un único bitrate de audio: si el preset trae solo video.audio_bitrate, se usa ese.
    const incomingAudioBitrate = input && input.audio && input.audio.bitrate !== undefined;
    const incomingVideoBitrate = input && input.video && input.video.audio_bitrate;
    o.audio.bitrate = snapAudioBitrate((incomingAudioBitrate ? o.audio.bitrate : incomingVideoBitrate) || o.audio.bitrate || '128k');
    o.video.audio_bitrate = o.audio.bitrate;

    o.trim.start = o.trim.start == null || o.trim.start === '' ? null : Math.max(0, num(Number(o.trim.start), 0));
    o.trim.end = o.trim.end == null || o.trim.end === '' ? null : Math.max(0, num(Number(o.trim.end), 0));
    o.trim.fade_in = !!o.trim.fade_in;
    o.trim.fade_out = !!o.trim.fade_out;
    if (o.trim.start != null && o.trim.end != null && o.trim.end <= o.trim.start) throw new Error('trim.end debe ser mayor que trim.start');

    o.skin_id = o.skin_id ? String(o.skin_id).slice(0, 64) : null;
    const modTokens = String(o.mods || '')
        .trim()
        .toUpperCase()
        .split(/\s+/)
        .filter((t) => /^[A-Z0-9]{2}$/.test(t))
        .slice(0, 10);
    o.mods = modTokens.length ? modTokens.join(' ') : null;
    o.rate = clamp(num(Number(o.rate), 1), 0.25, 4);
    return o;
}

/** Objeto para --preset-file (sin campos propios del Studio; la skin va por --skin-zip). */
function toRendererPreset(opts) {
    const o = normalize(opts, { strict: false });
    const preset = {
        video: {
            width: o.video.width,
            height: o.video.height,
            fps: o.video.fps,
            crf: o.video.crf,
            preset: o.video.preset,
            encoder: o.video.encoder,
            backend: o.video.backend,
            threads: o.video.threads,
            motion_blur: o.video.motion_blur,
            audio_bitrate: o.audio.bitrate,
        },
        gameplay: o.gameplay,
        hud: o.hud,
        audio: { offset: o.audio.offset, volume: o.audio.volume, bitrate: o.audio.bitrate, hitsounds: o.audio.hitsounds, hitsound_volume: o.audio.hitsound_volume, beatmap_hitsounds: o.audio.beatmap_hitsounds },
        trim: { start: o.trim.start, end: o.trim.end, fade_in: !!o.trim.fade_in, fade_out: !!o.trim.fade_out },
        rate: o.rate,
    };
    if (o.mods) preset.mods = o.mods;
    return preset;
}

/** Hay que escribir trim solo si tiene valor (null no lo aplica el renderer). */
function summary(opts) {
    const o = normalize(opts, { strict: false });
    const parts = [`${o.video.width}x${o.video.height}@${o.video.fps}`, `crf ${o.video.crf}`, o.video.encoder];
    if (o.video.motion_blur > 0) parts.push(`mb ${o.video.motion_blur}`);
    if (o.mods) parts.push(o.mods);
    if (o.skin_id) parts.push('skin');
    if (o.trim.start != null || o.trim.end != null) parts.push(`trim ${o.trim.start ?? 0}..${o.trim.end ?? 'fin'}`);
    return parts.join(' · ');
}

module.exports = { DEFAULT_OPTIONS, RESOLUTION_PRESETS, AUDIO_BITRATES, MOTION_BLUR_ON, SCHEMA, normalize, toRendererPreset, summary, mergeDeep, clone, getPath, setPath, snapAudioBitrate };
