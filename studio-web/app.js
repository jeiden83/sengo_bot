// Sengo Studio: router por hash, estado global, topbar y panel de usuario.
import { h, replace, fmtEta, fmtDate } from './lib/dom.js';
import { state, api, dispatch, toast, parseHash, applyServerTime, nowMs, draft } from './lib/store.js';
import { initI18n } from './lib/i18n.js';
import * as renderView from './views/render.js?v=20270101b';
import * as historyView from './views/history.js';
import * as presetsView from './views/presets.js';
import * as skinsView from './views/skins.js';

const VIEWS = { render: renderView, history: historyView, presets: presetsView, skins: skinsView };
let currentCleanup = null;
let currentView = null;

async function loadCore() {
  const [schemaRes, meRes] = await Promise.all([api('/api/schema'), api('/api/me')]);
  state.schema = schemaRes.schema || [];
  state.defaults = schemaRes.defaults;
  state.resolutionPresets = schemaRes.resolution_presets || [];
  state.presets = schemaRes.presets || { user: [], builtin: [] };
  state.skins = schemaRes.skins || [];
  state.engine = schemaRes.engine;
  state.cooldown = meRes.cooldown || schemaRes.cooldown;
  state.retentionDays = schemaRes.retention_days ?? 7;
  state.settings = schemaRes.settings || null;
  state.users = schemaRes.users || null;
  state.docs = [];
  state.me = meRes.user
    ? { ...meRes.user, name: meRes.user.username || meRes.user.name || 'usuario', local: false, anonymous: false }
    : { name: 'anónimo', is_admin: false, local: false, anonymous: true };
  state.deleteRenderEnabled = schemaRes.delete_render_enabled !== false;
  state.mapUploadEnabled = schemaRes.map_upload_enabled !== false;
  state.mode = schemaRes.mode || 'local';
  applyServerTime(meRes.server_time);
  updateTopbar();
  // Precarga ligera en segundo plano para que cambiar de pestaña sea instantáneo.
  setTimeout(() => {
    Promise.allSettled([
      api('/api/replays').then((r) => { if (r && r.replays) state.replays = r.replays; }),
      api('/api/renders?limit=150').then((r) => { if (r && r.renders) state.renders = r.renders; }),
      api('/api/presets').then((r) => { if (r && (r.user || r.builtin)) state.presets = { user: r.user || [], builtin: r.builtin || [] }; }),
      api('/api/skins').then((r) => { if (r && r.skins) state.skins = r.skins; })
    ]);
  }, 150);
}

function updateTopbar() {
  const chip = document.getElementById('engine-chip');
  const engine = state.engine || {};
  const exe = engine.exe || {};
  const worker = engine.worker || {};
  if (chip) {
    const workerLabel = worker.running ? 'worker activo' : (worker.on_demand ? 'worker bajo demanda' : 'worker parado');
    chip.textContent = `motor ${exe.version || 'sin binario'} · ${workerLabel}`;
    if (exe.exists) {
      const hw = engine.hardware || null;
      const cpus = hw ? (hw.cores ?? hw.cpus) : null;
      const mem = hw ? (hw.mem_gb ?? hw.memGB) : null;
      const gpuMb = hw && hw.gpu ? hw.gpu.mem_total_mb : null;
      const parts = [];
      if (exe.path) parts.push(exe.path);
      if (exe.mtime) parts.push(`Compilado ${fmtDate(exe.mtime)}`);
      if (worker.on_demand && !worker.running) parts.push('Worker GPU en la nube bajo demanda (se enciende al encolar un render)');
      if (cpus || mem) parts.push(`${cpus ?? '?'} CPU · ${mem ?? '?'} GB RAM${gpuMb ? ` · GPU ${Math.round(gpuMb / 1024)} GB` : ''}`);
      chip.title = parts.join('\n') || chip.textContent;
    } else {
      chip.title = state.mode === 'online' ? 'No hay worker disponible' : 'Compila el renderer (cargo build --release)';
    }
  }
  const userBtn = document.getElementById('user-btn');
  if (userBtn && state.me) {
    userBtn.textContent = `${state.me.name}${state.me.is_admin ? ' · admin' : ''}`;
  }
  // Docs es solo para admin: oculta la pestaña al resto de cuentas.
  const docsTab = document.querySelector('.tabs a[data-tab="docs"]');
  if (docsTab) docsTab.hidden = !(state.me && state.me.is_admin);
  const { view } = parseHash();
  for (const a of document.querySelectorAll('.tabs a')) {
    a.setAttribute('aria-current', a.dataset.tab === view ? 'page' : 'false');
  }
}

function closeUserPanel() {
  const panel = document.getElementById('user-panel');
  const btn = document.getElementById('user-btn');
  if (panel) panel.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function renderUserPanel() {
  const panel = document.getElementById('user-panel');
  if (!panel) return;
  const me = state.me || {};
  const cd = state.cooldown || {};
  const remaining = cd.exempt ? 0 : cd.until ? Math.max(0, Math.ceil((Date.parse(cd.until) - nowMs()) / 1000)) : cd.remaining_s || 0;

  const parts = [
    h('div', null, h('h3', null, `Cuenta: ${me.name}${me.is_admin ? ' (admin)' : ''}`), h('p', { class: 'small muted' }, me.anonymous ? 'Sesión anónima. Vincula tu cuenta de osu! para guardar tus presets, skins e historial entre dispositivos.' : 'Sesión iniciada con osu! OAuth.')),
    h('p', { class: 'small muted' }, cd.exempt ? 'Límite entre renders: exento por ser admin.' : remaining > 0 ? `Próximo render disponible en ${fmtEta(remaining)}.` : `Límite entre renders: ${cd.seconds ?? 300} s.`),
  ];
  if (me.anonymous) {
    parts.push(h('div', null, h('a', { class: 'btn btn-primary btn-sm', href: '/studio/api/auth/osu' }, 'Iniciar sesión con osu!')));
  } else {
    const outBtn = h('button', { class: 'btn btn-secondary btn-sm', type: 'button' }, 'Cerrar sesión');
    outBtn.addEventListener('click', async () => {
      await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
      await boot();
    });
    parts.push(h('div', null, outBtn));
  }
  replace(panel, ...parts);
}

let booting = false;
async function boot() {
  if (booting) return;
  booting = true;
  try {
    draft.load();
    await loadCore();
    renderUserPanel();
    if (currentView) {
      if (currentCleanup) {
        try {
          currentCleanup();
        } catch {
          /* ignorar */
        }
        currentCleanup = null;
      }
      if (currentView === renderView || currentView === historyView) {
        // remontar con datos frescos
        const v = currentView;
        await mountView(v);
      }
    }
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    booting = false;
  }
}

async function mountView(view) {
  const root = document.getElementById('view');
  const { params } = parseHash();
  replace(root, h('div', { class: 'stack' }, h('div', { class: 'skeleton skeleton-block', style: { aspectRatio: 'auto', height: '88px', maxWidth: '520px' } }), h('div', { class: 'skeleton', style: { height: '14px', width: '70%' } })));
  try {
    const cleanup = await view.mount(root, { params });
    currentCleanup = typeof cleanup === 'function' ? cleanup : null;
    currentView = view;
  } catch (e) {
    replace(root, h('div', { class: 'error-state' }, h('strong', null, 'No se pudo abrir la vista'), h('p', null, e.message), h('button', { class: 'btn btn-secondary btn-sm', type: 'button', onClick: () => route(true) }, 'Reintentar')));
  }
}

async function route(force = false) {
  if (!state.me) return;
  const { view } = parseHash();
  // Si una cuenta no admin entra directo a #/docs, se redirige a Render.
  if (view === 'docs' && !state.me.is_admin) {
    if (location.hash !== '#/render') {
      location.hash = '#/render';
      return;
    }
  }
  const target = VIEWS[view] || renderView;
  updateTopbar();
  closeUserPanel();
  if (!force && target === currentView) return;
  if (currentCleanup) {
    try {
      currentCleanup();
    } catch {
      /* ignorar */
    }
    currentCleanup = null;
  }
  if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur();
  await mountView(target);
}

function initEvents() {
  const es = new EventSource('/studio/api/events');
  es.addEventListener('render', (e) => {
    try {
      dispatch('render', JSON.parse(e.data));
    } catch {
      /* ignorar */
    }
  });
  es.addEventListener('settings', () => {
    api('/api/schema').then((s) => {
      state.settings = s.settings || state.settings;
      state.retentionDays = s.retention_days ?? state.retentionDays;
    });
  });
  // Health periódico para el chip del motor/worker
  setInterval(async () => {
    if (document.hidden) return;
    try {
      const hres = await api('/api/health');
      if (hres && hres.engine) {
        state.engine = hres.engine;
        state.retentionDays = hres.retention_days ?? state.retentionDays;
        updateTopbar();
        dispatch('health', hres.engine);
      }
    } catch {
      /* ignorar */
    }
  }, 15000);
}

async function main() {
  initI18n();
  const userBtn = document.getElementById('user-btn');
  userBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const panel = document.getElementById('user-panel');
    const willOpen = panel.hidden;
    panel.hidden = !willOpen;
    userBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    if (willOpen) renderUserPanel();
  });
  document.addEventListener('click', (e) => {
    const panel = document.getElementById('user-panel');
    if (panel && !panel.hidden && !panel.contains(e.target) && e.target !== userBtn) closeUserPanel();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeUserPanel();
  });

  initEvents();
  try {
    await loadCore();
  } catch (e) {
    replace(document.getElementById('view'), h('div', { class: 'error-state' }, h('strong', null, 'No se pudo conectar con el Studio'), h('p', null, 'Arranca el servidor con: node studio/server.js'), h('p', { class: 'small' }, e.message)));
    return;
  }
  window.addEventListener('hashchange', () => route());
  await route(true);
}

main();
