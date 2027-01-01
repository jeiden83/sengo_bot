// Vista Render: subir replay, elegir preset + resolución/fps + skin, estimado, renderizar y
// ver la cola. El reproductor vive en Historial (esta vista enlaza cada generación).
import { h, replace, btn, fmtBytes, fmtDur, fmtEta, fmtLeft, fmtDate, fmtAgo, debounce } from '../lib/dom.js';
import { api, BASE, state, draft, toast, on, parseHash, setQuery, navigate, nowMs } from '../lib/store.js';
import { createTrimmer } from './trimmer.js';

let cleanupFns = [];

export async function mount(root) {
  draft.load();
  if (!draft.data.options || typeof draft.data.options !== 'object') {
    draft.data.options = JSON.parse(JSON.stringify(state.defaults));
  }
  draft.data.options = mergeDeepSafe(state.defaults, draft.data.options);
  // Si el preset del borrador se editó/guardó después de cargarlo (p. ej. en Presets), refrescar
  // las opciones: antes Render seguía mostrando el nombre del preset pero renderizaba la
  // instantánea vieja (cursor_size, HUD, etc. antiguos).
  if (draft.data.presetId) {
    const p = [...(state.presets.user || []), ...(state.presets.builtin || [])].find((x) => x.id === draft.data.presetId);
    if (p) {
      const stamp = p.updated_at || 'static';
      if (draft.data.presetUpdatedAt !== stamp) {
        draft.save({ presetName: p.name, options: mergeDeepSafe(state.defaults, p.options), presetUpdatedAt: stamp });
        draft.data.options = mergeDeepSafe(state.defaults, draft.data.options);
      }
    }
  }

  const refreshData = async () => {
    const [replaysRes, rendersRes] = await Promise.all([api('/api/replays'), api('/api/renders?limit=150')]);
    state.replays = replaysRes.replays || [];
    state.renders = rendersRes.renders || [];
    if (rendersRes.server_time) state.serverTimeOffset = Date.parse(rendersRes.server_time) - Date.now();
  };

  await refreshData();

  const params = parseHash().params;
  // Enlaces viejos con ?render= apuntan ahora al reproductor del Historial.
  if (params.get('render')) {
    navigate('history', { render: params.get('render') }, true);
    return;
  }

  let selectedReplayId = params.get('replay') || draft.data.replayId || state.replays[0]?.id || null;
  if (selectedReplayId && !state.replays.some((r) => r.id === selectedReplayId)) selectedReplayId = state.replays[0]?.id || null;
  draft.save({ replayId: selectedReplayId });
  let estimate = null;
  let estimateLoading = false;
  let lastEventRefresh = 0;

  const left = h('div', { class: 'stack col-left' });
  const mid = h('div', { class: 'stack col-mid' });
  const right = h('div', { class: 'stack col-right' });
  replace(
    root,
    h(
      'div',
      { class: 'page-head' },
      h('h1', null, 'Render'),
      h('p', null, 'Sube un replay, elige preset, resolución y skin y renderiza en esta máquina. El resultado y todas las versiones se revisan en el Historial, con reproductor frame a frame.')
    ),
    // Tres columnas: izquierda (replay + preset), centro (cola y generaciones) y derecha
    // (estimado + botón Renderizar).
    h('div', { class: 'workbench workbench-3' }, left, mid, right)
  );

  // ---------------------------------------------------------------------
  // Replay
  // ---------------------------------------------------------------------

  const fileInput = h('input', { type: 'file', accept: '.odr,.edr', class: 'hidden' });
  fileInput.addEventListener('change', () => {
    if (fileInput.files && fileInput.files[0]) uploadReplay(fileInput.files[0]);
    fileInput.value = '';
  });

  const dropzone = h(
    'div',
    { class: 'dropzone', title: 'Sube el replay de osu!droid (.odr o .edr). Se inspecciona al momento (título, jugador, mods, objetos, duración).' },
    h('div', null, 'Arrastra un replay .odr o .edr aquí'),
    btn('Subir replay', { variant: 'secondary', size: 'sm', iconName: 'upload', onClick: () => fileInput.click() }),
    fileInput
  );
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) uploadReplay(f);
  });

  async function uploadReplay(file) {
    if (!/\.(odr|edr)$/i.test(file.name)) {
      toast('Solo se aceptan replays .odr o .edr', 'error');
      return;
    }
    const statusEl = dropzone.querySelector('div');
    const prevText = statusEl.textContent;
    statusEl.textContent = `Subiendo ${file.name} (${fmtBytes(file.size)}) e inspeccionando…`;
    try {
      const res = await api('/api/replays', { method: 'POST', raw: file, headers: { 'x-filename': encodeURIComponent(file.name), 'Content-Type': 'application/octet-stream' } });
      await refreshData();
      selectedReplayId = res.replay.id;
      draft.data.options.trim = { start: null, end: null };
      draft.save({ replayId: selectedReplayId, options: draft.data.options });
      setQuery({ replay: selectedReplayId });
      toast(res.existed ? 'Ese replay ya estaba cargado' : `Replay cargado: ${res.replay.title || res.replay.name}`, 'ok');
      if (!res.map_cached && !res.existed) toast('El mapa aún no está en caché: el estimado es aproximado hasta el primer render (que lo descarga).');
      rebuildLeft();
      loadEstimate();
      refreshReplayHistory();
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      statusEl.textContent = prevText;
    }
  }

  const replayPanel = h('section', { class: 'panel' });
  let mapUploadState = null; // { replayId, pct, label, indeterminate }

  function renderReplayPanel() {
    const selected = state.replays.find((r) => r.id === selectedReplayId) || null;
    const items = state.replays.map((r) =>
      h(
        'button',
        { type: 'button', class: 'replay-item', 'aria-current': r.id === selectedReplayId ? 'true' : 'false', onClick: () => selectReplay(r.id) },
        h(
          'div',
          { style: { minWidth: '0' } },
          h('div', { class: 't-main' }, r.title || r.name),
          h('div', { class: 't-sub' }, [r.player, r.mods, r.created_at ? fmtAgo(r.created_at) : null].filter(Boolean).join(' · ') || r.name)
        )
      )
    );
    const meta = selected
      ? h(
          'div',
          { class: 'replay-meta' },
          ...[
            ['Jugador', selected.player || '—'],
            ['Score', selected.score != null ? selected.score.toLocaleString('es') : '—'],
            ['Mods', selected.mods || 'NM'],
            ['Objetos', selected.objects != null ? `${selected.objects} (replay: ${selected.replay_objects ?? '—'})` : selected.replay_objects ?? '—'],
            ['Mapa', selected.map_start_ms != null ? `${fmtDur(selected.map_start_ms)} → ${fmtDur(selected.map_end_ms)}` : 'mapa sin caché'],
            ['Resultados', selected.objects != null ? `${selected.hit300} / ${selected.hit100} / ${selected.hit50} / ${selected.misses}` : '—'],
          ].map(([k, v]) => h('div', null, h('span', { class: 'k' }, k), h('span', { class: 'v' }, String(v))))
        )
      : null;
    // Mapa propio: para replays de una versión vieja del mapa (el .osu actual de ppy tiene
    // otro MD5). Se valida que el zip subido contenga el .osu exacto del replay.
    const mapFileInput = h('input', { type: 'file', accept: '.osz,.osk,.zip', class: 'hidden' });
    mapFileInput.addEventListener('change', () => {
      if (mapFileInput.files && mapFileInput.files[0]) uploadReplayMap(mapFileInput.files[0], selected);
      mapFileInput.value = '';
    });
    const mapBusy = !!(mapUploadState && selected && mapUploadState.replayId === selected.id);
    const mapProgressBox = mapBusy
      ? h(
          'div',
          { style: { display: 'grid', gap: '5px', marginTop: '4px' } },
          h('div', { class: 'small muted', id: 'map-upload-label' }, mapUploadState.label || 'Subiendo mapa…'),
          mapUploadState.indeterminate
            ? h('div', { class: 'meter-indeterminate', style: { maxWidth: '100%', margin: '0' }, id: 'map-upload-indet' }, h('span'))
            : h(
                'div',
                {
                  class: 'meter',
                  id: 'map-upload-meter',
                  role: 'progressbar',
                  'aria-valuemin': '0',
                  'aria-valuemax': '100',
                  'aria-valuenow': String(mapUploadState.pct || 0),
                },
                h('span', { style: { transform: `scaleX(${(mapUploadState.pct || 0) / 100})` } })
              )
        )
      : null;
    const mapCustom = selected && state.mapUploadEnabled !== false
      ? h(
          'div',
          { class: 'map-custom', style: { marginTop: '10px', display: 'grid', gap: '6px' } },
          h('div', { class: 'row' },
            btn(mapBusy ? 'Subiendo mapa…' : (selected.map_custom ? 'Cambiar mapa (.osz)' : 'Subir mapa (.osz)'), {
              variant: 'secondary',
              size: 'sm',
              iconName: 'upload',
              disabled: mapBusy,
              title: 'Sube el .osz/.osk/.zip exacto con el que se jugó este replay (diff recortada, mapa unranked o versión vieja con otro MD5). Se valida que el .osu coincida con el MD5 del replay.',
              onClick: () => mapFileInput.click(),
            }),
            selected.map_custom && !mapBusy
              ? btn('Quitar mapa', {
                  variant: 'secondary',
                  size: 'sm',
                  title: 'Vuelve a usar el mapa automático/caché del replay.',
                  onClick: async () => {
                    try {
                      await api(`/api/replays/${selected.id}/map`, { method: 'DELETE' });
                      await refreshData();
                      renderReplayPanel();
                      loadEstimate();
                      toast('Mapa propio quitado', 'ok');
                    } catch (e) {
                      toast(e.message, 'error');
                    }
                  },
                })
              : null
          ),
          mapProgressBox,
          selected.map_custom
            ? h('div', { class: 'small' }, `Mapa propio: ${selected.map_custom.name} (${fmtBytes(selected.map_custom.size)})` + (selected.inspect_status === 'pending' ? ' · inspeccionando…' : ''))
            : h('div', { class: 'small muted' }, 'Mapa propio: sube el .osz si es una diff recortada, un mapa unranked o no está en caché.'),
          selected.inspect_error && selected.map_custom
            ? h('div', { class: 'small', style: { color: 'var(--danger, #ef4444)' } }, `Error del mapa: ${selected.inspect_error}`)
            : null,
          mapFileInput
        )
      : null;
    replace(
      replayPanel,
      h('div', { class: 'panel-head' }, h('h3', { title: 'Replays subidos por ti. Elige uno para renderizarlo; clic para cambiar de replay.' }, 'Replay'), h('span', { class: 'meta' }, `${state.replays.length} cargado${state.replays.length === 1 ? '' : 's'}`)),
      dropzone,
      state.replays.length ? h('div', { class: 'replay-list', role: 'list' }, ...items) : h('p', { class: 'small muted', style: { marginTop: '12px' } }, 'Aún no hay replays. Sube el primero para empezar.'),
      meta,
      mapCustom
    );
  }

  function xhrMapSend(method, url, body, headers, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(method, url);
      xhr.withCredentials = true;
      xhr.timeout = 180000;
      xhr.setRequestHeader('X-Studio', '1');
      for (const [k, v] of Object.entries(headers || {})) xhr.setRequestHeader(k, v);
      xhr.upload.onprogress = (ev) => {
        if (onProgress && ev.lengthComputable) onProgress(ev.loaded, ev.total, false);
      };
      xhr.upload.onload = () => {
        if (onProgress) onProgress(body.size || body.length || 0, body.size || body.length || 0, true);
      };
      xhr.ontimeout = () => reject(new Error('Tiempo de espera agotado subiendo el mapa'));
      xhr.onerror = () => reject(new Error('No hay conexión con el servidor'));
      xhr.onload = () => {
        const text = xhr.responseText || '';
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(text ? JSON.parse(text) : null);
          } catch {
            resolve(null);
          }
        } else {
          let msg = `Error ${xhr.status}`;
          try {
            const j = JSON.parse(text);
            if (j && j.error) msg = j.error;
          } catch {
            if (xhr.status === 413) msg = 'El archivo excede el límite permitido por el servidor';
            else if (text && !/^\s*</.test(text)) msg = text.slice(0, 200);
          }
          reject(new Error(msg));
        }
      };
      xhr.send(body);
    });
  }

  function updateMapProgressUI(pct, label, indeterminate = false) {
    if (!mapUploadState) return;
    const prevIndet = mapUploadState.indeterminate;
    mapUploadState.pct = pct;
    mapUploadState.label = label;
    mapUploadState.indeterminate = indeterminate;
    const labelEl = replayPanel.querySelector('#map-upload-label');
    const meterEl = replayPanel.querySelector('#map-upload-meter');
    if (prevIndet !== indeterminate || !labelEl || (!indeterminate && !meterEl)) {
      renderReplayPanel();
      return;
    }
    labelEl.textContent = label;
    if (!indeterminate && meterEl) {
      meterEl.setAttribute('aria-valuenow', String(pct));
      if (meterEl.firstChild) meterEl.firstChild.style.transform = `scaleX(${pct / 100})`;
    }
  }

  async function uploadReplayMap(file, replay) {
    if (!replay || mapUploadState) return;
    if (!/\.(osz|osk|zip)$/i.test(file.name)) {
      toast('Solo se aceptan mapas .osz, .osk o .zip', 'error');
      return;
    }
    const DIRECT_MAP_LIMIT = 15 * 1024 * 1024;
    if (file.size > 100 * 1024 * 1024) {
      toast('El mapa excede el límite de 100 MB', 'error');
      return;
    }
    mapUploadState = {
      replayId: replay.id,
      pct: 0,
      label: `Subiendo ${file.name} (0% · 0 B / ${fmtBytes(file.size)})…`,
      indeterminate: false,
    };
    renderReplayPanel();
    try {
      let res;
      if (file.size > DIRECT_MAP_LIMIT) {
        updateMapProgressUI(0, `Preparando subida por trozos (${fmtBytes(file.size)})…`, true);
        const init = await api(`/api/replays/${replay.id}/map/upload/init`, {
          method: 'POST',
          body: { name: file.name, size: file.size },
        });
        const uploadId = init.upload_id;
        const chunkSize = init.chunk_size || 10 * 1024 * 1024;
        let offset = 0;
        while (offset < file.size) {
          const end = Math.min(offset + chunkSize, file.size);
          const chunk = file.slice(offset, end);
          const base = offset;
          res = await xhrMapSend(
            'PUT',
            `${BASE}/api/replays/${replay.id}/map/upload/${encodeURIComponent(uploadId)}?offset=${base}`,
            chunk,
            { 'Content-Type': 'application/octet-stream' },
            (loaded, _total, flushing) => {
              const cur = Math.min(file.size, base + loaded);
              const pct = Math.round((cur / file.size) * 100);
              if (flushing && end >= file.size) {
                updateMapProgressUI(100, 'Guardando en Google Drive y encolando inspección…', true);
              } else {
                updateMapProgressUI(pct, `Subiendo ${file.name} (${pct}% · ${fmtBytes(cur)} / ${fmtBytes(file.size)})…`, false);
              }
            }
          );
          offset = end;
        }
      } else {
        res = await xhrMapSend(
          'POST',
          `${BASE}/api/replays/${replay.id}/map`,
          file,
          { 'x-filename': encodeURIComponent(file.name), 'Content-Type': 'application/octet-stream' },
          (loaded, total, flushing) => {
            if (flushing) {
              updateMapProgressUI(100, 'Validando MD5 y guardando mapa…', true);
            } else {
              const pct = total ? Math.round((loaded / total) * 100) : 0;
              updateMapProgressUI(pct, `Subiendo ${file.name} (${pct}% · ${fmtBytes(loaded)} / ${fmtBytes(total)})…`, false);
            }
          }
        );
      }
      mapUploadState = null;
      await refreshData();
      renderReplayPanel();
      trimmer.render();
      loadEstimate();
      const m = (res && res.map) || {};
      const detail = m.objects != null
        ? `${m.version || m.file || 'ok'} · ${m.objects} objetos`
        : `${m.version || m.file || file.name} · inspeccionando en el worker…`;
      toast(`Mapa asociado: ${detail}`, 'ok', 6000);
    } catch (e) {
      mapUploadState = null;
      renderReplayPanel();
      toast(e.message, 'error', 8000);
    }
  }

  function selectReplay(id) {
    if (selectedReplayId !== id) {
      draft.data.options.trim = { start: null, end: null };
    }
    selectedReplayId = id;
    draft.save({ replayId: id, options: draft.data.options });
    setQuery({ replay: id });
    renderReplayPanel();
    trimmer.render();
    loadEstimate();
    refreshReplayHistory();
    refreshJobs();
  }

  // ---------------------------------------------------------------------
  // Preset (selector + resolución/fps + skin; el resto de opciones en Presets)
  // ---------------------------------------------------------------------

  const presetPanel = h('section', { class: 'panel' });

  function renderPresetPanel() {
    const opts = draft.data.options;
    const presetSelect = h(
      'select',
      { class: 'input', 'aria-label': 'Preset', title: 'Preset guardado o integrado: carga todas sus opciones. Los chips de resolución y la skin de abajo las sobrescriben.' },
      h('option', { value: '' }, 'Personalizado (sin preset)'),
      state.presets.user.length ? h('optgroup', { label: 'Míos' }, ...state.presets.user.map((p) => h('option', { value: p.id, selected: draft.data.presetId === p.id }, p.name + (p.is_default ? ' (predeterminado)' : '')))) : null,
      state.presets.builtin.length ? h('optgroup', { label: 'Integrados' }, ...state.presets.builtin.map((p) => h('option', { value: p.id, selected: draft.data.presetId === p.id }, p.name))) : null
    );
    presetSelect.addEventListener('change', () => {
      const id = presetSelect.value || null;
      if (!id) {
        draft.save({ presetId: null, presetName: null });
        return;
      }
      const p = [...state.presets.user, ...state.presets.builtin].find((x) => x.id === id);
      if (!p) return;
      const prevTrim = draft.data.options?.trim ? { ...draft.data.options.trim } : { start: null, end: null };
      const merged = mergeDeepSafe(state.defaults, p.options);
      if (merged.trim.start == null && merged.trim.end == null) merged.trim = prevTrim;
      draft.save({ presetId: id, presetName: p.name, options: merged, presetUpdatedAt: p.updated_at || 'static' });
      rebuildLeft();
      loadEstimate();
    });

    const chipEls = state.resolutionPresets.map((p) => {
      const pressed = opts.video.width === p.width && opts.video.height === p.height && Number(opts.video.fps) === p.fps;
      const c = h('button', { type: 'button', class: 'chip', 'aria-pressed': pressed ? 'true' : 'false', title: `${p.label}: fija ${p.width}×${p.height} píxeles a ${p.fps} fps en la salida (pisa la resolución del preset).` }, p.label);
      c.addEventListener('click', () => {
        opts.video.width = p.width;
        opts.video.height = p.height;
        opts.video.fps = p.fps;
        draft.save({ options: opts });
        updateChips();
        scheduleEstimate();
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

    const skinSel = h(
      'select',
      { class: 'input', 'aria-label': 'Skin', title: 'Skin de droid a usar en el render (súbela en Skins). Sobrescribe la del preset.' },
      h('option', { value: '' }, 'Sin skin (default de droid)'),
      ...state.skins.map((s) => h('option', { value: s.id, selected: opts.skin_id === s.id }, s.name))
    );
    skinSel.addEventListener('change', () => {
      opts.skin_id = skinSel.value || null;
      draft.save({ options: opts });
      scheduleEstimate();
      refreshReplayHistory();
    });

    const selKey = draft.data.presetId ? (String(draft.data.presetId).startsWith('builtin:') ? 'b:' + String(draft.data.presetId).slice(8) : 'u:' + draft.data.presetId) : '';
    const editBtn = btn('Más opciones (editor de presets)', { variant: 'secondary', size: 'sm', onClick: () => navigate('presets', selKey ? { sel: selKey } : {}), title: 'Abre este preset en el editor de Presets (gameplay, HUD, audio, recorte, motion blur…) con vista previa antes/después.' });

    replace(
      presetPanel,
      h('div', { class: 'panel-head' }, h('h3', { title: 'Preset, resolución/fps y skin del render. El resto de opciones se edita en Presets.' }, 'Preset'), h('a', { class: 'small', href: '#/presets' }, 'Administrar presets')),
      h(
        'div',
        { style: { display: 'grid', gap: '10px' } },
        h('div', { class: 'field' }, h('label', null, 'Preset'), presetSelect),
        h('div', { class: 'field' }, h('label', null, 'Resolución / fps'), chipsWrap),
        h('div', { class: 'field' }, h('label', null, 'Skin'), skinSel),
        h('div', { class: 'row' }, editBtn),
        h(
          'label',
          { class: 'field-inline', title: 'Normalmente si repites el mismo replay con las mismas opciones se reutiliza el render anterior. Marca esto para forzar un render nuevo.' },
          (() => {
            const cb = h('input', { type: 'checkbox', checked: !!draft.data.bypassCache });
            cb.addEventListener('change', () => draft.save({ bypassCache: cb.checked }));
            return cb;
          })(),
          h('span', { class: 'small' }, 'No usar caché local (renderizar de nuevo aunque sea idéntico)')
        ),
        h('p', { class: 'small muted' }, 'Gameplay, HUD, audio, recorte, motion blur y demás opciones finas se editan en el editor de Presets, con vista previa antes/después.')
      )
    );
    currentUpdateChips = updateChips;
  }

  let currentUpdateChips = () => {};

  // ---------------------------------------------------------------------
  // Estimado
  // ---------------------------------------------------------------------

  const estimatePanel = h('section', { class: 'estimate' });

  function renderEstimate() {
    const estTitle = 'Tiempo estimado de render para este replay y opciones, calibrado con renders reales. Clic en una fila para usar esa resolución/fps.';
    if (!selectedReplayId) {
      replace(estimatePanel, h('h3', { title: estTitle }, 'Estimado'), h('p', { class: 'small muted' }, 'Sube un replay para ver cuánto tardaría con cada resolución.'));
      return;
    }
    if (estimateLoading || !estimate) {
      replace(estimatePanel, h('h3', { title: estTitle }, 'Estimado'), h('div', { class: 'skeleton', style: { height: '48px', width: '60%' } }), h('div', { class: 'skeleton', style: { height: '14px', width: '90%' } }));
      return;
    }
    const cur = estimate.calib;
    const fitTxt = cur.fit && Number.isFinite(cur.fit.error_mean_pct) ? ` · error medio ±${cur.fit.error_mean_pct} %` : '';
    const sourceTxt =
      cur.source === 'local'
        ? `calibrado con ${cur.samples.local} render${cur.samples.local === 1 ? '' : 'es'} local${cur.samples.local === 1 ? '' : 'es'}${fitTxt}`
        : cur.source === 'bot'
          ? `calibrado con ${cur.samples.bot} muestra${cur.samples.bot === 1 ? '' : 's'} de la BD del bot`
          : 'valores por defecto (docs/RENDIMIENTO.md)';
    const currentKey = `${draft.data.options.video.width}x${draft.data.options.video.height}@${draft.data.options.video.fps}`;
    const rows = estimate.grid.map((g) => {
      const tr = h(
        'tr',
        { 'aria-current': `${g.width}x${g.height}@${g.fps}` === currentKey ? 'true' : 'false' },
        h('td', null, g.label),
        h('td', { class: 'num' }, g.frames.toLocaleString('es')),
        h('td', { class: 'num' }, fmtEta(g.estimated_ms / 1000))
      );
      tr.addEventListener('click', () => {
        draft.data.options.video.width = g.width;
        draft.data.options.video.height = g.height;
        draft.data.options.video.fps = g.fps;
        draft.save({ options: draft.data.options });
        currentUpdateChips();
        scheduleEstimate();
      });
      return tr;
    });
    replace(
      estimatePanel,
      h('div', { class: 'panel-head', style: { marginBottom: 0 } }, h('h3', { title: estTitle }, 'Estimado'), h('span', { class: 'meta' }, estimate.exact ? 'duración exacta del mapa' : 'aproximado sin mapa en caché')),
      h('div', { class: 'estimate-answer' }, h('span', { class: 'fig fig-l tabular', id: 'est-main' }, fmtEta((estimate.estimated_ms || 0) / 1000)), h('span', { class: 'muted small' }, `${estimate.frames.toLocaleString('es')} frames · video ${fmtDur(estimate.duration_ms)}`)),
      h('div', { class: 'small muted' }, `Estimado para ${currentKey}. ${sourceTxt}.`),
      h('div', { class: 'table-wrap' }, h('table', { class: 'estimate-grid' }, h('thead', null, h('tr', null, h('th', null, 'Preset'), h('th', { class: 'num' }, 'Frames'), h('th', { class: 'num' }, 'Tiempo'))), h('tbody', null, ...rows)))
    );
  }

  const requestEstimate = async ({ silent = false } = {}) => {
    if (!selectedReplayId) {
      estimate = null;
      renderEstimate();
      return;
    }
    if (!silent || !estimate) {
      estimateLoading = true;
      renderEstimate();
    }
    try {
      const res = await api('/api/estimate', { method: 'POST', body: { replay_id: selectedReplayId, options: draft.data.options } });
      estimate = res;
    } catch (e) {
      if (!silent) estimate = null;
      toast(e.message, 'error');
    }
    estimateLoading = false;
    renderEstimate();
  };
  const scheduleEstimate = debounce(requestEstimate, 380);

  async function loadEstimate(opts) {
    await requestEstimate(opts);
  }

  // ---------------------------------------------------------------------
  // CTA render
  // ---------------------------------------------------------------------

  const ctaPanel = h('div', { class: 'render-cta' });
  const renderBtn = btn('Renderizar', { variant: 'primary', size: 'lg' });
  const ctaNote = h('p', { class: 'cooldown-note' });
  const ctaError = h('p', { class: 'cooldown-note blocked hidden' });
  renderBtn.addEventListener('click', startRender);
  replace(ctaPanel, renderBtn, ctaNote, ctaError);

  function refreshCta() {
    const cd = state.cooldown || { remaining_s: 0, exempt: false, seconds: 300 };
    let remaining = 0;
    if (!cd.exempt && cd.until) remaining = Math.max(0, Math.ceil((Date.parse(cd.until) - nowMs()) / 1000));
    else remaining = cd.remaining_s || 0;
    const engineOk = state.engine && state.engine.exe && state.engine.exe.exists;
    renderBtn.disabled = !selectedReplayId || remaining > 0 || !engineOk;
    if (!engineOk) {
      ctaNote.textContent = state.mode === 'online'
        ? 'No hay worker conectado en este momento: intenta más tarde.'
        : 'No se encontró sengo-render.exe: compila el renderer primero.';
      ctaNote.classList.add('blocked');
    } else if (cd.exempt) {
      ctaNote.textContent = 'Cuenta admin: sin límite entre renders.';
      ctaNote.classList.remove('blocked');
    } else if (remaining > 0) {
      ctaNote.textContent = `Límite entre renders: podrás renderizar en ${fmtEta(remaining)}.`;
      ctaNote.classList.add('blocked');
    } else {
      ctaNote.textContent = `Sin límite pendiente. Próximo render disponible ya (límite ${cd.seconds} s entre renders para cuentas normales).`;
      ctaNote.classList.remove('blocked');
    }
  }

  async function startRender() {
    if (!selectedReplayId) return;
    renderBtn.disabled = true;
    ctaError.classList.add('hidden');
    try {
      const body = {
        replay_id: selectedReplayId,
        preset_id: draft.data.presetId || null,
        preset_name: draft.data.presetName || null,
        options: draft.data.options,
        bypass_cache: !!draft.data.bypassCache,
      };
      const res = await api('/api/renders', { method: 'POST', body });
      if (res.cooldown) state.cooldown = res.cooldown;
      if (res.render && !state.renders.some((x) => x.id === res.render.id)) {
        state.renders = [res.render, ...state.renders];
      }
      toast(`Render v${res.render.version} en cola · al terminar se abre en el Historial`, 'ok');
      refreshJobsWrap();
      refreshReplayHistory();
      refreshCta();
      refreshData().then(() => {
        refreshJobsWrap();
        refreshReplayHistory();
        refreshCta();
      }).catch(() => {});
    } catch (e) {
      if (e.status === 429) {
        const left = e.data && e.data.retry_after != null ? Number(e.data.retry_after) : 0;
        state.cooldown = { ...(state.cooldown || {}), exempt: false, until: e.data && e.data.until ? e.data.until : new Date(nowMs() + left * 1000).toISOString(), remaining_s: left };
      }
      toast(e.message, 'error');
      ctaError.textContent = e.message;
      ctaError.classList.remove('hidden');
    } finally {
      refreshCta();
    }
  }

  // ---------------------------------------------------------------------
  // Cola de render
  // ---------------------------------------------------------------------

  const jobsPanel = h('div', { class: 'job-list' });
  const jobsWrap = h('section', { class: 'hidden' }, h('div', { class: 'panel-head' }, h('h3', { title: 'Renders en cola o en curso en esta máquina, con progreso, fps y ETA en vivo.' }, 'Cola de render'), h('span', { class: 'meta' }, 'se actualiza en vivo')), jobsPanel);

  function stageLabel(stage) {
    return (
      {
        queued: 'en cola',
        starting: 'arrancando',
        map: 'descargando mapa',
        downloading: 'descargando',
        preparing: 'preparando',
        rendering: 'renderizando',
        uploading: 'subiendo',
        done: 'listo',
        error: 'error',
        canceled: 'cancelado',
      }[stage] || stage
    );
  }

  function refreshJobs() {
    const active = state.renders.filter((r) => r.status === 'queued' || r.status === 'running');
    if (!active.length) {
      replace(jobsPanel);
      return;
    }
    replace(
      jobsPanel,
      ...active.map((r) => {
        const pct = Math.max(0, Math.min(100, Number(r.progress) || 0));
        const stats = [`etapa: ${stageLabel(r.stage)}`, `frame ${r.frame ?? 0}/${r.total_frames ?? '?'}`, r.measured_fps ? `${Math.round(r.measured_fps)} fps` : null, r.eta_s ? `ETA ${fmtEta(r.eta_s)}` : null].filter(Boolean);
        const cancelBtn = btn('Cancelar', { variant: 'secondary', size: 'sm' });
        cancelBtn.addEventListener('click', async () => {
          cancelBtn.disabled = true;
          try {
            await api(`/api/renders/${r.id}/cancel`, { method: 'POST' });
          } catch (e) {
            toast(e.message, 'error');
            cancelBtn.disabled = false;
          }
        });
        return h(
          'div',
          { class: 'job' },
          h('div', { class: 'row-between' }, h('div', { class: 'job-title' }, h('span', { class: 't-main' }, r.replay?.title || 'Replay'), h('span', { class: 'tag tag-accent' }, `v${r.version}`)), cancelBtn),
          h('div', { class: 'meter', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct) }, h('span', { style: { transform: `scaleX(${pct / 100})` } })),
          h('div', { class: 'job-stats' }, h('span', null, `${pct}%`), ...stats.map((s) => h('span', null, s)))
        );
      })
    );
  }

  function refreshJobsWrap() {
    jobsWrap.classList.toggle('hidden', !state.renders.some((r) => r.status === 'queued' || r.status === 'running'));
    refreshJobs();
  }

  // ---------------------------------------------------------------------
  // Generaciones de este replay (enlace al reproductor del Historial)
  // ---------------------------------------------------------------------

  const replayHistoryPanel = h('section', { class: 'panel' });

  function refreshReplayHistory() {
    replayHistoryPanel.classList.toggle('hidden', !selectedReplayId);
    if (!selectedReplayId) {
      replace(replayHistoryPanel);
      return;
    }
    const list = state.renders.filter((r) => r.replay_id === selectedReplayId).sort((a, b) => b.version - a.version);
    if (!list.length) {
      replace(replayHistoryPanel, h('div', { class: 'panel-head' }, h('h3', { title: 'Versiones (v1, v2…) de este replay. Pulsa Ver para abrir el reproductor en el Historial.' }, 'Generaciones de este replay'), h('span', { class: 'meta' }, '0')), h('p', { class: 'small muted' }, 'Aún no hay renders de este replay con tu cuenta.'));
      return;
    }
    const rows = list.slice(0, 8).map((r) => {
      const watch = btn(r.has_video ? 'Ver' : 'Ver detalle', { variant: r.status === 'done' && r.has_video ? 'primary' : 'secondary', size: 'sm', iconName: r.has_video ? 'play' : null, onClick: () => navigate('history', { replay: selectedReplayId, render: r.id }) });
      const statusTxt =
        r.status === 'done' ? (r.deleted_at || !r.has_video ? 'vídeo borrado' : r.cached ? 'caché' : 'listo') : r.status === 'running' ? `renderizando ${r.progress}%` : r.status === 'queued' ? 'en cola' : r.status;
      const tagCls = r.status === 'error' ? 'tag tag-danger' : r.status === 'done' && r.has_video ? 'tag tag-ok' : r.status === 'running' ? 'tag tag-accent' : 'tag';
      return h(
        'div',
        { class: 'job' },
        h(
          'div',
          { class: 'row-between' },
          h('div', { class: 'job-title' }, h('span', { class: 'tag tag-accent' }, `v${r.version}`), h('span', { class: tagCls }, statusTxt), h('span', { class: 'small muted' }, fmtAgo(r.created_at))),
          h('div', { class: 'row' }, watch)
        ),
        h('div', { class: 'small muted' }, r.summary + (r.video_size ? ` · ${fmtBytes(r.video_size)}` : '') + (r.expires_in_s != null && !r.deleted_at ? ` · caduca en ${fmtLeft(r.expires_in_s)}` : ''))
      );
    });
    replace(replayHistoryPanel, h('div', { class: 'panel-head' }, h('h3', { title: 'Versiones (v1, v2…) de este replay. Pulsa Ver para abrir el reproductor en el Historial.' }, 'Generaciones de este replay'), h('a', { class: 'small', href: '#/history?replay=' + encodeURIComponent(selectedReplayId) }, 'Ver todo el historial')), h('div', { class: 'job-list' }, ...rows));
  }

  // ---------------------------------------------------------------------
  // Recorte visual (timeline + preview de frame)
  // ---------------------------------------------------------------------

  const trimmer = createTrimmer({
    apiBase: BASE,
    getReplay: () => state.replays.find((r) => r.id === selectedReplayId) || null,
    getOptions: () => draft.data.options,
    onTrimChange(nextTrim) {
      draft.data.options.trim = {
        start: nextTrim.start ?? null,
        end: nextTrim.end ?? null,
        fade_in: !!nextTrim.fade_in,
        fade_out: !!nextTrim.fade_out,
      };
      draft.save({ options: draft.data.options });
      scheduleEstimate();
    },
    async onReinspect(rep) {
      try {
        const res = await api(`/api/replays/${rep.id}/reinspect`, { method: 'POST' });
        if (res && res.replay) {
          const idx = state.replays.findIndex((x) => x.id === rep.id);
          if (idx >= 0) state.replays[idx] = res.replay;
          trimmer.render();
        }
      } catch {
        /* silencioso: el recorte funciona igual sin gráfica */
      }
    },
  });
  cleanupFns.push(() => trimmer.destroy());

  // ---------------------------------------------------------------------
  // Ensamblado + eventos
  // ---------------------------------------------------------------------

  function rebuildLeft() {
    renderReplayPanel();
    renderPresetPanel();
    trimmer.render();
    renderEstimate();
    refreshCta();
  }

  left.append(replayPanel, presetPanel);
  mid.append(trimmer.el, jobsWrap, replayHistoryPanel);
  right.append(estimatePanel, ctaPanel);

  rebuildLeft();
  refreshJobsWrap();
  refreshReplayHistory();
  refreshCta();
  loadEstimate();

  // SSE: progreso en vivo y aviso al terminar (solo cuando realmente transiciona desde queued/running)
  const offRender = on('render', (evt) => {
    const r = state.renders.find((x) => x.id === evt.id);
    const prevStatus = r ? r.status : null;
    const wasActive = prevStatus === 'queued' || prevStatus === 'running';
    if (r) Object.assign(r, evt, { replay: r.replay });
    if (evt.status === 'done' || evt.status === 'error' || evt.status === 'canceled') {
      const target = state.renders.find((x) => x.id === evt.id);
      if (wasActive && evt.status === 'done' && target) {
        toast(`Render v${target.version} listo: púlsalo en «Generaciones de este replay» para verlo en el Historial`, 'ok', 6000);
      } else if (wasActive && evt.status === 'error' && target) {
        toast(`Render v${target.version} falló: ${target.error || 'error'}`, 'error', 6000);
      }
      if (wasActive) {
        const now = Date.now();
        if (now - lastEventRefresh > 300) {
          lastEventRefresh = now;
          refreshData().then(() => {
            refreshJobsWrap();
            refreshReplayHistory();
            refreshCta();
          });
        }
      }
    } else if (r) {
      refreshJobsWrap();
    }
  });
  cleanupFns.push(offRender);
  cleanupFns.push(on('health', refreshCta));

  const poll = setInterval(async () => {
    if (document.hidden) return;
    const hasPendingInspect = state.replays.some((x) => x.inspect_status === 'pending');
    const hasActiveRender = state.renders.some((r) => r.status === 'queued' || r.status === 'running');
    if (!hasPendingInspect && !hasActiveRender) return;
    try {
      if (hasPendingInspect) {
        const prevSig = state.replays
          .map((x) => `${x.id}:${x.inspect_status}:${x.has_map ? 1 : 0}:${x.map_end_ms ?? ''}:${x.cursor_end_ms ?? ''}:${x.mods_text || ''}`)
          .join('|');
        const repRes = await api('/api/replays', { cache: false });
        const nextReplays = repRes.replays || [];
        const nextSig = nextReplays
          .map((x) => `${x.id}:${x.inspect_status}:${x.has_map ? 1 : 0}:${x.map_end_ms ?? ''}:${x.cursor_end_ms ?? ''}:${x.mods_text || ''}`)
          .join('|');
        state.replays = nextReplays;
        if (nextSig !== prevSig) {
          renderReplayPanel();
          trimmer.render();
          loadEstimate({ silent: true });
        }
      }
      if (hasActiveRender) {
        const res = await api('/api/renders?limit=150', { cache: false });
        state.renders = res.renders || [];
        refreshJobsWrap();
        refreshReplayHistory();
        refreshCta();
      }
    } catch {
      /* ignorar */
    }
  }, 1800);
  cleanupFns.push(() => clearInterval(poll));

  const cooldownTimer = setInterval(refreshCta, 1000);
  cleanupFns.push(() => clearInterval(cooldownTimer));

  return () => {
    for (const fn of cleanupFns.splice(0)) {
      try {
        fn();
      } catch {
        /* ignorar */
      }
    }
  };
}

function mergeDeepSafe(base, patch) {
  const out = JSON.parse(JSON.stringify(base ?? {}));
  if (!patch || typeof patch !== 'object') return out;
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) out[k] = mergeDeepSafe(out[k], v);
    else if (v !== undefined) out[k] = Array.isArray(v) ? JSON.parse(JSON.stringify(v)) : v;
  }
  return out;
}
