// Estado compartido, cliente de la API y toasts.

export const state = {
  schema: [],
  defaults: null,
  resolutionPresets: [],
  presets: { user: [], builtin: [] },
  skins: [],
  engine: null,
  cooldown: null,
  retentionDays: 7,
  settings: null,
  users: null,
  docs: [],
  me: null,
  replays: [],
  renders: [],
  serverTimeOffset: 0,
};

const listeners = new Map(); // event -> Set<fn>

export function on(event, fn) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(fn);
  return () => listeners.get(event)?.delete(fn);
}

export function dispatch(event, data) {
  for (const fn of listeners.get(event) || []) {
    try {
      fn(data);
    } catch (e) {
      console.error('[studio] listener error', e);
    }
  }
}

export const BASE = '/studio';
const GET_CACHE_TTL_MS = 15000;
const getCache = new Map(); // url -> { at, data }
const getInflight = new Map(); // url -> Promise

export function clearApiCache() {
  getCache.clear();
}

export async function api(path, { method = 'GET', body, headers = {}, raw = null, cache = true } = {}) {
  const target = path.startsWith('/api/') ? `${BASE}${path}` : path;
  const upper = String(method || 'GET').toUpperCase();
  const isCacheableGet =
    cache &&
    upper === 'GET' &&
    /^\/studio\/api\/(replays|renders|presets|skins)(\?.*)?$/.test(target);

  if (isCacheableGet) {
    const hit = getCache.get(target);
    if (hit && Date.now() - hit.at < GET_CACHE_TTL_MS) return hit.data;
    if (getInflight.has(target)) return getInflight.get(target);
  } else if (upper !== 'GET' && upper !== 'HEAD') {
    // Cualquier mutación invalida la caché de lectura para evitar datos viejos.
    getCache.clear();
  }

  // X-Studio: el servidor exige esta cabecera en toda mutación (anti-CSRF).
  // cache: 'no-store' evita que el navegador cachee páginas HTML 200 del proxy 502 de Wispbyte.
  const opts = { method: upper, headers: { 'X-Studio': '1', ...headers }, credentials: 'same-origin', cache: 'no-store' };
  if (raw !== null && raw !== undefined) {
    opts.body = raw;
  } else if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const run = (async () => {
    const attemptFetch = async () => {
      let res;
      try {
        res = await fetch(target, opts);
      } catch (e) {
        const err = new Error('No hay conexión con el servidor de Sengo Studio');
        err.status = 0;
        throw err;
      }
      const text = await res.text();
      let data = null;
      let parseFailed = false;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        parseFailed = true;
        const isHtml = /^\s*</.test(text || '');
        const clean = isHtml
          ? 'El servidor de Sengo Studio está reiniciando o no responde (reintenta en unos segundos)'
          : text;
        data = { error: clean };
      }
      return { res, data, parseFailed };
    };

    let { res, data, parseFailed } = await attemptFetch();
    // Si Wispbyte está reiniciando (502/503/504 o HTML 200 del proxy), reintentar hasta 2 veces en GET.
    const retryDelays = [800, 1800];
    for (const delay of retryDelays) {
      if (upper !== 'GET' || (!parseFailed && res.status < 502)) break;
      await new Promise((r) => setTimeout(r, delay));
      ({ res, data, parseFailed } = await attemptFetch());
    }
    if (!res.ok || parseFailed) {
      const err = new Error((data && data.error) || `Error ${res.status}`);
      err.status = parseFailed && res.ok ? 503 : res.status;
      err.data = data;
      throw err;
    }
    if (isCacheableGet) {
      getCache.set(target, { at: Date.now(), data });
    }
    return data;
  })();

  if (isCacheableGet) {
    getInflight.set(target, run);
    run.finally(() => getInflight.delete(target));
  }
  return run;
}

export function toast(message, kind = 'info', ms = 4200) {
  const host = document.getElementById('toasts');
  if (!host) return;
  const el = document.createElement('div');
  el.className = `toast${kind === 'error' ? ' err' : kind === 'ok' ? ' ok' : ''}`;
  el.textContent = message;
  host.appendChild(el);
  setTimeout(() => el.remove(), ms);
}

export function nowMs() {
  return Date.now() + state.serverTimeOffset;
}

export function applyServerTime(serverTime) {
  if (!serverTime) return;
  state.serverTimeOffset = Date.parse(serverTime) - Date.now();
}

export function getPath(obj, p) {
  return p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

export function setPath(obj, p, val) {
  const keys = p.split('.');
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (cur[keys[i]] == null || typeof cur[keys[i]] !== 'object') cur[keys[i]] = {};
    cur = cur[keys[i]];
  }
  cur[keys[keys.length - 1]] = val;
}

export function mergeDeep(base, patch) {
  const out = JSON.parse(JSON.stringify(base ?? {}));
  if (!patch || typeof patch !== 'object') return out;
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) out[k] = mergeDeep(out[k], v);
    else if (v !== undefined) out[k] = Array.isArray(v) ? JSON.parse(JSON.stringify(v)) : v;
  }
  return out;
}

export function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

// Borrador del formulario de render (persiste entre vistas y recargas).
const DRAFT_KEY = 'studio.draft.v1';
export const draft = {
  data: { presetId: null, presetName: null, options: null, replayId: null, bypassCache: false },
  load() {
    try {
      const raw = localStorage.getItem(DRAFT_KEY);
      if (raw) this.data = { ...this.data, ...JSON.parse(raw) };
    } catch {
      /* ignorar */
    }
    return this.data;
  },
  save(patch) {
    Object.assign(this.data, patch);
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify(this.data));
    } catch {
      /* ignorar */
    }
  },
};

/**
 * Prepara el borrador de Render con el replay y las opciones de un render existente, para
 * "Re-renderizar": el usuario llega a Render con todo seleccionado y puede cambiar algo antes
 * de lanzar la nueva versión.
 */
export function renderToDraft(render) {
  let opts = null;
  try {
    opts = render && render.options ? JSON.parse(JSON.stringify(render.options)) : null;
  } catch {
    opts = null;
  }
  const presetId = (render && render.preset_id) || null;
  let presetName = (render && render.preset_name) || null;
  let stamp = null;
  // Si el render tiene preset y ese preset sigue existiendo, se cargan sus opciones ACTUALES
  // (p. ej. si se editó el tamaño del cursor después de ese render) para que el nombre del
  // preset seleccionado y las opciones no diverjan.
  if (presetId) {
    const p = [...(state.presets.user || []), ...(state.presets.builtin || [])].find((x) => x.id === presetId);
    if (p) {
      presetName = p.name;
      stamp = p.updated_at || 'static';
      try {
        opts = JSON.parse(JSON.stringify(p.options));
      } catch {
        /* mantener la instantánea del render */
      }
    }
  }
  draft.save({
    replayId: (render && render.replay_id) || null,
    presetId,
    presetName,
    options: opts,
    bypassCache: false,
    presetUpdatedAt: stamp,
  });
  return draft;
}

export function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [pathPart, queryPart = ''] = raw.split('?');
  const parts = pathPart.split('/').filter(Boolean);
  const view = parts[0] || 'render';
  const sub = parts.slice(1).join('/');
  const params = new URLSearchParams(queryPart);
  return { view, sub, params };
}

export function navigate(view, params = {}, replace = false) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, v);
  }
  const url = `#/${view}${qs.toString() ? '?' + qs.toString() : ''}`;
  if (replace) history.replaceState(null, '', url);
  else location.hash = url;
}

export function setQuery(patch, replace = true) {
  const { view, sub, params } = parseHash();
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || v === null || v === '') params.delete(k);
    else params.set(k, v);
  }
  const qs = params.toString();
  const url = `#/${view}${sub ? '/' + sub : ''}${qs ? '?' + qs : ''}`;
  if (replace) history.replaceState(null, '', url);
  else location.hash = url;
}
