// services/studioR2Quota.js
// Monitor y guardia de cuota gratuita de Cloudflare R2 para Sengo Studio.
// Límites gratuitos: 10 GB almacenamiento, 1M ops Clase A/mes, 10M ops Clase B/mes, egress $0.

const FREE_TIER_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB
const SOFT_WARN_RATIO = 0.75; // 7.5 GiB -> avisar al owner
const HARD_CAP_RATIO = 0.85;  // 8.5 GiB -> bloquear nuevas subidas para no facturar
const DEFAULT_BUCKET = 'sengo-studio';
const CACHE_TTL_MS = 5 * 60 * 1000;
const WARN_COOLDOWN_MS = 6 * 60 * 60 * 1000;

let cachedStatus = null;
let cachedAt = 0;
let lastWarnAt = 0;

function getR2QuotaConfig() {
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || '';
    const apiToken = process.env.CLOUDFLARE_API_TOKEN || '';
    const bucket = process.env.R2_BUCKET_NAME || DEFAULT_BUCKET;
    const publicBaseUrl = process.env.R2_PUBLIC_URL || '';
    return {
        enabled: Boolean(accountId && apiToken && bucket),
        accountId,
        apiToken,
        bucket,
        publicBaseUrl
    };
}

/**
 * Consulta el uso real del bucket R2 en la API de Cloudflare (con caché de 5 min).
 * @param {object} [opts]
 * @param {boolean} [opts.force=false]
 */
async function getR2UsageStatus({ force = false } = {}) {
    const cfg = getR2QuotaConfig();
    if (!cfg.enabled) {
        return { configured: false, ok: false, reason: 'missing_cloudflare_env' };
    }

    if (!force && cachedStatus && (Date.now() - cachedAt < CACHE_TTL_MS)) {
        return cachedStatus;
    }

    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/r2/buckets/${encodeURIComponent(cfg.bucket)}/usage`;
    const res = await fetch(url, {
        method: 'GET',
        headers: {
            Authorization: `Bearer ${cfg.apiToken}`,
            'Content-Type': 'application/json'
        },
        signal: AbortSignal.timeout(8000)
    });

    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
        const msg = json?.errors?.[0]?.message || `HTTP ${res.status}`;
        return { configured: true, ok: false, reason: msg };
    }

    const r = json.result || {};
    const payloadBytes = Number(r.payloadSize || 0) + Number(r.infrequentAccessPayloadSize || 0);
    const metadataBytes = Number(r.metadataSize || 0) + Number(r.infrequentAccessMetadataSize || 0);
    const totalBytes = payloadBytes + metadataBytes;
    const objectCount = Number(r.objectCount || 0) + Number(r.infrequentAccessObjectCount || 0);
    const ratio = totalBytes / FREE_TIER_BYTES;

    const status = {
        configured: true,
        ok: true,
        bucket: cfg.bucket,
        totalBytes,
        payloadBytes,
        metadataBytes,
        objectCount,
        freeTierBytes: FREE_TIER_BYTES,
        softLimitBytes: Math.round(FREE_TIER_BYTES * SOFT_WARN_RATIO),
        hardLimitBytes: Math.round(FREE_TIER_BYTES * HARD_CAP_RATIO),
        pctUsed: Number((ratio * 100).toFixed(2)),
        overSoftLimit: ratio >= SOFT_WARN_RATIO,
        overHardLimit: ratio >= HARD_CAP_RATIO,
        updatedAt: new Date().toISOString()
    };

    cachedStatus = status;
    cachedAt = Date.now();
    return status;
}

/**
 * Comprueba si cabe un archivo de `incomingBytes` sin superar el tope seguro (8.5 GiB).
 * Si supera el aviso (7.5 GiB) y se pasa `discordClient`, envía un DM al OWNER_ID (con cooldown).
 */
async function canUploadToR2(incomingBytes = 0, { discordClient = null } = {}) {
    const status = await getR2UsageStatus();
    if (!status.ok) {
        return { allowed: false, reason: status.reason || 'r2_unavailable', status };
    }

    const projectedBytes = status.totalBytes + Math.max(0, Number(incomingBytes) || 0);
    const projectedRatio = projectedBytes / FREE_TIER_BYTES;
    const allowed = projectedRatio < HARD_CAP_RATIO;

    if (discordClient && (status.overSoftLimit || !allowed) && (Date.now() - lastWarnAt > WARN_COOLDOWN_MS)) {
        lastWarnAt = Date.now();
        const ownerId = process.env.OWNER_ID;
        if (ownerId) {
            const gbNow = (status.totalBytes / 1073741824).toFixed(2);
            const gbProj = (projectedBytes / 1073741824).toFixed(2);
            const level = allowed ? '⚠️ **Aviso de cuota R2**' : '🛑 **Tope seguro R2 alcanzado (subida bloqueada)**';
            const msg = `${level}\nBucket: \`${status.bucket}\`\nUso actual: **${gbNow} GiB / 10.00 GiB** (${status.pctUsed}%)\nProyectado: **${gbProj} GiB** (${(projectedRatio * 100).toFixed(1)}%)`;
            discordClient.users.fetch(ownerId)
                .then(u => u.send(msg))
                .catch(() => {});
        }
    }

    return {
        allowed,
        projectedBytes,
        projectedPct: Number((projectedRatio * 100).toFixed(2)),
        reason: allowed ? 'ok' : 'r2_hard_cap_reached',
        status
    };
}

module.exports = {
    FREE_TIER_BYTES,
    SOFT_WARN_RATIO,
    HARD_CAP_RATIO,
    getR2QuotaConfig,
    getR2UsageStatus,
    canUploadToR2
};
