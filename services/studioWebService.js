// services/studioWebService.js
// Backend HTTP de Sengo Studio online montado en /studio y /studio/api/* dentro de webhook.js.
// No renderiza vídeo: sirve estáticos, gestiona sesiones/OAuth osu!, encola renders/tareas en Supabase
// y hace fan-out SSE con un único poller hacia los clientes conectados.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const url = require('url');
const zlib = require('zlib');
const { spawn } = require('child_process');
const StudioModel = require('../models/StudioModel.js');
const DroidRenderModel = require('../models/DroidRenderModel.js');
const DroidSkinModel = require('../models/DroidSkinModel.js');
const OsuUserModel = require('../models/OsuUserModel.js');
const osuAuth = require('../utils/osuAuth.js');
const watchService = require('./watchService.js');
const studioDrive = require('./studioDrive.js');
const colabDirect = require('./colabDirectService.js');
const { isR2PublicUrl } = require('./studioR2.js');
const opt = require('../vendor/studio/options.js');
const skinParse = require('../vendor/studio/skin_parse.js');
const { getSupabaseClient } = require('../db/database.js');
const { TABLE: JOBS_TABLE, BUCKET } = require('../models/DroidRenderModel.js');

const FFMPEG_BIN = process.env.FFMPEG_PATH || 'ffmpeg';
let ffmpegAvailable = null; // null = sin probar, true/false cacheado
let ffmpegBusy = false;
const frameCache = new Map(); // `${jobId}:${vMs}` -> Buffer (máx 20 entradas)
const skinTexZipCache = new Map(); // sha256 -> Buffer (máx 2 entradas para cuidar RAM)
const skinTexInflight = new Map(); // sha256 -> Promise<Buffer> (evita N descargas simultáneas desde Drive)
const skinUploadSessions = new Map(); // uploadId -> { ownerId, name, totalBytes, driveUrl, offset, sha256, createdAt, busy }
const mapUploadSessions = new Map(); // uploadId -> { ownerId, replayId, name, totalBytes, driveUrl, offset, sha256, createdAt, busy }
// ponytail: sesiones de subida por trozos en memoria (un solo proceso en Wispbyte; máx 10 simultáneas, TTL 30 min).
const SKIN_UPLOAD_TTL_MS = 30 * 60 * 1000;
const MAX_SKIN_UPLOAD_SESSIONS = 10;
const DIRECT_SKIN_LIMIT_BYTES = 20 * 1024 * 1024; // bajo el límite de 32 MB de nginx
const DIRECT_MAP_LIMIT_BYTES = 15 * 1024 * 1024; // margen seguro bajo límites de proxy/nginx

async function hasFfmpeg() {
    if (ffmpegAvailable !== null) return ffmpegAvailable;
    ffmpegAvailable = await new Promise((resolve) => {
        let done = false;
        const finish = (ok) => {
            if (!done) {
                done = true;
                resolve(ok);
            }
        };
        try {
            const p = spawn(FFMPEG_BIN, ['-version'], { stdio: 'ignore' });
            const t = setTimeout(() => {
                try { p.kill('SIGKILL'); } catch { /* ignorar */ }
                finish(false);
            }, 3000);
            p.on('error', () => { clearTimeout(t); finish(false); });
            p.on('close', (code) => { clearTimeout(t); finish(code === 0); });
        } catch {
            finish(false);
        }
    });
    return ffmpegAvailable;
}

/** Extrae 1 frame PNG estático con ffmpeg (timeout 15s, sin renderizar vídeo). */
async function extractFrameWithFfmpeg(videoUrl, vMs) {
    if (ffmpegBusy) throw new Error('ffmpeg ocupado');
    ffmpegBusy = true;
    try {
        const tSec = Math.max(0, Number(vMs || 0) / 1000).toFixed(4);
        return await new Promise((resolve, reject) => {
            const p = spawn(
                FFMPEG_BIN,
                ['-v', 'error', '-ss', tSec, '-i', videoUrl, '-frames:v', '1', '-f', 'image2', '-c:v', 'png', 'pipe:1'],
                { stdio: ['ignore', 'pipe', 'pipe'] }
            );
            const chunks = [];
            let size = 0;
            let errText = '';
            const timer = setTimeout(() => {
                try { p.kill('SIGKILL'); } catch { /* ignorar */ }
                reject(new Error('ffmpeg timeout'));
            }, 15000);
            p.stdout.on('data', (d) => {
                size += d.length;
                if (size > 12 * 1024 * 1024) {
                    try { p.kill('SIGKILL'); } catch { /* ignorar */ }
                    return;
                }
                chunks.push(d);
            });
            p.stderr.on('data', (d) => { errText = (errText + d.toString('utf8')).slice(-300); });
            p.on('error', (e) => { clearTimeout(timer); reject(e); });
            p.on('close', (code) => {
                clearTimeout(timer);
                if (code === 0 && chunks.length) resolve(Buffer.concat(chunks));
                else reject(new Error(errText || `ffmpeg código ${code}`));
            });
        });
    } finally {
        ffmpegBusy = false;
    }
}

const WEB_ROOT = path.resolve(process.cwd(), 'studio-web');
const COOKIE_NAME = 'sengo_studio_sid';
const MAX_REPLAY_UPLOAD_BYTES = Math.min(25, Math.max(5, Number(process.env.STUDIO_MAX_REPLAY_MB || 15))) * 1024 * 1024;
const MAX_ACTIVE_GLOBAL = 12;
const MAX_ACTIVE_PER_OWNER = 3;
const RATE_WINDOW_MS = 5 * 60 * 1000;
const SSE_POLL_MS = 2500;
const CLEANUP_INTERVAL_MS = 6 * 3600 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2'
};

const BASE_HEADERS = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
};

const CSP_STUDIO =
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: https://a.ppy.sh https://osu.ppy.sh; media-src 'self' blob: https://drive.usercontent.google.com https://*.googleusercontent.com https://*.supabase.co https://*.r2.dev; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

const rateBuckets = new Map();
const sseClients = new Set(); // { res, ownerId, isAdmin, ip }
let sseTimer = null;
let sseInFlight = false;
let lastRendersSnapshot = new Map(); // id -> updated_at|status|progress
let cleanupTimerStarted = false;

function startCleanupLoop() {
    if (cleanupTimerStarted) return;
    cleanupTimerStarted = true;
    const timer = setInterval(() => {
        StudioModel.cleanupExpiredReplays()
            .then((n) => {
                if (n) console.log(`[Studio] TTL replays: ${n} replay(s) expirados limpiados`);
            })
            .catch((err) => console.warn('[Studio] Error en limpieza TTL de replays:', err.message));
    }, CLEANUP_INTERVAL_MS);
    if (typeof timer.unref === 'function') timer.unref();
}

const MAX_RATE_BUCKETS = 3000;
const MAX_SSE_CLIENTS = 200;
const MAX_SSE_PER_OWNER = 5;
const MAX_ANON_REPLAYS = 5;

function getClientIp(req) {
    const trustProxy = process.env.TRUST_PROXY === 'true' || process.env.RENDER === 'true';
    if (trustProxy) {
        const cfIp = req.headers['cf-connecting-ip'];
        if (cfIp && typeof cfIp === 'string') return cfIp.trim();
        const fwd = req.headers['x-forwarded-for'];
        if (fwd && typeof fwd === 'string') {
            const parts = fwd.split(',').map(s => s.trim()).filter(Boolean);
            if (parts.length > 0) return parts[parts.length - 1];
        }
    }
    return req.socket?.remoteAddress || 'unknown';
}

function isSecureReq(req) {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    return proto === 'https' || !!req.socket?.encrypted;
}

function checkRate(key, limit, windowMs = RATE_WINDOW_MS) {
    const now = Date.now();
    if (rateBuckets.size >= MAX_RATE_BUCKETS) {
        for (const [k, v] of rateBuckets) {
            if (v.resetAt <= now) rateBuckets.delete(k);
        }
        while (rateBuckets.size >= MAX_RATE_BUCKETS) {
            const oldestKey = rateBuckets.keys().next().value;
            if (!oldestKey) break;
            rateBuckets.delete(oldestKey);
        }
    }
    let b = rateBuckets.get(key);
    if (!b || b.resetAt <= now) {
        b = { count: 0, resetAt: now + windowMs };
        rateBuckets.set(key, b);
    }
    b.count++;
    return b.count > limit ? Math.max(1, Math.ceil((b.resetAt - now) / 1000)) : 0;
}

function parseCookies(req) {
    const raw = String(req.headers.cookie || '');
    const out = {};
    for (const part of raw.split(';')) {
        const eq = part.indexOf('=');
        if (eq <= 0) continue;
        const k = part.slice(0, eq).trim();
        const v = part.slice(eq + 1).trim();
        try {
            out[k] = decodeURIComponent(v);
        } catch {
            out[k] = v;
        }
    }
    return out;
}

function buildSessionCookie(token, req, maxAgeSec = 30 * 86400) {
    const parts = [
        `${COOKIE_NAME}=${encodeURIComponent(token)}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Lax',
        `Max-Age=${maxAgeSec}`
    ];
    if (isSecureReq(req)) parts.push('Secure');
    return parts.join('; ');
}

function sendJson(res, status, data, headers = {}) {
    const raw = Buffer.from(JSON.stringify(data), 'utf8');
    const acceptEnc = String(res.req?.headers?.['accept-encoding'] || '');
    const useGzip = raw.length > 2048 && /\bgzip\b/i.test(acceptEnc);
    const body = useGzip ? zlib.gzipSync(raw, { level: 6 }) : raw;
    const outHeaders = {
        ...BASE_HEADERS,
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': body.length,
        ...headers
    };
    if (useGzip) {
        outHeaders['Content-Encoding'] = 'gzip';
        outHeaders.Vary = 'Accept-Encoding';
    }
    res.writeHead(status, outHeaders);
    res.end(body);
}

function sendText(res, status, text, headers = {}) {
    res.writeHead(status, {
        ...BASE_HEADERS,
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        ...headers
    });
    res.end(text);
}

function readBodyBuffer(req, maxBytes) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > maxBytes) {
                reject(Object.assign(new Error('archivo demasiado grande'), { status: 413 }));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

async function readJsonBody(req, maxBytes = 512 * 1024) {
    const buf = await readBodyBuffer(req, maxBytes);
    if (!buf.length) return {};
    try {
        return JSON.parse(buf.toString('utf8'));
    } catch {
        throw Object.assign(new Error('JSON inválido'), { status: 400 });
    }
}

/** Valida X-Studio / Origin en mutaciones para mitigar CSRF. */
function checkCsrf(req) {
    const method = req.method || 'GET';
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
    if (req.headers['x-studio'] === '1') return true;
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (origin && host) {
        try {
            const originHost = new URL(origin).host;
            if (originHost === host) return true;
            const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
            const studioPublic = (process.env.STUDIO_PUBLIC_URL || 'https://sengo-studio-web.pages.dev').trim();
            if (forwardedHost && originHost === forwardedHost && studioPublic) {
                try {
                    if (originHost === new URL(studioPublic).host) return true;
                } catch { /* ignorar */ }
            }
            return false;
        } catch {
            return false;
        }
    }
    const secFetch = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    return secFetch === 'same-origin';
}

/** Resuelve o crea la sesión (anónima o usuario osu!) y adjunta Set-Cookie si es nueva. */
async function resolveSession(req, res, createIfMissing = true) {
    const cookies = parseCookies(req);
    const token = cookies[COOKIE_NAME];
    if (token) {
        const session = await StudioModel.getSessionByToken(token);
        if (session) {
            let profile = null;
            if (session.kind === 'user' && session.owner_id.startsWith('user:')) {
                profile = await StudioModel.getProfileById(session.owner_id.slice(5));
            }
            return {
                session,
                ownerId: session.owner_id,
                profile,
                isAdmin: StudioModel.isAdminProfile(profile),
                setCookie: null
            };
        }
    }
    if (!createIfMissing) return null;
    const anonOwner = `anon:${crypto.randomUUID()}`;
    const { token: newToken, session } = await StudioModel.createSession({ ownerId: anonOwner, kind: 'anon' });
    const setCookie = buildSessionCookie(newToken, req);
    if (res && !res.headersSent) {
        res.setHeader('Set-Cookie', setCookie);
    }
    return {
        session,
        ownerId: anonOwner,
        profile: null,
        isAdmin: false,
        setCookie
    };
}

// ---------------------------------------------------------------------------
// SSE: Poller único Supabase -> fan-out por owner
// ---------------------------------------------------------------------------

function broadcastRenderEvent(row) {
    if (!sseClients.size || !row) return;
    const mapped = StudioModel.mapJobToStudioRender(row);
    const payload = `event: render\ndata: ${JSON.stringify(mapped)}\n\n`;
    for (const c of sseClients) {
        if (!c.isAdmin && row.studio_owner_id !== c.ownerId) continue;
        try {
            c.res.write(payload);
        } catch {
            sseClients.delete(c);
        }
    }
}

async function pollActiveRendersForSse() {
    if (sseInFlight || sseClients.size === 0) return;
    sseInFlight = true;
    try {
        const supabase = getSupabaseClient();
        if (!supabase) return;
        const owners = [...new Set([...sseClients].map((c) => c.ownerId).filter(Boolean))];
        if (!owners.length) return;
        const { data } = await supabase
            .from(JOBS_TABLE)
            .select('*')
            .in('studio_owner_id', owners)
            .order('updated_at', { ascending: false })
            .limit(40);
        for (const row of data || []) {
            const sig = `${row.updated_at}|${row.status}|${row.stage}|${row.progress}`;
            const prev = lastRendersSnapshot.get(row.id);
            if (prev !== sig) {
                lastRendersSnapshot.set(row.id, sig);
                // No difundir jobs ya terminados (done/error/canceled) la primera vez que entran al snapshot.
                const isTerminal = row.status === 'done' || row.status === 'error' || row.status === 'canceled';
                if (prev !== undefined || !isTerminal) {
                    broadcastRenderEvent(row);
                }
            }
        }
        if (lastRendersSnapshot.size > 400) {
            const keys = [...lastRendersSnapshot.keys()].slice(0, 200);
            for (const k of keys) lastRendersSnapshot.delete(k);
        }
    } catch {
        /* silencioso */
    } finally {
        sseInFlight = false;
    }
}

function ensureSseLoop() {
    if (sseTimer || sseClients.size === 0) return;
    sseTimer = setInterval(() => {
        if (sseClients.size === 0) {
            clearInterval(sseTimer);
            sseTimer = null;
            return;
        }
        pollActiveRendersForSse();
    }, SSE_POLL_MS);
    if (typeof sseTimer.unref === 'function') sseTimer.unref();
}

// ---------------------------------------------------------------------------
// Estimación pura desde metadatos del replay
// ---------------------------------------------------------------------------

function estimateRender(replayRow, rawOptions, workerHardware = null, botSamples = [], workerVersion = null) {
    const o = opt.normalize(rawOptions || {}, { strict: false });
    const v = o.video || {};
    const meta = replayRow?.meta && typeof replayRow.meta === 'object' ? replayRow.meta : {};
    const mapMeta = meta.map || null;
    const rate = Math.max(0.25, Number(v.rate ?? o.rate) || 1);
    let startMs = 0;
    let endMs = 120000;
    if (mapMeta && Number.isFinite(mapMeta.start_ms) && Number.isFinite(mapMeta.end_ms) && mapMeta.end_ms > mapMeta.start_ms) {
        startMs = mapMeta.start_ms;
        endMs = mapMeta.end_ms;
    } else if (meta.cursor_end_ms > 0) {
        startMs = 0;
        endMs = Math.max(5000, Number(meta.cursor_end_ms) + 1500);
    }
    const baseEndMs = endMs;
    if (o.trim && o.trim.start != null) startMs = Math.max(startMs, o.trim.start);
    if (o.trim && o.trim.end != null) endMs = Math.min(endMs, o.trim.end);
    if (endMs <= startMs) endMs = startMs + 1000;
    let durationMs = Math.max(1000, (endMs - startMs) / rate);
    const trimmedEnd = o.trim && o.trim.end != null && o.trim.end < baseEndMs - 100;
    const completed = mapMeta && meta.objects != null && Number(meta.objects) === Number(meta.replay_objects);
    if (o.hud && o.hud.enabled && o.hud.results && completed && !trimmedEnd) {
        durationMs += (Number(o.hud.results_duration) || 10) * 1000;
    }

    const hasGpu = !!(workerHardware && workerHardware.gpu);
    const OVERHEAD_MS = 4000; // arranque + descarga/subida del worker
    const CAP_MS = hasGpu ? 1000 / 800 : 1000 / 250; // piso mínimo por frame
    // Calibración con muestras reales de droid_render_jobs: prioriza el `engine_version`
    // activo del worker para no mezclar renders viejos pre-DX12 con el motor actual.
    const allValid = (Array.isArray(botSamples) ? botSamples : []).filter(
        (s) => s && !s.cached && s.render_ms > 1000 && s.total_frames > 100 && s.video_width > 0 && s.video_height > 0
    );
    const byVer = workerVersion ? allValid.filter((s) => s.engine_version === workerVersion) : [];
    const valid = byVer.length > 0 ? byVer : allValid;

    let aMsPerMpx;
    let source = 'default';
    if (valid.length > 0) {
        const rates = valid
            .map((s) => {
                const mpx = (s.video_width * s.video_height) / 1e6;
                const gross = Math.max(500, s.render_ms - OVERHEAD_MS);
                return (gross / s.total_frames) / Math.max(0.5, mpx);
            })
            .filter((x) => Number.isFinite(x) && x > 0.05 && x < 50)
            .sort((a, b) => a - b);
        if (rates.length > 0) {
            const mid = rates.length >> 1;
            aMsPerMpx = rates.length % 2 ? rates[mid] : (rates[mid - 1] + rates[mid]) / 2;
            source = 'bot';
        }
    }
    if (!aMsPerMpx) {
        // Sin muestras: GPU DX12 Zero-Copy ~0.65 ms/Mpx (~700-800 fps @ 1080p); CPU ~4.5 ms/Mpx
        aMsPerMpx = hasGpu ? 0.65 : 4.5;
    }

    const calcMs = (w, h, fps) => {
        const frames = Math.round((durationMs / 1000) * fps);
        const mpx = (w * h) / 1e6;
        const perFrame = Math.max(CAP_MS, mpx * aMsPerMpx);
        return { frames, estimated_ms: Math.max(5000, Math.round(OVERHEAD_MS + frames * perFrame)) };
    };

    const width = Number(v.width ?? o.width) || 1280;
    const height = Number(v.height ?? o.height) || 720;
    const fps = Number(v.fps ?? o.fps) || 60;
    const main = calcMs(width, height, fps);

    const gridDefs = [
        ['720p · 30', 1280, 720, 30],
        ['720p · 60', 1280, 720, 60],
        ['720p · 120', 1280, 720, 120],
        ['1080p · 30', 1920, 1080, 30],
        ['1080p · 60', 1920, 1080, 60],
        ['1080p · 120', 1920, 1080, 120],
        ['1440p · 60', 2560, 1440, 60],
        ['1440p · 120', 2560, 1440, 120]
    ];
    const grid = gridDefs.map(([label, w, h, f]) => ({ label, width: w, height: h, fps: f, ...calcMs(w, h, f) }));

    return {
        exact: !!mapMeta,
        duration_ms: Math.round(durationMs),
        frames: main.frames,
        fps,
        width,
        height,
        estimated_ms: main.estimated_ms,
        estimated_seconds: Math.round(main.estimated_ms / 1000),
        confidence: mapMeta ? 'medium' : 'low',
        calib: {
            source,
            samples: { local: 0, bot: valid.length },
            fit: null
        },
        grid
    };
}

// ---------------------------------------------------------------------------
// Subida multipart simple para .odr/.edr (sin dependencias externas)
// ---------------------------------------------------------------------------

function parseReplayUpload(req, bodyBuf) {
    const ct = String(req.headers['content-type'] || '');
    const mBound = ct.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
    if (!mBound) {
        // Subida binaria directa con ?name=... o cabecera X-Filename (puede venir encodeURIComponent)
        const parsed = url.parse(req.url || '', true);
        let rawName = String(req.headers['x-filename'] || parsed.query.name || 'replay.odr');
        try {
            rawName = decodeURIComponent(rawName);
        } catch {
            /* mantener rawName */
        }
        return { name: rawName, buffer: bodyBuf };
    }
    const boundary = Buffer.from(`--${mBound[1] || mBound[2]}`);
    let pos = bodyBuf.indexOf(boundary);
    while (pos !== -1) {
        const next = bodyBuf.indexOf(boundary, pos + boundary.length);
        if (next === -1) break;
        const part = bodyBuf.slice(pos + boundary.length, next);
        const hdrEnd = part.indexOf(Buffer.from('\r\n\r\n'));
        if (hdrEnd !== -1) {
            const headers = part.slice(0, hdrEnd).toString('utf8');
            if (/filename=/i.test(headers)) {
                const nameMatch = headers.match(/filename="([^"]+)"/i);
                const filename = nameMatch ? nameMatch[1] : 'replay.odr';
                // Quitar el \r\n final antes del siguiente boundary
                let data = part.slice(hdrEnd + 4);
                if (data.length >= 2 && data[data.length - 2] === 13 && data[data.length - 1] === 10) {
                    data = data.slice(0, -2);
                }
                return { name: filename, buffer: data };
            }
        }
        pos = next;
    }
    throw Object.assign(new Error('no se encontró archivo en el multipart'), { status: 400 });
}

// ---------------------------------------------------------------------------
// Callback OAuth osu! para Studio (invocado desde webhook.js /oauth/callback)
// ---------------------------------------------------------------------------

/**
 * Devuelve el origen externo de Sengo Studio (ej. Cloudflare Pages) si STUDIO_PUBLIC_URL apunta
 * a un host distinto al de la petición actual y al de x-forwarded-host (previene bucles 302).
 */
function getExternalStudioOrigin(req) {
    const raw = (process.env.STUDIO_PUBLIC_URL || 'https://sengo-studio-web.pages.dev').trim().replace(/\/+$/, '');
    if (!raw) return null;
    let targetHost = '';
    try {
        targetHost = new URL(raw).host.toLowerCase();
    } catch {
        return null;
    }
    const reqHost = String(req.headers.host || '').split(',')[0].trim().toLowerCase();
    const fwdHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim().toLowerCase();
    if (!targetHost || targetHost === reqHost || targetHost === fwdHost) return null;
    return raw;
}

async function handleStudioOAuthCallback(req, res, code, state, redirectUri) {
    const verified = osuAuth.verifyStudioAuthState(state);
    if (!code || !verified) {
        res.writeHead(403, { ...BASE_HEADERS, 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>Error 403: Estado de OAuth inválido o expirado</h1><p><a href="/studio">Volver a Sengo Studio</a></p>');
        return;
    }
    try {
        // Seguridad (SEC-14): vincular state OAuth con la sesión actual del navegador para prevenir Login CSRF.
        // Si el callback llegó directo al dominio del backend (ej. wispbyte.app) pero el login se inició
        // desde Cloudflare Pages (sengo-studio-web.pages.dev), reenviar una vez al dominio externo para
        // que el navegador adjunte su cookie same-origin (el proxy _worker.js envía x-forwarded-host).
        const externalOrigin = getExternalStudioOrigin(req);

        const current = await resolveSession(req, null, false);
        if (!current || String(current.session.id) !== String(verified.anonRef)) {
            if (externalOrigin && /^\/oauth\/callback/.test(String(req.url || ''))) {
                const bounceUrl = new URL(String(req.url), externalOrigin);
                res.writeHead(302, {
                    ...BASE_HEADERS,
                    Location: bounceUrl.toString(),
                    'Cache-Control': 'no-store'
                });
                res.end();
                return;
            }
            res.writeHead(403, { ...BASE_HEADERS, 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<h1>Error 403: La sesión no coincide con la solicitud de inicio de sesión</h1><p><a href="/studio">Volver a Sengo Studio</a></p>');
            return;
        }

        const tokenData = await osuAuth.exchangeCode(code, redirectUri);
        const osuUser = await osuAuth.fetchOsuMe(tokenData.access_token);
        const discordId = await OsuUserModel.findDiscordIdByOsuId(osuUser.id);
        const profile = await StudioModel.upsertProfile({
            osuId: osuUser.id,
            osuUsername: osuUser.username,
            osuAvatar: osuUser.avatar_url || null,
            discordId
        });

        // Migrar datos de la sesión anónima verificada
        if (current.session.kind === 'anon') {
            await StudioModel.migrateAnonOwner(current.ownerId, profile.id);
            await StudioModel.revokeSession(current.session.id);
        }

        const { token: userToken } = await StudioModel.createSession({
            ownerId: `user:${profile.id}`,
            kind: 'user'
        });
        res.writeHead(302, {
            ...BASE_HEADERS,
            'Set-Cookie': buildSessionCookie(userToken, req),
            Location: '/studio/#/render'
        });
        res.end();
    } catch (err) {
        console.error('[Studio] Error en OAuth callback:', err.message);
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>Error iniciando sesión en Sengo Studio</h1><p><a href="/studio">Volver</a></p>');
    }
}

// ---------------------------------------------------------------------------
// Estáticos /studio/*
// ---------------------------------------------------------------------------

function serveStatic(req, res, pathname) {
    let rel = pathname === '/studio' || pathname === '/studio/' ? 'index.html' : pathname.slice('/studio/'.length);
    if (rel === 'views/docs.js' || rel.includes('..')) {
        sendText(res, 404, 'no encontrado');
        return true;
    }
    const target = path.resolve(WEB_ROOT, rel);
    if (!target.startsWith(WEB_ROOT + path.sep) && target !== WEB_ROOT) {
        sendText(res, 403, 'prohibido');
        return true;
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        sendText(res, 404, 'no encontrado');
        return true;
    }
    const ext = path.extname(target).toLowerCase();
    const buf = fs.readFileSync(target);
    const headers = {
        ...BASE_HEADERS,
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Content-Length': buf.length,
        'Cache-Control': (ext === '.html' || ext === '.js' || ext === '.css') ? 'no-store, no-cache, must-revalidate' : 'public, max-age=3600'
    };
    if (ext === '.html') {
        headers['Content-Security-Policy'] = CSP_STUDIO;
        headers['X-Frame-Options'] = 'DENY';
    }
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : buf);
    return true;
}

// ---------------------------------------------------------------------------
// Router principal /studio y /studio/api/*
// ---------------------------------------------------------------------------

async function handleStudioRequest(req, res, pathname) {
    if (!pathname || (pathname !== '/studio' && !pathname.startsWith('/studio/'))) return false;
    startCleanupLoop();

    // Estáticos: si Studio público vive en Cloudflare Pages, redirigir /studio* directo a Pages
    if (!pathname.startsWith('/studio/api/')) {
        const externalOrigin = getExternalStudioOrigin(req);
        if (externalOrigin) {
            const rawUrl = String(req.url || pathname);
            const targetPath = pathname === '/studio' ? rawUrl.replace(/^\/studio(?=[?#]|$)/, '/studio/') : rawUrl;
            res.writeHead(302, {
                ...BASE_HEADERS,
                Location: `${externalOrigin}${targetPath}`,
                'Cache-Control': 'no-store'
            });
            res.end();
            return true;
        }
        if (pathname === '/studio') {
            res.writeHead(302, { Location: '/studio/' });
            res.end();
            return true;
        }
        return serveStatic(req, res, pathname);
    }

    const method = req.method || 'GET';
    const ip = getClientIp(req);
    const apiPath = pathname.slice('/studio/api'.length); // ej. /me, /replays/uuid
    const parsedUrl = url.parse(req.url || '', true);

    if (!checkCsrf(req)) {
        sendJson(res, 403, { error: 'solicitud rechazada (CSRF)' });
        return true;
    }

    const retry = checkRate(`studio:${ip}`, 600);
    if (retry) {
        sendJson(res, 429, { error: 'demasiadas peticiones', retry_after: retry });
        return true;
    }

    try {
        // 1. Auth osu! web
        if (method === 'GET' && apiPath === '/auth/osu') {
            const ctx = await resolveSession(req, res, true);
            const state = osuAuth.generateStudioAuthState(ctx.session.id);
            const redirectUri = osuAuth.getRedirectUri(req);
            res.writeHead(302, { Location: osuAuth.getStudioAuthUrl(state, redirectUri) });
            res.end();
            return true;
        }

        if (method === 'POST' && apiPath === '/auth/logout') {
            const current = await resolveSession(req, null, false);
            if (current) await StudioModel.revokeSession(current.session.id);
            const anonOwner = `anon:${crypto.randomUUID()}`;
            const { token } = await StudioModel.createSession({ ownerId: anonOwner, kind: 'anon' });
            sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildSessionCookie(token, req) });
            return true;
        }

        // Resolver sesión para el resto de la API
        const ctx = await resolveSession(req, res, true);
        const { ownerId, profile, isAdmin } = ctx;

        // 2. Schema / Me / Health / Settings
        if (method === 'GET' && apiPath === '/schema') {
            const [allPresets, ws, skins] = await Promise.all([
                StudioModel.listPresets(ownerId),
                StudioModel.getWorkersStatus(),
                StudioModel.listSkins(ownerId)
            ]);
            const presets = {
                builtin: allPresets.filter((p) => p.builtin),
                user: allPresets.filter((p) => !p.builtin)
            };
            const cloudDispatchEnabled = Boolean(process.env.CLOUD_DISPATCH_GITHUB_TOKEN || colabDirect.isConfigured());
            sendJson(res, 200, {
                defaults: opt.DEFAULT_OPTIONS,
                schema: opt.SCHEMA,
                resolution_presets: opt.RESOLUTION_PRESETS,
                presets,
                skins,
                engine: {
                    mode: 'remote',
                    exe: { exists: ws.online || cloudDispatchEnabled, version: ws.latest?.version || null },
                    hardware: ws.latest?.hardware || null,
                    worker: { running: ws.online, count: ws.workers.length, active_jobs: ws.activeJobs, on_demand: cloudDispatchEnabled }
                },
                cooldown: { seconds: 0, remaining_s: 0, exempt: isAdmin },
                retention_days: StudioModel.REPLAY_TTL_DAYS,
                mode: 'online',
                docs_enabled: false,
                map_upload_enabled: true,
                delete_render_enabled: false,
                replay_ttl_days: StudioModel.REPLAY_TTL_DAYS
            });
            return true;
        }

        if (method === 'GET' && apiPath === '/me') {
            sendJson(res, 200, {
                owner_id: ownerId,
                user: profile
                    ? {
                          id: profile.id,
                          osu_id: profile.osu_id,
                          username: profile.osu_username,
                          avatar_url: profile.osu_avatar,
                          discord_linked: !!profile.discord_id,
                          is_admin: isAdmin
                      }
                    : null,
                authenticated: !!profile,
                anonymous: !profile,
                is_admin: isAdmin,
                cooldown_s: 0
            });
            return true;
        }

        if (method === 'GET' && apiPath === '/health') {
            const cloudDispatchEnabled = Boolean(process.env.CLOUD_DISPATCH_GITHUB_TOKEN || colabDirect.isConfigured());
            const ws = await StudioModel.getWorkersStatus();
            const activeGlobal = await StudioModel.countActiveRendersGlobal();
            const workerInfo = {
                running: ws.online,
                count: ws.workers.length,
                active_jobs: ws.activeJobs,
                queue_global: activeGlobal,
                last_seen: ws.latest?.last_seen || null,
                on_demand: cloudDispatchEnabled,
                colab_direct: colabDirect.isConfigured()
            };
            sendJson(res, 200, {
                ok: true,
                mode: 'online',
                retention_days: StudioModel.REPLAY_TTL_DAYS,
                engine: {
                    mode: 'remote',
                    exe: {
                        exists: ws.online || cloudDispatchEnabled,
                        version: ws.latest?.version || null
                    },
                    hardware: ws.latest?.hardware || null,
                    worker: workerInfo,
                    ffmpeg: true,
                    ffprobe: true
                },
                hardware: ws.latest?.hardware || null,
                worker: workerInfo
            });
            return true;
        }

        if (method === 'PUT' && apiPath === '/settings') {
            sendJson(res, 200, { ok: true, mode: 'online' });
            return true;
        }

        // 3. SSE Events (poller único) con cota global, por IP y por owner (SEC-06)
        if (method === 'GET' && apiPath === '/events') {
            if (sseClients.size >= MAX_SSE_CLIENTS) {
                sendText(res, 503, 'límite global de conexiones SSE alcanzado');
                return true;
            }
            const ipCount = [...sseClients].filter((c) => c.ip === ip).length;
            const ownerCount = [...sseClients].filter((c) => c.ownerId === ownerId).length;
            if (ipCount >= 5 || ownerCount >= MAX_SSE_PER_OWNER) {
                sendText(res, 429, 'demasiadas conexiones SSE');
                return true;
            }
            res.writeHead(200, {
                ...BASE_HEADERS,
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache, no-transform',
                Connection: 'keep-alive',
                'X-Accel-Buffering': 'no'
            });
            res.write(': connected\n\n');
            const client = { res, ownerId, isAdmin, ip };
            sseClients.add(client);
            ensureSseLoop();
            const ping = setInterval(() => {
                try {
                    if (res.writableLength > 64 * 1024) {
                        clearInterval(ping);
                        sseClients.delete(client);
                        try { res.destroy(); } catch {}
                        return;
                    }
                    res.write(': ping\n\n');
                } catch {
                    clearInterval(ping);
                    sseClients.delete(client);
                }
            }, 25000);
            req.on('close', () => {
                clearInterval(ping);
                sseClients.delete(client);
            });
            return true;
        }

        // 4. Replays
        if (apiPath === '/replays' && method === 'GET') {
            const replays = await StudioModel.listReplays(ownerId);
            sendJson(res, 200, { replays });
            return true;
        }

        if (apiPath === '/replays' && method === 'POST') {
            const rLimit = checkRate(`studio-up:${ip}`, profile ? 30 : 10);
            if (rLimit) {
                sendJson(res, 429, { error: 'demasiadas subidas, espera un poco', retry_after: rLimit });
                return true;
            }
            if (!profile) {
                const existingReplays = await StudioModel.listReplays(ownerId);
                if (existingReplays.length >= MAX_ANON_REPLAYS) {
                    sendJson(res, 429, { error: `límite de ${MAX_ANON_REPLAYS} replays en modo invitado; inicia sesión con osu! o borra uno antiguo` });
                    return true;
                }
            }
            const bodyBuf = await readBodyBuffer(req, MAX_REPLAY_UPLOAD_BYTES);
            const { name, buffer } = parseReplayUpload(req, bodyBuf);
            if (!buffer || buffer.length < 32) {
                sendJson(res, 400, { error: 'archivo de replay vacío o inválido' });
                return true;
            }
            const { replay, deduped } = await StudioModel.createReplay({ ownerId, name, buffer });
            sendJson(res, deduped ? 200 : 201, { replay, deduped });
            return true;
        }

        const mReplayReinspect = /^\/replays\/([0-9a-fA-F-]{36})\/reinspect$/.exec(apiPath);
        if (mReplayReinspect && method === 'POST') {
            const out = await StudioModel.reinspectReplay(ownerId, mReplayReinspect[1]);
            sendJson(res, out ? 200 : 404, out || { error: 'replay no encontrado' });
            return true;
        }

        // Mapa propio por replay (.osz/.osk/.zip) — subida directa (<= 20 MB), por trozos (> 20 MB) y borrado
        const mReplayMap = /^\/replays\/([0-9a-fA-F-]{36})\/map$/.exec(apiPath);
        if (mReplayMap && method === 'POST') {
            const rLimit = checkRate(`studio-map:${ip}`, 10);
            if (rLimit) {
                sendJson(res, 429, { error: 'demasiadas subidas de mapas, espera un poco', retry_after: rLimit });
                return true;
            }
            const bodyBuf = await readBodyBuffer(req, Math.min(DIRECT_MAP_LIMIT_BYTES, studioDrive.MAX_SKIN_BYTES));
            const { name, buffer } = parseReplayUpload(req, bodyBuf);
            const out = await StudioModel.setReplayCustomMap({
                ownerId,
                replayId: mReplayMap[1],
                name,
                buffer
            });
            sendJson(res, 200, out);
            return true;
        }
        if (mReplayMap && method === 'DELETE') {
            const replay = await StudioModel.removeReplayCustomMap(ownerId, mReplayMap[1]);
            sendJson(res, replay ? 200 : 404, replay ? { ok: true, replay } : { error: 'replay no encontrado' });
            return true;
        }

        const mReplayMapInit = /^\/replays\/([0-9a-fA-F-]{36})\/map\/upload\/init$/.exec(apiPath);
        if (mReplayMapInit && method === 'POST') {
            const rLimit = checkRate(`studio-map:${ip}`, 10);
            if (rLimit) {
                sendJson(res, 429, { error: 'demasiadas subidas de mapas, espera un poco', retry_after: rLimit });
                return true;
            }
            if (!studioDrive.isDriveConfigured()) {
                sendJson(res, 503, { error: 'Google Drive no está configurado en el servidor para mapas grandes (> 20 MB)' });
                return true;
            }
            const replayRow = await StudioModel.getReplay(ownerId, mReplayMapInit[1]);
            if (!replayRow) {
                sendJson(res, 404, { error: 'replay no encontrado' });
                return true;
            }
            const replayMd5 = String(replayRow.meta?.md5 || '').toLowerCase();
            if (!/^[0-9a-f]{32}$/.test(replayMd5)) {
                sendJson(res, 409, { error: 'El replay aún se está inspeccionando; espera unos segundos e intenta de nuevo' });
                return true;
            }
            const now = Date.now();
            for (const [k, s] of mapUploadSessions) {
                if (now - s.createdAt > SKIN_UPLOAD_TTL_MS) mapUploadSessions.delete(k);
            }
            if (mapUploadSessions.size >= MAX_SKIN_UPLOAD_SESSIONS) {
                sendJson(res, 429, { error: 'hay demasiadas subidas en curso, intenta en un momento' });
                return true;
            }
            const body = await readJsonBody(req);
            const rawName = path.basename(String(body.name || 'mapa.osz')).replace(/[^a-zA-Z0-9._ -]/g, '_');
            const extMatch = /\.(osz|osk|zip)$/i.exec(rawName);
            if (!extMatch) {
                sendJson(res, 400, { error: 'Solo se aceptan mapas .osz, .osk o .zip' });
                return true;
            }
            const ext = extMatch[0];
            const cleanName = `${rawName.slice(0, rawName.length - ext.length).slice(0, 120 - ext.length)}${ext}`;
            const totalBytes = Number(body.size);
            if (!Number.isInteger(totalBytes) || totalBytes < 64) {
                sendJson(res, 400, { error: 'Tamaño de archivo inválido' });
                return true;
            }
            if (totalBytes > studioDrive.MAX_SKIN_BYTES) {
                sendJson(res, 413, { error: `El mapa excede el límite de ${Math.round(studioDrive.MAX_SKIN_BYTES / 1048576)} MB` });
                return true;
            }
            const uploadId = crypto.randomUUID();
            const safeDriveName = `sengo_map_${replayRow.id.slice(0, 8)}_${uploadId.slice(0, 12)}.osz`;
            const { uploadUrl } = await studioDrive.initResumableSkinUpload(safeDriveName, totalBytes);
            mapUploadSessions.set(uploadId, {
                ownerId,
                replayId: replayRow.id,
                name: cleanName,
                totalBytes,
                driveUrl: uploadUrl,
                offset: 0,
                sha256: crypto.createHash('sha256'),
                createdAt: now,
                busy: false
            });
            sendJson(res, 200, {
                upload_id: uploadId,
                chunk_size: studioDrive.CHUNK_BYTES,
                max_bytes: studioDrive.MAX_SKIN_BYTES
            });
            return true;
        }

        const mReplayMapChunk = /^\/replays\/([0-9a-fA-F-]{36})\/map\/upload\/([0-9a-fA-F-]{36})$/.exec(apiPath);
        if (mReplayMapChunk && method === 'PUT') {
            const replayId = mReplayMapChunk[1];
            const uploadId = mReplayMapChunk[2];
            const session = mapUploadSessions.get(uploadId);
            if (!session || session.ownerId !== ownerId || session.replayId !== replayId) {
                sendJson(res, 404, { error: 'sesión de subida expirada o no encontrada' });
                return true;
            }
            if (Date.now() - session.createdAt > SKIN_UPLOAD_TTL_MS) {
                mapUploadSessions.delete(uploadId);
                sendJson(res, 404, { error: 'sesión de subida expirada o no encontrada' });
                return true;
            }
            if (session.busy) {
                sendJson(res, 409, { error: 'ya hay un trozo subiéndose para esta sesión' });
                return true;
            }
            const offset = Number(parsedUrl.query.offset);
            if (!Number.isInteger(offset) || offset !== session.offset) {
                sendJson(res, 409, { error: `offset inválido (esperado ${session.offset})`, expected_offset: session.offset });
                return true;
            }
            session.busy = true;
            let driveFileId = null;
            try {
                const chunkBuf = await readBodyBuffer(req, studioDrive.CHUNK_BYTES + 1024);
                if (!chunkBuf.length || offset + chunkBuf.length > session.totalBytes) {
                    sendJson(res, 400, { error: 'tamaño de trozo inválido' });
                    return true;
                }
                if (offset === 0 && (chunkBuf.length < 4 || chunkBuf[0] !== 0x50 || chunkBuf[1] !== 0x4b)) {
                    mapUploadSessions.delete(uploadId);
                    sendJson(res, 400, { error: 'El archivo no parece un .osz/.zip válido' });
                    return true;
                }
                const result = await studioDrive.uploadResumableChunk(session.driveUrl, chunkBuf, offset, session.totalBytes);
                session.sha256.update(chunkBuf);
                session.offset += chunkBuf.length;

                if (!result.done) {
                    sendJson(res, 200, { done: false, offset: session.offset });
                    return true;
                }

                driveFileId = result.id;
                mapUploadSessions.delete(uploadId);
                const replayRow = await StudioModel.getReplay(ownerId, replayId);
                if (!replayRow) {
                    studioDrive.deleteFromDrive(driveFileId).catch(() => {});
                    driveFileId = null;
                    sendJson(res, 404, { error: 'replay no encontrado' });
                    return true;
                }
                const sha256 = session.sha256.digest('hex');
                const mapCustom = {
                    name: session.name,
                    size: session.totalBytes,
                    sha256,
                    drive_file_id: driveFileId,
                    storage_path: null,
                    file: null,
                    version: null,
                    md5: null
                };
                const out = await StudioModel.attachReplayCustomMap(ownerId, replayRow, mapCustom);
                driveFileId = null;
                sendJson(res, 200, { done: true, replay: out.replay, map: { file: session.name, version: null, pending_verify: true } });
                return true;
            } catch (chunkErr) {
                mapUploadSessions.delete(uploadId);
                if (driveFileId) studioDrive.deleteFromDrive(driveFileId).catch(() => {});
                throw chunkErr;
            } finally {
                session.busy = false;
            }
        }

        const mReplay = /^\/replays\/([0-9a-fA-F-]{36})$/.exec(apiPath);
        if (mReplay && method === 'DELETE') {
            const ok = await StudioModel.deleteReplay(ownerId, mReplay[1]);
            sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'replay no encontrado' });
            return true;
        }

        // 5. Presets
        if (apiPath === '/presets' && method === 'GET') {
            const allPresets = await StudioModel.listPresets(ownerId);
            sendJson(res, 200, {
                builtin: allPresets.filter((p) => p.builtin),
                user: allPresets.filter((p) => !p.builtin),
                presets: allPresets
            });
            return true;
        }

        if (apiPath === '/presets' && method === 'POST') {
            const body = await readJsonBody(req);
            const preset = await StudioModel.createPreset(ownerId, body);
            sendJson(res, 201, { preset });
            return true;
        }

        const mPreset = /^\/presets\/([0-9a-fA-F-]{36})$/.exec(apiPath);
        if (mPreset && method === 'PUT') {
            const body = await readJsonBody(req);
            const preset = await StudioModel.updatePreset(ownerId, mPreset[1], body);
            sendJson(res, preset ? 200 : 404, preset ? { preset } : { error: 'preset no encontrado' });
            return true;
        }
        if (mPreset && method === 'DELETE') {
            const ok = await StudioModel.deletePreset(ownerId, mPreset[1]);
            sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'preset no encontrado' });
            return true;
        }

        // 6. Estimate
        if (apiPath === '/estimate' && method === 'POST') {
            const body = await readJsonBody(req);
            const [replayRow, ws] = await Promise.all([
                body.replay_id && UUID_RE.test(body.replay_id)
                    ? StudioModel.getReplay(ownerId, body.replay_id)
                    : null,
                StudioModel.getWorkersStatus()
            ]);
            let botSamples = [];
            try {
                const sb = getSupabaseClient();
                if (sb) {
                    const { data } = await sb
                        .from(JOBS_TABLE)
                        .select('engine_version,render_ms,total_frames,video_width,video_height,cached')
                        .eq('status', 'done')
                        .not('render_ms', 'is', null)
                        .not('total_frames', 'is', null)
                        .order('finished_at', { ascending: false })
                        .limit(30);
                    if (Array.isArray(data)) botSamples = data;
                }
            } catch {
                botSamples = [];
            }
            sendJson(
                res,
                200,
                estimateRender(replayRow, body.options || {}, ws.latest?.hardware || null, botSamples, ws.latest?.version || null)
            );
            return true;
        }

        // 7. Renders
        if (apiPath === '/renders' && method === 'GET') {
            const limit = Math.min(200, Math.max(1, Number(parsedUrl.query.limit) || 100));
            const renders = await StudioModel.listRenders(ownerId, limit);
            sendJson(res, 200, { renders });
            return true;
        }

        if (apiPath === '/renders' && method === 'POST') {
            const ws = await StudioModel.getWorkersStatus();
            const cloudDispatchEnabled = Boolean(process.env.CLOUD_DISPATCH_GITHUB_TOKEN || colabDirect.isConfigured());
            if (!ws.online && !cloudDispatchEnabled) {
                sendJson(res, 503, { error: 'no hay worker disponible en este momento; intenta más tarde' });
                return true;
            }
            const [mineActive, globalActive] = await Promise.all([
                StudioModel.countActiveRendersByOwner(ownerId),
                StudioModel.countActiveRendersGlobal()
            ]);
            const maxOwnerRenders = profile ? MAX_ACTIVE_PER_OWNER : 1;
            if (mineActive >= maxOwnerRenders) {
                sendJson(res, 429, { error: `máximo ${maxOwnerRenders} render(s) activos${profile ? ' por usuario' : ' en modo invitado; inicia sesión con osu! para más'}` });
                return true;
            }
            if (globalActive >= MAX_ACTIVE_GLOBAL) {
                sendJson(res, 429, { error: 'cola llena temporalmente, intenta en un momento' });
                return true;
            }
            const body = await readJsonBody(req);
            if (!body.replay_id || !UUID_RE.test(body.replay_id)) {
                sendJson(res, 400, { error: 'replay_id inválido' });
                return true;
            }
            const replayRow = await StudioModel.getReplay(ownerId, body.replay_id);
            if (!replayRow) {
                sendJson(res, 404, { error: 'replay no encontrado o expirado' });
                return true;
            }
            const norm = opt.normalize(body.options || {}, { strict: false });
            const rendererPreset = opt.toRendererPreset(norm);
            const version = await StudioModel.getNextRenderVersion(ownerId, replayRow.id);
            const jobOptions = {
                width: norm.video.width,
                height: norm.video.height,
                fps: norm.video.fps,
                rate: norm.rate,
                mods: norm.mods,
                results: !!norm.hud.results,
                results_duration: norm.hud.results_duration,
                preset: rendererPreset,
                studio_options: norm
            };
            if (norm.skin_id && UUID_RE.test(String(norm.skin_id))) {
                // En Studio online las skins privadas viven en studio_skins: verificar ownership (anti-IDOR).
                if (body.catalog_skin === true) {
                    jobOptions.skin_id = String(norm.skin_id);
                } else {
                    const ownedSkin = await StudioModel.getSkin(ownerId, String(norm.skin_id));
                    if (!ownedSkin) {
                        sendJson(res, 403, { error: 'skin no encontrada o sin permisos' });
                        return true;
                    }
                    jobOptions.studio_skin_id = String(norm.skin_id);
                }
            }
            const job = await DroidRenderModel.createJobFromReplayPath({
                discordId: profile?.discord_id || null,
                replayPath: replayRow.storage_path,
                replayName: replayRow.name,
                options: jobOptions,
                source: 'studio',
                studioReplayId: replayRow.id,
                studioOwnerId: ownerId,
                version,
                presetName: body.preset_name ? String(body.preset_name).slice(0, 64) : null
            });
            broadcastRenderEvent(job);
            sendJson(res, 201, {
                render: StudioModel.mapJobToStudioRender(job),
                cooldown: { seconds: 0, remaining_s: 0, exempt: isAdmin }
            });
            return true;
        }

        const mRender = /^\/renders\/([0-9a-fA-F-]{36})(?:\/(cancel|rerun|restore|video|frame|context))?$/.exec(apiPath);
        if (mRender) {
            const jobId = mRender[1];
            const action = mRender[2] || '';
            const job = await StudioModel.getRender(ownerId, jobId, isAdmin);
            if (!job) {
                sendJson(res, 404, { error: 'render no encontrado' });
                return true;
            }
            if (method === 'DELETE') {
                sendJson(res, 403, { error: 'el borrado de renders está deshabilitado en modo online' });
                return true;
            }
            if (!action && method === 'GET') {
                sendJson(res, 200, { render: StudioModel.mapJobToStudioRender(job) });
                return true;
            }
            if (action === 'cancel' && method === 'POST') {
                await DroidRenderModel.cancelJob(jobId, 'cancelado desde Studio');
                const updated = await StudioModel.getRender(ownerId, jobId, isAdmin);
                if (updated) broadcastRenderEvent(updated);
                sendJson(res, 200, { ok: true, render: StudioModel.mapJobToStudioRender(updated || job) });
                return true;
            }
            if (action === 'video' && (method === 'GET' || method === 'HEAD')) {
                const fakePath = `/watch/${jobId}/video`;
                return watchService.handleWatchRequest(req, res, fakePath);
            }
            if (action === 'context' && method === 'POST') {
                if (!isAdmin) {
                    sendJson(res, 403, { error: 'solo disponible para administradores' });
                    return true;
                }
                const mapped = StudioModel.mapJobToStudioRender(job);
                sendJson(res, 200, {
                    context: {
                        id: mapped.id,
                        status: mapped.status,
                        stage: mapped.stage,
                        title: mapped.title,
                        player: mapped.player,
                        mods: mapped.mods,
                        version: mapped.version,
                        preset_name: mapped.preset_name,
                        engine_version: mapped.engine_version,
                        render_ms: mapped.render_ms,
                        video_size: mapped.video_size,
                        error: mapped.error,
                        log_tail: mapped.log_tail
                    }
                });
                return true;
            }
            if (action === 'frame' && method === 'GET') {
                const vMs = Math.max(0, Math.min(3600000, Math.round(Number(parsedUrl.query.v_ms) || 0)));
                const cacheKey = `${jobId}:${vMs}`;
                if (frameCache.has(cacheKey)) {
                    const buf = frameCache.get(cacheKey);
                    res.writeHead(200, {
                        ...BASE_HEADERS,
                        'Content-Type': 'image/png',
                        'Content-Length': buf.length,
                        'Cache-Control': 'public, max-age=3600'
                    });
                    res.end(buf);
                    return true;
                }
                const driveId = watchService.driveIdFromJob(job);
                let videoUrl = null;
                if (isR2PublicUrl(job.video_url)) {
                    videoUrl = String(job.video_url);
                } else if (driveId) {
                    videoUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(driveId)}&export=download&confirm=t`;
                } else if (job.video_path) {
                    const sb = getSupabaseClient();
                    const { data } = await sb.storage.from(BUCKET).createSignedUrl(job.video_path, 300);
                    videoUrl = data?.signedUrl || null;
                }
                if (!videoUrl) {
                    sendJson(res, 404, { error: 'vídeo no disponible para extraer frame' });
                    return true;
                }
                if (await hasFfmpeg()) {
                    try {
                        const buf = await extractFrameWithFfmpeg(videoUrl, vMs);
                        if (frameCache.size >= 20) frameCache.delete(frameCache.keys().next().value);
                        frameCache.set(cacheKey, buf);
                        res.writeHead(200, {
                            ...BASE_HEADERS,
                            'Content-Type': 'image/png',
                            'Content-Length': buf.length,
                            'Cache-Control': 'public, max-age=3600'
                        });
                        res.end(buf);
                        return true;
                    } catch (ffErr) {
                        console.warn('[Studio] ffmpeg frame falló; delegando a studio_tasks:', ffErr.message);
                    }
                }
                // Fallback acordado: delegar extracción al worker local vía studio_tasks (priority 5)
                const dedupeKey = `frame:${jobId}:${vMs}`;
                const sbFrame = getSupabaseClient();
                if (sbFrame) {
                    await sbFrame
                        .from('studio_tasks')
                        .update({ status: 'error', error: 'reemplazada por frame más reciente', finished_at: new Date().toISOString() })
                        .eq('owner_id', ownerId)
                        .eq('type', 'frame')
                        .eq('status', 'queued');
                }
                const task = await StudioModel.createTask({
                    type: 'frame',
                    ownerId,
                    priority: 5,
                    dedupeKey,
                    payload: { job_id: jobId, v_ms: vMs, key: dedupeKey.replace(/[^a-zA-Z0-9_-]/g, '_') }
                });
                if (task.status === 'done' && task.result?.storage_path) {
                    const sb = getSupabaseClient();
                    const { data } = await sb.storage.from(BUCKET).download(task.result.storage_path);
                    if (data) {
                        const buf = Buffer.from(await data.arrayBuffer());
                        res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': 'image/png', 'Content-Length': buf.length });
                        res.end(buf);
                        return true;
                    }
                }
                sendJson(res, 202, { status: task.status, task_id: task.id, image_url: `/studio/api/tasks/${task.id}/image` });
                return true;
            }
            if ((action === 'rerun' || action === 'restore') && method === 'POST') {
                if (!job.studio_replay_id) {
                    sendJson(res, 400, { error: 'render sin replay asociado' });
                    return true;
                }
                const replayRow = await StudioModel.getReplay(ownerId, job.studio_replay_id);
                if (!replayRow) {
                    sendJson(res, 410, { error: 'el replay ya expiró (TTL 7 días); vuelve a subirlo' });
                    return true;
                }
                const version = await StudioModel.getNextRenderVersion(ownerId, replayRow.id);
                const newJob = await DroidRenderModel.createJobFromReplayPath({
                    discordId: profile?.discord_id || null,
                    replayPath: replayRow.storage_path,
                    replayName: replayRow.name,
                    options: job.options || {},
                    source: 'studio',
                    studioReplayId: replayRow.id,
                    studioOwnerId: ownerId,
                    version,
                    presetName: job.preset_name || null
                });
                broadcastRenderEvent(newJob);
                sendJson(res, 201, { render: StudioModel.mapJobToStudioRender(newJob) });
                return true;
            }
        }

        // 8. Tasks lookup + PNG result
        const mTaskImg = /^\/tasks\/([0-9a-fA-F-]{36})\/image$/.exec(apiPath);
        if (mTaskImg && method === 'GET') {
            const task = await StudioModel.getTask(ownerId, mTaskImg[1]);
            if (!task || task.status !== 'done' || !task.result?.storage_path) {
                sendJson(res, 404, { error: 'imagen de tarea aún no disponible' });
                return true;
            }
            const sb = getSupabaseClient();
            const { data, error } = await sb.storage.from(BUCKET).download(task.result.storage_path);
            if (error || !data) {
                sendJson(res, 404, { error: 'no se pudo leer la imagen de la tarea' });
                return true;
            }
            const buf = Buffer.from(await data.arrayBuffer());
            res.writeHead(200, {
                ...BASE_HEADERS,
                'Content-Type': 'image/png',
                'Content-Length': buf.length,
                'Cache-Control': 'public, max-age=3600'
            });
            res.end(buf);
            return true;
        }

        const mTask = /^\/tasks\/([0-9a-fA-F-]{36})$/.exec(apiPath);
        if (mTask && method === 'GET') {
            const task = await StudioModel.getTask(ownerId, mTask[1]);
            sendJson(res, task ? 200 : 404, task ? { task } : { error: 'tarea no encontrada' });
            return true;
        }

        // 9. Skins privadas (Drive privado o Storage) + catálogo admin
        if (apiPath === '/skins' && method === 'GET') {
            const skins = await StudioModel.listSkins(ownerId);
            sendJson(res, 200, { skins });
            return true;
        }

        if (apiPath === '/skins' && method === 'POST') {
            const rLimit = checkRate(`studio-skin:${ip}`, 10);
            if (rLimit) {
                sendJson(res, 429, { error: 'demasiadas subidas de skins, espera un poco', retry_after: rLimit });
                return true;
            }
            const bodyBuf = await readBodyBuffer(req, Math.min(DIRECT_SKIN_LIMIT_BYTES, studioDrive.MAX_SKIN_BYTES));
            const { name, buffer } = parseReplayUpload(req, bodyBuf);
            const { skin, existed } = await StudioModel.createSkin({ ownerId, name, buffer });
            sendJson(res, existed ? 200 : 201, { skin, existed });
            return true;
        }

        // Subida por trozos (chunked) -> Google Drive resumable (salta límite de 32 MB de nginx)
        if (apiPath === '/skins/upload/init' && method === 'POST') {
            const rLimit = checkRate(`studio-skin:${ip}`, 10);
            if (rLimit) {
                sendJson(res, 429, { error: 'demasiadas subidas de skins, espera un poco', retry_after: rLimit });
                return true;
            }
            if (!studioDrive.isDriveConfigured()) {
                sendJson(res, 503, { error: 'Google Drive no está configurado en el servidor' });
                return true;
            }
            const now = Date.now();
            for (const [k, s] of skinUploadSessions) {
                if (now - s.createdAt > SKIN_UPLOAD_TTL_MS) skinUploadSessions.delete(k);
            }
            if (skinUploadSessions.size >= MAX_SKIN_UPLOAD_SESSIONS) {
                sendJson(res, 429, { error: 'hay demasiadas subidas en curso, intenta en un momento' });
                return true;
            }
            const body = await readJsonBody(req);
            const rawName = String(body.name || 'skin.osk').replace(/[^a-zA-Z0-9._ -]/g, '_');
            const extMatch = /\.(osk|zip)$/i.exec(rawName);
            if (!extMatch) {
                sendJson(res, 400, { error: 'Solo se aceptan skins .osk o .zip' });
                return true;
            }
            const ext = extMatch[0];
            const cleanName = `${rawName.slice(0, rawName.length - ext.length).slice(0, 120 - ext.length)}${ext}`;
            const totalBytes = Number(body.size);
            if (!Number.isInteger(totalBytes) || totalBytes < 64) {
                sendJson(res, 400, { error: 'Tamaño de archivo inválido' });
                return true;
            }
            if (totalBytes > studioDrive.MAX_SKIN_BYTES) {
                sendJson(res, 413, { error: `La skin excede el límite de ${Math.round(studioDrive.MAX_SKIN_BYTES / 1048576)} MB` });
                return true;
            }
            const uploadId = crypto.randomUUID();
            const safeDriveName = `sengo_skin_${uploadId.slice(0, 12)}.zip`;
            const { uploadUrl } = await studioDrive.initResumableSkinUpload(safeDriveName, totalBytes);
            skinUploadSessions.set(uploadId, {
                ownerId,
                name: cleanName,
                totalBytes,
                driveUrl: uploadUrl,
                offset: 0,
                sha256: crypto.createHash('sha256'),
                createdAt: now,
                busy: false
            });
            sendJson(res, 200, {
                upload_id: uploadId,
                chunk_size: studioDrive.CHUNK_BYTES,
                max_bytes: studioDrive.MAX_SKIN_BYTES
            });
            return true;
        }

        const mSkinChunk = /^\/skins\/upload\/([0-9a-fA-F-]{36})$/.exec(apiPath);
        if (mSkinChunk && method === 'PUT') {
            const uploadId = mSkinChunk[1];
            const session = skinUploadSessions.get(uploadId);
            if (!session || session.ownerId !== ownerId) {
                sendJson(res, 404, { error: 'sesión de subida expirada o no encontrada' });
                return true;
            }
            if (Date.now() - session.createdAt > SKIN_UPLOAD_TTL_MS) {
                skinUploadSessions.delete(uploadId);
                sendJson(res, 404, { error: 'sesión de subida expirada o no encontrada' });
                return true;
            }
            if (session.busy) {
                sendJson(res, 409, { error: 'ya hay un trozo subiéndose para esta sesión' });
                return true;
            }
            const offset = Number(parsedUrl.query.offset);
            if (!Number.isInteger(offset) || offset !== session.offset) {
                sendJson(res, 409, { error: `offset inválido (esperado ${session.offset})`, expected_offset: session.offset });
                return true;
            }
            session.busy = true;
            let driveFileId = null;
            try {
                const chunkBuf = await readBodyBuffer(req, studioDrive.CHUNK_BYTES + 1024);
                if (!chunkBuf.length || offset + chunkBuf.length > session.totalBytes) {
                    sendJson(res, 400, { error: 'tamaño de trozo inválido' });
                    return true;
                }
                // Validar cabecera ZIP en el primer trozo para rechazar archivos falsos antes de subir
                if (offset === 0 && (chunkBuf.length < 4 || chunkBuf[0] !== 0x50 || chunkBuf[1] !== 0x4b)) {
                    skinUploadSessions.delete(uploadId);
                    sendJson(res, 400, { error: 'El archivo no parece un .osk/.zip válido' });
                    return true;
                }
                const result = await studioDrive.uploadResumableChunk(session.driveUrl, chunkBuf, offset, session.totalBytes);
                session.sha256.update(chunkBuf);
                session.offset += chunkBuf.length;

                if (!result.done) {
                    sendJson(res, 200, { done: false, offset: session.offset });
                    return true;
                }

                driveFileId = result.id;
                skinUploadSessions.delete(uploadId);
                const sha256 = session.sha256.digest('hex');
                const sb = getSupabaseClient();
                if (!sb) throw new Error('Base de datos no disponible');
                const { data: existing } = await sb
                    .from('studio_skins')
                    .select('*')
                    .eq('owner_id', ownerId)
                    .eq('sha256', sha256)
                    .maybeSingle();
                if (existing) {
                    studioDrive.deleteFromDrive(driveFileId).catch(() => {});
                    driveFileId = null;
                    sendJson(res, 200, { done: true, existed: true, skin: StudioModel.mapSkinRow ? StudioModel.mapSkinRow(existing) : existing });
                    return true;
                }

                const displayName = session.name.replace(/\.(osk|zip)$/i, '').slice(0, 80);
                const meta = {
                    format: 'none',
                    name: displayName,
                    counts: { files: 0, images: 0, sounds: 0, other: 0 },
                    warnings: ['Skin grande subida por trozos: el análisis de texturas en el servidor se omitió para proteger la RAM.']
                };
                const { data, error } = await sb
                    .from('studio_skins')
                    .insert({
                        owner_id: ownerId,
                        name: displayName,
                        sha256,
                        size: session.totalBytes,
                        drive_file_id: driveFileId,
                        storage_path: null,
                        meta,
                        enabled: true
                    })
                    .select('*')
                    .single();
                if (error) throw new Error(`No se pudo registrar la skin: ${error.message}`);
                driveFileId = null;
                sendJson(res, 201, { done: true, existed: false, skin: StudioModel.mapSkinRow ? StudioModel.mapSkinRow(data) : data });
                return true;
            } catch (chunkErr) {
                skinUploadSessions.delete(uploadId);
                if (driveFileId) studioDrive.deleteFromDrive(driveFileId).catch(() => {});
                throw chunkErr;
            } finally {
                session.busy = false;
            }
        }

        if (apiPath === '/skins/catalog' && method === 'GET') {
            if (!isAdmin) {
                sendJson(res, 403, { error: 'solo disponible para administradores' });
                return true;
            }
            try {
                const skins = await DroidSkinModel.listSkins({ forceRefresh: true });
                sendJson(res, 200, { configured: true, skins });
            } catch (err) {
                sendJson(res, 200, { configured: false, skins: [], error: err.message });
            }
            return true;
        }

        const mSkinTex = /^\/skins\/([0-9a-fA-F-]{36})\/tex$/.exec(apiPath);
        if (mSkinTex && method === 'GET') {
            const entryName = String(parsedUrl.query.entry || '');
            if (!entryName || entryName.includes('..')) {
                sendText(res, 400, 'entry inválido');
                return true;
            }
            const row = await StudioModel.getSkin(ownerId, mSkinTex[1]);
            if (!row) {
                sendText(res, 404, 'skin no encontrada');
                return true;
            }
            const LARGE_SKIN_BYTES = 25 * 1024 * 1024;
            let zipBuf = skinTexZipCache.get(row.sha256);
            if (!zipBuf) {
                let p = skinTexInflight.get(row.sha256);
                if (!p) {
                    p = StudioModel.getSkinBuffer(row)
                        .then((buf) => {
                            const hasLargeCached = [...skinTexZipCache.values()].some((b) => b.length > LARGE_SKIN_BYTES);
                            const maxEntries = buf.length > LARGE_SKIN_BYTES || hasLargeCached ? 1 : 2;
                            while (skinTexZipCache.size >= maxEntries) skinTexZipCache.delete(skinTexZipCache.keys().next().value);
                            skinTexZipCache.set(row.sha256, buf);
                            return buf;
                        })
                        .finally(() => skinTexInflight.delete(row.sha256));
                    skinTexInflight.set(row.sha256, p);
                }
                zipBuf = await p;
            }
            const extracted = typeof skinParse.readEntryBuffer === 'function' ? skinParse.readEntryBuffer(zipBuf, entryName) : null;
            if (!extracted) {
                sendText(res, 404, 'textura no encontrada');
                return true;
            }
            const ext = path.extname(entryName).toLowerCase();
            const ct = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png';
            res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': ct, 'Content-Length': extracted.length, 'Cache-Control': 'public, max-age=3600' });
            res.end(extracted);
            return true;
        }

        const mSkinPublish = /^\/skins\/([0-9a-fA-F-]{36})\/publish$/.exec(apiPath);
        if (mSkinPublish && (method === 'POST' || method === 'DELETE')) {
            if (!isAdmin) {
                sendJson(res, 403, { error: 'solo disponible para administradores' });
                return true;
            }
            const row = await StudioModel.getSkin(ownerId, mSkinPublish[1]);
            if (!row) {
                sendJson(res, 404, { error: 'skin no encontrada' });
                return true;
            }
            const sb = getSupabaseClient();
            if (method === 'DELETE') {
                await sb.from('droid_skins').update({ enabled: false }).eq('sha256', row.sha256);
                await DroidSkinModel.listSkins({ forceRefresh: true }).catch(() => {});
                sendJson(res, 200, { ok: true });
                return true;
            }
            if (Number(row.size) > 50 * 1024 * 1024) {
                sendJson(res, 413, { error: 'Supabase Storage solo permite publicar skins de hasta 50 MB en el catálogo del bot. Usa esta skin desde tu lista personal en Studio.' });
                return true;
            }
            const buf = await StudioModel.getSkinBuffer(row);
            const storagePath = `droid_renders/skins/${row.sha256}.zip`;
            const up = await sb.storage.from(BUCKET).upload(storagePath, buf, { contentType: 'application/zip', upsert: true });
            if (up.error) throw new Error(`No se pudo publicar la skin: ${up.error.message}`);
            const slug = String(row.name || 'skin').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || `skin-${row.sha256.slice(0, 8)}`;
            const { error } = await sb.from('droid_skins').upsert({
                slug,
                name: row.name,
                sha256: row.sha256,
                size: row.size,
                storage_path: storagePath,
                meta: row.meta || {},
                enabled: true,
                updated_at: new Date().toISOString()
            }, { onConflict: 'sha256' });
            if (error) throw new Error(error.message);
            await DroidSkinModel.listSkins({ forceRefresh: true }).catch(() => {});
            sendJson(res, 200, { ok: true, slug });
            return true;
        }

        const mSkin = /^\/skins\/([0-9a-fA-F-]{36})$/.exec(apiPath);
        if (mSkin && method === 'DELETE') {
            const ok = await StudioModel.deleteSkin(ownerId, mSkin[1]);
            sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'skin no encontrada' });
            return true;
        }

        // 10. Preview "Antes/después" asíncrona vía studio_tasks (preview_still)
        if (apiPath === '/preview/still' && method === 'POST') {
            const body = await readJsonBody(req);
            if (!body.replay_id || !UUID_RE.test(body.replay_id)) {
                sendJson(res, 400, { error: 'replay_id inválido' });
                return true;
            }
            const replayRow = await StudioModel.getReplay(ownerId, body.replay_id);
            if (!replayRow) {
                sendJson(res, 404, { error: 'replay no encontrado o expirado' });
                return true;
            }
            const norm = opt.normalize(body.options || {}, { strict: false });
            const preset = opt.toRendererPreset(norm);
            preset.video = { ...(preset.video || {}), backend: 'cpu' };
            let verifiedSkinId = null;
            if (norm.skin_id && UUID_RE.test(String(norm.skin_id))) {
                const ownedSkin = await StudioModel.getSkin(ownerId, String(norm.skin_id));
                if (!ownedSkin) {
                    sendJson(res, 403, { error: 'skin no encontrada o sin permisos' });
                    return true;
                }
                verifiedSkinId = String(norm.skin_id);
            }
            const tMs = Math.max(0, Math.min(600000, Math.round(Number(body.t_ms) || 0)));
            const customMapSha = replayRow.meta?.map_custom?.sha256 || '';
            const key = crypto
                .createHash('sha256')
                .update(JSON.stringify({ replay: replayRow.sha256, map: customMapSha, preset, tMs, skin: verifiedSkinId || '' }))
                .digest('hex')
                .slice(0, 32);
            const dedupeKey = `still:${key}`;
            const side = body.side === 'before' || body.side === 'after' ? body.side : null;
            // Colapsar/invalidar previews aún en cola del mismo owner (y mismo lado) para no cancelar before/after entre sí
            const sbCleanup = getSupabaseClient();
            if (sbCleanup) {
                let q = sbCleanup
                    .from('studio_tasks')
                    .update({ status: 'error', error: 'reemplazada por cambio más reciente', finished_at: new Date().toISOString() })
                    .eq('owner_id', ownerId)
                    .eq('type', 'preview_still')
                    .eq('status', 'queued');
                if (side) q = q.eq('payload->>side', side);
                await q;
            }
            const task = await StudioModel.createTask({
                type: 'preview_still',
                ownerId,
                priority: 10,
                dedupeKey,
                payload: {
                    key,
                    side,
                    replay_id: replayRow.id,
                    storage_path: replayRow.storage_path,
                    beatmapset_id: replayRow.meta?.beatmapset_id || null,
                    md5: replayRow.meta?.md5 || null,
                    preset,
                    t_ms: tMs,
                    skin_opts: verifiedSkinId ? { studio_skin_id: verifiedSkinId } : {}
                }
            });
            if (task.status === 'done' && task.result?.storage_path) {
                const sb = getSupabaseClient();
                const { data } = await sb.storage.from(BUCKET).download(task.result.storage_path);
                if (data) {
                    const buf = Buffer.from(await data.arrayBuffer());
                    res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': 'image/png', 'Content-Length': buf.length });
                    res.end(buf);
                    return true;
                }
            }
            sendJson(res, 202, { status: task.status, task_id: task.id, image_url: `/studio/api/tasks/${task.id}/image` });
            return true;
        }

        sendJson(res, 404, { error: 'endpoint no encontrado' });
        return true;
    } catch (err) {
        const status = err.status || 500;
        console.error(`[Studio] Error ${method} ${apiPath}:`, err.message);
        if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'error interno del servidor' : err.message });
        return true;
    }
}

module.exports = {
    handleStudioRequest,
    handleStudioOAuthCallback,
    estimateRender
};
