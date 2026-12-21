// Vista Historial: todas las generaciones del usuario + reproductor frame a frame del render
// seleccionado (el visualizador vive aquí, no en Render).
import { h, replace, btn, fmtBytes, fmtDur, fmtEta, fmtLeft, fmtDate, fmtAgo } from '../lib/dom.js';
import { api, state, toast, on, parseHash, setQuery, navigate, renderToDraft, nowMs } from '../lib/store.js';
import { createPlayer } from './player.js';

let cleanups = [];

export async function mount(root) {
  const params = parseHash().params;
  let filterReplay = params.get('replay') || '';
  let filterStatus = params.get('status') || '';
  let selectedRenderId = params.get('render') || null;
  let expanded = params.get('large') === '1';
  let replays = [];
  let playerHandle = null;
  let playerKey = '';
  let lastRefresh = 0;

  const head = h('div', { class: 'page-head' }, h('h1', null, 'Historial'), h('p', null, 'Cada render queda versionado por replay. Elige uno para reproducirlo y revisar frames (o ábrelo en grande con Ampliar / Pantalla completa); los vídeos se borran solos al vencer la retención y la fila se conserva.'));
  const listPanel = h('section', { class: 'panel' });
  const playerHost = h('div', { class: 'history-player' });
  const layout = h('div', { class: 'history-layout' + (expanded ? ' expanded' : '') }, listPanel, playerHost);
  replace(root, head, layout);

  const filters = h('div');
  const tableHost = h('div');
  replace(listPanel, filters, tableHost);

  const refresh = async () => {
    try {
      const [res, reps] = await Promise.all([api('/api/renders?limit=150'), api('/api/replays')]);
      state.renders = res.renders || [];
      replays = reps.replays || [];
      if (res.server_time) state.serverTimeOffset = Date.parse(res.server_time) - Date.now();
      if (selectedRenderId && !state.renders.some((r) => r.id === selectedRenderId)) selectedRenderId = null;
      if (!selectedRenderId) {
        // Auto-selección: el render más reciente con vídeo (o el primero de la lista).
        const withVideo = state.renders.find((r) => r.has_video);
        selectedRenderId = (withVideo || state.renders[0])?.id || null;
      }
      if (selectedRenderId && params.get('render') !== selectedRenderId) {
        // solo actualiza la URL si el render no venía fijado por el usuario
        if (!params.get('render')) setQuery({ render: selectedRenderId });
      }
      renderFilters();
      renderList();
      refreshPlayer();
    } catch (e) {
      replace(tableHost, h('div', { class: 'error-state' }, h('strong', null, 'No se pudo cargar el historial'), h('p', null, e.message)));
    }
  };

  function renderFilters() {
    const replayIds = [...new Set(state.renders.map((r) => r.replay_id))];
    const replaySel = h(
      'select',
      { class: 'input', style: { maxWidth: '280px' }, 'aria-label': 'Filtrar por replay', title: 'Muestra solo los renders de un replay.' },
      h('option', { value: '' }, 'Todos los replays'),
      ...replayIds.map((id) => {
        const r = state.renders.find((x) => x.replay_id === id);
        return h('option', { value: id, selected: filterReplay === id }, r?.replay?.title || id.slice(0, 8));
      })
    );
    replaySel.addEventListener('change', () => {
      filterReplay = replaySel.value;
      setQuery({ replay: filterReplay });
      renderList();
    });
    const statusSel = h(
      'select',
      { class: 'input', style: { maxWidth: '170px' }, 'aria-label': 'Filtrar por estado', title: 'Filtra por estado: listos, en cola, renderizando, con error o cancelados.' },
      ...[
        ['', 'Todos los estados'],
        ['done', 'Listos'],
        ['queued', 'En cola'],
        ['running', 'Renderizando'],
        ['error', 'Con error'],
        ['canceled', 'Cancelados'],
      ].map(([v, l]) => h('option', { value: v, selected: filterStatus === v }, l))
    );
    statusSel.addEventListener('change', () => {
      filterStatus = statusSel.value;
      setQuery({ status: filterStatus });
      renderList();
    });
    replace(filters, h('div', { class: 'row', style: { marginBottom: '10px' } }, replaySel, statusSel, h('span', { class: 'spacer' }), h('span', { class: 'small muted' }, `${state.renders.length} · retención ${state.retentionDays} d`), btn('Actualizar', { variant: 'secondary', size: 'sm', onClick: refresh })));
  }

  function statusTag(r) {
    if (r.status === 'done') return h('span', { class: `tag ${r.has_video ? 'tag-ok' : 'tag-warn'}` }, r.deleted_at || !r.has_video ? 'vídeo borrado' : r.cached ? 'caché' : 'listo');
    if (r.status === 'error') return h('span', { class: 'tag tag-danger' }, 'error');
    if (r.status === 'running') return h('span', { class: 'tag tag-accent' }, `renderizando ${r.progress}%`);
    if (r.status === 'queued') return h('span', { class: 'tag' }, 'en cola');
    return h('span', { class: 'tag' }, r.status);
  }

  function renderList() {
    let rows = state.renders.filter((r) => (!filterReplay || r.replay_id === filterReplay) && (!filterStatus || r.status === filterStatus));
    if (!state.renders.length) {
      replace(tableHost, h('div', { class: 'empty' }, h('strong', null, 'Todavía no hay renders'), h('span', null, 'Cuando lances un render aparecerá aquí con su versión y tiempo de expiración.'), h('a', { class: 'btn btn-primary btn-sm', href: '#/render' }, 'Ir a Render')));
      return;
    }
    if (!rows.length) {
      replace(tableHost, h('div', { class: 'empty' }, h('strong', null, 'Sin resultados con ese filtro'), h('span', null, 'Prueba con otro replay o estado.')));
      return;
    }
    const table = h(
      'table',
      { class: 'history-table' },
      h('thead', null, h('tr', null, h('th', null, 'Versión'), h('th', null, 'Replay'), h('th', null, 'Opciones'), h('th', null, 'Estado'), h('th', null, 'Expira'), h('th', null, 'Acciones'))),
      h(
        'tbody',
        null,
        ...rows.map((r) => {
          const isSel = r.id === selectedRenderId;
          const watchBtn = btn(r.has_video ? 'Ver' : 'Detalle', { variant: isSel ? 'primary' : 'secondary', size: 'sm', iconName: r.has_video ? 'play' : null, disabled: false, title: r.has_video ? 'Reproducir y revisar frames' : 'Ver detalle del render' });
          watchBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            selectRender(r.id);
          });
          const rerunBtn = btn('', { variant: 'secondary', size: 'sm', iconName: 'rerun', title: 'Re-renderizar: abre Render con este replay y estas opciones ya seleccionadas', attrs: { 'aria-label': 'Re-renderizar con estas opciones' } });
          rerunBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openInRender(r);
          });
          const delBtn = state.deleteRenderEnabled !== false ? btn('', { variant: 'danger', size: 'sm', iconName: 'trash', title: 'Borrar render y vídeo', attrs: { 'aria-label': 'Borrar render y vídeo' } }) : null;
          if (delBtn) delBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (!confirm(`¿Borrar el render v${r.version} y su vídeo?`)) return;
            try {
              await api(`/api/renders/${r.id}`, { method: 'DELETE' });
              toast('Render borrado', 'ok');
              if (selectedRenderId === r.id) selectedRenderId = null;
              await refresh();
            } catch (e2) {
              toast(e2.message, 'error');
            }
          });
          const expiry = r.deleted_at
            ? h('span', { class: 'small muted' }, `borrado ${fmtAgo(r.deleted_at)}`)
            : r.expires_in_s != null
              ? h('span', { class: r.expires_in_s < 86400 ? 'tag tag-warn' : 'small muted' }, fmtLeft(r.expires_in_s))
              : h('span', { class: 'small muted' }, 'se conserva');
          const row = h(
            'tr',
            { 'aria-current': isSel ? 'true' : 'false', style: { cursor: 'pointer' }, onClick: () => selectRender(r.id) },
            h('td', { class: 'nowrap' }, h('span', { class: 'tag tag-accent' }, `v${r.version}`), h('div', { class: 't-sub', title: fmtDate(r.created_at) }, fmtAgo(r.created_at))),
            h(
              'td',
              null,
              h('div', { class: 't-main' }, r.replay?.title || r.replay?.name || 'Replay borrado'),
              h('div', { class: 't-sub' }, [r.replay?.player, r.replay?.mods, r.preset_name].filter(Boolean).join(' · '))
            ),
            h('td', null, h('div', { class: 'small' }, r.summary), h('div', { class: 't-sub' }, [r.render_ms ? fmtDur(r.render_ms) : null, r.video_size ? fmtBytes(r.video_size) : null].filter(Boolean).join(' · ') || '—')),
            h('td', null, statusTag(r), r.error ? h('div', { class: 't-sub', style: { maxWidth: '180px' }, title: r.error }, r.error.slice(0, 60)) : null),
            h('td', { class: 'nowrap' }, expiry),
            h('td', null, h('div', { class: 'preset-row-actions' }, watchBtn, rerunBtn, delBtn))
          );
          return row;
        })
      )
    );
    replace(tableHost, h('div', { class: 'table-wrap' }, table));
  }

  function selectRender(id) {
    if (!id) return;
    selectedRenderId = id;
    params.set('render', id);
    setQuery({ render: id });
    renderList();
    refreshPlayer();
    const host = playerHost;
    if (host && host.scrollIntoView && (window.innerWidth <= 1180 || expanded)) host.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // -------------------------------------------------------------------
  // Reproductor / detalle del render seleccionado
  // -------------------------------------------------------------------

  function pickSelected() {
    if (!selectedRenderId) return null;
    return state.renders.find((r) => r.id === selectedRenderId) || null;
  }

  function refreshPlayer() {
    const render = pickSelected();
    if (!render) {
      if (playerHandle) {
        playerHandle.destroy();
        playerHandle = null;
        playerKey = '';
      }
      replace(playerHost, h('section', { class: 'empty' }, h('strong', null, 'Ningún render seleccionado'), h('span', null, 'Elige un render de la lista para reproducirlo y revisar frames, o lanza uno nuevo desde Render.'), h('a', { class: 'btn btn-primary btn-sm', href: '#/render' }, 'Ir a Render')));
      return;
    }
    const key = `${render.id}:${render.status}:${render.has_video ? 1 : 0}:${render.deleted_at ? 1 : 0}:${render.version}:${render.cached ? 1 : 0}`;
    if (key === playerKey && playerHandle) return;
    playerKey = key;
    if (playerHandle) {
      playerHandle.destroy();
      playerHandle = null;
    }
    const replay = replays.find((r) => r.id === render.replay_id) || null;

    if (render.status === 'queued' || render.status === 'running') {
      const pct = Math.max(0, Math.min(100, Number(render.progress) || 0));
      const cancelBtn = btn('Cancelar', { variant: 'secondary', size: 'sm' });
      cancelBtn.addEventListener('click', async () => {
        cancelBtn.disabled = true;
        try {
          await api(`/api/renders/${render.id}/cancel`, { method: 'POST' });
        } catch (e) {
          toast(e.message, 'error');
          cancelBtn.disabled = false;
        }
      });
      replace(
        playerHost,
        h(
          'section',
          { class: 'panel' },
          h('div', { class: 'panel-head' }, h('h3', null, render.replay?.title || replay?.title || 'Render'), h('div', { class: 'row' }, h('span', { class: 'tag tag-accent' }, `v${render.version}`), h('span', { class: 'tag tag-accent' }, render.status === 'queued' ? 'en cola' : `renderizando ${pct}%`))),
          h('div', { class: 'meter', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct) }, h('span', { style: { transform: `scaleX(${pct / 100})` } })),
          h('div', { class: 'job-stats', style: { marginTop: '10px' } }, h('span', null, `frame ${render.frame ?? 0}/${render.total_frames ?? '?'}`), render.measured_fps ? h('span', null, `${Math.round(render.measured_fps)} fps`) : null, render.eta_s ? h('span', null, `ETA ${fmtEta(render.eta_s)}`) : null),
          h('div', { class: 'small muted', style: { marginTop: '10px' } }, render.summary + ' — el reproductor aparecerá aquí al terminar.'),
          h('div', { class: 'row', style: { marginTop: '10px' } }, cancelBtn)
        )
      );
      return;
    }
    if (render.status === 'error' || render.status === 'canceled') {
      const retry = btn('Re-renderizar', { variant: 'secondary', size: 'sm', iconName: 'rerun', title: 'Abre Render con este replay y estas opciones ya seleccionadas.' });
      retry.addEventListener('click', () => openInRender(render));
      replace(
        playerHost,
        h(
          'section',
          { class: 'error-state' },
          h('strong', null, render.status === 'canceled' ? `Render v${render.version} cancelado` : `El render v${render.version} falló`),
          h('p', null, render.error || 'Error desconocido'),
          render.log_tail ? h('details', null, h('summary', { class: 'small' }, 'Ver últimas líneas del log'), h('pre', { class: 'small', style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, render.log_tail.slice(-1800))) : null,
          h('div', { class: 'row' }, retry)
        )
      );
      return;
    }
    if (!render.has_video) {
      const restore = btn('Re-renderizar estas opciones', { variant: 'primary', size: 'sm', iconName: 'rerun', title: 'Abre Render con este replay y estas opciones ya seleccionadas.' });
      restore.addEventListener('click', () => openInRender(render));
      replace(
        playerHost,
        h('section', { class: 'empty' }, h('strong', null, 'El vídeo de este render ya no está'), h('span', null, `Versión v${render.version} · ${render.summary}`), h('span', { class: 'small' }, render.deleted_at ? `Borrado: ${fmtDate(render.deleted_at)}` : 'Archivo no encontrado'), restore)
      );
      return;
    }
    playerHandle = createPlayer(render, replay, {
      expanded,
      onToggleExpand: (v) => {
        expanded = !!v;
        layout.classList.toggle('expanded', expanded);
        setQuery({ large: expanded ? '1' : '' });
      },
      onRefresh: async (newId) => {
        if (newId) {
          selectedRenderId = newId;
          params.set('render', newId);
          setQuery({ render: newId });
        }
        const me = await api('/api/me').catch(() => null);
        if (me && me.cooldown) state.cooldown = me.cooldown;
        await refresh();
      },
      onDeleted: async () => {
        selectedRenderId = null;
        params.delete('render');
        setQuery({ render: '' });
        await refresh();
      },
    });
    replace(playerHost, playerHandle.el);
  }

  // Re-renderizar: lleva a Render con el replay y las opciones del render ya seleccionados.
  function openInRender(render) {
    renderToDraft(render);
    navigate('render', { replay: render.replay_id || undefined });
  }

  // -------------------------------------------------------------------
  // Eventos
  // -------------------------------------------------------------------

  const off = on('render', (evt) => {
    const r = state.renders.find((x) => x.id === evt.id);
    if (r) Object.assign(r, evt, { replay: r.replay });
    const activeSelected = selectedRenderId && selectedRenderId === evt.id && (evt.status === 'running' || evt.status === 'queued');
    if (evt.status === 'done' || evt.status === 'error' || evt.status === 'canceled') {
      const now = Date.now();
      if (now - lastRefresh > 300) {
        lastRefresh = now;
        refresh();
      }
    } else if (activeSelected) {
      // refresca solo el panel de progreso (sin reconstruir el reproductor si estaba en vídeo)
      const render = pickSelected();
      if (render) {
        if (render.status === 'done' || render.status === 'error') playerKey = '';
        refreshPlayer();
      }
    } else if (r) {
      renderList();
    }
  });
  cleanups.push(off);

  const poll = setInterval(() => {
    if (document.hidden) return;
    if (!state.renders.some((r) => r.status === 'queued' || r.status === 'running')) return;
    refresh();
  }, 1800);
  cleanups.push(() => clearInterval(poll));

  cleanups.push(() => {
    if (playerHandle) {
      playerHandle.destroy();
      playerHandle = null;
    }
  });

  await refresh();

  return () => {
    for (const fn of cleanups.splice(0)) {
      try {
        fn();
      } catch {
        /* ignorar */
      }
    }
  };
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
