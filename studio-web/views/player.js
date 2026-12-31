// Reproductor con avance frame a frame. El vídeo da la reproducción; el modo "frame exacto"
// pide al servidor el PNG del frame actual (ffmpeg) para revisar detalles con precisión.
import { h, btn, fmtBytes, fmtClock, fmtDate, fmtDur, fmtLeft } from '../lib/dom.js';
import { api, toast, state, navigate, renderToDraft } from '../lib/store.js';

export function createPlayer(render, replay, { onRefresh, onDeleted, expanded = false, onToggleExpand = null }) {
  const options = render.options || {};
  const fps = Number(render.video_fps) || Number(options.video?.fps) || 60;
  const durationMs = Number(render.video_duration_ms) || 0;
  const total = Math.max(1, Number(render.total_frames) || Math.round((durationMs / 1000) * fps));
  const rate = Number(options.rate) || 1;
  const meta = replay?.map_meta || null;
  let startMap = meta && Number.isFinite(meta.start_ms) ? meta.start_ms : 0;
  if (options.trim && options.trim.start != null) startMap = Math.max(startMap, Number(options.trim.start));

  const video = h('video', { preload: 'metadata', playsinline: true });
  video.src = render.video_url || `/studio/api/renders/${render.id}/video`;
  const exactImg = h('img', { class: 'exact-frame', alt: 'Frame exacto extraído del render' });
  const loader = h('span', { class: 'frame-loading' }, 'cargando frame…');
  const stage = h('div', { class: 'player-stage' }, video, exactImg, loader);

  const scrub = h('input', { class: 'scrub', type: 'range', min: 0, max: total - 1, step: 1, value: 0, 'aria-label': 'Posición en frames' });
  const timeEl = h('span', { class: 'time tabular' }, '0:00.00');
  const frameEl = h('span', { class: 'frame-no' }, `frame 0 / ${total}`);
  const playBtn = btn('Reproducir', { variant: 'primary', size: 'sm', iconName: 'play' });
  const prev10 = btn('−10', { variant: 'secondary', size: 'sm', title: '10 frames atrás (Shift+←)' });
  const prev1 = btn('−1', { variant: 'secondary', size: 'sm', title: '1 frame atrás (←)' });
  const next1 = btn('+1', { variant: 'secondary', size: 'sm', title: '1 frame adelante (→)' });
  const next10 = btn('+10', { variant: 'secondary', size: 'sm', title: '10 frames adelante (Shift+→)' });
  const speedSel = h(
    'select',
    { class: 'input', style: { width: '84px', minHeight: '30px' }, 'aria-label': 'Velocidad' },
    ...[0.25, 0.5, 1, 1.5, 2].map((s) => h('option', { value: s, selected: s === 1 }, `${s}×`))
  );
  const exactChk = h('input', { type: 'checkbox' });
  const startBtn = btn('Al inicio', { variant: 'quiet', size: 'sm', title: 'Ir al primer frame' });
  const endBtn = btn('Al final', { variant: 'quiet', size: 'sm', title: 'Ir al último frame' });

  // Volumen del reproductor (se recuerda entre renders; no afecta al audio del MP4).
  const VOL_KEY = 'studio.volume.v1';
  let savedVol = 1;
  try {
    const v = parseFloat(localStorage.getItem(VOL_KEY));
    if (Number.isFinite(v)) savedVol = Math.min(1, Math.max(0, v));
  } catch {
    /* ignorar */
  }
  video.volume = savedVol;
  const volInput = h('input', { class: 'vol', type: 'range', min: 0, max: 1, step: 0.01, value: String(savedVol), 'aria-label': 'Volumen del vídeo', title: 'Volumen del reproductor (no cambia el audio del MP4).' });
  const volLabel = h('span', { class: 'small muted tabular' }, `${Math.round(savedVol * 100)} %`);
  volInput.addEventListener('input', () => {
    const v = Math.min(1, Math.max(0, Number(volInput.value)));
    video.volume = v;
    volLabel.textContent = `${Math.round(v * 100)} %`;
    try {
      localStorage.setItem(VOL_KEY, String(v));
    } catch {
      /* ignorar */
    }
  });
  const volWrap = h('label', { class: 'vol-group' }, h('span', { class: 'small muted' }, 'Volumen'), volInput, volLabel);

  let exactTimer = null;
  let lastExactUrl = '';

  function currentFrame() {
    return Math.max(0, Math.min(total - 1, Math.round(video.currentTime * fps)));
  }

  function updateLabels() {
    const t = video.currentTime || 0;
    const n = currentFrame();
    scrub.value = String(Math.min(total - 1, n));
    timeEl.textContent = fmtClock(t * 1000);
    const mapMs = Math.round(startMap + t * 1000 * rate);
    frameEl.textContent = `frame ${n} / ${total} · mapa ${mapMs} ms`;
  }

  function refreshExact(force = false) {
    if (!exactChk.checked || !video.paused) {
      stage.classList.remove('exact');
      return;
    }
    const vMs = Math.round(video.currentTime * 1000);
    const url = `/studio/api/renders/${render.id}/frame?v_ms=${vMs}`;
    stage.classList.add('exact');
    if (!force && url === lastExactUrl) return;
    lastExactUrl = url;
    stage.classList.add('loading');
    exactImg.onload = () => stage.classList.remove('loading');
    exactImg.onerror = () => {
      stage.classList.remove('loading', 'exact');
    };
    exactImg.src = url;
  }

  function seekFrame(n) {
    const target = Math.max(0, Math.min(total - 1, n));
    video.pause();
    const t = target / fps;
    video.currentTime = Math.min(Math.max(0, durationMs / 1000 - 0.0005), t + 0.0001);
    updateLabels();
    refreshExact(true);
  }

  function seekTime(t) {
    video.pause();
    video.currentTime = Math.max(0, Math.min(durationMs / 1000, t));
    updateLabels();
    refreshExact(true);
  }

  function updatePlayBtn() {
    playBtn.replaceChildren();
    const label = video.paused ? 'Reproducir' : 'Pausa';
    const svgPath = video.paused ? 'M6 4l12 8-12 8z' : 'M6 4h4v16H6zM14 4h4v16h-4z';
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', svgPath);
    path.setAttribute('fill', 'currentColor');
    svg.appendChild(path);
    const span = document.createElement('span');
    span.textContent = label;
    playBtn.appendChild(svg);
    playBtn.appendChild(span);
  }

  function togglePlay() {
    if (video.paused) {
      const p = video.play();
      if (p && p.catch) p.catch(() => {});
    } else video.pause();
  }

  let scrubbing = false;
  scrub.addEventListener('pointerdown', () => (scrubbing = true));
  scrub.addEventListener('input', () => {
    if (!scrubbing) video.pause();
    const n = Number(scrub.value);
    video.pause();
    video.currentTime = Math.min(Math.max(0, durationMs / 1000 - 0.0005), n / fps + 0.0001);
    updateLabels();
  });
  scrub.addEventListener('change', () => {
    scrubbing = false;
    refreshExact(true);
  });

  playBtn.addEventListener('click', togglePlay);
  prev1.addEventListener('click', () => seekFrame(currentFrame() - 1));
  next1.addEventListener('click', () => seekFrame(currentFrame() + 1));
  prev10.addEventListener('click', () => seekFrame(currentFrame() - 10));
  next10.addEventListener('click', () => seekFrame(currentFrame() + 10));
  startBtn.addEventListener('click', () => seekFrame(0));
  endBtn.addEventListener('click', () => seekFrame(total - 1));
  speedSel.addEventListener('change', () => (video.playbackRate = Number(speedSel.value) || 1));
  exactChk.addEventListener('change', () => {
    if (!exactChk.checked) {
      stage.classList.remove('exact');
      return;
    }
    video.pause();
    refreshExact(true);
  });

  video.addEventListener('loadedmetadata', () => {
    updateLabels();
    updatePlayBtn();
  });
  video.addEventListener('timeupdate', () => {
    if (!scrubbing) updateLabels();
  });
  video.addEventListener('play', () => {
    stage.classList.remove('exact');
    updatePlayBtn();
  });
  video.addEventListener('pause', () => {
    updatePlayBtn();
    refreshExact(true);
  });
  video.addEventListener('seeked', () => {
    updateLabels();
    if (exactChk.checked) {
      clearTimeout(exactTimer);
      exactTimer = setTimeout(() => refreshExact(false), 60);
    }
  });
  video.addEventListener('error', () => {
    toast('No se pudo cargar el vídeo del render', 'error');
  });

  // Clic dentro del reproductor (vídeo o frame exacto) = reproducir / pausar.
  stage.title = 'Clic para reproducir o pausar';
  stage.addEventListener('click', () => togglePlay());

  function onKey(e) {
    const tag = (e.target && e.target.tagName) || '';
    if (/INPUT|TEXTAREA|SELECT/.test(tag) || (e.target && e.target.isContentEditable)) return;
    if (document.querySelector('.player-shell') !== shell) return;
    if (e.code === 'Space') {
      e.preventDefault();
      togglePlay();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      seekFrame(currentFrame() - (e.shiftKey ? 10 : 1));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      seekFrame(currentFrame() + (e.shiftKey ? 10 : 1));
    } else if (e.key === 'Home') {
      e.preventDefault();
      seekFrame(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      seekFrame(total - 1);
    }
  }
  window.addEventListener('keydown', onKey);

  // Re-renderizar: lleva a Render con este replay y estas opciones ya seleccionadas para
  // cambiar algo rápido y lanzar la nueva versión desde allí.
  const rerunBtn = btn('Re-renderizar', { variant: 'secondary', size: 'sm', iconName: 'rerun', title: 'Abre Render con este replay y estas opciones ya seleccionadas para cambiar algo y volver a renderizar.' });
  rerunBtn.addEventListener('click', () => {
    renderToDraft(render);
    navigate('render', { replay: render.replay_id || undefined });
  });

  // Recorte rápido desde el reproductor: marca inicio/fin sobre el vídeo y abre Render con ese tramo.
  let clipStartMs = null;
  let clipEndMs = null;
  function currentMapMs() {
    return Math.max(0, Math.round(startMap + (video.currentTime || 0) * 1000 * rate));
  }
  const clipStartBtn = btn('Marcar inicio', { variant: 'quiet', size: 'sm', title: 'Fija el instante actual del mapa como inicio de un recorte.' });
  const clipEndBtn = btn('Marcar fin', { variant: 'quiet', size: 'sm', title: 'Fija el instante actual del mapa como fin de un recorte.' });
  const clipGoBtn = btn('Recortar tramo', { variant: 'secondary', size: 'sm', disabled: true, title: 'Abre Render con este tramo preseleccionado para renderizar solo esa parte.' });
  function refreshClipBtns() {
    const sTxt = clipStartMs != null ? fmtClock(clipStartMs) : null;
    const eTxt = clipEndMs != null ? fmtClock(clipEndMs) : null;
    clipStartBtn.querySelector('span').textContent = sTxt ? `Inicio ${sTxt}` : 'Marcar inicio';
    clipEndBtn.querySelector('span').textContent = eTxt ? `Fin ${eTxt}` : 'Marcar fin';
    const valid = (clipStartMs != null || clipEndMs != null) && (clipStartMs == null || clipEndMs == null || clipEndMs > clipStartMs);
    clipGoBtn.disabled = !valid;
  }
  clipStartBtn.addEventListener('click', () => {
    clipStartMs = currentMapMs();
    if (clipEndMs != null && clipEndMs <= clipStartMs) clipEndMs = null;
    refreshClipBtns();
  });
  clipEndBtn.addEventListener('click', () => {
    clipEndMs = currentMapMs();
    if (clipStartMs != null && clipStartMs >= clipEndMs) clipStartMs = null;
    refreshClipBtns();
  });
  clipGoBtn.addEventListener('click', () => {
    const nextOpts = JSON.parse(JSON.stringify(options || {}));
    nextOpts.trim = { start: clipStartMs, end: clipEndMs };
    renderToDraft({ ...render, options: nextOpts });
    navigate('render', { replay: render.replay_id || undefined });
  });

  // Copiar contexto: guarda el PNG exacto del frame actual en cache/studio/debug/frames/<render>/
  // y copia al portapapeles un JSON con todo el contexto de la generación (render, replay,
  // preset, skin, opciones, frame, rutas). Listo para pegar en un chat de depuración.
  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      /* probar fallback */
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
  function showContextFallback(text) {
    const ta = h('textarea', {
      class: 'input',
      readonly: true,
      style: { width: 'min(900px, 88vw)', height: '60vh', fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '12px' },
    });
    ta.value = text;
    const overlay = h(
      'div',
      { style: { position: 'fixed', inset: '0', background: 'rgba(0,0,0,.72)', display: 'grid', placeItems: 'center', zIndex: '80', padding: '16px' } },
      h(
        'div',
        { class: 'panel', style: { display: 'grid', gap: '12px', maxWidth: '92vw' } },
        h('div', { class: 'row-between' }, h('strong', null, 'Contexto de depuración'), btn('Cerrar', { variant: 'secondary', size: 'sm', onClick: () => overlay.remove() })),
        h('p', { class: 'small muted' }, 'El navegador bloqueó el portapapeles: pulsa Ctrl+C para copiar (el texto ya está seleccionado).'),
        ta
      )
    );
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) overlay.remove();
    });
    document.body.appendChild(overlay);
    ta.focus();
    ta.select();
  }
  const contextBtn = btn('Copiar contexto', { variant: 'secondary', size: 'sm', iconName: 'copy', title: 'Guarda el PNG exacto del frame actual y un TXT con todo el contexto en cache/studio/debug/frames/, y copia el contexto al portapapeles (render, replay, preset, skin, opciones, frame y rutas).' });
  contextBtn.addEventListener('click', async () => {
    const n = currentFrame();
    const vMs = Math.round((n / fps) * 1000);
    contextBtn.disabled = true;
    try {
      const res = await api(`/api/renders/${render.id}/context`, { method: 'POST', body: { v_ms: vMs } });
      const text = JSON.stringify(res.context, null, 2);
      const ok = await copyText(text);
      const p = res.context?.frame?.saved_path || res.context?.frame?.context_txt || '';
      if (ok) toast(`Contexto copiado (${text.length} caracteres)${p ? ` · frame en ${p}` : ''}`, 'ok', 7000);
      else {
        toast(`Portapapeles bloqueado; copia desde el cuadro${p ? ` (guardado en ${p})` : ''}`, 'error', 6000);
        showContextFallback(text);
      }
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      contextBtn.disabled = false;
    }
  });
  const delBtn = btn('Borrar', { variant: 'danger', size: 'sm', iconName: 'trash', title: 'Elimina este render y su vídeo (no se puede deshacer).' });
  delBtn.addEventListener('click', async () => {
    if (!confirm('¿Borrar este render y su vídeo? No se puede deshacer.')) return;
    delBtn.disabled = true;
    try {
      await api(`/api/renders/${render.id}`, { method: 'DELETE' });
      toast('Render borrado', 'ok');
      onDeleted && onDeleted();
    } catch (e) {
      toast(e.message, 'error');
      delBtn.disabled = false;
    }
  });

  // Ampliar (ancho completo dentro del Historial) y pantalla completa nativa.
  let isExpanded = !!expanded;
  const expandBtn = btn(isExpanded ? 'Reducir' : 'Ampliar', { variant: 'secondary', size: 'sm', title: 'Ver el reproductor a ancho completo en el Historial (la lista pasa debajo).' });
  function updateExpandLabel() {
    expandBtn.querySelector('span').textContent = isExpanded ? 'Reducir' : 'Ampliar';
  }
  expandBtn.addEventListener('click', () => {
    isExpanded = !isExpanded;
    updateExpandLabel();
    if (onToggleExpand) onToggleExpand(isExpanded);
  });
  const fsBtn = btn('Pantalla completa', { variant: 'secondary', size: 'sm', title: 'Reproduce el vídeo a pantalla completa con los controles.' });
  function updateFsLabel() {
    fsBtn.querySelector('span').textContent = document.fullscreenElement === shell ? 'Salir de pantalla completa' : 'Pantalla completa';
  }
  fsBtn.addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await shell.requestFullscreen();
    } catch {
      toast('El navegador no permitió la pantalla completa', 'error');
    }
  });
  document.addEventListener('fullscreenchange', updateFsLabel);

  // Enlace público Watch (no listado): misma página del reproductor público /watch/<id>.
  const shareBtn = btn('Copiar enlace', {
    variant: 'secondary',
    size: 'sm',
    iconName: 'copy',
    title: 'Copia el enlace público /watch/<id> de este render (cualquiera con el enlace puede verlo).',
  });
  shareBtn.addEventListener('click', async () => {
    const url = `${location.origin}/watch/${render.id}`;
    const ok = await copyText(url);
    toast(ok ? 'Enlace público copiado' : 'El navegador bloqueó el portapapeles', ok ? 'ok' : 'error');
  });

  const statusTag =
    render.status === 'done' ? h('span', { class: 'tag tag-ok' }, render.cached ? 'caché' : 'listo') : h('span', { class: 'tag' }, render.status);
  const expires = render.deleted_at
    ? h('span', { class: 'tag tag-warn' }, 'vídeo borrado')
    : render.expires_in_s != null
      ? h('span', { class: 'tag' }, `caduca en ${fmtLeft(render.expires_in_s)}`)
      : null;

  const title = replay?.title || 'Replay';
  const subParts = [replay?.player, replay?.mods, render.summary, fmtBytes(render.video_size), fmtDur(render.video_duration_ms)];
  if (render.render_ms) subParts.push(`render ${fmtDur(render.render_ms)}`);

  // Resultados de la play y metadatos del mapa (sustituyen la línea de atajos de teclado,
  // que ahora vive en el tooltip del transporte).
  const fmtInt = (n) => (n == null ? '—' : Number(n).toLocaleString('es'));
  const mapMeta = replay && replay.map_meta ? replay.map_meta : null;
  const playRow = replay
    ? (() => {
        const h3 = Number(replay.hit300 || 0);
        const h1 = Number(replay.hit100 || 0);
        const h5 = Number(replay.hit50 || 0);
        const ms = Number(replay.misses || 0);
        const total = h3 + h1 + h5 + ms;
        const acc = total ? (100 * (300 * h3 + 100 * h1 + 50 * h5)) / (300 * total) : null;
        const mods = options.mods || replay.mods || 'NM';
        const parts = [
          replay.player || null,
          replay.score != null ? `${fmtInt(replay.score)} pts` : null,
          replay.max_combo != null ? `combo ${fmtInt(replay.max_combo)}` : null,
          acc != null ? `${acc.toFixed(2)} %` : null,
          replay.hit300 != null ? `300/100/50/miss ${fmtInt(h3)}/${fmtInt(h1)}/${fmtInt(h5)}/${fmtInt(ms)}` : null,
          mods,
        ].filter(Boolean);
        return h('div', { class: 'player-meta-row', title: 'Resultados de la play guardados en el replay.' }, h('span', { class: 'k' }, 'Resultados'), h('span', { class: 'v' }, parts.join(' · ')));
      })()
    : null;
  const mapRow = replay
    ? h(
        'div',
        { class: 'player-meta-row', title: 'Metadatos del beatmap (se leen del .osu al inspeccionar el replay).' },
        h('span', { class: 'k' }, 'Mapa'),
        h(
          'span',
          { class: 'v' },
          mapMeta
            ? [
                `CS ${mapMeta.cs} · AR ${mapMeta.ar} · OD ${mapMeta.od} · HP ${mapMeta.hp}`,
                `${fmtInt(mapMeta.objects)} objetos (${fmtInt(mapMeta.circles)} círculos · ${fmtInt(mapMeta.sliders)} sliders · ${fmtInt(mapMeta.spinners)} spinners)`,
                `${fmtClock(mapMeta.first_ms)} → ${fmtClock(mapMeta.last_end_ms)}`,
                replay.beatmapset_id ? `set ${replay.beatmapset_id}` : null,
                replay.md5 ? `md5 ${replay.md5.slice(0, 8)}` : null,
              ]
                .filter(Boolean)
                .join(' · ')
            : ['sin datos del mapa (replay sin inspeccionar con mapa)', replay.beatmapset_id ? `set ${replay.beatmapset_id}` : null].filter(Boolean).join(' · ')
        )
      )
    : null;

  const shell = h(
    'section',
    { class: 'player-shell panel-raised' },
    h(
      'div',
      { class: 'player-head' },
      h('div', { class: 'row-between' }, h('h3', null, title), h('div', { class: 'row' }, h('span', { class: 'tag tag-accent' }, `v${render.version}`), statusTag, expires)),
      h('div', { class: 'row small muted' }, subParts.filter(Boolean).join(' · ')),
      h(
        'div',
        { class: 'row', style: { marginTop: '8px' } },
        h('a', { class: 'btn btn-secondary btn-sm', href: `/studio/api/renders/${render.id}/video?download=1`, download: `sengo_v${render.version}_${render.id.slice(0, 8)}.mp4`, title: 'Descarga el MP4 original a disco.' }, 'Descargar MP4'),
        state.me && state.me.is_admin ? contextBtn : null,
        rerunBtn,
        state.deleteRenderEnabled !== false ? delBtn : null,
        expandBtn,
        fsBtn,
        shareBtn,
        h('span', { class: 'spacer' }),
        h('span', { class: 'small muted' }, `motor ${render.engine_version || '—'} · ${fmtDate(render.finished_at || render.created_at)}`)
      )
    ),
    stage,
    h(
      'div',
      { class: 'transport', title: 'Atajos: Espacio reproducir/pausa · ←/→ ±1 frame · Shift+←/→ ±10 frames · Home/End inicio/fin.' },
      scrub,
      h(
        'div',
        { class: 'transport-row' },
        startBtn,
        prev10,
        prev1,
        playBtn,
        next1,
        next10,
        endBtn,
        h('span', { class: 'spacer' }),
        timeEl,
        frameEl,
        volWrap,
        speedSel,
        h('label', { class: 'field-inline', title: 'Muestra el PNG exacto de ese frame (lo pide al servidor); útil para revisar detalles finos.' }, exactChk, h('span', { class: 'small' }, 'frame exacto'))
      ),
      h('div', { class: 'transport-row' }, clipStartBtn, clipEndBtn, clipGoBtn),
      h('div', { class: 'player-meta' }, playRow, mapRow)
    )
  );
  updatePlayBtn();

  return {
    el: shell,
    setExpanded(v) {
      isExpanded = !!v;
      updateExpandLabel();
    },
    destroy() {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('fullscreenchange', updateFsLabel);
      if (document.fullscreenElement === shell) document.exitFullscreen().catch(() => {});
      clearTimeout(exactTimer);
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {
        /* ignorar */
      }
    },
  };
}
