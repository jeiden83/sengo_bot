const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec, spawn } = require('child_process');
const axios = require('axios');
const sharp = require('sharp');
const Logger = require('../../utils/logger.js');
const { EmbedBuilder, ActivityType } = require('discord.js');
const url = require('url');
const { safeFetchBuffer } = require('../../utils/safeHttp.js');
const { getRedirectUri, getAuthUrl, verifyAuthState, exchangeCode, fetchOsuMe } = require('../../utils/osuAuth.js');
const { getOsuUser, getUserTopScores } = require('../utils/osu.js');
const OsuUserModel = require('../../models/OsuUserModel.js');
const OsuScoreModel = require('../../models/OsuScoreModel.js');
const { osuApiQueue } = require('../../utils/OsuApiQueue.js');
const { getWebhookChannels } = require('../../db/database.js');
const { handleWatchRequest } = require('../../services/watchService.js');
const { handleStudioRequest, handleStudioOAuthCallback } = require('../../services/studioWebService.js');

// Caché en memoria para plantillas estáticas de Sengo Card / Mapper Studio
const TEMPLATE_CACHE = new Map();
function getCachedStaticFile(relativePath, mimeType) {
    let cached = TEMPLATE_CACHE.get(relativePath);
    if (!cached) {
        const fullPath = path.join(process.cwd(), relativePath);
        if (fs.existsSync(fullPath)) {
            cached = fs.readFileSync(fullPath);
            TEMPLATE_CACHE.set(relativePath, cached);
        }
    }
    return cached;
}

async function fetchPinnedScore(userId, topScores, mode = 'osu') {
    return OsuScoreModel.fetchPinnedScore(userId, topScores, mode, 'bancho');
}

const crypto = require('crypto');

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function timingSafeStrEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Extrae un parámetro de query asegurando que sea string escalar (rechaza arrays ?a=1&a=2).
 * Devuelve null si el parámetro vino repetido como array.
 */
function scalarQuery(val, fallback = '') {
    if (Array.isArray(val)) return null;
    if (val === undefined || val === null) return fallback;
    return String(val);
}

function getWebhookClientIp(req) {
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

const webhookRateBuckets = new Map();
const MAX_WEBHOOK_RATE_BUCKETS = 3000;
function checkWebhookRate(key, limit, windowMs = 60 * 1000) {
    const now = Date.now();
    if (webhookRateBuckets.size >= MAX_WEBHOOK_RATE_BUCKETS) {
        for (const [k, v] of webhookRateBuckets) {
            if (v.resetAt <= now) webhookRateBuckets.delete(k);
        }
        // Eviction FIFO si sigue lleno bajo ataque de IPs únicas
        while (webhookRateBuckets.size >= MAX_WEBHOOK_RATE_BUCKETS) {
            const oldestKey = webhookRateBuckets.keys().next().value;
            if (!oldestKey) break;
            webhookRateBuckets.delete(oldestKey);
        }
    }
    let b = webhookRateBuckets.get(key);
    if (!b || b.resetAt <= now) {
        b = { count: 0, resetAt: now + windowMs };
        webhookRateBuckets.set(key, b);
    }
    b.count++;
    return b.count > limit ? Math.max(1, Math.ceil((b.resetAt - now) / 1000)) : 0;
}

const processedGithubDeliveries = new Map(); // deliveryId -> expiresAt
const GITHUB_DELIVERY_TTL_MS = 60 * 60 * 1000;
const MAX_INFLIGHT_CARD_REQUESTS = 30;
const ALLOWED_CARD_MODES = new Set(['osu', 'taiko', 'fruits', 'mania', 'catch', 'ctb']);
const ALLOWED_CARD_PRESETS = new Set([
    'standard', 'compact', 'single_row', 'single_row_play', 'single_row_all', 'ultra', 'mini_card'
]);

function isAuthorizedAdminRequest(req, parsedUrl, config) {
    const expectedToken = process.env.SHUTDOWN_TOKEN || (config && config.OSU_CLIENT_SECRET) || process.env.OSU_CLIENT_SECRET;
    if (!expectedToken || typeof expectedToken !== 'string' || !expectedToken.trim()) {
        return false;
    }
    // Seguridad (SEC-09): aceptar token admin únicamente por cabecera (nunca en query string)
    const providedToken = req.headers['authorization'] || req.headers['x-admin-token'];
    if (!providedToken || typeof providedToken !== 'string') {
        return false;
    }
    return timingSafeStrEqual(providedToken, expectedToken);
}

function readRequestBodyWithLimit(req, maxBytes = 2 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let totalBytes = 0;
        let aborted = false;

        req.on('data', (chunk) => {
            if (aborted) return;
            totalBytes += chunk.length;
            if (totalBytes > maxBytes) {
                aborted = true;
                const err = new Error('Payload Too Large');
                err.statusCode = 413;
                reject(err);
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });

        req.on('end', () => {
            if (!aborted) {
                resolve(Buffer.concat(chunks).toString('utf8'));
            }
        });

        req.on('error', (err) => {
            if (!aborted) reject(err);
        });
    });
}

/**
 * Intenta obtener estadísticas del push usando la API pública de GitHub.
 */
async function fetchGithubStats(repoName, before, after) {
    if (!repoName || !/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(repoName)) {
        return null;
    }
    const headers = { 'User-Agent': 'Sengo-Discord-Webhook' };
    if (process.env.GITHUB_TOKEN) {
        headers['Authorization'] = `token ${process.env.GITHUB_TOKEN}`;
    }

    if (!before || !after || before === '0000000000000000000000000000000000000000') {
        // Si no hay commit anterior (nueva rama), podemos intentar traer las estadísticas del último commit
        if (after && after !== '0000000000000000000000000000000000000000') {
            try {
                const res = await fetch(`https://api.github.com/repos/${repoName}/commits/${after}`, { headers });
                if (res.ok) {
                    const data = await res.json();
                    return {
                        additions: data.stats?.additions || 0,
                        deletions: data.stats?.deletions || 0,
                        filesChanged: data.files?.length || 0
                    };
                }
            } catch (err) {
                console.error("Error al obtener stats del commit único de GitHub:", err);
            }
        }
        return null;
    }

    try {
        const res = await fetch(`https://api.github.com/repos/${repoName}/compare/${before}...${after}`, { headers });
        if (res.ok) {
            const data = await res.json();
            let additions = 0;
            let deletions = 0;
            let filesChanged = 0;
            if (data.files && Array.isArray(data.files)) {
                filesChanged = data.files.length;
                data.files.forEach(f => {
                    additions += f.additions || 0;
                    deletions += f.deletions || 0;
                });
            }
            return { additions, deletions, filesChanged };
        }
    } catch (err) {
        console.error("Error al comparar commits en la API de GitHub:", err);
    }
    return null;
}

let serverInstance = null;
let ngrokProcess = null;
let isReconnectingDiscord = false;
let consecutiveUnhealthyChecks = 0;
let watchdogInterval = null;
const inFlightCardRequests = new Map();

/**
 * Autorecuperación proactiva del cliente Discord ante sockets zombie o desconexiones silenciosas.
 */
async function forceDiscordReconnect(client, config, reason = "Socket zombie detectado") {
    if (isReconnectingDiscord) return;
    isReconnectingDiscord = true;
    Logger.system(`[DISCORD-WATCHDOG] ⚠️ ${reason}. Ejecutando autorecuperación del cliente Discord...`);

    const { setBotPresence } = require("../../listeners/login.js");

    try {
        const token = process.env.DISCORD_TOKEN || (config && config.TOKEN);
        if (!token) {
            Logger.system("[DISCORD-WATCHDOG] Error: No se encontró token de Discord para autorecuperación.");
            return;
        }

        if (client) {
            try {
                client.destroy();
            } catch (e) {}

            if (client.ws) {
                client.ws.destroyed = false;
            }
            
            await new Promise(resolve => setTimeout(resolve, 2500));
            const { login } = require("../../listeners/login.js");
            await login(client, config);
            Logger.system("[DISCORD-WATCHDOG] ✅ Cliente de Discord relogueado y recuperado exitosamente.");
            consecutiveUnhealthyChecks = 0;
        }
    } catch (err) {
        Logger.system(`[DISCORD-WATCHDOG] ❌ Error en la autorecuperación de Discord: ${err.message}`);
    } finally {
        isReconnectingDiscord = false;
    }
}

/**
 * Inicia el watchdog en segundo plano para revisar periódicamente la salud de Discord.
 */
function startDiscordWatchdog(client, config) {
    if (!client || watchdogInterval) return;
    
    // Intervalo de vigilancia cada 60 segundos
    watchdogInterval = setInterval(async () => {
        if (!client) return;
        const isReady = typeof client.isReady === 'function' ? client.isReady() : false;
        const wsStatus = client.ws ? client.ws.status : -1;

        // Status 0 = READY. Estados 1, 2, 3, 4, 6, 7, 8 son estados transitorios de conexión válidos
        const isConnectedOrConnecting = wsStatus === 0 || isReady || [1, 2, 3, 4, 6, 7, 8].includes(wsStatus);

        if (!isConnectedOrConnecting) {
            consecutiveUnhealthyChecks++;
            Logger.system(`[DISCORD-WATCHDOG] Estado anormal detectado (isReady: ${isReady}, wsStatus: ${wsStatus}). Chequeo ${consecutiveUnhealthyChecks}/5.`);
            
            // Si lleva 5 chequeos consecutivos (5 minutos) desconectado sin que discord.js auto-resuelva, forzar autorecuperación
            if (consecutiveUnhealthyChecks >= 5) {
                await forceDiscordReconnect(client, config, `Socket zombie persistente durante ${consecutiveUnhealthyChecks} minutos`);
            }
        } else {
            consecutiveUnhealthyChecks = 0;
        }
    }, 60 * 1000);
}

/**
 * Intenta encontrar el ejecutable de ngrok en rutas comunes de Windows/Linux/Mac.
 * Si no lo encuentra, devuelve 'ngrok' para que intente usar el comando global.
 */
function getNgrokCommand() {
    const homedir = os.homedir();
    const commonPaths = [
        path.join(process.cwd(), 'ngrok.exe'),
        path.join(process.cwd(), 'ngrok'),
        path.join(homedir, 'ngrok.exe'),
        path.join(homedir, 'ngrok'),
        path.join(homedir, 'Downloads', 'ngrok.exe'),
        path.join(homedir, 'Downloads', 'ngrok'),
        path.join(homedir, 'Downloads', 'ngrok', 'ngrok.exe'),
        path.join(homedir, 'Downloads', 'ngrok', 'ngrok'),
    ];

    for (const p of commonPaths) {
        if (fs.existsSync(p)) {
            Logger.system(`Detectado ejecutable local de ngrok en: ${p}`);
            return p;
        }
    }

    return 'ngrok';
}

/**
 * Inicializa el servidor HTTP para escuchar webhooks de GitHub.
 * Si ya existe una instancia activa, se cierra antes para evitar conflictos de puerto.
 */
function initWebhookServer(client, dbRes, config) {
    const useSupabase = true; // Sengo ahora siempre está en modo Supabase
    // Si es supabase, abrimos el puerto 80 por petición del usuario (a menos que se especifique un PORT de entorno como en Render)
    const port = process.env.PORT || process.env.SERVER_PORT || (config && config.WEBHOOK_PORT) || (useSupabase ? 80 : 3000);

    // Iniciar watchdog proactivo de salud de Discord
    startDiscordWatchdog(client, config);

    // Si ya hay un servidor corriendo y escuchando, no lo recreamos
    if (serverInstance && serverInstance.listening) {
        return;
    } else if (serverInstance) {
        Logger.system("Cerrando servidor de webhook existente...");
        serverInstance.close(() => {
            startServer(client, dbRes, port, config);
        });
    } else {
        startServer(client, dbRes, port, config);
    }

    if (!dbRes || !dbRes.Webhook) {
        Logger.system("⚠️ Advertencia: Conexión de base de datos no disponible. El servidor de webhook responderá a health checks pero no procesará notificaciones de push.");
    }

    // Iniciar túnel de ngrok automáticamente si no está ya iniciado y se solicita explícitamente (solo en desarrollo local)
    const isRender = process.env.RENDER === 'true';
    const startNgrok = process.env.START_NGROK === 'true';

    if (useSupabase && !ngrokProcess && !isRender && startNgrok) {
        const ngrokCmd = getNgrokCommand();
        const ngrokToken = process.env.NGROK_AUTHTOKEN;

        const spawnNgrok = () => {
            ngrokProcess = spawn(ngrokCmd, ['http', '80', '--domain', 'stoppable-passcode-riot.ngrok-free.dev'], {
                shell: true
            });

            ngrokProcess.stderr.on('data', (data) => {
                const text = data.toString().trim();
                if (text) {
                    const lowerText = text.toLowerCase();
                    // Solo alertar si es un error real, fallo o advertencia crítica
                    if (lowerText.includes('error') || lowerText.includes('failed') || lowerText.includes('authentication') || lowerText.includes('err=')) {
                        Logger.system(`[Ngrok Stderr]: ${text}`);
                    }
                }
            });

            ngrokProcess.on('close', (code) => {
                Logger.system(`Proceso de ngrok cerrado con código ${code}`);
                ngrokProcess = null;
            });

            Logger.system("Túnel de ngrok iniciado en: https://stoppable-passcode-riot.ngrok-free.dev/");
        };

        if (ngrokToken) {
            if (!/^[A-Za-z0-9_-]{8,128}$/.test(ngrokToken)) {
                Logger.system('Error: NGROK_AUTHTOKEN contiene caracteres no permitidos.');
            } else {
                const cfgProc = spawn(ngrokCmd, ['config', 'add-authtoken', ngrokToken], { shell: false });
                cfgProc.on('close', (code) => {
                    if (code !== 0) {
                        Logger.system(`Error configurando token de ngrok (código ${code})`);
                        return;
                    }
                    spawnNgrok();
                });
                cfgProc.on('error', (err) => {
                    Logger.system(`Error configurando token de ngrok: ${err.message}`);
                });
            }
        } else {
            spawnNgrok();
        }
    }
}

function startServer(client, dbRes, port, config) {
    const server = http.createServer(async (req, res) => {
        try {
        const parsedUrl = url.parse(req.url, true);
        const pathname = parsedUrl.pathname;

        // Rutas de Sengo Studio online (/studio y /studio/api/*)
        try {
            if (await handleStudioRequest(req, res, pathname)) return;
        } catch (err) {
            console.error('[Studio] Error al procesar petición:', err.message);
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('Error interno en Sengo Studio');
            } else {
                res.destroy();
            }
            return;
        }

        // Rutas públicas de Watch para renders de osu!droid (/watch/:id, /embed/:id, /api/watch/:id)
        try {
            if (await handleWatchRequest(req, res, pathname)) return;
        } catch (err) {
            console.error('[Watch] Error al procesar petición:', err.message);
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('Error interno en watch');
            } else {
                res.destroy();
            }
            return;
        }

        // Ruta GET /osu/:beatmapsetId para lanzar osu!direct en PC
        if (req.method === 'GET' && pathname && pathname.startsWith('/osu/')) {
            const beatmapsetId = pathname.split('/')[2];
            if (!beatmapsetId || !/^\d{1,12}$/.test(beatmapsetId)) {
                res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
                res.end('<h1>Error 400: Beatmapset ID inválido</h1>');
                return;
            }

            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!DOCTYPE html>
<html lang="es">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="refresh" content="0; url=osu://dl/${beatmapsetId}">
    <title>Abriendo osu! Direct...</title>
    <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@400;600;700&display=swap" rel="stylesheet">
    <style>
        body {
            font-family: 'Outfit', sans-serif;
            background: linear-gradient(135deg, #11111b 0%, #1e1e2e 100%);
            color: #cdd6f4;
            display: flex;
            justify-content: center;
            align-items: center;
            height: 100vh;
            margin: 0;
            text-align: center;
        }
        .container {
            background: rgba(49, 50, 68, 0.4);
            backdrop-filter: blur(10px);
            border: 1px solid rgba(245, 194, 231, 0.2);
            padding: 40px 30px;
            border-radius: 16px;
            box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5);
            max-width: 420px;
            animation: fadeIn 0.6s ease-out;
        }
        @keyframes fadeIn {
            from { opacity: 0; transform: translateY(20px); }
            to { opacity: 1; transform: translateY(0); }
        }
        .icon {
            font-size: 3.5rem;
            margin-bottom: 20px;
            animation: bounce 2s infinite ease-in-out;
            display: inline-block;
        }
        @keyframes bounce {
            0%, 100% { transform: translateY(0); }
            50% { transform: translateY(-10px); }
        }
        h1 {
            color: #f5c2e7;
            margin-top: 0;
            margin-bottom: 15px;
            font-size: 1.8rem;
            font-weight: 700;
            letter-spacing: -0.5px;
        }
        p {
            margin-bottom: 25px;
            font-size: 1rem;
            color: #a6adc8;
            line-height: 1.5;
        }
        .btn {
            color: #11111b;
            background: linear-gradient(90deg, #f5c2e7 0%, #cba6f7 100%);
            text-decoration: none;
            font-weight: 700;
            padding: 12px 28px;
            border-radius: 8px;
            transition: transform 0.2s ease, box-shadow 0.2s ease;
            display: inline-block;
            box-shadow: 0 4px 15px rgba(245, 194, 231, 0.3);
        }
        .btn:hover {
            transform: translateY(-2px);
            box-shadow: 0 6px 20px rgba(245, 194, 231, 0.5);
        }
        .btn:active {
            transform: translateY(0);
        }
    </style>
</head>
<body>
    <div class="container">
        <div class="icon">🌸</div>
        <h1>Abriendo en osu!</h1>
        <p>Intentando abrir osu! Direct para descargar el set de mapas <strong>#${beatmapsetId}</strong>...</p>
        <p>Si el juego no se abre automáticamente, haz clic en el botón de abajo:</p>
        <a class="btn" href="osu://dl/${beatmapsetId}">Lanzar osu!</a>
    </div>
    <script>
        window.location.href = "osu://dl/${beatmapsetId}";
        // Intentar cerrar la ventana automáticamente tras 4 segundos
        setTimeout(function() {
            try { window.close(); } catch(e) {}
        }, 4000);
    </script>
</body>
</html>`);
            return;
        }

        // Ruta GET /oauth o /link
        if (req.method === 'GET' && (pathname === '/oauth' || pathname === '/link')) {
            const rawState = parsedUrl.query.state;
            const discordId = verifyAuthState(rawState);
            if (!discordId) {
                res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end('<h1>Error 403: Enlace inválido o expirado</h1><p>Por favor inicia el proceso desde Discord usando <code>s.link</code>.</p>');
                return;
            }
            const redirectUri = getRedirectUri(req);
            const authUrl = getAuthUrl(rawState, redirectUri);
            
            res.writeHead(302, { 'Location': authUrl });
            res.end();
            return;
        }

        // Ruta GET /oauth/callback
        if (req.method === 'GET' && pathname === '/oauth/callback') {
            const code = parsedUrl.query.code;
            const rawState = parsedUrl.query.state;
            // Diferenciar flujo OAuth web de Sengo Studio (prefijo studio_) del flujo Discord.
            if (typeof rawState === 'string' && rawState.startsWith('studio_')) {
                const redirectUri = getRedirectUri(req);
                await handleStudioOAuthCallback(req, res, code, rawState, redirectUri);
                return;
            }
            const discordId = verifyAuthState(rawState);

            if (!code || !discordId) {
                res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end('<h1>Error 403: Estado de OAuth inválido o expirado</h1><p>Por favor genera un nuevo enlace en Discord usando <code>s.link</code>.</p>');
                return;
            }

            const redirectUri = getRedirectUri(req);

            exchangeCode(code, redirectUri)
                .then(async (tokenData) => {
                    const osuUser = await osuApiQueue.add(() => fetchOsuMe(tokenData.access_token), 10);
                    const dbResult = await OsuUserModel.saveOAuthToken(discordId, osuUser, tokenData);

                    Logger.system(`[OAuth] Vinculación exitosa por OAuth para Discord ID: ${discordId} -> osu!: ${osuUser.username} (${osuUser.id})`);

                    const safeUsername = escapeHtml(osuUser.username);
                    const safeAvatarUrl = escapeHtml(osuUser.avatar_url);
                    const safeCountryName = escapeHtml(osuUser.country?.name || '');
                    const rawCountryCode = /^[a-zA-Z]{2}$/.test(osuUser.country_code || '') ? osuUser.country_code : '';

                    // Renderizar página web premium
                    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                    res.end(`
<!DOCTYPE html>
<html lang="es">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Cuenta Vinculada - Sengo</title>
    <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;600;800&display=swap" rel="stylesheet">
    <style>
        :root {
            --bg-color: #0b0c10;
            --card-bg: rgba(26, 27, 38, 0.7);
            --primary: #ff66aa;
            --primary-glow: rgba(255, 102, 170, 0.4);
            --text-main: #f3f4f6;
            --text-muted: #9ca3af;
            --success: #10b981;
            --success-glow: rgba(16, 185, 129, 0.3);
        }

        * {
            box-sizing: border-box;
            margin: 0;
            padding: 0;
        }

        body {
            font-family: 'Outfit', sans-serif;
            background-color: var(--bg-color);
            background-image: 
                radial-gradient(at 10% 20%, rgba(255, 102, 170, 0.1) 0px, transparent 50%),
                radial-gradient(at 90% 80%, rgba(107, 70, 193, 0.15) 0px, transparent 50%);
            color: var(--text-main);
            min-height: 100vh;
            display: flex;
            justify-content: center;
            align-items: center;
            overflow: hidden;
        }

        .container {
            width: 100%;
            max-width: 480px;
            padding: 20px;
            z-index: 10;
        }

        .card {
            background: var(--card-bg);
            backdrop-filter: blur(16px);
            -webkit-backdrop-filter: blur(16px);
            border: 1px solid rgba(255, 255, 255, 0.08);
            border-radius: 24px;
            padding: 40px 30px;
            text-align: center;
            box-shadow: 0 20px 40px rgba(0, 0, 0, 0.4);
            transform: scale(0.9);
            animation: scaleIn 0.5s cubic-bezier(0.34, 1.56, 0.64, 1) forwards;
        }

        .avatar-container {
            position: relative;
            width: 110px;
            height: 110px;
            margin: 0 auto 24px;
        }

        .avatar {
            width: 100%;
            height: 100%;
            border-radius: 50%;
            object-fit: cover;
            border: 3px solid var(--primary);
            box-shadow: 0 0 20px var(--primary-glow);
            animation: float 3s ease-in-out infinite;
        }

        .badge-supporter {
            position: absolute;
            bottom: 0;
            right: 0;
            background: #ff66aa;
            color: white;
            border-radius: 50%;
            width: 32px;
            height: 32px;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 16px;
            border: 2px solid #1a1b26;
            box-shadow: 0 0 10px rgba(255, 102, 170, 0.8);
            animation: pulse 1.5s infinite;
        }

        h1 {
            font-size: 28px;
            font-weight: 800;
            margin-bottom: 8px;
            background: linear-gradient(135deg, #fff 30%, #ff66aa 100%);
            -webkit-background-clip: text;
            -webkit-text-fill-color: transparent;
        }

        .username {
            font-size: 20px;
            color: var(--primary);
            font-weight: 600;
            margin-bottom: 24px;
            letter-spacing: 0.5px;
        }

        .status-box {
            background: rgba(255, 255, 255, 0.03);
            border: 1px solid rgba(255, 255, 255, 0.05);
            border-radius: 16px;
            padding: 16px;
            margin-bottom: 30px;
            text-align: left;
        }

        .status-row {
            display: flex;
            justify-content: space-between;
            align-items: center;
            margin-bottom: 10px;
        }

        .status-row:last-child {
            margin-bottom: 0;
        }

        .status-label {
            font-size: 14px;
            color: var(--text-muted);
        }

        .status-value {
            font-size: 15px;
            font-weight: 600;
            display: inline-flex;
            align-items: center;
            gap: 8px;
        }

        .flag-icon {
            width: 22px;
            height: 15px;
            object-fit: cover;
            border-radius: 3px;
            box-shadow: 0 1px 3px rgba(0, 0, 0, 0.4);
        }

        .status-value.success {
            color: var(--success);
            text-shadow: 0 0 10px var(--success-glow);
        }

        .status-value.primary {
            color: var(--primary);
            text-shadow: 0 0 10px var(--primary-glow);
        }

        .footer-text {
            font-size: 14px;
            color: var(--text-muted);
            line-height: 1.5;
        }

        .accent-heart {
            color: #ff66aa;
            display: inline-block;
            animation: beat 1.2s infinite;
        }

        @keyframes scaleIn {
            to { transform: scale(1); }
        }

        @keyframes float {
            0%, 100% { transform: translateY(0); }
            50% { transform: translateY(-8px); }
        }

        @keyframes pulse {
            0%, 100% { transform: scale(1); }
            50% { transform: scale(1.1); }
        }

        @keyframes beat {
            0%, 40%, 100% { transform: scale(1); }
            20%, 60% { transform: scale(1.25); }
        }
    </style>
</head>
<body>
    <div class="container">
        <div class="card">
            <div class="avatar-container">
                <img class="avatar" src="${safeAvatarUrl}" alt="${safeUsername}">
                ${osuUser.is_supporter ? '<div class="badge-supporter">💖</div>' : ''}
            </div>
            <h1>¡Vinculación Exitosa!</h1>
            <div class="username">${safeUsername}</div>
            
            <div class="status-box">
                <div class="status-row">
                    <span class="status-label">Servidor</span>
                    <span class="status-value">osu! Bancho</span>
                </div>
                <div class="status-row">
                    <span class="status-label">País</span>
                    <span class="status-value"${safeCountryName ? ` title="${safeCountryName}"` : ''}>
                        ${rawCountryCode ? `<img class="flag-icon" src="https://osu.ppy.sh/images/flags/${rawCountryCode.toUpperCase()}.png" alt="${rawCountryCode}" referrerpolicy="no-referrer" onerror="this.onerror=null; this.src='https://flagcdn.com/w40/${rawCountryCode.toLowerCase()}.png';">` : ''}
                        <span>${rawCountryCode || 'XX'}</span>
                    </span>
                </div>
                <div class="status-row">
                    <span class="status-label">osu! Supporter</span>
                    <span class="status-value ${osuUser.is_supporter ? 'success' : 'primary'}">
                        ${osuUser.is_supporter ? 'Activo 💖' : 'Inactivo'}
                    </span>
                </div>
                ${osuUser.is_supporter ? `
                <div class="status-row">
                    <span class="status-label">Nota de Supporter</span>
                    <span class="status-value success">Verificado por OAuth</span>
                </div>` : ''}
            </div>

            <p class="footer-text">Ya puedes cerrar esta ventana y regresar a Discord. ¡Gracias por usar Sengo! <span class="accent-heart">❤</span></p>
        </div>
    </div>
</body>
</html>
                    `);
                })
                .catch((err) => {
                    console.error("Error en OAuth callback:", err);
                    Logger.system(`[OAuth] Fallo en la vinculación para Discord ID: ${discordId} -> Error: ${err.message}`);
                    res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
                    res.end(`<h1>Error 500: Fallo en la vinculación</h1><p>${escapeHtml(err.message)}</p>`);
                });
            return;
        }

        // Endpoint de diagnóstico para verificar conectividad con Discord desde dentro de Render
        if (req.method === 'GET' && pathname === '/debug-discord') {
            if (!isAuthorizedAdminRequest(req, parsedUrl, config)) {
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Unauthorized' }));
                return;
            }
            const token = process.env.DISCORD_TOKEN || (config && config.TOKEN);
            const dnsPromises = require('dns').promises;
            const https = require('https');

            (async () => {
                try {
                    const addresses = await dnsPromises.resolve4('discord.com').catch(e => e.message);
                    
                    const gatewayData = await new Promise((resolve, reject) => {
                        const r = https.request({
                            hostname: 'discord.com',
                            path: '/api/v10/gateway/bot',
                            method: 'GET',
                            headers: {
                                'Authorization': `Bot ${token}`,
                                'User-Agent': 'DiscordBot (https://github.com/jeiden83/sengo_bot, 1.0.0)'
                            }
                        }, (resp) => {
                            let d = '';
                            resp.on('data', chunk => d += chunk);
                            resp.on('end', () => resolve({ statusCode: resp.statusCode, body: d }));
                        });
                        r.on('error', reject);
                        r.setTimeout(8000, () => r.destroy(new Error("Timeout 8s al consultar gateway")));
                        r.end();
                    }).catch(e => ({ error: e.message }));

                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        status: 'OK',
                        dns: addresses,
                        gatewayTest: gatewayData,
                        clientState: client ? {
                            isReady: typeof client.isReady === 'function' ? client.isReady() : false,
                            wsStatus: client.ws ? client.ws.status : null,
                            user: client.user ? client.user.tag : null
                        } : null
                    }, null, 2));
                } catch (err) {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: err.message }));
                }
            })();
            return;
        }

        // Endpoint seguro para consultar las últimas líneas del archivo de logs de hoy en Render
        if (req.method === 'GET' && req.url.startsWith('/render-logs')) {
            if (isAuthorizedAdminRequest(req, parsedUrl, config)) {
                const logsDir = path.join(process.cwd(), 'db/local/logs');
                // ?list=1 lista los días disponibles; ?date=YYYY-MM-DD consulta logs pasados
                if (parsedUrl?.query?.list) {
                    const days = fs.existsSync(logsDir) ? fs.readdirSync(logsDir).filter(f => f.endsWith('.log')).sort() : [];
                    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
                    res.end(days.map(f => `${f} (${(fs.statSync(path.join(logsDir, f)).size / 1024).toFixed(0)} KB)`).join('\n'));
                    return;
                }
                const dateQ = String(parsedUrl?.query?.date || Logger.getLocalDateString());
                if (!/^\d{4}-\d{2}-\d{2}$/.test(dateQ)) {
                    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
                    res.end('Fecha inválida, usa YYYY-MM-DD');
                    return;
                }
                const logFile = path.join(logsDir, `${dateQ}.log`);
                if (fs.existsSync(logFile)) {
                    const content = fs.readFileSync(logFile, 'utf8');
                    let lines = content.trim().split('\n');
                    const filter = parsedUrl?.query?.filter || parsedUrl?.query?.q;
                    if (filter) {
                        const filterLower = String(filter).toLowerCase();
                        if (filterLower === 'error' || filterLower === 'errors') {
                            const errRegex = /\[ERROR\]|error|exception|rejection|failed|crash|uncaught|unhandled|fatal/i;
                            lines = lines.filter(l => errRegex.test(l));
                        } else {
                            lines = lines.filter(l => l.toLowerCase().includes(filterLower));
                        }
                    }
                    const limit = Math.min(Math.max(parseInt(parsedUrl?.query?.lines, 10) || 100, 1), 1000);
                    const lastLines = lines.slice(-limit);
                    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
                    res.end(lastLines.join('\n'));
                    return;
                } else {
                    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
                    res.end("No hay archivo de logs para el día de hoy.");
                    return;
                }
            } else {
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Unauthorized' }));
                return;
            }
        }

        // Diagnóstico integral seguro de servicios (Discord, Supabase, Turso, RAM)
        if (req.method === 'GET' && (req.url === '/admin/debug' || req.url === '/debug/services')) {
            if (!isAuthorizedAdminRequest(req, parsedUrl, config)) {
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Unauthorized' }));
                return;
            }

            const isDiscordReady = client && typeof client.isReady === 'function' ? client.isReady() : false;
            const wsStatus = client?.ws ? client.ws.status : -1;
            const wsPing = client?.ws ? client.ws.ping : -1;
            const guildsCount = client?.guilds?.cache?.size || 0;

            const mem = process.memoryUsage();
            const memoryStats = {
                rssMb: Number((mem.rss / 1024 / 1024).toFixed(2)),
                heapTotalMb: Number((mem.heapTotal / 1024 / 1024).toFixed(2)),
                heapUsedMb: Number((mem.heapUsed / 1024 / 1024).toFixed(2)),
                externalMb: Number((mem.external / 1024 / 1024).toFixed(2)),
                uptimeMinutes: Math.floor(process.uptime() / 60)
            };

            let supabaseStatus = 'DISCONNECTED';
            let supabaseLatencyMs = -1;
            try {
                if (dbRes?.User?.findOne) {
                    const startSupabase = Date.now();
                    await dbRes.User.findOne({ discord_id: '0' });
                    supabaseLatencyMs = Date.now() - startSupabase;
                    supabaseStatus = 'OK';
                }
            } catch (err) {
                supabaseStatus = `ERROR: ${err.message}`;
            }

            let tursoStatus = 'DISABLED';
            let tursoLatencyMs = -1;
            try {
                const TursoDB = require('../../db/turso.js');
                if (TursoDB.isTursoAvailable()) {
                    const startTurso = Date.now();
                    await TursoDB.executeTurso('SELECT 1');
                    tursoLatencyMs = Date.now() - startTurso;
                    tursoStatus = 'OK';
                }
            } catch (err) {
                tursoStatus = `ERROR: ${err.message}`;
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                timestamp: new Date().toISOString(),
                environment: process.env.NODE_ENV || 'production',
                nodeVersion: process.version,
                discord: {
                    status: (wsStatus === 0 || isDiscordReady) ? 'ONLINE' : 'DEGRADED',
                    isReady: wsStatus === 0 || isDiscordReady,
                    wsStatus,
                    wsPing,
                    guilds: guildsCount
                },
                databases: {
                    supabase: { status: supabaseStatus, latencyMs: supabaseLatencyMs },
                    turso: { status: tursoStatus, latencyMs: tursoLatencyMs }
                },
                osuApi: osuApiQueue.getStats(),
                memory: memoryStats
            }, null, 2));
            return;
        }

        // Recarga remota en caliente de comandos y listeners en memoria sin desconectar Discord
        if (req.method === 'POST' && (req.url === '/admin/reload' || req.url === '/reload')) {
            if (!isAuthorizedAdminRequest(req, parsedUrl, config)) {
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Unauthorized' }));
                return;
            }

            try {
                Logger.system("[ADMIN-API] Solicitud remota de recarga de comandos y listeners recibida...");
                const { load_listeners } = require("../../listeners/commands.js");
                await load_listeners(dbRes, client, config);
                try {
                    const { setBotPresence } = require("../../listeners/login.js");
                    setBotPresence(client);
                } catch {}

                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    success: true,
                    message: 'Comandos, vistas y listeners recargados en memoria exitosamente sin reiniciar el proceso'
                }));
            } catch (err) {
                Logger.system(`[ADMIN-API] Error al recargar listeners: ${err.message}`);
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
            return;
        }

        // Soporte para GET o HEAD en /, /health, /webhook o /github (health check para Render u otros pingers como UptimeRobot)
        if ((req.method === 'GET' || req.method === 'HEAD') && (req.url === '/' || req.url === '/health' || req.url === '/webhook' || req.url === '/github')) {
            const isDiscordReady = client && typeof client.isReady === 'function' ? client.isReady() : false;
            const wsStatus = client?.ws ? client.ws.status : -1;
            const wsPing = client?.ws ? client.ws.ping : -1;

            let statusText = 'UP';
            if (wsStatus === 0 || isDiscordReady) {
                statusText = 'UP';
            } else if ([1, 2, 3, 4, 6, 7, 8].includes(wsStatus)) {
                statusText = 'CONNECTING';
            } else {
                statusText = 'DEGRADED';
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                status: statusText,
                message: statusText === 'UP' ? 'Sengo is running smoothly' : `Sengo is ${statusText.toLowerCase()}`,
                discord: { isReady: wsStatus === 0 || isDiscordReady, wsStatus, wsPing }
            }));
            return;
        }

        // Soporte para POST /shutdown (apaga la instancia vieja de forma segura antes de que la nueva inicie sesión)
        if (req.method === 'POST' && req.url === '/shutdown') {
            if (isAuthorizedAdminRequest(req, parsedUrl, config)) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, message: 'Discord client disconnected and shutting down' }));
                Logger.system("Petición remota de apagado validada. Desconectando cliente de Discord y apagando instancia anterior...");
                if (client) {
                    try {
                        if (client.user) {
                            client.user.setActivity(null);
                        }
                        client.destroy();
                        Logger.system("Cliente Discord desconectado exitosamente.");
                    } catch (err) {
                        Logger.system(`Error al desconectar cliente Discord: ${err.message}`);
                    }
                }
                setTimeout(() => {
                    process.exit(0);
                }, 1000);
                return;
            } else {
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Unauthorized' }));
                return;
            }
        }

        // --- ENDPOINTS PARA WORKERS DE POBLAMIENTO POWERSHELL ---
        const PopulationService = require('../../services/populationService.js');

        if (req.method === 'GET' && pathname === '/worker.ps1') {
            try {
                const key = parsedUrl.query.key || '';
                const country = parsedUrl.query.country || '';
                res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end(PopulationService.getPowerShellScript(key, country, req.headers.host));
            } catch (err) {
                console.error("Error sirviendo worker.ps1:", err);
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
            return;
        }

        if (req.method === 'GET' && pathname === '/worker.sh') {
            try {
                const key = parsedUrl.query.key || '';
                const country = parsedUrl.query.country || '';
                res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end(PopulationService.getBashScript(key, country, req.headers.host));
            } catch (err) {
                console.error("Error sirviendo worker.sh:", err);
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
            return;
        }

        if (req.method === 'GET' && (pathname === '/worker' || pathname === '/worker.html')) {
            try {
                const key = parsedUrl.query.key || '';
                const country = parsedUrl.query.country || '';
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(PopulationService.getWebWorkerHtml(key, country));
            } catch (err) {
                console.error("Error sirviendo worker.html:", err);
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
            return;
        }

        if (req.method === 'GET' && pathname === '/api/worker/batch') {
            const ip = getWebhookClientIp(req);
            const retry = checkWebhookRate(`worker-batch:${ip}`, 60);
            if (retry) {
                res.writeHead(429, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Demasiadas peticiones', retry_after: retry }));
                return;
            }
            const key = scalarQuery(parsedUrl.query.key, '');
            const country = scalarQuery(parsedUrl.query.country, 'MX');
            if (key === null || country === null) {
                res.writeHead(400, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Parámetros de consulta duplicados o inválidos.' }));
                return;
            }
            const batchResult = await PopulationService.getNextBatch(key, country);
            res.writeHead(200, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
            res.end(JSON.stringify(batchResult));
            return;
        }

        if (req.method === 'GET' && pathname === '/api/worker/osu-scores') {
            const ip = getWebhookClientIp(req);
            const retry = checkWebhookRate(`worker-scores:${ip}`, 180);
            if (retry) {
                res.writeHead(429, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Demasiadas peticiones', retry_after: retry }));
                return;
            }
            const key = scalarQuery(parsedUrl.query.key, '');
            const country = scalarQuery(parsedUrl.query.country, 'MX');
            const beatmapId = scalarQuery(parsedUrl.query.beatmap_id, '');
            if (key === null || country === null || beatmapId === null || !key || !/^\d{1,12}$/.test(beatmapId)) {
                res.writeHead(400, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Parámetros requeridos inválidos.' }));
                return;
            }
            const result = await PopulationService.proxyOsuScores(key, country, beatmapId);
            res.writeHead(200, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
            res.end(JSON.stringify(result));
            return;
        }

        if (req.method === 'POST' && pathname === '/api/worker/submit') {
            try {
                const body = await readRequestBodyWithLimit(req, 2 * 1024 * 1024);
                const cleanBody = body.replace(/^\uFEFF/, '');
                const data = JSON.parse(cleanBody);
                const result = await PopulationService.submitBatch(data.key, data.country, data.scores);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(result));
            } catch (err) {
                console.error("Error al procesar payload de worker submit:", err.message);
                const statusCode = err.message === 'Payload Too Large' ? 413 : 400;
                res.writeHead(statusCode, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Payload inválido: ' + err.message }));
            }
            return;
        }

        // --- ENDPOINTS PARA SENGO CARD STUDIO (EDITOR WEB) ---
        if (req.method === 'GET' && (pathname === '/card' || pathname === '/editor' || pathname === '/card/editor')) {
            const editorBuffer = getCachedStaticFile('views/web/yo_card_editor.html');
            if (editorBuffer) {
                res.writeHead(200, {
                    'Content-Type': 'text/html; charset=utf-8',
                    'X-Content-Type-Options': 'nosniff',
                    'X-Frame-Options': 'DENY'
                });
                res.end(editorBuffer);
                return;
            }
        }

        if (req.method === 'GET' && (pathname === '/api/card/default-template' || pathname === '/api/card/template')) {
            const tplBuffer = getCachedStaticFile('views/templates/yo_card_default.json');
            if (tplBuffer) {
                res.writeHead(200, {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Access-Control-Allow-Origin': '*',
                    'X-Content-Type-Options': 'nosniff'
                });
                res.end(tplBuffer);
                return;
            }
        }

        if (req.method === 'GET' && (pathname === '/api/card/proxy' || pathname === '/api/proxy-image')) {
            const ip = getWebhookClientIp(req);
            const retry = checkWebhookRate(`proxy-img:${ip}`, 90);
            if (retry) {
                res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
                res.end('Demasiadas peticiones');
                return;
            }
            const targetUrl = scalarQuery(parsedUrl.query.url, '');
            if (!targetUrl) {
                res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
                res.end('URL is required');
                return;
            }
            try {
                const ALLOWED_IMAGE_HOSTS = new Set([
                    'assets.ppy.sh', 'a.ppy.sh', 'osu.ppy.sh', 's.ppy.sh', 'b.ppy.sh', 'i.ppy.sh',
                    'cdn.discordapp.com', 'media.discordapp.net', 'flagcdn.com',
                    'raw.githubusercontent.com', 'avatars.githubusercontent.com'
                ]);
                // Seguridad (SEC-04): validar host/DNS en cada redirección y re-codificar a PNG con sharp para neutralizar XSS (SVG/HTML)
                const { buffer: rawImg } = await safeFetchBuffer(targetUrl, {
                    allowedHosts: ALLOWED_IMAGE_HOSTS,
                    maxBytes: 5 * 1024 * 1024,
                    timeoutMs: 8000,
                    maxRedirects: 2
                });
                const safePng = await sharp(rawImg, { limitInputPixels: 25_000_000 })
                    .png({ compressionLevel: 6 })
                    .toBuffer();

                res.writeHead(200, {
                    'Content-Type': 'image/png',
                    'Content-Length': safePng.length,
                    'Content-Disposition': 'inline; filename="image.png"',
                    'X-Content-Type-Options': 'nosniff',
                    'Content-Security-Policy': "default-src 'none'; sandbox",
                    'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'public, max-age=86400'
                });
                res.end(safePng);
            } catch (e) {
                const status = e.statusCode && Number.isInteger(e.statusCode) ? e.statusCode : 415;
                res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
                res.end('No se pudo procesar la imagen solicitada');
            }
            return;
        }

        if (req.method === 'GET' && (pathname === '/api/card/user' || pathname === '/api/osu-user')) {
            const ip = getWebhookClientIp(req);
            const retry = checkWebhookRate(`card-user:${ip}`, 30);
            if (retry) {
                res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Demasiadas peticiones', retry_after: retry }));
                return;
            }
            const username = scalarQuery(parsedUrl.query.username, '').trim();
            if (!username || username.length > 40 || /[\r\n]/.test(username)) {
                res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Username inválido o requerido' }));
                return;
            }

            try {
                const osuUser = await getOsuUser({ username: [username], gamemode: 'osu', server: 'bancho' });
                if (!osuUser || !osuUser.id || typeof osuUser === 'string') {
                    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
                    res.end(JSON.stringify({ error: `Usuario ${username} no encontrado en osu!` }));
                    return;
                }

                const topScores = await getUserTopScores({ username: [String(osuUser.id)], gamemode: 'osu', server: 'bancho' }).catch(() => []);
                const pinnedScore = await fetchPinnedScore(osuUser.id, topScores);

                const stats = osuUser.statistics || {};
                const play = pinnedScore || (topScores && topScores[0]) || {};
                const mods = Array.isArray(play.mods)
                    ? play.mods.map(m => (typeof m === 'string' ? m : m.acronym || '')).filter(Boolean)
                    : ['CL'];

                const resultData = {
                    username: osuUser.username,
                    countryCode: (osuUser.country_code || osuUser.country?.code || 'VE').toUpperCase(),
                    globalRank: stats.global_rank ? Number(stats.global_rank).toLocaleString('de-DE') : '-',
                    countryRank: stats.rank?.country ? String(stats.rank.country) : '-',
                    level: String(stats.level?.current || 100),
                    levelProg: stats.level?.progress || 0,
                    medalsPct: Math.round(((osuUser.user_achievements?.length || 0) / 352) * 100),
                    medalsCount: osuUser.user_achievements?.length || 0,
                    totalScore: Number(stats.total_score || 0).toLocaleString(),
                    acc: Number(stats.hit_accuracy || 98).toFixed(2),
                    playcount: Number(stats.play_count || 0).toLocaleString(),
                    avatar: osuUser.avatar_url,
                    profileCoverUrl: osuUser.cover_url || osuUser.cover?.url || osuUser.cover?.custom_url || null,
                    play: {
                        title: `${play.beatmapset?.title || 'Unknown Title'} by ${play.beatmapset?.artist || 'Unknown Artist'}`,
                        diff: `${play.beatmap?.version || 'Extra'} ${play.beatmap?.difficulty_rating ? Number(play.beatmap.difficulty_rating).toFixed(2) : ''}`.trim(),
                        score: `${Number(play.total_score || play.score || 0).toLocaleString('de-DE')} Score`,
                        grade: play.rank || 'S',
                        acc: `${(Number(play.accuracy || 0.98) * 100).toFixed(2)}%`,
                        combo: `${play.max_combo || 500}x`,
                        mods: mods.length > 0 ? mods : ['NM'],
                        cover: play.beatmapset?.covers?.['cover@2x'] || play.beatmapset?.covers?.cover || 'https://assets.ppy.sh/beatmaps/369623/covers/cover@2x.jpg'
                    }
                };

                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
                res.end(JSON.stringify(resultData));
            } catch (error) {
                console.error('[CARD-API] Error:', error);
                res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
                res.end(JSON.stringify({ error: error.message }));
            }
            return;
        }

        // --- ENDPOINTS PARA MAPPER CARD STUDIO (EDITOR WEB) ---
        if (req.method === 'GET' && (pathname === '/mapper-card' || pathname === '/editor-mapper' || pathname === '/card/mapper')) {
            const mapperEditorBuffer = getCachedStaticFile('views/web/mapper_card_editor.html');
            if (mapperEditorBuffer) {
                res.writeHead(200, {
                    'Content-Type': 'text/html; charset=utf-8',
                    'X-Content-Type-Options': 'nosniff',
                    'X-Frame-Options': 'DENY'
                });
                res.end(mapperEditorBuffer);
                return;
            }
        }

        if (req.method === 'GET' && (pathname === '/api/mapper-card/user' || pathname === '/api/mapper-user')) {
            const ip = getWebhookClientIp(req);
            const retry = checkWebhookRate(`mapper-user:${ip}`, 30);
            if (retry) {
                res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Demasiadas peticiones', retry_after: retry }));
                return;
            }
            const username = scalarQuery(parsedUrl.query.username, '').trim();
            const guildId = scalarQuery(parsedUrl.query.guild_id, '') || null;
            if (!username || username.length > 40 || /[\r\n]/.test(username)) {
                res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Username inválido o requerido' }));
                return;
            }
            try {
                const osuUser = await getOsuUser({ username: [username], gamemode: 'osu', server: 'bancho' });
                if (!osuUser || !osuUser.id || typeof osuUser === 'string') {
                    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
                    res.end(JSON.stringify({ error: `Usuario ${username} no encontrado en osu!` }));
                    return;
                }
                const MapperCardModel = require('../../models/MapperCardModel.js');
                const data = await MapperCardModel.getMapperCardData(osuUser, { guildId });
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify(data));
            } catch (error) {
                console.error('[MAPPER-CARD-API] Error:', error);
                res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Error interno al consultar datos del mapper' }));
            }
            return;
        }

        if (req.method === 'GET' && (pathname === '/api/mapper-card/render' || pathname === '/api/mapper-card.png')) {
            const ip = getWebhookClientIp(req);
            const retry = checkWebhookRate(`mapper-render:${ip}`, 15);
            if (retry) {
                res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Demasiadas peticiones de render', retry_after: retry }));
                return;
            }
            const username = scalarQuery(parsedUrl.query.u || parsedUrl.query.user || parsedUrl.query.username, '').trim();
            if (!username || username.length > 40 || /[\r\n]/.test(username)) {
                res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Username inválido o requerido' }));
                return;
            }
            try {
                const osuUser = await getOsuUser({ username: [username], gamemode: 'osu', server: 'bancho' });
                if (!osuUser || !osuUser.id || typeof osuUser === 'string') {
                    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
                    res.end(JSON.stringify({ error: `Usuario ${username} no encontrado en osu!` }));
                    return;
                }
                const { renderMapperCard } = require('../../views/osuMapperCardViews.js');
                const canForce = isAuthorizedAdminRequest(req, parsedUrl, config);
                const buffer = await renderMapperCard(osuUser, null, {
                    title: scalarQuery(parsedUrl.query.title, '') || null,
                    guildId: scalarQuery(parsedUrl.query.guild_id, '') || null,
                    forceRefresh: canForce && Boolean(parsedUrl.query.force || parsedUrl.query.f)
                });
                res.writeHead(200, {
                    'Content-Type': 'image/png',
                    'X-Content-Type-Options': 'nosniff',
                    'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'public, max-age=180'
                });
                res.end(buffer);
            } catch (error) {
                console.error('[MAPPER-CARD-RENDER-API] Error:', error);
                res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Error interno al renderizar mapper card' }));
            }
            return;
        }

        // Servir assets estáticos de forma segura (ej: /assets/YO.png)
        if (req.method === 'GET' && pathname.startsWith('/assets/')) {
            const ASSETS_DIR = path.resolve(process.cwd(), 'assets');
            const safePath = path.resolve(ASSETS_DIR, '.' + pathname.replace(/^\/assets/, ''));
            if (!safePath.startsWith(ASSETS_DIR + path.sep) || !fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) {
                res.writeHead(404, { 'Content-Type': 'text/plain' });
                res.end('Not Found');
                return;
            }
            const ext = path.extname(safePath).toLowerCase();
            const mimeTypes = {
                '.png': 'image/png',
                '.jpg': 'image/jpeg',
                '.jpeg': 'image/jpeg',
                '.svg': 'image/svg+xml',
                '.ttf': 'font/ttf'
            };
            res.writeHead(200, { 
                'Content-Type': mimeTypes[ext] || 'application/octet-stream',
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'public, max-age=86400'
            });
            res.end(fs.readFileSync(safePath));
            return;
        }

        // --- ENDPOINT PARA OBTENER TOKEN / ENLACE BBCODE DE USERPAGE ---
        if (req.method === 'GET' && pathname === '/api/card/token') {
            const rawUser = scalarQuery(parsedUrl.query.u || parsedUrl.query.user || parsedUrl.query.username, '');
            const masterKey = scalarQuery(req.headers['x-card-api-key'] || parsedUrl.query.key || parsedUrl.query.secret, '');
            const secretKey = process.env.CARD_API_KEY || (config && config.OSU_CLIENT_SECRET) || process.env.OSU_CLIENT_SECRET;

            if (rawUser === null || masterKey === null) {
                res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Parámetros duplicados o inválidos.' }));
                return;
            }

            if (!secretKey || !masterKey || !timingSafeStrEqual(masterKey, secretKey)) {
                res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Forbidden: Clave maestra inválida o faltante' }));
                return;
            }

            const username = rawUser.trim();
            if (!username || username.length > 40 || /[\r\n]/.test(username)) {
                res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Parámetro user (?u=nombre) requerido o inválido.' }));
                return;
            }

            const userToken = crypto.createHmac('sha256', secretKey).update(username.toLowerCase()).digest('hex').slice(0, 16);
            const envBase = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || process.env.STUDIO_PUBLIC_URL || '').trim().replace(/\/+$/, '');
            const baseUrl = envBase || `http://${req.headers.host || `localhost:${port}`}`;
            const imageUrl = `${baseUrl}/api/card.png?u=${encodeURIComponent(username)}&m=osu&token=${userToken}`;
            const bbcode = `[img]${imageUrl}[/img]`;

            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
            res.end(JSON.stringify({
                username,
                token: userToken,
                url: imageUrl,
                bbcode,
                params_available: ['m=osu|taiko|fruits|mania', 'preset=standard|compact|single_row|single_row_play|single_row_all|ultra|mini_card']
            }));
            return;
        }

        // --- ENDPOINT PROTEGIDO PARA GENERAR IMAGEN PNG DE LA CARD (USERPAGE / EMBED) ---
        if (req.method === 'GET' && (pathname === '/api/card/image' || pathname === '/api/card.png' || pathname === '/api/card/render')) {
            const rawUser = scalarQuery(parsedUrl.query.u || parsedUrl.query.user || parsedUrl.query.username, '');
            const rawModeParam = scalarQuery(parsedUrl.query.m || parsedUrl.query.mode, 'osu');
            const rawPresetParam = scalarQuery(parsedUrl.query.preset || parsedUrl.query.p, 'standard');
            const token = scalarQuery(parsedUrl.query.token || parsedUrl.query.key || parsedUrl.query.secret, '');

            if (rawUser === null || rawModeParam === null || rawPresetParam === null || token === null) {
                res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Parámetros de consulta duplicados o inválidos.' }));
                return;
            }

            const username = rawUser.trim();
            if (!username || username.length > 40 || /[\r\n]/.test(username)) {
                res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Parámetro user (?u=nombre o ID) requerido o inválido.' }));
                return;
            }

            const rawMode = rawModeParam.toLowerCase();
            if (!ALLOWED_CARD_MODES.has(rawMode)) {
                res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Modo de juego inválido.' }));
                return;
            }
            const mode = (rawMode === 'catch' || rawMode === 'ctb') ? 'fruits' : rawMode;
            const preset = rawPresetParam.toLowerCase();
            if (!ALLOWED_CARD_PRESETS.has(preset)) {
                res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Preset de tarjeta inválido.' }));
                return;
            }

            // Validación de protección por token / HMAC (comparación en tiempo constante)
            const secretKey = process.env.CARD_API_KEY || (config && config.OSU_CLIENT_SECRET) || process.env.OSU_CLIENT_SECRET;
            if (!secretKey) {
                res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Servidor sin clave secreta configurada para generar tarjetas.' }));
                return;
            }
            const expectedUserToken = crypto.createHmac('sha256', secretKey).update(username.toLowerCase()).digest('hex').slice(0, 16);

            const isAuthorized = token && (timingSafeStrEqual(token, secretKey) || timingSafeStrEqual(token, expectedUserToken));
            if (!isAuthorized) {
                res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({
                    error: 'Forbidden: Token inválido o no proporcionado.',
                    hint: 'Debes pasar ?token=<CARD_API_KEY> o el token HMAC de tu usuario generado en /api/card/token.'
                }));
                return;
            }

            // Deduplicación de peticiones simultáneas (Request Coalescing / Singleflight) con cota de concurrencia
            const flightKey = `${username.toLowerCase()}:${mode}:${preset}`;

            try {
                let renderPromise = inFlightCardRequests.get(flightKey);

                if (!renderPromise) {
                    if (inFlightCardRequests.size >= MAX_INFLIGHT_CARD_REQUESTS) {
                        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
                        res.end(JSON.stringify({ error: 'Servidor ocupado generando tarjetas, intenta en unos segundos.' }));
                        return;
                    }
                    renderPromise = (async () => {
                        const osuCardViews = require('../../views/osuCardViews.js');
                        const osuUser = await getOsuUser({ username: [username], gamemode: mode, server: 'bancho' });
                        if (!osuUser || !osuUser.id || typeof osuUser === 'string') {
                            throw new Error(`Usuario '${username}' no encontrado en osu!`);
                        }

                        const topScores = await getUserTopScores({ username: [String(osuUser.id)], gamemode: mode, server: 'bancho' }).catch(() => []);
                        const pinnedScore = await fetchPinnedScore(osuUser.id, topScores, mode);

                        return await osuCardViews.renderOsuCard(osuUser, topScores, {
                            locale: 'es',
                            mode,
                            pinnedPlay: pinnedScore,
                            preset
                        });
                    })();

                    inFlightCardRequests.set(flightKey, renderPromise);
                    renderPromise.finally(() => {
                        inFlightCardRequests.delete(flightKey);
                    });
                }

                const buffer = await renderPromise;
                const etagHash = crypto.createHash('sha256').update(flightKey).digest('hex').slice(0, 16);

                // Headers de caché optimizados para Camo / Cloudflare CDN y navegadores
                res.writeHead(200, {
                    'Content-Type': 'image/png',
                    'Content-Length': buffer.length,
                    'X-Content-Type-Options': 'nosniff',
                    'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'public, max-age=1800, s-maxage=3600, stale-while-revalidate=86400',
                    'ETag': `"${etagHash}-${Math.floor(Date.now() / (30 * 60 * 1000))}"`
                });
                res.end(buffer);
            } catch (err) {
                console.error(`[CARD-ENDPOINT] Error generando imagen para ${username}:`, err.message);
                const statusCode = err.message.includes('no encontrado') ? 404 : 500;
                res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: statusCode === 404 ? err.message : 'Error interno generando tarjeta' }));
            }
            return;
        }
        if (req.method === 'POST' && (pathname === '/github' || pathname === '/webhook' || pathname === '/')) {
            try {
                const body = await readRequestBodyWithLimit(req, 2 * 1024 * 1024);
                const webhookSecret = process.env.GITHUB_WEBHOOK_SECRET || process.env.OSU_CLIENT_SECRET;
                if (!webhookSecret) {
                    res.writeHead(503, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
                    res.end(JSON.stringify({ error: 'GitHub webhook secret not configured' }));
                    return;
                }
                const signature = req.headers['x-hub-signature-256'];
                const expectedSig = 'sha256=' + crypto.createHmac('sha256', webhookSecret).update(body).digest('hex');
                if (!signature || !timingSafeStrEqual(String(signature), expectedSig)) {
                    res.writeHead(401, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
                    res.end(JSON.stringify({ error: 'Invalid GitHub webhook signature' }));
                    return;
                }

                // Protección anti-replay por X-GitHub-Delivery
                const deliveryId = typeof req.headers['x-github-delivery'] === 'string' ? req.headers['x-github-delivery'].trim() : '';
                const now = Date.now();
                if (deliveryId) {
                    if (processedGithubDeliveries.size > 200) {
                        for (const [id, exp] of processedGithubDeliveries) {
                            if (exp <= now) processedGithubDeliveries.delete(id);
                        }
                    }
                    const exp = processedGithubDeliveries.get(deliveryId);
                    if (exp && exp > now) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, duplicate: true }));
                        return;
                    }
                    processedGithubDeliveries.set(deliveryId, now + GITHUB_DELIVERY_TTL_MS);
                }

                const payload = JSON.parse(body);
                const event = req.headers['x-github-event'];

                if (event === 'push') {
                    const allowedRepo = (process.env.GITHUB_ALLOWED_REPO || 'jeiden83/sengo_bot').trim().toLowerCase();
                    const payloadRepo = String(payload.repository?.full_name || '').trim().toLowerCase();
                    const payloadRef = String(payload.ref || '').trim();
                    if (payloadRepo !== allowedRepo || payloadRef !== 'refs/heads/main') {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, ignored: true }));
                        return;
                    }

                    await handlePushEvent(client, dbRes, payload);

                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true }));

                    // Auto-deploy: actualizar repositorio y reiniciar proceso completo en producción (Wispbyte)
                    const { exec } = require('child_process');
                    exec('git pull origin main', async (gitErr, stdout) => {
                        if (gitErr) {
                            Logger.system(`[Webhook] Error al ejecutar git pull: ${gitErr.message}`);
                            try {
                                const { setBotPresence } = require("../../listeners/login.js");
                                setBotPresence(client);
                            } catch {}
                            return;
                        }

                        Logger.system(`[Webhook] Git pull completado exitosamente: ${stdout.trim()}`);

                        const isLocalDev = process.env.START_NGROK === 'true';
                        if (!isLocalDev && process.env.RENDER !== 'true') {
                            Logger.system('[Webhook] Reiniciando proceso completo para cargar todos los módulos actualizados...');
                            try {
                                if (client) {
                                    if (client.user) client.user.setActivity(null);
                                    client.destroy();
                                }
                                if (serverInstance) serverInstance.close();
                            } catch (closeErr) {
                                Logger.system(`[Webhook] Aviso al cerrar recursos antes de reiniciar: ${closeErr.message}`);
                            }
                            setTimeout(() => process.exit(0), 1000);
                            return;
                        }

                        // Fallback en caliente (entorno local/Render)
                        try {
                            const { load_listeners } = require("../../listeners/commands.js");
                            await load_listeners(dbRes, client, config);
                            const { setBotPresence } = require("../../listeners/login.js");
                            setBotPresence(client);
                            Logger.system(`[Webhook] Comandos, vistas y listeners recargados en caliente tras deploy.`);
                        } catch (recErr) {
                            Logger.system(`[Webhook] Error al recargar listeners tras pull: ${recErr.message}`);
                        }
                    });
                    return;
                }

                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true }));
            } catch (err) {
                console.error("Error procesando el webhook de GitHub:", err);
                const statusCode = err.message === 'Payload Too Large' ? 413 : 400;
                res.writeHead(statusCode, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Invalid payload' }));
            }
        } else {
            res.writeHead(404, { 'Content-Type': 'text/plain', 'X-Content-Type-Options': 'nosniff' });
            res.end('Not Found');
        }
        } catch (unhandledErr) {
            console.error('[HTTP] Error no controlado en servidor webhook:', unhandledErr.message);
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
                res.end(JSON.stringify({ error: 'Error interno del servidor' }));
            } else {
                try { res.destroy(); } catch {}
            }
        }
    });

    // Límites defensivos contra Slowloris y agotamiento de sockets (SEC-17)
    server.maxConnections = 250;
    server.headersTimeout = 15000;
    server.requestTimeout = 30000;
    server.keepAliveTimeout = 15000;
    server.on('clientError', (err, socket) => {
        if (socket && socket.writable) {
            socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        }
    });

    server.on('error', (err) => {
        Logger.system(`Error en el servidor de webhook de GitHub en puerto ${port}: ${err.message}`);
    });

    // Enlazar explícitamente a 0.0.0.0 para alcance global y soporte de Docker/Render
    server.listen(port, '0.0.0.0', () => {
        // Silencioso por petición de limpieza de logs
    });

    serverInstance = server;
}

/**
 * Procesa el evento 'push' de GitHub y envía notificaciones a todos los canales registrados.
 */
async function handlePushEvent(client, dbRes, payload) {
    const repoName = payload.repository?.full_name || 'Desconocido';
    const repoUrl = payload.repository?.html_url || '';
    const branchName = payload.ref ? payload.ref.replace('refs/heads/', '') : 'main';
    const pusher = payload.pusher?.name || 'Desconocido';
    const pusherAvatar = payload.sender?.avatar_url || '';
    const commits = payload.commits || [];

    if (commits.length === 0) return;

    // Obtener canales registrados
    let registeredChannels = [];
    try {
        registeredChannels = await getWebhookChannels(dbRes.Webhook);
    } catch (err) {
        console.error("Error obteniendo canales de webhook desde la BD:", err);
        return;
    }

    if (registeredChannels.length === 0) return;

    // Obtener versión de Sengo
    const pkgPath = path.join(__dirname, '../../package.json');
    let version = '2.0.0';
    try {
        if (fs.existsSync(pkgPath)) {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            version = pkg.version;
        }
    } catch (e) {
        console.error("Error reading version in handlePushEvent:", e);
    }

    // Cambiar estatus del bot para indicar el reinicio por deploy en Discord
    if (client && client.user) {
        try {
            client.user.setPresence({
                status: 'dnd',
                activities: [{
                    name: `Reiniciando por deploy... (v${version})`,
                    type: ActivityType.Watching
                }]
            });
            Logger.system(`[Webhook] Cambiado presencia de bot a 'Reiniciando por deploy... (v${version})'`);
        } catch (e) {
            console.error("Error al actualizar presencia en el webhook:", e);
        }
    }

    // Crear el resumen de cambios y uso de comandos
    let changesSummary = '';
    let commandUsage = '';
    let commitsShown = 0;
    const maxCommitsToShow = 12;

    commits.forEach((commit, index) => {
        const messageLines = commit.message.split('\n').map(l => l.trim()).filter(Boolean);
        if (messageLines.length > 0) {
            const title = messageLines[0];
            const shortHash = commit.id.substring(0, 7);

            if (index < maxCommitsToShow) {
                changesSummary += `• [\`${shortHash}\`](${commit.url}) ${title} - *${commit.author.name}*\n`;
                commitsShown++;

                if (messageLines.length > 1) {
                    const bodyLines = messageLines.slice(1);
                    const bodyText = bodyLines.join('\n');
                    if (/uso|comando|flag|s\.|ejemplo|alias|run/i.test(bodyText)) {
                        let chunk = ` ▸ *Commit \`${shortHash}\`:*\n${bodyLines.map(l => `   ${l}`).join('\n')}\n`;
                        if (commandUsage.length + chunk.length < 1500) {
                            commandUsage += chunk;
                        }
                    }
                }
            }
        }
    });

    if (commits.length > maxCommitsToShow) {
        const remaining = commits.length - commitsShown;
        let compareUrl = repoUrl;
        if (payload.before && payload.after && payload.before !== '0000000000000000000000000000000000000000' && payload.after !== '0000000000000000000000000000000000000000') {
            compareUrl = `${repoUrl}/compare/${payload.before.substring(0, 7)}...${payload.after.substring(0, 7)}`;
        }
        changesSummary += `• *...y ${remaining} commits más. [Ver comparación completa en GitHub](${compareUrl})*\n`;
    }

    if (commandUsage) {
        commandUsage = `📖 **Uso de Comandos / Nuevas Funciones:**\n${commandUsage}\n`;
    }

    // Obtener estadísticas de líneas y archivos modificados
    const before = payload.before;
    const after = payload.after;
    const stats = await fetchGithubStats(repoName, before, after);

    let addedCount = 0;
    let modifiedCount = 0;
    let removedCount = 0;
    if (!stats) {
        commits.forEach(c => {
            if (c.added && Array.isArray(c.added)) addedCount += c.added.length;
            if (c.modified && Array.isArray(c.modified)) modifiedCount += c.modified.length;
            if (c.removed && Array.isArray(c.removed)) removedCount += c.removed.length;
        });
    }

    let statsLine = "";
    if (stats) {
        statsLine = `🟢 \`+${stats.additions}\` additions   🔴 \`-${stats.deletions}\` deletions   •   📁 \`${stats.filesChanged}\` archivo(s) modificado(s)`;
    } else {
        const parts = [];
        if (modifiedCount > 0) parts.push(`📂 \`${modifiedCount}\` modif.`);
        if (addedCount > 0) parts.push(`🆕 \`${addedCount}\` añad.`);
        if (removedCount > 0) parts.push(`❌ \`${removedCount}\` elim.`);
        statsLine = parts.length > 0 ? parts.join('   •   ') : `📁 Sin cambios detectados`;
    }

    const lastCommit = commits[commits.length - 1];
    const lastCommitHash = lastCommit.id.substring(0, 7);
    const lastCommitMessage = lastCommit.message.split('\n')[0];
    const lastCommitUrl = lastCommit.url;

    let embedDescription = 
        `**Cambios en este push:**\n${changesSummary}\n` +
        commandUsage +
        `**Detalles de la actualización:**\n` +
        `• **Último commit:** [\`${lastCommitHash}\`](${lastCommitUrl}) ${lastCommitMessage}\n` +
        `• **Commits totales:** \`${commits.length}\` commit(s)\n` +
        `• **Estadísticas:** ${statsLine}`;

    const safeRepoUrl = /^https:\/\/github\.com\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+/.test(repoUrl) ? repoUrl : null;
    const embed = new EmbedBuilder()
        .setTitle(`🚀 Nueva version de Sengo`)
        .setDescription(embedDescription)
        .setColor('#24292e') // Color gris oscuro de GitHub
        .setFooter({ text: `Pushed by ${pusher}`, iconURL: /^https:\/\//.test(pusherAvatar) ? pusherAvatar : undefined })
        .setTimestamp();
    if (safeRepoUrl) embed.setURL(safeRepoUrl);

    // Enviar el embed a cada canal registrado sin permitir menciones arbitrarias
    for (const ch of registeredChannels) {
        try {
            const channel = await client.channels.fetch(ch.channel_id);
            if (channel && channel.isTextBased()) {
                await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
            }
        } catch (err) {
            console.error(`No se pudo enviar notificación de commits al canal ${ch.channel_id} (Servidor: ${ch.guild_name || 'Desconocido'}):`, err.message);
        }
    }
}

module.exports = {
    initWebhookServer,
    serverInstance,
    getNgrokProcess: () => ngrokProcess,
    killNgrok: () => {
        if (ngrokProcess) {
            ngrokProcess.kill();
            ngrokProcess = null;
            Logger.system("Proceso de ngrok finalizado.");
        }
    }
};
