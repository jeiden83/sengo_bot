// services/colabDirectService.js
// Cliente directo de Google Colab T4 en Node.js para Sengo Studio / Discord renders.
// Elimina ~21 s de arranque en frío (GitHub Actions + pip install) conectando directo
// a la API de Colab (/tun/m/assign, Jupyter WebSocket, /tun/m/unassign).
//
// Protección anti-huérfanos (para no quemar cuota de GPU si Wispbyte se reinicia o cae el WS):
//   1. `try / finally` siempre ejecuta `unassign(endpoint)` al terminar el worker `--drain`.
//   2. Si el WebSocket cae a mitad de un render, pasa a modo monitor vía Supabase y apaga
//      el runtime en cuanto termina el render.
//   3. Al arrancar el bot (`startOrphanReaper`), consulta `/tun/m/assignments`:
//      - Si hay un runtime activo sin jobs en cola/procesando -> `unassign()` inmediato.
//      - Si hay un render en curso (reinicio de Wispbyte a mitad de render) -> espera a que
//        termine vía Supabase y ejecuta `unassign()` al instante.
//   4. Si Colab falla por cuota/límite, activa cooldown y cae al fallback de GitHub Actions (Kaggle).

const crypto = require('crypto');
const WebSocket = require('ws');
const { getSupabaseClient } = require('../db/database.js');
const Logger = require('../utils/logger.js');

function logInfo(msg) {
    console.log(msg);
    try { Logger.system(msg); } catch { /* ignorar */ }
}
function logWarn(msg) {
    console.warn(msg);
    try { Logger.system(msg); } catch { /* ignorar */ }
}

const COLAB_DOMAIN = 'https://colab.research.google.com';
const TUN_BASE = `${COLAB_DOMAIN}/tun/m`;
const XSSI_PREFIX = ")]}'\n";
const CLIENT_AGENT = 'colab-cli';

const IDLE_EXIT_S = Math.max(10, Number(process.env.COLAB_IDLE_EXIT_S || 15));
const ERROR_COOLDOWN_MS = Math.max(60, Number(process.env.COLAB_ERROR_COOLDOWN_S || 1800)) * 1000;
const MAX_SESSION_MS = Math.max(300, Number(process.env.COLAB_MAX_SESSION_S || 7200)) * 1000;
const WORKER_NAME = 'colab-t4';

// Script Python inyectado en el kernel de Colab (idéntico a scripts/cloud/colab_worker.py
// con watchdog de tiempo máximo integrado para evitar procesos colgados).
const COLAB_WORKER_PY = `
import json, os, shutil, subprocess, sys, tarfile, time
from pathlib import Path

t_start = time.perf_counter()

def setup_nvidia_icd():
    candidates = ["/usr/lib64-nvidia", "/usr/local/nvidia/lib64"]
    nv_dir = next((d for d in candidates if Path(d, "libEGL_nvidia.so.0").exists()), None)
    if not nv_dir:
        raise RuntimeError("NVIDIA EGL/Vulkan lib dir not found")
    egl_dir = Path("/usr/share/glvnd/egl_vendor.d")
    vk_dir = Path("/usr/share/vulkan/icd.d")
    egl_dir.mkdir(parents=True, exist_ok=True)
    vk_dir.mkdir(parents=True, exist_ok=True)
    (egl_dir / "10_nvidia.json").write_text(json.dumps({
        "file_format_version": "1.0.0",
        "ICD": {"library_path": f"{nv_dir}/libEGL_nvidia.so.0"}
    }))
    (vk_dir / "nvidia_icd.json").write_text(json.dumps({
        "file_format_version": "1.0.0",
        "ICD": {"library_path": f"{nv_dir}/libGLX_nvidia.so.0", "api_version": "1.4.312"}
    }))
    return nv_dir

def prepare_artifacts():
    exe = Path("/content/sengo-render")
    repo_dir = Path("/tmp/sengo-repo")
    bundle_tar = Path("/tmp/sengo-worker-bundle.tar.gz")
    r2_base = os.environ.get("R2_PUBLIC_URL", "").strip().rstrip("/")
    bin_url = os.environ.get("SENGO_BINARY_URL", "").strip() or (f"{r2_base}/bin/sengo-render-linux" if r2_base else "")
    bundle_url = os.environ.get("SENGO_BUNDLE_URL", "").strip() or (f"{r2_base}/bin/sengo-worker-bundle.tar.gz" if r2_base else "")
    procs = {}
    t_dl = time.perf_counter()
    if not exe.exists():
        if not bin_url:
            raise FileNotFoundError("Missing /content/sengo-render and R2_PUBLIC_URL")
        procs["bin"] = subprocess.Popen(["curl", "-fsSL", "-o", str(exe), bin_url])
    if not repo_dir.exists() and bundle_url:
        procs["bundle"] = subprocess.Popen(["curl", "-fsSL", "-o", str(bundle_tar), bundle_url])
    for name, p in procs.items():
        rc = p.wait()
        if name == "bin" and rc != 0:
            raise RuntimeError(f"Failed downloading binary (rc={rc})")
        if name == "bundle" and rc != 0:
            bundle_tar.unlink(missing_ok=True)
    if procs:
        print(f"[cloud] downloads finished in {time.perf_counter() - t_dl:.2f}s", flush=True)
    os.chmod(exe, 0o755)
    if not repo_dir.exists():
        if bundle_tar.exists() and bundle_tar.stat().st_size > 1024:
            repo_dir.mkdir(parents=True, exist_ok=True)
            with tarfile.open(bundle_tar, "r:gz") as tf:
                tf.extractall(repo_dir)
            bundle_tar.unlink(missing_ok=True)
        else:
            subprocess.run(["git", "clone", "--depth", "1", "https://github.com/jeiden83/sengo-droidrender.git", str(repo_dir)], check=True)
    return exe, repo_dir

def main():
    nv_dir = setup_nvidia_icd()
    exe, repo_dir = prepare_artifacts()
    idle_s = os.environ.get("WORKER_IDLE_EXIT_S", "15")
    max_s = int(os.environ.get("COLAB_MAX_WALL_S", "7200"))
    env = os.environ.copy()
    env.setdefault("WORKER_NAME", "colab-t4")
    env.setdefault("RENDERER_EXE", str(exe))
    env.setdefault("FFMPEG", "ffmpeg")
    env.setdefault("FFPROBE", "ffprobe")
    env.setdefault("WORKER_ENCODER", "nvenc")
    env.setdefault("WORKER_POLL_MS", "1500")
    env.setdefault("WORKER_MAX_RUNTIME_MS", str(max_s * 1000))
    env.setdefault("ASSETS", str(repo_dir / "assets" / "droid-default"))
    env.setdefault("CACHE", "/tmp/sengo-cache")
    env.setdefault("WORK_DIR", "/tmp/sengo-work")
    print(f"[cloud] READY in {time.perf_counter() - t_start:.2f}s (ICD={nv_dir}, idle_exit={idle_s}s)", flush=True)
    p = subprocess.Popen(
        ["node", str(repo_dir / "worker" / "worker.js"), "--drain", "--idle-exit-s", str(idle_s)],
        cwd=repo_dir,
        env=env,
    )
    try:
        rc = p.wait(timeout=max_s)
    except subprocess.TimeoutExpired:
        p.kill()
        rc = 124
    print(f"[cloud] worker exited rc={rc} total={time.perf_counter() - t_start:.2f}s", flush=True)
    sys.exit(rc)

if __name__ == "__main__":
    main()
`.trim();

// Estado interno en memoria (un único proceso en Wispbyte)
let cachedOAuthConfig = null;
let cachedAccessToken = null;
let cachedAccessExpiresAt = 0;

let activeLaunch = false;
let colabErrorUntil = 0;
const managedEndpoints = new Set(); // endpoints actualmente gestionados (launch o monitor)
let reaperStarted = false;

let loggedParseError = false;
function parseOAuthConfig() {
    if (cachedOAuthConfig) return cachedOAuthConfig;
    let raw = (process.env.COLAB_OAUTH_TOKEN_JSON || '').trim();
    if (!raw) return null;
    if ((raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"'))) {
        raw = raw.slice(1, -1).trim();
    }
    try {
        let parsed;
        try {
            parsed = JSON.parse(raw);
        } catch {
            // Wispbyte escapa comillas como \" al guardar JSON en .env
            parsed = JSON.parse(raw.replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
        }
        if (typeof parsed === 'string') parsed = JSON.parse(parsed);
        if (!parsed.refresh_token || !parsed.client_id || !parsed.client_secret) {
            if (!loggedParseError) {
                loggedParseError = true;
                logWarn('[ColabDirect] COLAB_OAUTH_TOKEN_JSON incompleto (faltan refresh_token/client_id/client_secret)');
            }
            return null;
        }
        cachedOAuthConfig = {
            refresh_token: parsed.refresh_token,
            client_id: parsed.client_id,
            client_secret: parsed.client_secret,
            token_uri: parsed.token_uri || 'https://oauth2.googleapis.com/token'
        };
        return cachedOAuthConfig;
    } catch (err) {
        if (!loggedParseError) {
            loggedParseError = true;
            logWarn(`[ColabDirect] COLAB_OAUTH_TOKEN_JSON no es JSON válido: ${err.message}`);
        }
        return null;
    }
}

function isConfigured() {
    if (String(process.env.COLAB_DIRECT_ENABLED || '1') === '0') return false;
    return Boolean(parseOAuthConfig());
}

async function getAccessToken(forceRefresh = false) {
    const cfg = parseOAuthConfig();
    if (!cfg) throw new Error('COLAB_OAUTH_TOKEN_JSON no configurado o inválido');
    if (!forceRefresh && cachedAccessToken && Date.now() < cachedAccessExpiresAt - 5 * 60 * 1000) {
        return cachedAccessToken;
    }
    const body = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: cfg.client_id,
        client_secret: cfg.client_secret,
        refresh_token: cfg.refresh_token
    });
    const res = await fetch(cfg.token_uri, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString()
    });
    const text = await res.text();
    if (!res.ok) {
        throw new Error(`OAuth refresh HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    const data = JSON.parse(text);
    if (!data.access_token) throw new Error('OAuth refresh sin access_token');
    cachedAccessToken = data.access_token;
    cachedAccessExpiresAt = Date.now() + Math.max(60, Number(data.expires_in || 3600)) * 1000;
    return cachedAccessToken;
}

function stripXssi(text) {
    if (!text) return '';
    return text.startsWith(XSSI_PREFIX) ? text.slice(XSSI_PREFIX.length) : text;
}

async function colabRequest(urlStr, { method = 'GET', headers = {}, body = undefined, retryAuth = true } = {}) {
    const token = await getAccessToken(false);
    const u = new URL(urlStr);
    if (u.hostname === 'colab.research.google.com') {
        u.searchParams.set('authuser', '0');
    }
    const reqHeaders = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'X-Colab-Client-Agent': CLIENT_AGENT,
        ...headers
    };
    const init = { method, headers: reqHeaders };
    if (method === 'POST') {
        init.body = body !== undefined ? body : '{}';
    }
    const res = await fetch(u.toString(), init);
    const raw = await res.text();
    if (res.status === 401 && retryAuth) {
        await getAccessToken(true);
        return colabRequest(urlStr, { method, headers, body, retryAuth: false });
    }
    if (!res.ok) {
        const err = new Error(`Colab ${method} ${u.pathname} HTTP ${res.status}: ${raw.slice(0, 240)}`);
        err.status = res.status;
        throw err;
    }
    const clean = stripXssi(raw).trim();
    if (!clean) return null;
    return JSON.parse(clean);
}

function uuidToColabNbh() {
    const id = crypto.randomUUID().replace(/-/g, '_');
    return id + '.'.repeat(Math.max(0, 44 - id.length));
}

async function listAssignments() {
    const data = await colabRequest(`${TUN_BASE}/assignments`);
    return Array.isArray(data?.assignments) ? data.assignments : [];
}

async function assignT4() {
    const nbh = uuidToColabNbh();
    const assignUrl = `${TUN_BASE}/assign?nbh=${encodeURIComponent(nbh)}&variant=GPU&accelerator=T4`;
    const first = await colabRequest(assignUrl, { method: 'GET' });
    if (first && first.endpoint && first.runtimeProxyInfo) {
        return {
            endpoint: first.endpoint,
            proxyUrl: first.runtimeProxyInfo.url,
            proxyToken: first.runtimeProxyInfo.token
        };
    }
    if (!first || !first.token) {
        throw new Error('Colab assign GET no devolvió XSRF token ni runtimeProxyInfo');
    }
    const second = await colabRequest(assignUrl, {
        method: 'POST',
        headers: { 'X-Goog-Colab-Token': first.token },
        body: '{}'
    });
    if (!second || !second.endpoint || !second.runtimeProxyInfo) {
        throw new Error('Colab assign POST no devolvió runtimeProxyInfo');
    }
    return {
        endpoint: second.endpoint,
        proxyUrl: second.runtimeProxyInfo.url,
        proxyToken: second.runtimeProxyInfo.token
    };
}

async function unassign(endpoint) {
    if (!endpoint) return false;
    const url = `${TUN_BASE}/unassign/${encodeURIComponent(endpoint)}`;
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            const first = await colabRequest(url, { method: 'GET' });
            if (!first || !first.token) return true; // ya no existe
            await colabRequest(url, {
                method: 'POST',
                headers: { 'X-Goog-Colab-Token': first.token },
                body: '{}'
            });
            console.log(`[ColabDirect] Runtime apagado OK: ${endpoint}`);
            return true;
        } catch (err) {
            if (err.status === 404 || err.status === 400) {
                return true; // ya estaba apagado
            }
            console.warn(`[ColabDirect] unassign(${endpoint}) intento ${attempt}/3 falló:`, err.message);
            if (attempt < 3) await new Promise((r) => setTimeout(r, 2000 * attempt));
        }
    }
    return false;
}

async function startKernel(proxyUrl, proxyToken) {
    const base = proxyUrl.replace(/\/+$/, '');
    const headers = {
        'X-Colab-Client-Agent': CLIENT_AGENT,
        'X-Colab-Runtime-Proxy-Token': proxyToken,
        'Content-Type': 'application/json'
    };
    for (let attempt = 1; attempt <= 3; attempt++) {
        const res = await fetch(`${base}/api/kernels`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ name: 'python3' })
        });
        if (res.ok) {
            const data = await res.json();
            if (data && data.id) return data.id;
        }
        const txt = await res.text().catch(() => '');
        if (attempt >= 3) throw new Error(`Jupyter /api/kernels HTTP ${res.status}: ${txt.slice(0, 200)}`);
        await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
}

function buildWorkerWrapperCode() {
    const envKeys = [
        'SUPABASE_URL', 'SUPABASE_KEY',
        'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'R2_BUCKET_NAME', 'R2_PUBLIC_URL',
        'GDRIVE_CLIENT_ID', 'GDRIVE_CLIENT_SECRET', 'GDRIVE_REFRESH_TOKEN', 'GDRIVE_FOLDER_ID', 'GDRIVE_SHARE',
        'SENGO_BINARY_URL', 'SENGO_BUNDLE_URL'
    ];
    const envObj = {
        WORKER_IDLE_EXIT_S: String(IDLE_EXIT_S),
        WORKER_NAME,
        COLAB_MAX_WALL_S: String(Math.round(MAX_SESSION_MS / 1000))
    };
    for (const k of envKeys) {
        if (process.env[k]) envObj[k] = process.env[k];
    }
    const envB64 = Buffer.from(JSON.stringify(envObj), 'utf8').toString('base64');
    const runnerB64 = Buffer.from(COLAB_WORKER_PY, 'utf8').toString('base64');
    return [
        'import base64, json, os, subprocess, sys',
        'from pathlib import Path',
        `for k, v in json.loads(base64.b64decode(${JSON.stringify(envB64)}).decode()).items():`,
        '    os.environ[k] = str(v)',
        'p = Path("/tmp/colab_worker.py")',
        `p.write_bytes(base64.b64decode(${JSON.stringify(runnerB64)}))`,
        'rc = subprocess.call([sys.executable, str(p)])',
        'print(f"[sengo-exec-done] rc={rc}", flush=True)'
    ].join('\n');
}

/**
 * Ejecuta código Python en un kernel Jupyter de Colab por WebSocket.
 * Devuelve { status: 'ok' | 'error' | 'disconnected' }.
 */
function executeOnKernel(proxyUrl, proxyToken, kernelId, code, { timeoutMs = MAX_SESSION_MS, onLog = null } = {}) {
    return new Promise((resolve) => {
        const sessionId = crypto.randomUUID();
        const msgId = crypto.randomUUID();
        const wsBase = proxyUrl.replace(/\/+$/, '').replace(/^http/i, 'ws');
        const wsUrl = `${wsBase}/api/kernels/${encodeURIComponent(kernelId)}/channels?session_id=${encodeURIComponent(sessionId)}&colab-runtime-proxy-token=${encodeURIComponent(proxyToken)}`;

        let settled = false;
        let pingTimer = null;
        let timeoutTimer = null;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            if (pingTimer) clearInterval(pingTimer);
            if (timeoutTimer) clearTimeout(timeoutTimer);
            try { ws.close(); } catch { /* ignorar */ }
            resolve(result);
        };

        const ws = new WebSocket(wsUrl, {
            headers: {
                'X-Colab-Client-Agent': CLIENT_AGENT,
                'X-Colab-Runtime-Proxy-Token': proxyToken
            }
        });

        timeoutTimer = setTimeout(() => {
            finish({ status: 'timeout' });
        }, timeoutMs);
        if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();

        ws.on('open', () => {
            const payload = {
                header: {
                    msg_id: msgId,
                    username: 'sengo',
                    session: sessionId,
                    msg_type: 'execute_request',
                    version: '5.3'
                },
                parent_header: {},
                metadata: {},
                content: {
                    code,
                    silent: false,
                    store_history: false,
                    user_expressions: {},
                    allow_stdin: false,
                    stop_on_error: true
                },
                buffers: [],
                channel: 'shell'
            };
            ws.send(JSON.stringify(payload));
            pingTimer = setInterval(() => {
                try {
                    if (ws.readyState === WebSocket.OPEN) ws.ping();
                } catch { /* ignorar */ }
            }, 25000);
            if (typeof pingTimer.unref === 'function') pingTimer.unref();
        });

        ws.on('message', (buf) => {
            let msg;
            try {
                msg = JSON.parse(buf.toString('utf8'));
            } catch {
                return;
            }
            const parentId = msg?.parent_header?.msg_id;
            if (parentId !== msgId) return;
            const mtype = msg.msg_type || msg.header?.msg_type;
            if (mtype === 'stream' && msg.content?.text && onLog) {
                onLog(String(msg.content.text));
            } else if (mtype === 'error' && onLog) {
                onLog(`[kernel-err] ${msg.content?.ename || 'Error'}: ${msg.content?.evalue || ''}\n`);
            } else if (mtype === 'execute_reply') {
                const st = msg.content?.status === 'ok' ? 'ok' : 'error';
                finish({ status: st });
            }
        });

        ws.on('error', (err) => {
            console.warn('[ColabDirect] WebSocket error:', err.message);
            finish({ status: 'disconnected', error: err.message });
        });

        ws.on('close', () => {
            finish({ status: 'disconnected' });
        });
    });
}

// ---------------------------------------------------------------------------
// Monitor vía Supabase + Reaper anti-huérfanos
// ---------------------------------------------------------------------------

async function getSupabaseQueueState() {
    const supabase = getSupabaseClient();
    if (!supabase) return { hasJobs: false, colabAlive: false };
    const cutoff = new Date(Date.now() - 60 * 1000).toISOString();
    const [jobsRes, workerRes] = await Promise.all([
        supabase
            .from('droid_render_jobs')
            .select('id,status')
            .in('status', ['queued', 'processing'])
            .limit(1),
        supabase
            .from('studio_workers')
            .select('worker_name,last_seen,active_jobs')
            .eq('worker_name', WORKER_NAME)
            .gte('last_seen', cutoff)
            .limit(1)
    ]);
    const hasJobs = Array.isArray(jobsRes.data) && jobsRes.data.length > 0;
    const colabAlive = Array.isArray(workerRes.data) && workerRes.data.length > 0;
    return { hasJobs, colabAlive };
}

/**
 * Si el WebSocket cayó a mitad de un render o Wispbyte se reinició mientras Colab seguía
 * renderizando, vigila Supabase cada 15 s y apaga el runtime en cuanto quede libre.
 */
async function monitorAndUnassign(endpoint, reason = 'reconnect') {
    if (!endpoint || managedEndpoints.has(endpoint)) return;
    managedEndpoints.add(endpoint);
    console.log(`[ColabDirect] Monitorizando runtime ${endpoint} (${reason}) para apagado seguro...`);
    const startedAt = Date.now();
    let idleSince = null;
    try {
        while (Date.now() - startedAt < MAX_SESSION_MS) {
            const { hasJobs, colabAlive } = await getSupabaseQueueState().catch(() => ({ hasJobs: false, colabAlive: false }));
            if (!hasJobs && !colabAlive) {
                if (!idleSince) idleSince = Date.now();
                // Si el worker ya marcó offline y no hay jobs, esperar 15 s de margen y apagar
                if (Date.now() - idleSince >= 15000) {
                    console.log(`[ColabDirect] Runtime ${endpoint} inactivo (${reason}) -> apagando GPU`);
                    await unassign(endpoint);
                    return;
                }
            } else if (!hasJobs && colabAlive) {
                if (!idleSince) idleSince = Date.now();
                // Si no hay jobs pero sigue latiendo más de 60 s sin drenar, apagar igual
                if (Date.now() - idleSince >= 60000) {
                    console.log(`[ColabDirect] Runtime ${endpoint} sin jobs por 60s -> apagando GPU`);
                    await unassign(endpoint);
                    return;
                }
            } else {
                idleSince = null;
            }
            await new Promise((r) => setTimeout(r, 15000));
        }
        console.warn(`[ColabDirect] Runtime ${endpoint} alcanzó tiempo máximo -> forzando apagado`);
        await unassign(endpoint);
    } finally {
        managedEndpoints.delete(endpoint);
    }
}

/**
 * Revisa si existen runtimes GPU de Colab huérfanos (ej. tras un reinicio de Wispbyte).
 * - Si no hay jobs activos ni worker vivo -> apaga de inmediato.
 * - Si hay un render en curso -> engancha `monitorAndUnassign` para apagarlo al terminar.
 */
async function reconcileOrphanRuntimes() {
    if (!isConfigured()) return;
    try {
        const list = await listAssignments();
        if (!list.length) return;
        const { hasJobs, colabAlive } = await getSupabaseQueueState().catch(() => ({ hasJobs: false, colabAlive: false }));
        for (const a of list) {
            const ep = a?.endpoint;
            if (!ep || managedEndpoints.has(ep)) continue;
            if (!hasJobs && !colabAlive) {
                console.warn(`[ColabDirect] Detectado runtime huérfano ${ep} (${a.accelerator}) sin actividad -> apagando`);
                await unassign(ep);
            } else {
                monitorAndUnassign(ep, 'post-restart').catch(() => {});
            }
        }
    } catch (err) {
        console.warn('[ColabDirect] Error en reconcileOrphanRuntimes:', err.message);
    }
}

function startOrphanReaper() {
    if (reaperStarted || !isConfigured()) return;
    reaperStarted = true;
    // Revisión inicial 10 s después de arrancar Wispbyte (captura cualquier GPU tras un restart)
    const initTimer = setTimeout(() => {
        reconcileOrphanRuntimes().catch(() => {});
    }, 10000);
    if (typeof initTimer.unref === 'function') initTimer.unref();

    // Red de seguridad cada 3 min por si algún endpoint escapara al flujo normal
    const periodic = setInterval(() => {
        if (!activeLaunch) reconcileOrphanRuntimes().catch(() => {});
    }, 3 * 60 * 1000);
    if (typeof periodic.unref === 'function') periodic.unref();
}

// ---------------------------------------------------------------------------
// Disparo bajo demanda desde DroidRenderModel
// ---------------------------------------------------------------------------

/**
 * Intenta encender Colab T4 directamente desde Node.js.
 * @param {object} [opts]
 * @param {Function} [opts.onFallback] Callback si Colab falla/está en cooldown (ej. disparar GitHub Actions -> Kaggle).
 * @returns {boolean} true si tomó el control del disparo, false si debe usar fallback inmediato.
 */
function triggerDirectColab({ onFallback = null } = {}) {
    if (!isConfigured()) return false;
    if (Date.now() < colabErrorUntil) {
        const remMin = Math.ceil((colabErrorUntil - Date.now()) / 60000);
        console.log(`[ColabDirect] En cooldown (${remMin}m) -> usando fallback`);
        return false;
    }
    if (activeLaunch) return true; // ya hay un Colab levantándose o corriendo

    activeLaunch = true;
    (async () => {
        let endpoint = null;
        let handedOffToMonitor = false;
        const t0 = Date.now();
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

            logInfo('[ColabDirect] Asignando GPU T4 directo...');
            const rt = await assignT4();
            endpoint = rt.endpoint;
            managedEndpoints.add(endpoint);
            logInfo(`[ColabDirect] T4 asignada en ${((Date.now() - t0) / 1000).toFixed(1)}s (${endpoint})`);

            const kernelId = await startKernel(rt.proxyUrl, rt.proxyToken);
            logInfo(`[ColabDirect] Kernel iniciado en ${((Date.now() - t0) / 1000).toFixed(1)}s -> lanzando worker...`);

            const code = buildWorkerWrapperCode();
            const res = await executeOnKernel(rt.proxyUrl, rt.proxyToken, kernelId, code, {
                timeoutMs: MAX_SESSION_MS,
                onLog: (chunk) => {
                    for (const line of chunk.split(/\r?\n/)) {
                        if (line.includes('[cloud]') || line.includes('[sengo-exec-done]') || line.includes('[kernel-err]')) {
                            console.log(`[ColabDirect] ${line}`);
                        }
                    }
                }
            });

            if (res.status === 'disconnected') {
                // El WebSocket cayó (ej. microcorte de red): no matar un render a medias,
                // pasar al monitor vía Supabase para apagar al terminar.
                console.warn(`[ColabDirect] WS desconectado en ${endpoint}; pasando a monitor Supabase`);
                managedEndpoints.delete(endpoint);
                handedOffToMonitor = true;
                monitorAndUnassign(endpoint, 'ws-disconnect').catch(() => {});
                return;
            }

            console.log(`[ColabDirect] Ejecución terminada (${res.status}) en ${((Date.now() - t0) / 1000).toFixed(1)}s`);
        } catch (err) {
            logWarn(`[ColabDirect] Error lanzando Colab: ${err.message}`);
            colabErrorUntil = Date.now() + ERROR_COOLDOWN_MS;
            if (typeof onFallback === 'function') {
                try { onFallback(); } catch { /* ignorar */ }
            }
        } finally {
            activeLaunch = false;
            if (endpoint && !handedOffToMonitor) {
                await unassign(endpoint);
                managedEndpoints.delete(endpoint);
            }
        }
    })();

    return true;
}

module.exports = {
    isConfigured,
    getAccessToken,
    listAssignments,
    assignT4,
    unassign,
    startKernel,
    executeOnKernel,
    reconcileOrphanRuntimes,
    startOrphanReaper,
    triggerDirectColab
};
