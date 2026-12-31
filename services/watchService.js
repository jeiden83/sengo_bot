// services/watchService.js
// Página pública /watch/<id> (y /embed, /video, /thumb, /api/watch) para renders de osu!droid.
// Port ligero de Sengo Studio: sin SQLite ni ffmpeg, solo lectura de Supabase y proxy en streaming
// (Google Drive o Supabase Storage) pensado para correr con poca RAM en Wispbyte.

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { getSupabaseClient } = require('../db/database.js');
const { TABLE, BUCKET, formatReplayMods } = require('../models/DroidRenderModel.js');
const { isR2PublicUrl } = require('./studioR2.js');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,}$/;
const STORAGE_PATH_RE = /^[A-Za-z0-9._/-]{1,220}$/;

const BASE_HEADERS = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
};

const CSP_HTML =
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; media-src 'self' blob: https://drive.usercontent.google.com https://*.googleusercontent.com https://*.supabase.co https://*.r2.dev; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const CSP_EMBED = CSP_HTML.replace("frame-ancestors 'none'", 'frame-ancestors *');

const jobCache = new Map(); // id -> { at, job }
const signCache = new Map(); // path -> { at, url }
const rateBuckets = new Map(); // key -> { count, resetAt }

const JOB_TTL_MS = 2 * 60 * 1000;
const SIGN_TTL_MS = 4 * 60 * 1000;
const RATE_WINDOW_MS = 5 * 60 * 1000;
const MAX_THUMB_BYTES = 8 * 1024 * 1024;
const DEFAULT_THUMB_PATH = path.join(process.cwd(), 'assets', 'og-default.png');

let defaultThumbBuf = null;

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function clipText(str, max = 300) {
    const s = String(str ?? '').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const MAX_RATE_BUCKETS = 2000;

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

/** Rate limit simple en memoria por IP (retorna segundos de espera si excede, o 0). */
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
    let bucket = rateBuckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
        bucket = { count: 0, resetAt: now + windowMs };
        rateBuckets.set(key, bucket);
    }
    bucket.count++;
    if (bucket.count > limit) {
        return Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    }
    return 0;
}

function getPublicBaseUrl(req) {
    const envBase = (process.env.STUDIO_PUBLIC_URL || process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
    if (envBase) return envBase;
    const host = String(req.headers.host || '127.0.0.1').trim();
    const proto = String(req.headers['x-forwarded-proto'] || (req.socket?.encrypted ? 'https' : 'http')).split(',')[0].trim();
    return `${proto}://${host}`;
}

function driveIdFromJob(job) {
    const raw = job?.drive_file_id != null ? String(job.drive_file_id).trim() : '';
    if (raw && DRIVE_ID_RE.test(raw)) return raw;
    const u = String(job?.video_url || '');
    if (!u) return null;
    const m = u.match(/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]{10,})/);
    if (m && DRIVE_ID_RE.test(m[1])) return m[1];
    try {
        const parsed = new URL(u);
        if (!/(^|\.)drive\.google\.com$/i.test(parsed.hostname) && !/(^|\.)drive\.usercontent\.google\.com$/i.test(parsed.hostname)) {
            return null;
        }
        const id = parsed.searchParams.get('id');
        if (id && DRIVE_ID_RE.test(id)) return id;
    } catch {
        // URL inválida
    }
    return null;
}

function storageVideoPath(job) {
    const p = job?.video_path != null ? String(job.video_path) : '';
    if (!p || !STORAGE_PATH_RE.test(p) || p.includes('..')) return null;
    if (!/^droid_renders\/videos\/[^/]+\.mp4$/i.test(p)) return null;
    return p;
}

function thumbStoragePath(videoPath) {
    if (!videoPath) return null;
    const p = videoPath.replace('/videos/', '/thumbs/').replace(/\.mp4$/i, '.jpg');
    if (p === videoPath || !STORAGE_PATH_RE.test(p) || p.includes('..')) return null;
    return p;
}

async function signStoragePath(objectPath, expiresIn = 600) {
    if (!STORAGE_PATH_RE.test(objectPath) || objectPath.includes('..')) return null;
    const hit = signCache.get(objectPath);
    if (hit && Date.now() - hit.at < Math.min(SIGN_TTL_MS, expiresIn * 500)) return hit.url;
    const supabase = getSupabaseClient();
    if (!supabase) return null;
    const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(objectPath, expiresIn);
    if (error || !data?.signedUrl) {
        throw new Error(`Storage sign error: ${error?.message || 'sin URL'}`);
    }
    if (signCache.size > 500) signCache.clear();
    signCache.set(objectPath, { at: Date.now(), url: data.signedUrl });
    return data.signedUrl;
}

async function getJobById(id) {
    if (!UUID_RE.test(String(id || ''))) return null;
    const hit = jobCache.get(id);
    if (hit && Date.now() - hit.at < (hit.job ? JOB_TTL_MS : 5000)) return hit.job;
    const supabase = getSupabaseClient();
    if (!supabase) return null;
    try {
        const { data, error } = await supabase
            .from(TABLE)
            .select('id,title,player,replay_mods,replay_name,options,video_path,video_url,drive_file_id,video_size,created_at,finished_at')
            .eq('id', id)
            .eq('status', 'done')
            .maybeSingle();
        if (error) {
            console.warn('[Watch] Error al consultar job en Supabase:', error.message);
            return null;
        }
        if (jobCache.size > 500) jobCache.clear();
        jobCache.set(id, { at: Date.now(), job: data || null });
        return data || null;
    } catch (err) {
        console.warn('[Watch] Excepción al consultar job en Supabase:', err.message);
        return null;
    }
}

function parseJobOptions(raw) {
    const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    return {
        width: Number(o.width) || 1280,
        height: Number(o.height) || 720,
        fps: Number(o.fps) || 30,
        skin: o.skin ? String(o.skin).slice(0, 80) : null
    };
}

async function resolveEntry(id) {
    const job = await getJobById(id);
    if (!job) return null;
    const driveId = driveIdFromJob(job);
    const videoPath = storageVideoPath(job);
    const r2Url = isR2PublicUrl(job.video_url) ? String(job.video_url) : null;
    const hasVideo = !!(r2Url || driveId || videoPath);
    return {
        id: job.id,
        title: job.title || (job.replay_name ? String(job.replay_name).replace(/\.(odr|edr)$/i, '') : 'Replay'),
        player: job.player || null,
        mods: formatReplayMods(job.replay_mods),
        replay_name: job.replay_name || null,
        options: parseJobOptions(job.options),
        size: Number(job.video_size) || null,
        created_at: job.created_at || null,
        finished_at: job.finished_at || null,
        r2Url,
        driveId,
        video_path: videoPath,
        has_video: hasVideo
    };
}

/** Datos públicos para /api/watch/:id y Open Graph (sin IDs de Discord ni rutas internas). */
async function getWatchData(id, base = '') {
    const entry = await resolveEntry(id);
    if (!entry) return null;
    const b = String(base || '').replace(/\/+$/, '');
    return {
        id: entry.id,
        source: 'bot',
        title: entry.title,
        player: entry.player,
        mods: entry.mods,
        replay_name: entry.replay_name,
        options: entry.options,
        size: entry.size,
        duration_ms: null,
        cached: false,
        created_at: entry.created_at,
        finished_at: entry.finished_at,
        has_video: entry.has_video,
        urls: {
            watch: `${b}/watch/${entry.id}`,
            embed: `${b}/embed/${entry.id}`,
            video: entry.has_video ? (entry.r2Url || `${b}/watch/${entry.id}/video`) : null,
            thumb: `${b}/watch/${entry.id}/thumb`,
            download: entry.has_video ? `${b}/watch/${entry.id}/video?download=1` : null
        }
    };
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

function sendJson(res, status, data, headers = {}) {
    res.writeHead(status, {
        ...BASE_HEADERS,
        'Content-Type': 'application/json; charset=utf-8',
        ...headers
    });
    res.end(JSON.stringify(data));
}

function sendDefaultThumb(res) {
    if (!defaultThumbBuf) {
        try {
            if (fs.existsSync(DEFAULT_THUMB_PATH)) {
                defaultThumbBuf = fs.readFileSync(DEFAULT_THUMB_PATH);
            }
        } catch {
            defaultThumbBuf = null;
        }
    }
    if (!defaultThumbBuf) return sendText(res, 404, 'sin miniatura');
    res.writeHead(200, {
        ...BASE_HEADERS,
        'Content-Type': 'image/png',
        'Content-Length': defaultThumbBuf.length,
        'Cache-Control': 'public, max-age=3600'
    });
    return res.end(defaultThumbBuf);
}

async function serveVideo(req, res, id) {
    const entry = await resolveEntry(id);
    if (!entry || !entry.has_video) return sendText(res, 404, 'vídeo no disponible');

    let upstreamUrl = null;
    if (entry.r2Url) {
        upstreamUrl = entry.r2Url;
    } else if (entry.driveId) {
        upstreamUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(entry.driveId)}&export=download&confirm=t`;
    } else if (entry.video_path) {
        try {
            upstreamUrl = await signStoragePath(entry.video_path, 600);
        } catch (err) {
            console.warn('[Watch] Error al firmar vídeo en Storage:', err.message);
            return sendText(res, 502, 'no se pudo preparar el vídeo');
        }
    }
    if (!upstreamUrl) return sendText(res, 404, 'vídeo no disponible');

    const download = /[?&]download=1/.test(String(req.url || ''));
    const forceProxy = /[?&]proxy=1/.test(String(req.url || ''));
    // Redirección directa (302) para:
    // - Cloudflare R2 (egress $0, sin CORP: same-site, 0 bytes por Wispbyte).
    // - Descargas (?download=1) desde Drive o Supabase.
    // - Reproducción directa desde Supabase Storage.
    // Google Drive inline pasa por proxy en Wispbyte (o por el edge de Cloudflare en Pages) por CORP: same-site.
    if (!forceProxy && (entry.r2Url || (download && entry.driveId) || (!entry.driveId && entry.video_path))) {
        res.writeHead(302, {
            ...BASE_HEADERS,
            Location: upstreamUrl,
            'Cache-Control': 'no-store'
        });
        return res.end();
    }
    const safeName = `sengo_${String(id).slice(0, 8)}.mp4`;
    const extra = download ? { 'Content-Disposition': `attachment; filename="${safeName}"` } : {};

    const ac = new AbortController();
    res.on('close', () => {
        if (!res.writableEnded) ac.abort();
    });

    const isHead = req.method === 'HEAD';
    const headers = { 'User-Agent': 'Sengo-Watch/1.0' };
    if (isHead) headers.Range = 'bytes=0-0';
    else if (req.headers.range) headers.Range = String(req.headers.range);

    let up;
    try {
        up = await fetch(upstreamUrl, {
            method: 'GET',
            headers,
            redirect: 'follow',
            signal: AbortSignal.any([ac.signal, AbortSignal.timeout(15 * 60 * 1000)])
        });
    } catch {
        if (!res.headersSent) return sendText(res, 502, 'no se pudo conectar con el almacenamiento del vídeo');
        return res.destroy();
    }

    const ct = String(up.headers.get('content-type') || '').toLowerCase();
    if (!up.ok || ct.startsWith('text/html')) {
        try {
            await up.body?.cancel();
        } catch {
            // ignorar
        }
        return sendText(res, up.status === 404 ? 404 : 502, 'vídeo no disponible');
    }

    const outHeaders = {
        ...BASE_HEADERS,
        'Content-Type': ct.startsWith('video/') ? ct : 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'public, max-age=3600',
        ...extra
    };

    if (isHead) {
        try {
            await up.body?.cancel();
        } catch {
            // ignorar
        }
        const cr = up.headers.get('content-range') || '';
        const total = (cr.match(/\/(\d+)$/) || [])[1] || up.headers.get('content-length');
        if (total && /^\d+$/.test(String(total))) outHeaders['Content-Length'] = String(total);
        res.writeHead(200, outHeaders);
        return res.end();
    }

    if (up.headers.get('content-range')) outHeaders['Content-Range'] = up.headers.get('content-range');
    if (up.headers.get('content-length')) outHeaders['Content-Length'] = up.headers.get('content-length');
    res.writeHead(up.status, outHeaders);
    if (!up.body) return res.end();

    const stream = Readable.fromWeb(up.body);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
}

async function serveThumb(req, res, id) {
    let entry;
    try {
        entry = await resolveEntry(id);
    } catch {
        return sendDefaultThumb(res);
    }
    if (!entry) return sendDefaultThumb(res);

    let thumbUrl = null;
    if (entry.driveId) {
        thumbUrl = `https://drive.google.com/thumbnail?id=${encodeURIComponent(entry.driveId)}&sz=w1280`;
    } else {
        const tp = thumbStoragePath(entry.video_path);
        if (tp) {
            try {
                thumbUrl = await signStoragePath(tp, 600);
            } catch {
                thumbUrl = null;
            }
        }
    }
    if (!thumbUrl) return sendDefaultThumb(res);

    try {
        const up = await fetch(thumbUrl, {
            headers: { 'User-Agent': 'Sengo-Watch/1.0' },
            redirect: 'follow',
            signal: AbortSignal.timeout(15000)
        });
        const ct = String(up.headers.get('content-type') || '').toLowerCase();
        if (!up.ok || !ct.startsWith('image/') || !up.body) {
            try {
                await up.body?.cancel();
            } catch {
                // ignorar
            }
            return sendDefaultThumb(res);
        }
        const chunks = [];
        let total = 0;
        for await (const c of up.body) {
            const b = Buffer.from(c);
            total += b.length;
            if (total > MAX_THUMB_BYTES) {
                up.body.cancel().catch(() => {});
                return sendDefaultThumb(res);
            }
            chunks.push(b);
        }
        const buf = Buffer.concat(chunks);
        res.writeHead(200, {
            ...BASE_HEADERS,
            'Content-Type': ct,
            'Content-Length': buf.length,
            'Cache-Control': 'public, max-age=3600'
        });
        return res.end(buf);
    } catch {
        return sendDefaultThumb(res);
    }
}

function buildMetaTags(base, id, payload) {
    const title = payload ? clipText(payload.title || 'Replay de osu!droid', 140) : 'Render no encontrado';
    const canonical = `${base}/watch/${id}`;
    const bits = [];
    if (payload) {
        if (payload.player) bits.push(payload.player);
        if (payload.mods) bits.push(payload.mods);
        if (payload.options) bits.push(`${payload.options.width}×${payload.options.height} @ ${payload.options.fps} fps`);
        if (payload.options?.skin) bits.push(`skin ${payload.options.skin}`);
        if (payload.size) bits.push(`${(Number(payload.size) / 1048576).toFixed(1)} MB`);
        bits.push('Render de Sengo para osu!droid');
    }
    const desc = clipText(bits.join(' · ') || 'Render de osu!droid en Sengo', 300);
    const image = `${base}/watch/${id}/thumb`;
    const video = payload?.has_video ? `${base}/watch/${id}/video` : '';
    const w = payload?.options?.width || 1280;
    const h = payload?.options?.height || 720;

    const tags = [
        '<meta property="og:site_name" content="Sengo Studio">',
        `<meta property="og:type" content="${video ? 'video.other' : 'website'}">`,
        `<meta property="og:title" content="${escapeHtml(title)}">`,
        `<meta property="og:description" content="${escapeHtml(desc)}">`,
        `<meta property="og:url" content="${escapeHtml(canonical)}">`,
        `<link rel="canonical" href="${escapeHtml(canonical)}">`,
        `<meta property="og:image" content="${escapeHtml(image)}">`,
        `<meta property="og:image:width" content="${video ? '1280' : '1200'}">`,
        `<meta property="og:image:height" content="${video ? '720' : '630'}">`,
        `<meta property="og:image:alt" content="${escapeHtml(title)}">`,
        '<meta name="theme-color" content="#151a2e">',
        `<meta name="twitter:card" content="${video ? 'player' : 'summary_large_image'}">`,
        `<meta name="twitter:title" content="${escapeHtml(title)}">`,
        `<meta name="twitter:description" content="${escapeHtml(desc)}">`,
        `<meta name="twitter:image" content="${escapeHtml(image)}">`
    ];
    if (video) {
        tags.push(
            `<meta property="og:video" content="${escapeHtml(video)}">`,
            `<meta property="og:video:url" content="${escapeHtml(video)}">`,
            `<meta property="og:video:secure_url" content="${escapeHtml(video)}">`,
            '<meta property="og:video:type" content="video/mp4">',
            `<meta property="og:video:width" content="${w}">`,
            `<meta property="og:video:height" content="${h}">`,
            `<meta name="twitter:player" content="${escapeHtml(`${base}/embed/${id}`)}">`,
            `<meta name="twitter:player:width" content="${w}">`,
            `<meta name="twitter:player:height" content="${h}">`
        );
    }
    return { title, desc, tags: tags.join('\n    ') };
}

function renderWatchHtml(req, id, payload, embed = false) {
    const base = getPublicBaseUrl(req);
    const { title, desc, tags } = buildMetaTags(base, id, payload);
    const safeTitle = escapeHtml(payload?.title || 'Render no encontrado');
    const safePlayer = payload?.player ? escapeHtml(payload.player) : '';
    const chipItems = [];
    if (payload?.options) {
        chipItems.push(`${payload.options.width}×${payload.options.height} @ ${payload.options.fps} fps`);
        if (payload.options.skin) chipItems.push(`skin ${payload.options.skin}`);
    }
    if (payload?.mods) chipItems.push(payload.mods);
    if (payload?.size) chipItems.push(`${(Number(payload.size) / 1048576).toFixed(1)} MB`);
    chipItems.push('Sengo');

    const chipsHtml = chipItems
        .map((c, idx) => `<span class="tag${payload?.mods && c === payload.mods ? ' tag-accent' : ''}${idx === chipItems.length - 1 ? '' : ''}">${escapeHtml(c)}</span>`)
        .join('');

    const w = payload?.options?.width || 1280;
    const hPx = payload?.options?.height || 720;
    const embedW = Math.min(w, 960);
    const embedH = Math.round((embedW * hPx) / w) + 72;
    const embedCode = payload?.urls?.embed
        ? `<iframe src="${payload.urls.embed}" width="${embedW}" height="${embedH}" style="border:0;max-width:100%" allowfullscreen title="${payload.title || 'Sengo'}"></iframe>`
        : '';

    const bodyContent = !payload
        ? `<section class="empty"><h1>Render no encontrado</h1><p class="muted">El enlace no existe, fue borrado o caducó.</p></section>`
        : !payload.has_video
            ? `<section class="empty"><h1>Vídeo no disponible</h1><p class="muted">Este render todavía no tiene un MP4 publicado o ya caducó.</p></section>`
            : `<section class="shell">
      <div class="stage">
        <video controls playsinline preload="metadata" poster="${escapeHtml(payload.urls.thumb)}" src="${escapeHtml(payload.urls.video)}" aria-label="Vídeo: ${safeTitle}"></video>
      </div>
      <div class="info">
        <div class="head">
          <div class="title-wrap">
            <h1>${safeTitle}</h1>
            ${safePlayer ? `<p class="player">${safePlayer}</p>` : ''}
          </div>
          ${embed ? '' : `<div class="actions">
            <a class="btn primary" href="${escapeHtml(payload.urls.download)}" download="sengo_${escapeHtml(String(id).slice(0, 8))}.mp4">Descargar MP4</a>
            <button type="button" class="btn" id="copy-link">Copiar enlace</button>
            <button type="button" class="btn" id="copy-embed">Copiar embed</button>
          </div>`}
        </div>
        <div class="chips">${chipsHtml}</div>
        ${embed ? '' : `<div class="footline"><span>Render hecho por Sengo en Discord</span><span>Enlace no listado</span></div>`}
      </div>
    </section>`;

    return `<!doctype html>
<html lang="es">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)} · Sengo</title>
    <meta name="description" content="${escapeHtml(desc)}">
    ${tags}
    <style>
        :root { --bg: #0f1320; --panel: #151a2e; --stage: #07090f; --ink: #eef2ff; --muted: #98a2c4; --rule: #252c47; --accent: #9fd6ff; }
        * { box-sizing: border-box; }
        html, body { margin: 0; padding: 0; background: var(--bg); color: var(--ink); font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; }
        body { min-height: 100vh; display: flex; flex-direction: column; }
        body[data-mode="embed"] { min-height: 0; background: var(--stage); }
        .topbar { display: flex; align-items: center; gap: 10px; padding: 14px 20px; border-bottom: 1px solid var(--rule); background: var(--panel); }
        .brand { color: var(--ink); font-weight: 700; text-decoration: none; letter-spacing: -0.01em; }
        main { width: min(100% - 32px, 1280px); margin: 24px auto 32px; flex: 1; }
        body[data-mode="embed"] main { width: 100%; margin: 0; }
        .shell { border: 1px solid var(--rule); background: var(--panel); border-radius: 10px; overflow: hidden; }
        body[data-mode="embed"] .shell { border: 0; border-radius: 0; }
        .stage { width: 100%; aspect-ratio: 16 / 9; background: var(--stage); display: grid; place-items: center; }
        video { width: 100%; height: 100%; display: block; object-fit: contain; background: var(--stage); }
        .info { padding: 18px 22px; display: grid; gap: 12px; }
        body[data-mode="embed"] .info { padding: 10px 14px; gap: 8px; }
        .head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
        .title-wrap { flex: 1 1 320px; min-width: 0; }
        h1 { margin: 0; font-size: clamp(1.2rem, 2.1vw, 1.75rem); line-height: 1.15; overflow-wrap: anywhere; }
        body[data-mode="embed"] h1 { font-size: 1.05rem; }
        .player { margin: 6px 0 0; color: var(--muted); font-size: 0.95rem; }
        .actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
        .btn { appearance: none; border: 1px solid var(--rule); background: #1c233d; color: var(--ink); padding: 8px 13px; border-radius: 7px; font-size: 0.875rem; font-weight: 500; text-decoration: none; cursor: pointer; }
        .btn:hover { border-color: var(--accent); }
        .btn.primary { background: var(--accent); color: #0c1220; border-color: var(--accent); font-weight: 600; }
        .chips { display: flex; gap: 6px; flex-wrap: wrap; }
        .tag { font-size: 0.78rem; color: var(--muted); border: 1px solid var(--rule); padding: 3px 8px; border-radius: 999px; }
        .tag-accent { color: var(--accent); border-color: rgba(159, 214, 255, 0.45); }
        .footline { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; color: var(--muted); font-size: 0.8rem; border-top: 1px solid var(--rule); padding-top: 10px; }
        .empty { border: 1px solid var(--rule); background: var(--panel); border-radius: 10px; padding: 32px; }
        .muted { color: var(--muted); }
        footer { width: min(100% - 32px, 1280px); margin: 0 auto 24px; color: var(--muted); font-size: 0.8rem; }
        .toast { position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%); background: #1c233d; color: var(--ink); border: 1px solid var(--accent); padding: 8px 14px; border-radius: 8px; font-size: 0.85rem; }
    </style>
</head>
<body data-mode="${embed ? 'embed' : 'watch'}">
    ${embed ? '' : '<header class="topbar"><span class="brand">Sengo</span><span class="tag tag-accent">watch</span></header>'}
    <main>${bodyContent}</main>
    ${embed ? '' : '<footer>Enlace no listado · render de osu!droid hecho con Sengo</footer>'}
    ${embed || !payload?.has_video ? '' : `<script>
        (function () {
            function toast(msg) {
                var el = document.createElement('div');
                el.className = 'toast';
                el.textContent = msg;
                document.body.appendChild(el);
                setTimeout(function () { el.remove(); }, 2500);
            }
            function copy(text, okMsg) {
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    navigator.clipboard.writeText(text).then(function () { toast(okMsg); }, function () { toast('No se pudo copiar'); });
                } else {
                    var ta = document.createElement('textarea');
                    ta.value = text;
                    document.body.appendChild(ta);
                    ta.select();
                    try { document.execCommand('copy'); toast(okMsg); } catch (e) { toast('No se pudo copiar'); }
                    ta.remove();
                }
            }
            var linkBtn = document.getElementById('copy-link');
            if (linkBtn) linkBtn.addEventListener('click', function () { copy(${JSON.stringify(payload.urls.watch).replace(/</g, '\\u003c')}, 'Enlace copiado'); });
            var embedBtn = document.getElementById('copy-embed');
            if (embedBtn) embedBtn.addEventListener('click', function () { copy(${JSON.stringify(embedCode).replace(/</g, '\\u003c')}, 'Código embed copiado'); });
        })();
    </script>`}
</body>
</html>`;
}

/**
 * Intenta manejar rutas públicas /watch/*, /embed/* y /api/watch/*.
 * Devuelve true si la petición fue atendida.
 */
async function handleWatchRequest(req, res, pathname) {
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') return false;

    const mWatch = /^\/watch\/([0-9a-fA-F-]{36})(?:\/(video|thumb))?$/.exec(pathname || '');
    const mEmbed = /^\/embed\/([0-9a-fA-F-]{36})$/.exec(pathname || '');
    const mApi = /^\/api\/watch\/([0-9a-fA-F-]{36})$/.exec(pathname || '');
    if (!mWatch && !mEmbed && !mApi) return false;

    const ip = getClientIp(req);

    if (mApi) {
        if (method !== 'GET') return false;
        const retry = checkRate(`watch:${ip}`, 900);
        if (retry) {
            sendJson(res, 429, { error: 'demasiadas peticiones, espera un poco', retry_after: retry });
            return true;
        }
        const payload = await getWatchData(mApi[1], getPublicBaseUrl(req));
        if (!payload) sendJson(res, 404, { error: 'render no encontrado' });
        else sendJson(res, 200, payload, { 'Cache-Control': 'public, max-age=15' });
        return true;
    }

    if (mWatch && mWatch[2] === 'video') {
        const retry = checkRate(`watch-video:${ip}`, 4000);
        if (retry) {
            sendText(res, 429, 'demasiadas peticiones');
            return true;
        }
        await serveVideo(req, res, mWatch[1]);
        return true;
    }

    if (mWatch && mWatch[2] === 'thumb') {
        const retry = checkRate(`watch:${ip}`, 900);
        if (retry) {
            sendText(res, 429, 'demasiadas peticiones');
            return true;
        }
        await serveThumb(req, res, mWatch[1]);
        return true;
    }

    const id = mEmbed ? mEmbed[1] : mWatch[1];
    const embed = !!mEmbed;
    const retry = checkRate(`watch:${ip}`, 900);
    if (retry) {
        sendText(res, 429, 'demasiadas peticiones');
        return true;
    }
    const payload = await getWatchData(id, getPublicBaseUrl(req));
    const html = renderWatchHtml(req, id, payload, embed);
    res.writeHead(payload ? 200 : 404, {
        ...BASE_HEADERS,
        ...(embed ? {} : { 'X-Frame-Options': 'DENY' }),
        'Content-Security-Policy': embed ? CSP_EMBED : CSP_HTML,
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache'
    });
    res.end(method === 'HEAD' ? undefined : html);
    return true;
}

module.exports = {
    handleWatchRequest,
    getWatchData,
    renderWatchHtml,
    getPublicBaseUrl,
    driveIdFromJob
};
