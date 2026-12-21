// Sengo Studio: router por hash, estado global, topbar y panel de usuario.
import { h, replace, fmtEta, fmtDate } from './lib/dom.js';
import { state, api, dispatch, toast, parseHash, applyServerTime, nowMs, draft } from './lib/store.js';
import { initI18n } from './lib/i18n.js';
import * as renderView from './views/render.js';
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
    chip.textContent = `motor ${exe.version || 'sin binario'} · ${worker.running ? 'worker activo' : 'worker parado'}`;
    chip.title = exe.exists ? `${exe.path}\nCompilado ${fmtDate(exe.mtime)}\n${engine.hardware ? engine.hardware.cpus + ' CPU · ' + engine.hardware.memGB + ' GB RAM' : ''}` : 'Compila el renderer (cargo build --release)';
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

  const loginName = h('input', { class: 'input', placeholder: 'usuario', autocomplete: 'username', 'aria-label': 'Usuario de inicio de sesión' });
  const loginPass = h('input', { class: 'input', type: 'password', placeholder: 'contraseña', autocomplete: 'current-password', 'aria-label': 'Contraseña de inicio de sesión' });
  const loginBtn = h('button', { class: 'btn btn-secondary btn-sm', type: 'submit' }, 'Entrar');
  const loginForm = h('form', { style: { display: 'grid', gap: '8px' } }, loginName, loginPass, loginBtn);
  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/auth/login', { method: 'POST', body: { name: loginName.value, password: loginPass.value } });
      toast('Sesión iniciada', 'ok');
      await boot();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  const regName = h('input', { class: 'input', placeholder: 'usuario nuevo', autocomplete: 'off', 'aria-label': 'Nombre de la cuenta nueva' });
  const regPass = h('input', { class: 'input', type: 'password', placeholder: 'contraseña (mín. 8)', autocomplete: 'new-password', 'aria-label': 'Contraseña de la cuenta nueva' });
  const regBtn = h('button', { class: 'btn btn-secondary btn-sm', type: 'submit' }, 'Crear cuenta');
  const regForm = h('form', { style: { display: 'grid', gap: '8px' } }, regName, regPass, regBtn);
  regForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/auth/register', { method: 'POST', body: { name: regName.value, password: regPass.value } });
      toast('Cuenta creada e iniciada', 'ok');
      await boot();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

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
  return;
  // Bloque legado de login local (no usado online)
  if (false) {
    parts.push(h('hr'), h('h3', null, 'Ajustes'), loginForm, regForm);
  }

  if (me.is_admin) {
    const set = state.settings || {};
    const cdIn = h('input', { class: 'input', type: 'number', min: 0, max: 86400, value: set.cooldown_seconds ?? '300', 'aria-label': 'Segundos entre renders' });
    const retIn = h('input', { class: 'input', type: 'number', min: 0, max: 3650, value: set.retention_days ?? '7', 'aria-label': 'Días de retención' });
    const parIn = h('input', { class: 'input', type: 'number', min: 1, max: 4, value: set.max_parallel ?? '1', 'aria-label': 'Renders en paralelo' });
    const saveBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, 'Guardar ajustes');
    saveBtn.addEventListener('click', async () => {
      try {
        const res = await api('/api/settings', { method: 'PUT', body: { cooldown_seconds: Number(cdIn.value), retention_days: Number(retIn.value), max_parallel: Number(parIn.value) } });
        state.settings = res.settings;
        state.cooldown = res.cooldown;
        state.retentionDays = Number(res.settings.retention_days ?? 7);
        toast('Ajustes guardados', 'ok');
        renderUserPanel();
      } catch (e) {
        toast(e.message, 'error');
      }
    });
    parts.push(
      h('hr'),
      h('h3', null, 'Ajustes del Studio (admin)'),
      h('div', { class: 'form-grid' }, h('div', { class: 'field' }, h('label', null, 'Segundos entre renders'), cdIn), h('div', { class: 'field' }, h('label', null, 'Días de retención'), retIn), h('div', { class: 'field' }, h('label', null, 'Renders en paralelo'), parIn)),
      h('p', { class: 'small muted' }, 'Retención 0 = conservar siempre. El admin no tiene límite entre renders.'),
      h('div', null, saveBtn)
    );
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
