// services/studioDrive.js
// Cliente ligero de Google Drive privado para skins de Sengo Studio (sin permisos públicos).
// Portado de worker/worker.js con semáforo de concurrencia para cuidar la RAM en Wispbyte.

const crypto = require('crypto');
const fs = require('fs');

const GDRIVE_API = 'https://www.googleapis.com/drive/v3';
const GDRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const MAX_CONCURRENCY = Math.max(1, Math.min(2, Number(process.env.STUDIO_DRIVE_CONCURRENCY || 2)));
const MAX_SKIN_BYTES = Math.min(25, Math.max(5, Number(process.env.STUDIO_MAX_SKIN_MB || 25))) * 1024 * 1024;

let tokenCache = { value: '', exp: 0 };
let activeOps = 0;
const waitQueue = [];

function getConfig() {
    let email = process.env.GDRIVE_CLIENT_EMAIL || '';
    let key = (process.env.GDRIVE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
    const scFile = process.env.GDRIVE_SERVICE_ACCOUNT_FILE || '';
    if ((!email || !key) && scFile && fs.existsSync(scFile)) {
        try {
            const j = JSON.parse(fs.readFileSync(scFile, 'utf8'));
            email = email || j.client_email || '';
            key = key || j.private_key || '';
        } catch (err) {
            console.warn('[StudioDrive] No se pudo leer GDRIVE_SERVICE_ACCOUNT_FILE:', err.message);
        }
    }
    const clientId = process.env.GDRIVE_CLIENT_ID || '';
    const clientSecret = process.env.GDRIVE_CLIENT_SECRET || '';
    const refreshToken = process.env.GDRIVE_REFRESH_TOKEN || '';
    const hasOAuth = !!(clientId && clientSecret && refreshToken);
    const hasSA = !!(email && key);
    return {
        enabled: hasOAuth || hasSA,
        hasOAuth,
        hasSA,
        email,
        key,
        clientId,
        clientSecret,
        refreshToken,
        skinsFolderId: process.env.GDRIVE_SKINS_FOLDER_ID || process.env.GDRIVE_FOLDER_ID || ''
    };
}

function isDriveConfigured() {
    return getConfig().enabled;
}

async function withSemaphore(fn) {
    if (activeOps >= MAX_CONCURRENCY) {
        await new Promise((resolve) => waitQueue.push(resolve));
    }
    activeOps++;
    try {
        return await fn();
    } finally {
        activeOps--;
        const next = waitQueue.shift();
        if (next) next();
    }
}

async function getAccessToken() {
    const cfg = getConfig();
    if (!cfg.enabled) throw new Error('Google Drive no está configurado en el servidor');
    if (tokenCache.value && Date.now() < tokenCache.exp - 60000) return tokenCache.value;
    const scope = 'https://www.googleapis.com/auth/drive';
    let body;
    if (cfg.hasOAuth) {
        body = new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: cfg.clientId,
            client_secret: cfg.clientSecret,
            refresh_token: cfg.refreshToken
        });
    } else {
        const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
        const now = Math.floor(Date.now() / 1000);
        const unsigned = `${b64u({ alg: 'RS256', typ: 'JWT' })}.${b64u({
            iss: cfg.email,
            scope,
            aud: 'https://oauth2.googleapis.com/token',
            iat: now,
            exp: now + 3600
        })}`;
        const signer = crypto.createSign('RSA-SHA256');
        signer.update(unsigned);
        signer.end();
        const sig = signer.sign(cfg.key).toString('base64url');
        body = new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: `${unsigned}.${sig}`
        });
    }
    const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new Error(`Token de Drive falló (${res.status}): ${text.slice(0, 200)}`);
    const j = JSON.parse(text);
    tokenCache = { value: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
    return tokenCache.value;
}

/**
 * Sube un buffer de skin (.osk/.zip) a Drive en modo PRIVADO (sin permisos públicos).
 * @returns {Promise<{ id: string }>}
 */
async function uploadPrivateSkin(buffer, name) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('buffer de skin vacío');
    if (buffer.length > MAX_SKIN_BYTES) throw new Error(`la skin excede el tope de ${Math.round(MAX_SKIN_BYTES / 1048576)} MB`);
    return withSemaphore(async () => {
        const cfg = getConfig();
        const token = await getAccessToken();
        const meta = { name };
        if (cfg.skinsFolderId) meta.parents = [cfg.skinsFolderId];

        const init = await fetch(`${GDRIVE_UPLOAD_API}/files?uploadType=resumable&supportsAllDrives=true&fields=id`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json; charset=UTF-8',
                'X-Upload-Content-Type': 'application/zip',
                'X-Upload-Content-Length': String(buffer.length)
            },
            body: JSON.stringify(meta)
        });
        if (!init.ok) {
            throw new Error(`Inicio de subida privada a Drive falló (${init.status}): ${(await init.text().catch(() => '')).slice(0, 200)}`);
        }
        const loc = init.headers.get('location');
        if (!loc) throw new Error('Drive no devolvió Location');

        const put = await fetch(loc, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/zip', 'Content-Length': String(buffer.length) },
            body: buffer
        });
        const putText = await put.text().catch(() => '');
        if (!put.ok) throw new Error(`Subida privada a Drive falló (${put.status}): ${putText.slice(0, 200)}`);
        let id = '';
        try {
            id = JSON.parse(putText).id || '';
        } catch {
            id = '';
        }
        if (!id) throw new Error('Drive no devolvió el id de la skin subida');
        return { id };
    });
}

async function downloadFromDrive(fileId, maxBytes = MAX_SKIN_BYTES) {
    return withSemaphore(async () => {
        const token = await getAccessToken();
        const res = await fetch(`${GDRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(60000)
        });
        if (!res.ok) throw new Error(`Descarga privada de Drive falló (${res.status})`);
        const chunks = [];
        let size = 0;
        for await (const chunk of res.body) {
            const b = Buffer.from(chunk);
            size += b.length;
            if (size > maxBytes) {
                res.body.cancel().catch(() => {});
                throw new Error('Archivo demasiado grande');
            }
            chunks.push(b);
        }
        return Buffer.concat(chunks);
    });
}

async function deleteFromDrive(fileId) {
    if (!fileId || !isDriveConfigured()) return false;
    try {
        const token = await getAccessToken();
        const res = await fetch(`${GDRIVE_API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` }
        });
        return res.ok;
    } catch {
        return false;
    }
}

module.exports = {
    MAX_SKIN_BYTES,
    isDriveConfigured,
    uploadPrivateSkin,
    downloadFromDrive,
    deleteFromDrive
};
