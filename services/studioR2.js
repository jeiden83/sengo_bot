// services/studioR2.js
// Cliente ligero de Cloudflare R2 con guardia de cuota gratuita (10 GiB) y fallback automático a Drive.
// Usa directamente la API REST de Cloudflare con CLOUDFLARE_API_TOKEN (0 dependencias externas).

const { getR2QuotaConfig, canUploadToR2 } = require('./studioR2Quota.js');

/**
 * Construye la URL pública de un objeto en R2 (si R2_PUBLIC_URL está configurada).
 * @param {string} key
 * @returns {string|null}
 */
function getR2PublicUrl(key) {
    const cfg = getR2QuotaConfig();
    if (!cfg.publicBaseUrl || !key) return null;
    const base = cfg.publicBaseUrl.replace(/\/+$/, '');
    const cleanKey = String(key).replace(/^\/+/, '');
    return `${base}/${cleanKey}`;
}

/**
 * Determina si una URL apunta a un bucket público de Cloudflare R2.
 * @param {string|null} url
 */
function isR2PublicUrl(url) {
    if (!url || typeof url !== 'string') return false;
    try {
        const u = new URL(url);
        if (u.protocol !== 'https:') return false;
        if (u.hostname.endsWith('.r2.dev')) return true;
        const cfg = getR2QuotaConfig();
        if (cfg.publicBaseUrl) {
            return u.host === new URL(cfg.publicBaseUrl).host;
        }
        return false;
    } catch {
        return false;
    }
}

/**
 * Sube un archivo a R2 verificando primero el tope gratuito seguro (8.5 GiB).
 * Si no cabe o R2 falla, devuelve `{ ok: false, fallback: 'drive', reason }` para hacer fallback híbrido.
 * @param {string} key - Ruta del objeto (ej: 'renders/<jobId>/video.mp4').
 * @param {Buffer|Uint8Array} body - Contenido del archivo.
 * @param {object} [opts]
 * @param {string} [opts.contentType='application/octet-stream']
 * @param {number} [opts.sizeBytes]
 * @param {object|null} [opts.discordClient=null]
 */
async function uploadToR2(key, body, { contentType = 'application/octet-stream', sizeBytes, discordClient = null } = {}) {
    const cfg = getR2QuotaConfig();
    if (!cfg.enabled) {
        return { ok: false, fallback: 'drive', reason: 'r2_not_configured' };
    }

    const bytes = Number.isFinite(sizeBytes)
        ? sizeBytes
        : (body && typeof body.byteLength === 'number' ? body.byteLength : 0);

    const quota = await canUploadToR2(bytes, { discordClient });
    if (!quota.allowed) {
        return {
            ok: false,
            fallback: 'drive',
            reason: quota.reason || 'r2_hard_cap_reached',
            quota: quota.status
        };
    }

    const cleanKey = String(key).replace(/^\/+/, '');
    const encodedKey = cleanKey.split('/').map(encodeURIComponent).join('/');
    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/r2/buckets/${encodeURIComponent(cfg.bucket)}/objects/${encodedKey}`;

    try {
        const res = await fetch(url, {
            method: 'PUT',
            headers: {
                Authorization: `Bearer ${cfg.apiToken}`,
                'Content-Type': contentType
            },
            body,
            signal: AbortSignal.timeout(120000)
        });
        if (!res.ok) {
            const txt = await res.text().catch(() => '');
            return {
                ok: false,
                fallback: 'drive',
                reason: `r2_http_${res.status}: ${txt.slice(0, 120)}`
            };
        }
        return {
            ok: true,
            storage: 'r2',
            key: cleanKey,
            publicUrl: getR2PublicUrl(cleanKey),
            quota: quota.status
        };
    } catch (err) {
        return {
            ok: false,
            fallback: 'drive',
            reason: `r2_upload_error: ${err.message || err}`
        };
    }
}

/**
 * Elimina un objeto del bucket R2.
 * @param {string} key
 */
async function deleteFromR2(key) {
    const cfg = getR2QuotaConfig();
    if (!cfg.enabled || !key) return { ok: false, reason: 'r2_not_configured' };

    const cleanKey = String(key).replace(/^\/+/, '');
    const encodedKey = cleanKey.split('/').map(encodeURIComponent).join('/');
    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/r2/buckets/${encodeURIComponent(cfg.bucket)}/objects/${encodedKey}`;

    const res = await fetch(url, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${cfg.apiToken}` },
        signal: AbortSignal.timeout(15000)
    });
    return { ok: res.ok, status: res.status };
}

module.exports = {
    getR2PublicUrl,
    isR2PublicUrl,
    uploadToR2,
    deleteFromR2
};
