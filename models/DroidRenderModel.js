// models/DroidRenderModel.js
// Cola de renders de osu!droid: el bot sube el replay (.odr/.edr) a Supabase Storage y crea
// un job en `droid_render_jobs`. Un worker local (worker/worker.js del proyecto del renderer)
// lo reclama, renderiza el MP4 y lo sube al mismo bucket. El bot hace polling del job y
// genera una URL firmada para entregar el vídeo en Discord.

const crypto = require('crypto');
const { getSupabaseClient } = require('../db/database.js');
const colabDirect = require('../services/colabDirectService.js');

const TABLE = 'droid_render_jobs';
const BUCKET = 'bot_db';
const REPLAY_PREFIX = 'droid_renders/replays';
const VIDEO_PREFIX = 'droid_renders/videos';

const DISPATCH_THROTTLE_MS = 20 * 1000;
let _lastDispatchAt = 0;

// Al arrancar el bot (ej. tras un reinicio de Wispbyte), revisar y apagar GPUs de Colab huérfanas.
colabDirect.startOrphanReaper();

/** Fallback a GitHub Actions (`cloud-dispatch.yml` -> Kaggle T4 x2 / Colab CLI). */
function triggerGitHubActionsFallback() {
    const token = process.env.CLOUD_DISPATCH_GITHUB_TOKEN || '';
    if (!token) return;
    const repo = process.env.CLOUD_DISPATCH_REPO || 'jeiden83/sengo-droidrender';
    const workflow = process.env.CLOUD_DISPATCH_WORKFLOW || 'cloud-dispatch.yml';
    const ref = process.env.CLOUD_DISPATCH_REF || 'main';

    (async () => {
        try {
            const supabase = getSupabaseClient();
            if (supabase) {
                const cutoff = new Date(Date.now() - 90 * 1000).toISOString();
                const { data } = await supabase
                    .from('studio_workers')
                    .select('worker_name')
                    .gte('last_seen', cutoff)
                    .limit(1);
                if (Array.isArray(data) && data.length > 0) return;
            }
            const res = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    Accept: 'application/vnd.github+json',
                    'Content-Type': 'application/json',
                    'User-Agent': 'sengo-bot-cloud-dispatch'
                },
                body: JSON.stringify({ ref })
            });
            if (!res.ok) {
                const body = await res.text().catch(() => '');
                console.warn(`[DroidRenderModel] cloud-dispatch HTTP ${res.status}: ${body.slice(0, 200)}`);
            }
        } catch (err) {
            console.warn('[DroidRenderModel] cloud-dispatch error:', err.message || err);
        }
    })();
}

/**
 * Dispara bajo demanda un worker GPU en la nube cuando no hay ningún worker activo.
 * Prioridad 1: Colab T4 directo en Node.js (~5–10 s arranque, con reaper anti-huérfanos).
 * Fallback: GitHub Actions `cloud-dispatch.yml` (Kaggle T4 x2).
 */
function triggerCloudDispatch() {
    const now = Date.now();
    if (now - _lastDispatchAt < DISPATCH_THROTTLE_MS) return;
    _lastDispatchAt = now;

    if (colabDirect.triggerDirectColab({ onFallback: triggerGitHubActionsFallback })) {
        return;
    }
    triggerGitHubActionsFallback();
}

/**
 * Crea un job de render de osu!droid.
 * @param {object} params
 * @param {string} params.discordId
 * @param {string} params.channelId
 * @param {string} [params.guildId]
 * @param {Buffer} params.replayBuffer Contenido del .odr/.edr
 * @param {string} params.replayName Nombre original del archivo
 * @param {object} [params.options] { width, height, fps, skin, preset: {...} }
 * @param {string} [params.locale]
 * @returns {Promise<object>} fila del job creado
 */
async function createJob({ discordId, channelId, guildId, replayBuffer, replayName, options = {}, locale = 'es' }) {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error('Base de datos no disponible');

    const id = crypto.randomUUID();
    const ext = /\.edr$/i.test(replayName || '') ? 'edr' : 'odr';
    const replayPath = `${REPLAY_PREFIX}/${id}.${ext}`;

    const up = await supabase.storage
        .from(BUCKET)
        .upload(replayPath, replayBuffer, { contentType: 'application/octet-stream', upsert: true });
    if (up.error) {
        throw new Error(`No se pudo subir el replay: ${up.error.message}`);
    }

    const { data, error } = await supabase
        .from(TABLE)
        .insert({
            id,
            status: 'queued',
            stage: 'queued',
            progress: 0,
            discord_id: discordId || null,
            channel_id: channelId || null,
            guild_id: guildId || null,
            locale: locale || 'es',
            replay_name: replayName || `replay.${ext}`,
            replay_path: replayPath,
            options
        })
        .select()
        .single();

    if (error) {
        await supabase.storage.from(BUCKET).remove([replayPath]).catch(() => {});
        throw new Error(`No se pudo crear el trabajo de render: ${error.message}`);
    }

    triggerCloudDispatch();
    return data;
}

/**
 * Crea un job en `droid_render_jobs` reutilizando un replay ya subido en Storage (ej. Sengo Studio).
 * @param {object} params
 */
async function createJobFromReplayPath({
    discordId = null,
    channelId = null,
    guildId = null,
    replayPath,
    replayName,
    options = {},
    locale = 'es',
    source = 'studio',
    studioReplayId = null,
    studioOwnerId = null,
    version = null,
    presetName = null
}) {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error('Base de datos no disponible');
    if (!replayPath) throw new Error('replayPath requerido');

    const id = crypto.randomUUID();
    const { data, error } = await supabase
        .from(TABLE)
        .insert({
            id,
            status: 'queued',
            stage: 'queued',
            progress: 0,
            discord_id: discordId || null,
            channel_id: channelId || null,
            guild_id: guildId || null,
            locale: locale || 'es',
            replay_name: replayName || 'replay.odr',
            replay_path: replayPath,
            options,
            source: source || 'studio',
            studio_replay_id: studioReplayId || null,
            studio_owner_id: studioOwnerId || null,
            version: version || null,
            preset_name: presetName || null
        })
        .select()
        .single();

    if (error) {
        throw new Error(`No se pudo crear el trabajo de render: ${error.message}`);
    }
    triggerCloudDispatch();
    return data;
}

/**
 * Lee el estado actual de un job.
 * @param {string} id
 */
async function getJob(id) {
    const supabase = getSupabaseClient();
    if (!supabase || !id) return null;
    const { data, error } = await supabase.from(TABLE).select('*').eq('id', id).maybeSingle();
    if (error) {
        console.error('[DroidRenderModel] Error al leer job:', error.message);
        return null;
    }
    return data;
}

/**
 * Cuenta cuántos jobs 'queued' hay por delante de uno (para mostrar la posición en cola).
 * @param {object} job
 * @returns {Promise<number>} 0 = siguiente
 */
async function getQueueAhead(job) {
    const supabase = getSupabaseClient();
    if (!supabase || !job?.created_at) return 0;
    try {
        const { count, error } = await supabase
            .from(TABLE)
            .select('id', { count: 'exact', head: true })
            .eq('status', 'queued')
            .lt('created_at', job.created_at);
        if (error) return 0;
        return count || 0;
    } catch {
        return 0;
    }
}

/**
 * Obtiene una URL pública/firmada del vídeo de un job terminado.
 * @param {object} job
 * @param {number} [expiresSeconds]
 * @returns {Promise<string|null>}
 */
async function getVideoUrl(job, expiresSeconds = 60 * 60 * 24 * 14) {
    if (!job) return null;
    if (job.video_url) return job.video_url;
    if (!job.video_path) return null;
    const supabase = getSupabaseClient();
    if (!supabase) return null;
    const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(job.video_path, expiresSeconds);
    if (error || !data?.signedUrl) {
        console.error('[DroidRenderModel] Error al firmar la URL del vídeo:', error?.message || 'sin URL');
        return null;
    }
    return data.signedUrl;
}

/**
 * Borra el replay subido (libera espacio en Storage una vez procesado).
 * @param {object} job
 */
async function removeReplay(job) {
    const supabase = getSupabaseClient();
    if (!supabase || !job?.replay_path) return;
    try {
        await supabase.storage.from(BUCKET).remove([job.replay_path]);
    } catch (err) {
        console.warn('[DroidRenderModel] No se pudo borrar el replay:', err.message || err);
    }
}

/**
 * Cancela jobs que lleven demasiado en cola/procesando (limpieza manual opcional).
 * @param {string} id
 * @param {string} [reason]
 */
async function cancelJob(id, reason = 'cancelado') {
    const supabase = getSupabaseClient();
    if (!supabase || !id) return;
    try {
        await supabase
            .from(TABLE)
            .update({ status: 'error', stage: 'error', error: reason, finished_at: new Date().toISOString(), updated_at: new Date().toISOString() })
            .eq('id', id)
            .in('status', ['queued', 'processing']);
    } catch (err) {
        console.warn('[DroidRenderModel] Error al cancelar job:', err.message || err);
    }
}

/**
 * Limpia y formatea `replay_mods` devolviendo solo los acrónimos válidos (ej. "HD FL PR") o null.
 * Protege contra dumps multilínea o texto de debug del worker (ej. "[] (cs_rate=1)\nplayer: ...").
 * @param {string|string[]|null|undefined} raw
 * @returns {string|null}
 */
function formatReplayMods(raw) {
    if (raw == null) return null;
    let tokens = null;
    if (Array.isArray(raw)) {
        tokens = raw.map((x) => String(x).trim());
    } else {
        const firstLine = String(raw).split(/\r?\n/, 1)[0].trim();
        if (!firstLine) return null;
        const bracketMatch = firstLine.match(/^\[([^\]]*)\]/);
        if (bracketMatch) {
            const inner = bracketMatch[1].trim();
            if (!inner) return null;
            tokens = inner.replace(/["']/g, '').split(/[,\s]+/).filter(Boolean);
        } else {
            if (/[|=]|\b(?:player|score|combo|cursores)\s*:/i.test(firstLine)) return null;
            const cleaned = firstLine.replace(/\([^)]*\)/g, '').replace(/["']/g, '').trim();
            if (!cleaned) return null;
            tokens = cleaned.split(/[,\s]+/).filter(Boolean);
        }
    }
    const valid = [];
    for (const tok of tokens) {
        const t = tok.trim();
        if (!t) continue;
        if (/^[A-Za-z][A-Za-z0-9]{1,3}$/.test(t)) {
            valid.push(t.toUpperCase());
        } else if (/^\d+(?:\.\d+)?x$/i.test(t)) {
            valid.push(t.toLowerCase());
        } else {
            return null;
        }
        if (valid.length >= 12) break;
    }
    return valid.length ? valid.join(' ') : null;
}

module.exports = {
    TABLE,
    BUCKET,
    VIDEO_PREFIX,
    createJob,
    createJobFromReplayPath,
    getJob,
    getQueueAhead,
    getVideoUrl,
    removeReplay,
    cancelJob,
    formatReplayMods
};
