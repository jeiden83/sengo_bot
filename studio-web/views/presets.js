// Vista Presets: lista + editor dinámico (controles por tipo) + vista previa antes/después
// (still CPU del renderer en un instante del mapa, con el preset guardado vs el borrador).
import { h, replace, btn, fmtDate, debounce } from '../lib/dom.js';
import { api, state, toast, mergeDeep, clone, getPath, setPath, draft, navigate } from '../lib/store.js';

let cleanups = [];

const GROUP_HELP = {
  Video: 'Ajustes del MP4: resolución, fps y motion blur.',
  Gameplay: 'Cómo se ve la jugada: fondo, cursor, efectos y colores de combo.',
  HUD: 'Contadores de la interfaz de droid que se muestran en el vídeo.',
  Audio: 'Música, hitsounds, offset y bitrate del audio (slider 64k–192k).',
  Recorte: 'Tramo del mapa a renderizar en ms de mapa (vacío = mapa completo).',
  Extras: 'Mods forzados y velocidad extra.',
};

export async function mount(root) {
  let selected = null; // { id (user) | null, builtinId, name, source, baseOptions, options, original }
  let replays = [];
  let tMs = 0;
  let previewReplayId = null;
  let previewTokens = { before: 0, after: 0 };
  let previewUrls = { before: null, after: null };
  let previewState = { before: { loading: false, error: null }, after: { loading: false, error: null } };
  let zoomed = false;

  const listPanel = h('section', { class: 'panel' });
  const previewPanel = h('section', { class: 'panel presets-preview' });
  const editorPanel = h('section', { class: 'panel presets-editor' });
  const sidePanel = h('div', { class: 'presets-side' }, listPanel);

  const layoutEl = h('div', { class: 'presets-layout' }, previewPanel, sidePanel, editorPanel);
  replace(
    root,
    h('div', { class: 'page-head' }, h('h1', null, 'Presets'), h('p', null, 'Edita cualquier preset con controles y mira el antes y el después en un frame del mapa antes de guardarlo. Los integrados se pueden editar; al guardar se crea una copia tuya.')),
    layoutEl
  );

  // La altura se calcula con la posición real del layout para que quepa exacto en el
  // viewport (sin scrollbar de página en escritorio) y los paneles hagan su propio scroll.
  function fitLayout() {
    if (window.innerWidth <= 1080) {
      layoutEl.style.height = '';
      return;
    }
    const top = layoutEl.getBoundingClientRect().top + window.scrollY;
    const host = layoutEl.parentElement;
    const bottomPad = host ? parseFloat(getComputedStyle(host).paddingBottom) || 0 : 0;
    // -2 px de margen por redondeos subpíxel para no provocar scrollbar de página.
    const avail = window.innerHeight - top - bottomPad - 2;
    layoutEl.style.height = Math.max(540, Math.floor(avail)) + 'px';
  }
  fitLayout();
  window.addEventListener('resize', fitLayout);
  cleanups.push(() => {
    window.removeEventListener('resize', fitLayout);
    layoutEl.style.height = '';
  });

  function setZoom(v) {
    zoomed = !!v;
    previewPanel.classList.toggle('zoomed', zoomed);
    document.body.classList.toggle('no-scroll', zoomed);
    const b = previewPanel.querySelector('[data-zoom-btn]');
    if (b) {
      b.querySelector('span').textContent = zoomed ? 'Reducir' : 'Agrandar';
      b.setAttribute('title', zoomed ? 'Vuelve al tamaño normal del panel (Esc).' : 'Amplía el antes/después a toda la pantalla para revisar los cambios con detalle.');
    }
  }
  const onZoomKey = (e) => {
    if (e.key === 'Escape' && zoomed) setZoom(false);
  };
  window.addEventListener('keydown', onZoomKey);
  cleanups.push(() => {
    window.removeEventListener('keydown', onZoomKey);
    document.body.classList.remove('no-scroll');
  });

  async function refreshLists() {
    const [all, reps] = await Promise.all([api('/api/presets'), api('/api/replays')]);
    state.presets = all;
    replays = reps.replays || [];
    if (!previewReplayId || !replays.some((r) => r.id === previewReplayId)) {
      previewReplayId = draft.data.replayId && replays.some((r) => r.id === draft.data.replayId) ? draft.data.replayId : replays[0]?.id || null;
      setDefaultTime();
    }
    renderList();
  }

  function setDefaultTime() {
    const rep = replays.find((r) => r.id === previewReplayId);
    const meta = rep && rep.map_meta ? rep.map_meta : null;
    if (meta && Number.isFinite(meta.start_ms) && Number.isFinite(meta.end_ms)) {
      tMs = Math.max(0, Math.round(meta.start_ms + (meta.end_ms - meta.start_ms) * 0.35));
    } else if (rep && rep.cursor_end_ms) {
      tMs = Math.max(0, Math.round(rep.cursor_end_ms * 0.35));
    } else {
      tMs = 5000;
    }
  }

  function allPresets() {
    return [
      ...state.presets.user.map((p) => ({ ...p, mine: true, key: 'u:' + p.id })),
      ...state.presets.builtin.map((p) => ({ ...p, mine: false, key: 'b:' + p.name })),
    ];
  }

  function activeFlags(p) {
    const v = p.options || {};
    const on = [];
    if (v.video && v.video.motion_blur > 0) on.push(`mb ${v.video.motion_blur}`);
    if (v.gameplay && v.gameplay.show_cursor_trail === false) on.push('sin estela');
    if (v.gameplay && v.gameplay.hit_lighting === false) on.push('sin lighting');
    if (v.gameplay && v.gameplay.hit_effects === false) on.push('sin fx');
    if (v.gameplay && v.gameplay.burst_effects === false) on.push('sin burst');
    if (v.hud && v.hud.enabled === false) on.push('sin HUD');
    else if (v.hud) {
      const off = ['score', 'accuracy', 'combo', 'progress', 'ur', 'avg_offset', 'hit_error', 'pp', 'health'].filter((k) => v.hud[k] === false);
      if (off.length) on.push('sin ' + off.join('/'));
      if (v.hud.results === false) on.push('sin card');
      else if (v.hud.results_duration && v.hud.results_duration !== 10) on.push(`card ${v.hud.results_duration}s`);
    }
    if (v.audio && v.audio.hitsounds === false) on.push('sin hitsounds');
    if (v.mods) on.push(v.mods);
    if (v.trim && (v.trim.start != null || v.trim.end != null)) on.push('recorte');
    if (v.skin_id) on.push('skin');
    return on.length ? on.join(' · ') : '—';
  }

  function renderList() {
    const all = allPresets();
    if (!all.length) {
      replace(listPanel, h('div', { class: 'empty' }, h('strong', null, 'No hay presets'), h('span', null, 'Guarda uno desde Render para reutilizarlo.')));
      return;
    }
    const selKey = selected ? (selected.source === 'user' ? 'u:' + selected.id : 'b:' + selected.builtinName) : null;
    const table = h(
      'table',
      { class: 'presets-table' },
      h('thead', null, h('tr', null, h('th', null, 'Preset'), h('th', null, 'Resolución'), h('th', null, ''))),
      h(
        'tbody',
        null,
        ...all.map((p) => {
          const v = p.options || {};
          const vid = v.video || {};
          const row = h(
            'tr',
            { 'aria-current': p.key === selKey ? 'true' : 'false', style: { cursor: 'pointer' } },
            h(
              'td',
              { class: 'name-cell' },
              h('div', { class: 't-main' }, p.name),
              h(
                'div',
                { class: 'row', style: { gap: '4px', marginTop: '4px' } },
                h('span', { class: 'tag' }, p.mine ? 'mío' : 'integrado'),
                p.is_default ? h('span', { class: 'tag tag-accent' }, 'predeterminado') : null
              ),
              h('div', { class: 't-sub', style: { marginTop: '4px' } }, activeFlags(p))
            ),
            h('td', { class: 'nowrap tabular' }, `${vid.width || '—'}×${vid.height || '—'} @ ${vid.fps || '—'}`),
            h(
              'td',
              null,
              h(
                'div',
                { class: 'preset-row-actions' },
                btn('Editar', { variant: 'secondary', size: 'sm', onClick: (e) => { e.stopPropagation(); selectPreset(p); } })
              )
            )
          );
          row.addEventListener('click', () => selectPreset(p));
          return row;
        })
      )
    );
    replace(
      listPanel,
      h('div', { class: 'panel-head' }, h('h3', { title: 'Presets guardados por ti (editables) e integrados del proyecto (se editan y al guardar crean una copia tuya).' }, 'Presets'), h('span', { class: 'meta' }, `${state.presets.user.length} míos · ${state.presets.builtin.length} integrados`)),
      h('div', { class: 'table-wrap' }, table)
    );
    const cur = listPanel.querySelector('tr[aria-current="true"]');
    if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
  }

  // -------------------------------------------------------------------
  // Selección y estado del editor
  // -------------------------------------------------------------------

  function selectPreset(p, customOptions = null) {
    const base = clone(mergeDeep(state.defaults, customOptions || p.options || {}));
    selected = {
      source: p.mine ? 'user' : 'builtin',
      id: p.mine ? p.id : null,
      builtinName: p.mine ? null : p.name,
      isDefault: !!p.is_default,
      originalName: p.name,
      name: customOptions ? `${p.name} (copia)` : p.name,
      baseOptions: base,
      options: clone(base),
    };
    renderList();
    renderEditor();
    updatePreview();
  }

  function isDirty() {
    if (!selected) return false;
    return JSON.stringify(selected.options) !== JSON.stringify(selected.baseOptions) || selected.name !== selected.originalName;
  }

  function schedulePreview() {
    scheduleAfter();
  }
  const scheduleAfter = debounce(() => loadSide('after'), 500);

  // -------------------------------------------------------------------
  // Vista previa antes / después
  // -------------------------------------------------------------------

  function renderPreview() {
    const replaySel = h(
      'select',
      { class: 'input', style: { maxWidth: '340px' }, 'aria-label': 'Replay para la vista previa', title: 'Replay del que se saca el frame de la vista previa (de los que has subido).' },
      ...(replays.length
        ? replays.map((r) => h('option', { value: r.id, selected: r.id === previewReplayId }, r.title || r.name))
        : [h('option', { value: '' }, 'Sin replays cargados')])
    );
    replaySel.addEventListener('change', () => {
      previewReplayId = replaySel.value || null;
      setDefaultTime();
      timeInput.value = String(tMs);
      loadBoth();
    });
    const timeInput = h('input', { class: 'input', type: 'number', min: 0, step: 100, value: String(tMs), style: { width: '130px' }, 'aria-label': 'Tiempo del mapa en ms', title: 'Instante del mapa (ms) donde se renderiza el still. Por defecto, 35 % del mapa.' });
    timeInput.addEventListener('change', () => {
      tMs = Math.max(0, Number(timeInput.value) || 0);
      loadBoth();
    });
    const replayBtn = btn('Actualizar', { variant: 'secondary', size: 'sm', onClick: () => loadBoth(), title: 'Volver a generar los dos stills (antes y después) en este instante.' });
    const zoomBtn = btn(zoomed ? 'Reducir' : 'Agrandar', { variant: 'secondary', size: 'sm', title: zoomed ? 'Vuelve al tamaño normal del panel (Esc).' : 'Amplía el antes/después a toda la pantalla para revisar los cambios con detalle.' });
    zoomBtn.dataset.zoomBtn = '1';
    zoomBtn.addEventListener('click', () => setZoom(!zoomed));
    const cell = (side, title, sub) =>
      h(
        'div',
        { class: 'preview-cell' },
        h('div', { class: 'preview-frame' }, h('img', { alt: side === 'before' ? 'Antes' : 'Después', hidden: true, dataset: { side } }), h('span', { class: 'small muted', dataset: { sideStatus: side } }, 'sin vista previa')),
        h('div', { class: 'preview-cap' }, h('strong', null, title), ' · ', h('span', { dataset: { sideSub: side } }, sub))
      );
    replace(
      previewPanel,
      h(
        'div',
        { class: 'panel-head' },
        h('h3', { title: 'Compara el preset guardado/integrado (Antes) con el borrador actual (Después) en un mismo instante del mapa. El still se renderiza en CPU; el audio, la card final y el recorte no aplican.' }, 'Antes y después'),
        h('div', { class: 'row' }, h('span', { class: 'meta' }, 'still en CPU, no cuenta para el límite ni el historial'), zoomBtn)
      ),
      h('div', { class: 'row', style: { marginBottom: '12px' } }, replaySel, timeInput, replayBtn),
      replays.length
        ? h('div', { class: 'preview-grid' }, cell('before', 'Antes', 'guardado'), cell('after', 'Después', 'borrador'))
        : h('div', { class: 'empty' }, h('strong', null, 'Sin replay para la vista previa'), h('span', null, 'Sube un replay en Render y vuelve aquí: la vista previa usa ese replay para comparar el antes y el después.'), h('a', { class: 'btn btn-primary btn-sm', href: '#/render' }, 'Ir a Render')),
    );
    updatePreview();
  }

  function sideCaption(side) {
    if (side === 'before') return selected ? (selected.source === 'user' ? 'guardado' : 'integrado') : '';
    if (!selected) return '';
    if (!isDirty()) return 'sin cambios';
    return 'cambios sin guardar';
  }

  async function loadSide(side) {
    if (!selected) return;
    const panel = previewPanel;
    const img = panel.querySelector(`img[data-side="${side}"]`);
    const status = panel.querySelector(`[data-side-status="${side}"]`);
    const sub = panel.querySelector(`[data-side-sub="${side}"]`);
    if (sub) sub.textContent = sideCaption(side);
    if (!img || !status) return;
    if (!previewReplayId) {
      img.hidden = true;
      status.hidden = false;
      status.textContent = 'sin replay';
      return;
    }
    const token = ++previewTokens[side];
    const opts = side === 'before' ? selected.baseOptions : selected.options;
    const setProgress = (label, indeterminate = true) => {
      status.hidden = false;
      status.innerHTML = '';
      const txt = document.createElement('div');
      txt.textContent = label;
      status.appendChild(txt);
      if (indeterminate) {
        const m = document.createElement('div');
        m.className = 'meter-indeterminate';
        m.appendChild(document.createElement('span'));
        status.appendChild(m);
      }
    };
    setProgress('enviando al worker…');
    img.hidden = true;
    try {
      const res = await fetch('/studio/api/preview/still', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Studio': '1' }, credentials: 'same-origin', body: JSON.stringify({ replay_id: previewReplayId, options: opts, t_ms: tMs, side }) });
      if (token !== previewTokens[side]) return; // respuesta vieja
      if (!res.ok) {
        let msg = `error ${res.status}`;
        try {
          msg = (await res.json()).error || msg;
        } catch {
          /* ignorar */
        }
        throw new Error(msg);
      }
      let blob;
      if (res.status === 202) {
        const queued = await res.json();
        const taskId = queued.task_id;
        const t0 = Date.now();
        let done = false;
        setProgress('en cola del worker…');
        for (let i = 0; i < 45; i++) {
          await new Promise((r) => setTimeout(r, 1500));
          if (token !== previewTokens[side]) return;
          const tRes = await api(`/api/tasks/${taskId}`);
          const st = tRes.task && tRes.task.status;
          const secs = Math.round((Date.now() - t0) / 1000);
          if (st === 'done') {
            done = true;
            setProgress('descargando imagen…');
            break;
          }
          if (st === 'processing') {
            setProgress(`renderizando en worker… (${secs} s)`);
          } else if (st === 'queued') {
            setProgress(`en cola del worker… (${secs} s)`);
          }
          if (st === 'error') {
            throw new Error((tRes.task && tRes.task.error) || 'error generando vista previa');
          }
        }
        if (!done) throw new Error('tiempo de espera agotado generando vista previa');
        const imgRes = await fetch(queued.image_url, { credentials: 'same-origin' });
        if (!imgRes.ok) throw new Error('no se pudo cargar la imagen generada');
        blob = await imgRes.blob();
      } else {
        blob = await res.blob();
      }
      if (token !== previewTokens[side]) return;
      if (previewUrls[side]) URL.revokeObjectURL(previewUrls[side]);
      previewUrls[side] = URL.createObjectURL(blob);
      const freshImg = panel.querySelector(`img[data-side="${side}"]`);
      if (!freshImg) return;
      freshImg.src = previewUrls[side];
      freshImg.hidden = false;
      const freshStatus = panel.querySelector(`[data-side-status="${side}"]`);
      if (freshStatus) freshStatus.hidden = true;
    } catch (e) {
      if (token !== previewTokens[side]) return;
      const freshImg = panel.querySelector(`img[data-side="${side}"]`);
      const freshStatus = panel.querySelector(`[data-side-status="${side}"]`);
      if (freshImg) freshImg.hidden = true;
      if (freshStatus) {
        freshStatus.hidden = false;
        freshStatus.textContent = e.message || 'no se pudo generar la vista previa';
      }
    }
  }

  function loadBoth() {
    if (!selected) return;
    loadSide('before');
    loadSide('after');
  }

  function updatePreview() {
    if (previewPanel.children.length) {
      const subB = previewPanel.querySelector('[data-side-sub="before"]');
      const subA = previewPanel.querySelector('[data-side-sub="after"]');
      if (subB) subB.textContent = sideCaption('before');
      if (subA) subA.textContent = sideCaption('after');
    }
    loadBoth();
  }

  cleanups.push(() => {
    for (const side of ['before', 'after']) {
      if (previewUrls[side]) URL.revokeObjectURL(previewUrls[side]);
    }
  });

  // -------------------------------------------------------------------
  // Editor con controles
  // -------------------------------------------------------------------

  function renderEditor() {
    if (!selected) {
      replace(editorPanel, h('div', { class: 'empty' }, h('strong', null, 'Selecciona un preset'), h('span', null, 'Elige un preset de la lista o empieza duplicando uno integrado.')));
      return;
    }
    const opts = selected.options;
    const isUser = selected.source === 'user';

    const nameInput = h('input', { class: 'input', value: selected.name, 'aria-label': 'Nombre del preset', title: 'Nombre del preset. En los integrados, al guardar se crea una copia tuya con este nombre.' });
    nameInput.addEventListener('input', () => {
      selected.name = nameInput.value;
      refreshButtons();
      schedulePreview();
    });

    const saveBtn = btn(isUser ? 'Guardar cambios' : 'Guardar como mi preset', { variant: 'primary', size: 'sm', title: isUser ? 'Actualiza este preset con las opciones actuales.' : 'Crea un preset propio con estas opciones (el integrado no se toca).' });
    saveBtn.addEventListener('click', savePreset);
    const revertBtn = btn('Revertir', { variant: 'secondary', size: 'sm', title: 'Descarta los cambios del borrador y vuelve al preset guardado.' });
    revertBtn.addEventListener('click', () => {
      selected.options = clone(selected.baseOptions);
      selected.name = selected.originalName;
      renderEditor();
      renderList();
      updatePreview();
    });
    const dupBtn = btn('Duplicar', { variant: 'secondary', size: 'sm', title: 'Crea un preset nuevo copiando el borrador actual.' });
    dupBtn.addEventListener('click', duplicate);
    const useBtn = btn('Usar en Render', { variant: 'secondary', size: 'sm', title: 'Carga este borrador en la pantalla Render (no hace falta guardarlo).' });
    useBtn.addEventListener('click', useInRender);
    const defBtn = btn(selected.isDefault ? 'Es el predeterminado' : 'Hacer predeterminado', { variant: 'secondary', size: 'sm', disabled: !isUser || selected.isDefault, title: 'Marca este preset como el predeterminado de tu cuenta.' });
    defBtn.addEventListener('click', async () => {
      if (!selected || !isUser) return;
      try {
        await api(`/api/presets/${selected.id}`, { method: 'PUT', body: { is_default: true } });
        await refreshLists();
        const p = state.presets.user.find((x) => x.id === selected.id);
        if (p) selectPreset({ ...p, mine: true });
        toast('Preset predeterminado actualizado', 'ok');
      } catch (e) {
        toast(e.message, 'error');
      }
    });
    const delBtn = btn('Borrar', { variant: 'danger', size: 'sm', title: 'Elimina este preset tuyo (los renders ya hechos no cambian).' });
    delBtn.addEventListener('click', async () => {
      if (!selected || !isUser) return;
      if (!confirm(`¿Borrar el preset «${selected.name}»?`)) return;
      try {
        await api(`/api/presets/${selected.id}`, { method: 'DELETE' });
        selected = null;
        await refreshLists();
        renderEditor();
        renderPreview();
        toast('Preset borrado', 'ok');
      } catch (e) {
        toast(e.message, 'error');
      }
    });

    // chips de resolución/fps
    const chipEls = state.resolutionPresets.map((p) => {
      const c = h('button', { type: 'button', class: 'chip', title: `${p.label}: fija ${p.width}×${p.height} píxeles a ${p.fps} fps.` }, p.label);
      c.addEventListener('click', () => {
        opts.video.width = p.width;
        opts.video.height = p.height;
        opts.video.fps = p.fps;
        syncForm();
        updateChips();
        onDraftChange();
      });
      return c;
    });
    const chipsWrap = h('div', { class: 'chips' }, ...chipEls);
    function updateChips() {
      chipEls.forEach((c, i) => {
        const p = state.resolutionPresets[i];
        c.setAttribute('aria-pressed', opts.video.width === p.width && opts.video.height === p.height && Number(opts.video.fps) === p.fps ? 'true' : 'false');
      });
    }

    const skinSel = h('select', { class: 'input', 'aria-label': 'Skin', title: 'Skin de droid que se usa al renderizar (y en la vista previa).' }, h('option', { value: '' }, 'Sin skin (default de droid)'), ...state.skins.map((s) => h('option', { value: s.id }, s.name)));
    skinSel.addEventListener('change', () => {
      opts.skin_id = skinSel.value || null;
      onDraftChange();
    });

    // campos por grupos
    const byGroup = new Map();
    for (const f of state.schema) {
      if (!byGroup.has(f.group)) byGroup.set(f.group, []);
      byGroup.get(f.group).push(f);
    }
    const groups = [];
    const syncers = [];
    for (const [group, fields] of byGroup) {
      const fs = h('fieldset', null, h('legend', { title: GROUP_HELP[group] || '' }, group));
      const isWide = ['HUD', 'Audio', 'Recorte', 'Extras'].includes(group);
      const grid = h('div', { class: isWide ? 'form-grid-3' : 'form-grid' });
      for (const f of fields) {
        const val = getPath(opts, f.path);
        const id = `p_${f.path.replace(/\./g, '_')}`;
        if (f.type === 'bool') {
          const input = h('input', { type: 'checkbox', id, checked: !!val });
          input.addEventListener('change', () => {
            setPath(opts, f.path, input.checked);
            onDraftChange();
          });
          grid.appendChild(h('label', { class: 'field-inline', for: id, title: f.help || '' }, input, h('span', null, f.label)));
          syncers.push(() => (input.checked = !!getPath(opts, f.path)));
          continue;
        }
        if (f.type === 'toggle-number') {
          // Interruptor sin valores intermedios: on = onValue (p. ej. motion blur 4), off = offValue (0).
          const input = h('input', { type: 'checkbox', id, checked: Number(val) > 0 });
          input.addEventListener('change', () => {
            setPath(opts, f.path, input.checked ? f.onValue : f.offValue);
            onDraftChange();
          });
          grid.appendChild(h('label', { class: 'field-inline', for: id, title: f.help || '' }, input, h('span', null, f.label)));
          syncers.push(() => (input.checked = Number(getPath(opts, f.path)) > 0));
          continue;
        }
        if (f.type === 'enum-range') {
          // Slider discreto entre valores preestablecidos (p. ej. bitrate 64k..192k).
          const values = f.options || [];
          const cur = String(val ?? values[0]);
          let idx = values.indexOf(cur);
          if (idx < 0) {
            // aproxima al más cercano si el preset trae un valor fuera de lista
            const n = parseFloat(cur);
            idx = 0;
            if (Number.isFinite(n)) {
              let bestDiff = Infinity;
              values.forEach((v, i) => {
                const d = Math.abs(parseFloat(v) - n);
                if (d < bestDiff) {
                  bestDiff = d;
                  idx = i;
                }
              });
            }
          }
          const rangeInput = h('input', { type: 'range', id, min: 0, max: Math.max(0, values.length - 1), step: 1, value: idx, 'aria-label': f.label });
          const out = h('span', { class: 'tabular small muted' }, values[idx] ?? '');
          rangeInput.addEventListener('input', () => {
            const v = values[Number(rangeInput.value)] ?? values[0];
            out.textContent = v;
            setPath(opts, f.path, v);
            onDraftChange();
          });
          grid.appendChild(h('div', { class: 'field', title: f.help || '' }, h('label', { for: id }, f.label), rangeInput, out));
          syncers.push(() => {
            const v = String(getPath(opts, f.path) ?? values[0]);
            let i = values.indexOf(v);
            if (i < 0) i = 0;
            rangeInput.value = i;
            out.textContent = values[i] ?? v;
          });
          continue;
        }
        let input;
        if (f.type === 'select') {
          input = h('select', { class: 'input', id }, ...f.options.map((o) => h('option', { value: o }, o)));
          input.value = val ?? '';
          input.addEventListener('change', () => {
            setPath(opts, f.path, input.value);
            onDraftChange();
          });
          syncers.push(() => (input.value = getPath(opts, f.path) ?? ''));
        } else if (f.type === 'range') {
          input = h('input', { type: 'range', id, min: f.min, max: f.max, step: f.step, value: val ?? 0 });
          const out = h('span', { class: 'tabular small muted' }, String(val));
          input.addEventListener('input', () => {
            const v = Number(input.value);
            out.textContent = String(v);
            setPath(opts, f.path, v);
            onDraftChange();
          });
          grid.appendChild(h('div', { class: 'field', title: f.help || '' }, h('label', { for: id }, f.label), input, out));
          syncers.push(() => {
            const v = getPath(opts, f.path);
            input.value = v ?? 0;
            out.textContent = String(v);
          });
          continue;
        } else if (f.type === 'number') {
          input = h('input', { class: 'input', type: 'number', id, min: f.min, max: f.max, step: f.step, value: val ?? '' });
          input.addEventListener('input', () => {
            const v = Number(input.value);
            if (input.value === '' || !Number.isFinite(v)) return;
            setPath(opts, f.path, v);
            onDraftChange();
          });
          syncers.push(() => (input.value = getPath(opts, f.path) ?? ''));
        } else if (f.type === 'nullable-number') {
          input = h('input', { class: 'input', type: 'number', id, min: f.min, step: f.step, value: val ?? '' });
          input.addEventListener('input', () => {
            setPath(opts, f.path, input.value === '' ? null : Number(input.value));
            onDraftChange();
          });
          syncers.push(() => (input.value = getPath(opts, f.path) ?? ''));
        } else if (f.type === 'nullable-text') {
          input = h('input', { class: 'input', type: 'text', id, value: val ?? '', placeholder: 'vacío = del replay' });
          input.addEventListener('input', () => {
            setPath(opts, f.path, input.value.trim() ? input.value.trim().toUpperCase() : null);
            onDraftChange();
          });
          syncers.push(() => (input.value = getPath(opts, f.path) ?? ''));
        } else if (f.type === 'colorlist') {
          input = h('input', { class: 'input', type: 'text', id, value: Array.isArray(val) ? val.join(', ') : '', placeholder: '#ff66aa, #66ccff' });
          input.addEventListener('input', () => {
            setPath(opts, f.path, input.value.split(',').map((s) => s.trim()).filter((s) => /^#[0-9a-fA-F]{6}$/.test(s)));
            onDraftChange();
          });
          syncers.push(() => (input.value = Array.isArray(getPath(opts, f.path)) ? getPath(opts, f.path).join(', ') : ''));
        } else {
          input = h('input', { class: 'input', type: 'text', id, value: val ?? '', placeholder: f.placeholder || '' });
          input.addEventListener('input', () => {
            const v = input.value.trim();
            setPath(opts, f.path, f.path === 'video.threads' ? (v === '' || v === 'auto' ? 'auto' : Number(v) || 'auto') : v);
            onDraftChange();
          });
          syncers.push(() => (input.value = getPath(opts, f.path) ?? ''));
        }
        grid.appendChild(h('div', { class: 'field', title: f.help || '' }, h('label', { for: id }, f.label), input));
      }
      fs.appendChild(grid);
      groups.push(fs);
    }

    function syncForm() {
      for (const s of syncers) s();
      skinSel.value = opts.skin_id || '';
      nameInput.value = selected.name;
    }

    const jsonPre = h('pre', { class: 'small', style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '320px', overflowY: 'auto' } });
    const jsonDetails = h('details', { class: 'options-details' }, h('summary', null, 'Ver JSON del preset'), jsonPre);
    jsonDetails.addEventListener('toggle', () => {
      if (jsonDetails.open) jsonPre.textContent = JSON.stringify(selected.options, null, 2);
    });

    const sourceLabel = isUser ? 'mío' : 'integrado';
    replace(
      editorPanel,
      h('div', { class: 'panel-head' }, h('h3', { title: 'Los cambios se aplican a un borrador; pulsa Guardar para conservarlos.' }, isUser ? 'Editar preset' : 'Editar preset integrado'), h('span', { class: 'tag' }, sourceLabel)),
      h(
        'div',
        { style: { display: 'grid', gap: '12px' } },
        h('div', { class: 'field', title: 'Nombre del preset. En los integrados, al guardar se crea una copia tuya con este nombre.' }, h('label', null, 'Nombre' + (isUser ? '' : ' (al guardar se crea una copia tuya con este nombre)')), nameInput),
        h('div', { class: 'field', title: 'Resolución y fps de salida; los chips fijan ancho, alto y fps a la vez.' }, h('label', null, 'Resolución / fps'), chipsWrap),
        h('div', { class: 'field', title: 'Skin de droid que se usa al renderizar (y en la vista previa).' }, h('label', null, 'Skin'), skinSel),
        h('div', { class: 'option-groups' }, ...groups),
        jsonDetails,
        h('div', { class: 'row presets-actions' }, saveBtn, revertBtn, dupBtn, defBtn, useBtn, delBtn)
      )
    );
    function refreshButtons() {
      const dirty = isDirty();
      saveBtn.disabled = !dirty && isUser;
      revertBtn.disabled = !dirty;
      delBtn.hidden = !isUser;
      defBtn.hidden = !isUser;
    }
    refreshButtons();
    editorRefresh = { refreshButtons, syncForm, updateChips, nameInput, jsonPre, jsonDetails };
    updateChips();
    syncForm();
  }

  let editorRefresh = null;
  function onDraftChange() {
    if (!editorRefresh) return;
    editorRefresh.refreshButtons();
    if (editorRefresh.jsonDetails.open) editorRefresh.jsonPre.textContent = JSON.stringify(selected.options, null, 2);
    const subA = previewPanel.querySelector('[data-side-sub="after"]');
    if (subA) subA.textContent = sideCaption('after');
    schedulePreview();
  }

  // -------------------------------------------------------------------
  // Acciones
  // -------------------------------------------------------------------

  async function savePreset() {
    if (!selected) return;
    const name = selected.name.trim();
    if (!name) {
      toast('Ponle un nombre al preset', 'error');
      return;
    }
    try {
      let res;
      if (selected.source === 'user') {
        res = await api(`/api/presets/${selected.id}`, { method: 'PUT', body: { name, options: selected.options } });
        toast(`Preset «${name}» guardado`, 'ok');
      } else {
        res = await api('/api/presets', { method: 'POST', body: { name, options: selected.options, is_default: state.presets.user.length === 0 } });
        toast(`Preset «${name}» creado como copia tuya`, 'ok');
      }
      await refreshLists();
      const p = state.presets.user.find((x) => x.id === res.preset.id);
      if (p) selectPreset({ ...p, mine: true });
      else if (res.preset) selectPreset({ ...res.preset, mine: true });
      // Si Render tiene este preset cargado en el borrador, actualizarlo con las opciones
      // recién guardadas: si no, el desplegable mostraría el preset nuevo pero renderizaría
      // la instantánea vieja (p. ej. cursor_size antiguo).
      try {
        const saved = state.presets.user.find((x) => x.id === res.preset.id) || res.preset;
        if (saved && saved.id) {
          draft.load();
          if (draft.data.presetId === saved.id) {
            draft.save({
              presetName: saved.name,
              options: clone(saved.options),
              presetUpdatedAt: saved.updated_at || 'static',
            });
          }
        }
      } catch {
        /* el borrador se sincroniza igualmente al usar "Usar en Render" */
      }
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  async function duplicate() {
    if (!selected) return;
    try {
      const name = `${selected.name.replace(/ \(copia\)$/, '')} (copia)`;
      const res = await api('/api/presets', { method: 'POST', body: { name, options: selected.options } });
      await refreshLists();
      selectPreset({ ...res.preset, mine: true });
      toast(`Preset duplicado: ${res.preset.name}`, 'ok');
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  async function useInRender() {
    if (!selected) return;
    draft.load();
    draft.save({
      presetId: selected.source === 'user' ? selected.id : 'builtin:' + selected.builtinName,
      presetName: selected.name,
      options: clone(selected.options),
      presetUpdatedAt: selected.updated_at || 'static',
    });
    navigate('render');
  }

  // -------------------------------------------------------------------
  // Arranque
  // -------------------------------------------------------------------

  await refreshLists();
  renderPreview();
  const { parseHash } = await import('../lib/store.js');
  const wantSel = parseHash().params.get('sel');
  const initial = (wantSel && allPresets().find((p) => p.key === wantSel)) || allPresets()[0];
  if (initial) selectPreset(initial);
  else renderEditor();
}

export function unmount() {
  for (const fn of cleanups.splice(0)) {
    try {
      fn();
    } catch {
      /* ignorar */
    }
  }
}
