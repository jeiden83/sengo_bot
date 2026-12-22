// Selector visual de recorte (timeline con densidad, misses, breaks y vista previa de frame).
// Reutiliza /api/preview/still (síncrono en Studio local, 202 + polling en Studio online).
import { h, replace, btn, fmtDur, debounce } from '../lib/dom.js';
import { api } from '../lib/store.js';

export function fmtTimeInput(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return '';
  const totalSec = Math.max(0, Number(ms) / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec - m * 60;
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`;
}

export function parseTimeInput(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  const parts = s.split(':').map((p) => p.trim());
  if (parts.length === 2 && parts.every((p) => /^\d+(?:\.\d+)?$/.test(p))) {
    return Math.round((Number(parts[0]) * 60 + Number(parts[1])) * 1000);
  }
  if (parts.length === 3 && parts.every((p) => /^\d+(?:\.\d+)?$/.test(p))) {
    return Math.round((Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2])) * 1000);
  }
  return NaN;
}

export function createTrimmer({ apiBase = '', getReplay, getOptions, onTrimChange, onReinspect = null }) {
  const panel = h('section', { class: 'panel trimmer' });
  const reinspectRequested = new Set();
  let previewToken = 0;
  let previewUrl = null;
  let previewAtMs = null;
  let previewLoading = false;
  let previewErr = null;
  let previewStatusTxt = '';
  let lastReplayId = null;
  let expanded = false;

  function boundsFor(rep) {
    if (!rep) return null;
    const meta = rep.map_meta && typeof rep.map_meta === 'object' ? rep.map_meta : null;
    const minMs = meta && Number.isFinite(meta.start_ms) ? Math.max(0, Math.round(meta.start_ms)) : 0;
    const maxMs =
      meta && Number.isFinite(meta.end_ms) && meta.end_ms > minMs
        ? Math.round(meta.end_ms)
        : Math.max(minMs + 5000, Math.round(Number(rep.cursor_end_ms || 60000) + 1500));
    const timeline = meta && meta.timeline && Array.isArray(meta.timeline.buckets) ? meta.timeline : null;
    return {
      minMs,
      maxMs,
      spanMs: Math.max(1000, maxMs - minMs),
      firstMs: meta && Number.isFinite(meta.first_ms) ? meta.first_ms : minMs,
      lastEndMs: meta && Number.isFinite(meta.last_end_ms) ? meta.last_end_ms : maxMs,
      timeline,
      exact: !!(meta && Number.isFinite(meta.end_ms)),
    };
  }

  function currentRange(b) {
    const opts = getOptions();
    const t = (opts && opts.trim) || {};
    const rawS = t.start != null && Number.isFinite(Number(t.start)) ? Number(t.start) : null;
    const rawE = t.end != null && Number.isFinite(Number(t.end)) ? Number(t.end) : null;
    const startMs = rawS != null ? Math.max(b.minMs, Math.min(b.maxMs - 500, Math.round(rawS))) : b.minMs;
    const endMs = rawE != null ? Math.max(startMs + 500, Math.min(b.maxMs, Math.round(rawE))) : b.maxMs;
    const isTrimmed = rawS != null || rawE != null;
    return { startMs, endMs, isTrimmed, rawS, rawE, fadeIn: !!t.fade_in, fadeOut: !!t.fade_out };
  }

  function commitTrim(startMs, endMs, b, overrides = {}) {
    const nearStart = startMs <= b.minMs + 150;
    const nearEnd = endMs >= b.maxMs - 150;
    const prev = (getOptions() && getOptions().trim) || {};
    const next = {
      start: nearStart ? null : Math.round(startMs),
      end: nearEnd ? null : Math.round(endMs),
      fade_in: overrides.fade_in !== undefined ? !!overrides.fade_in : !!prev.fade_in,
      fade_out: overrides.fade_out !== undefined ? !!overrides.fade_out : !!prev.fade_out,
    };
    onTrimChange(next);
  }

  async function requestStill(tMs) {
    const rep = getReplay();
    const opts = getOptions();
    if (!rep || !opts) return;
    const token = ++previewToken;
    previewAtMs = Math.max(0, Math.round(tMs));
    previewLoading = true;
    previewErr = null;
    previewStatusTxt = 'cargando frame…';
    updatePreviewDom();

    try {
      // En la vista previa nunca aplicamos fade ni trim para que los bordes (inicio/fin) no salgan en negro.
      const previewOpts = JSON.parse(JSON.stringify(opts));
      previewOpts.trim = { start: null, end: null, fade_in: false, fade_out: false };
      if (previewOpts.gameplay) previewOpts.gameplay.fade_ms = 0;
      const res = await fetch(`${apiBase}/api/preview/still`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Studio': '1' },
        credentials: 'same-origin',
        body: JSON.stringify({ replay_id: rep.id, options: previewOpts, t_ms: previewAtMs }),
      });
      if (token !== previewToken) return;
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
        previewStatusTxt = 'en cola del worker…';
        updatePreviewDom();
        for (let i = 0; i < 45; i++) {
          await new Promise((r) => setTimeout(r, 1500));
          if (token !== previewToken) return;
          const tRes = await api(`/api/tasks/${taskId}`);
          const st = tRes.task && tRes.task.status;
          const secs = Math.round((Date.now() - t0) / 1000);
          if (st === 'done') {
            done = true;
            previewStatusTxt = 'descargando frame…';
            updatePreviewDom();
            break;
          }
          if (st === 'processing') previewStatusTxt = `renderizando frame… (${secs} s)`;
          else if (st === 'queued') previewStatusTxt = `en cola del worker… (${secs} s)`;
          updatePreviewDom();
          if (st === 'error') throw new Error((tRes.task && tRes.task.error) || 'error generando frame');
        }
        if (!done) throw new Error('tiempo de espera agotado');
        const imgRes = await fetch(queued.image_url, { credentials: 'same-origin' });
        if (!imgRes.ok) throw new Error('no se pudo cargar el frame');
        blob = await imgRes.blob();
      } else {
        blob = await res.blob();
      }
      if (token !== previewToken) return;
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = URL.createObjectURL(blob);
      previewLoading = false;
      previewErr = null;
      updatePreviewDom();
    } catch (e) {
      if (token !== previewToken) return;
      previewLoading = false;
      previewErr = e.message || 'no se pudo cargar el frame';
      updatePreviewDom();
    }
  }

  const scheduleStill = debounce((tMs) => requestStill(tMs), 450);

  let stageImg = null;
  let stageStatus = null;
  let stageStamp = null;

  function updatePreviewDom() {
    if (!stageImg || !stageStatus || !stageStamp) return;
    stageStamp.textContent = previewAtMs != null ? `frame @ ${fmtTimeInput(previewAtMs)}` : 'sin vista previa';
    if (previewLoading) {
      stageStatus.hidden = false;
      stageStatus.replaceChildren(
        h('div', null, previewStatusTxt || 'cargando frame…'),
        h('div', { class: 'meter-indeterminate' }, h('span'))
      );
      return;
    }
    if (previewErr) {
      stageImg.hidden = true;
      stageStatus.hidden = false;
      stageStatus.textContent = previewErr;
      return;
    }
    if (previewUrl) {
      stageImg.src = previewUrl;
      stageImg.hidden = false;
      stageStatus.hidden = true;
    } else {
      stageImg.hidden = true;
      stageStatus.hidden = false;
      stageStatus.textContent = 'mueve las manijas o pulsa «ver inicio» para previsualizar el corte con combo, acc y PP reales';
    }
  }

  function buildTimelineSvg(b) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'trimmer-svg');
    svg.setAttribute('viewBox', '0 0 1000 56');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('aria-hidden', 'true');

    const tl = b.timeline;
    if (!tl) return svg;

    // Bandas de breaks
    if (Array.isArray(tl.breaks)) {
      for (const pair of tl.breaks) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const x1 = ((pair[0] - b.minMs) / b.spanMs) * 1000;
        const x2 = ((pair[1] - b.minMs) / b.spanMs) * 1000;
        if (x2 <= x1) continue;
        const rect = document.createElementNS(ns, 'rect');
        rect.setAttribute('class', 'trimmer-break');
        rect.setAttribute('x', String(Math.max(0, x1)));
        rect.setAttribute('y', '0');
        rect.setAttribute('width', String(Math.min(1000, x2) - Math.max(0, x1)));
        rect.setAttribute('height', '56');
        svg.appendChild(rect);
      }
    }

    // Sparkline de densidad de objetos
    const buckets = tl.buckets || [];
    const maxB = Math.max(1, ...buckets);
    const n = buckets.length;
    if (n > 0) {
      const startX = ((b.firstMs - b.minMs) / b.spanMs) * 1000;
      const endX = ((b.lastEndMs - b.minMs) / b.spanMs) * 1000;
      const spanX = Math.max(10, endX - startX);
      const bw = spanX / n;
      for (let i = 0; i < n; i++) {
        const count = buckets[i] || 0;
        if (count <= 0) continue;
        const bh = Math.max(3, Math.round((count / maxB) * 44));
        const rect = document.createElementNS(ns, 'rect');
        rect.setAttribute('class', 'trimmer-bar');
        rect.setAttribute('x', String(startX + i * bw + 0.5));
        rect.setAttribute('y', String(54 - bh));
        rect.setAttribute('width', String(Math.max(1, bw - 1.5)));
        rect.setAttribute('height', String(bh));
        svg.appendChild(rect);
      }
    }

    // Marcas de misses
    if (Array.isArray(tl.misses)) {
      for (const ms of tl.misses) {
        const x = ((ms - b.minMs) / b.spanMs) * 1000;
        if (x < 0 || x > 1000) continue;
        const line = document.createElementNS(ns, 'rect');
        line.setAttribute('class', 'trimmer-miss');
        line.setAttribute('x', String(x - 1));
        line.setAttribute('y', '0');
        line.setAttribute('width', '2.5');
        line.setAttribute('height', '56');
        svg.appendChild(line);
      }
    }
    return svg;
  }

  function render() {
    const rep = getReplay();
    if (!rep) {
      lastReplayId = null;
      replace(
        panel,
        h('div', { class: 'panel-head' }, h('h3', null, 'Recorte'), h('span', { class: 'meta' }, 'sin replay')),
        h('p', { class: 'small muted' }, 'Sube o selecciona un replay para recortar un tramo específico con combo, accuracy y PP ya cargados.')
      );
      return;
    }

    if (rep.id !== lastReplayId) {
      lastReplayId = rep.id;
      previewToken++;
      if (previewUrl) {
        URL.revokeObjectURL(previewUrl);
        previewUrl = null;
      }
      previewAtMs = null;
      previewLoading = false;
      previewErr = null;
      const tInit = getOptions()?.trim || {};
      expanded = tInit.start != null || tInit.end != null;
    }

    const b = boundsFor(rep);
    const r = currentRange(b);
    const clipMs = Math.max(0, r.endMs - r.startMs);
    const rate = Number(getOptions()?.rate) || 1;
    const clipVideoMs = Math.round(clipMs / Math.max(0.25, rate));

    const metaTxt = r.isTrimmed
      ? `${fmtTimeInput(r.startMs)} → ${fmtTimeInput(r.endMs)} · ${fmtDur(clipVideoMs)}`
      : `mapa completo · ${fmtDur(clipVideoMs)}`;

    // Estado plegado (opt-in por defecto): una sola fila limpia para no estorbar al flujo normal.
    panel.classList.toggle('trimmer-collapsed', !expanded);
    if (!expanded) {
      const openBtn = btn(r.isTrimmed ? 'Editar corte' : 'Recortar tramo', {
        variant: 'secondary',
        size: 'sm',
        onClick: () => {
          expanded = true;
          render();
        },
        title: 'Abre el selector visual para renderizar solo una parte del mapa con combo, acc y PP exactos.',
      });
      const clearBtn = r.isTrimmed
        ? btn('Mapa completo', {
            variant: 'quiet',
            size: 'sm',
            onClick: () => {
              onTrimChange({ start: null, end: null });
              render();
            },
            title: 'Quita el recorte y vuelve a renderizar el mapa entero.',
          })
        : null;
      replace(
        panel,
        h(
          'div',
          { class: 'panel-head trimmer-bar-head' },
          h(
            'div',
            { class: 'row' },
            h('h3', { title: 'Opcional: renderiza solo un tramo del mapa conservando combo, accuracy, score y PP.' }, 'Recorte'),
            h('span', { class: r.isTrimmed ? 'tag tag-accent tabular' : 'meta tabular' }, metaTxt)
          ),
          h('div', { class: 'row' }, clearBtn, openBtn)
        )
      );
      return;
    }

    // Si el usuario abre Recorte en un replay antiguo sin timeline (densidad/misses), pedir re-inspect una vez.
    if (!b.timeline && onReinspect && rep.inspect_status !== 'pending' && !reinspectRequested.has(rep.id)) {
      reinspectRequested.add(rep.id);
      Promise.resolve(onReinspect(rep)).catch(() => {});
    }

    // Stage 16:9
    stageImg = h('img', { alt: 'Vista previa del punto de corte', hidden: true });
    stageStatus = h('span', { class: 'small muted trimmer-stage-msg' });
    stageStamp = h('span', { class: 'small muted tabular' });
    const stage = h('div', { class: 'trimmer-stage' }, stageImg, stageStatus);
    updatePreviewDom();

    // Pista interactiva con selección y 2 manijas (posicionadas con transform, sin animar width/left)
    const selEl = h('div', { class: 'trimmer-sel' });
    const handleStart = h('button', {
      type: 'button',
      class: 'trimmer-handle trimmer-handle-start',
      role: 'slider',
      'aria-label': 'Inicio del recorte',
      'aria-valuemin': String(b.minMs),
      'aria-valuemax': String(b.maxMs),
      'aria-valuenow': String(r.startMs),
      'aria-valuetext': fmtTimeInput(r.startMs),
      title: 'Arrastra o usa ←/→ (±1 s, Shift ±0.1 s) para fijar el inicio del corte.',
    });
    const handleEnd = h('button', {
      type: 'button',
      class: 'trimmer-handle trimmer-handle-end',
      role: 'slider',
      'aria-label': 'Fin del recorte',
      'aria-valuemin': String(b.minMs),
      'aria-valuemax': String(b.maxMs),
      'aria-valuenow': String(r.endMs),
      'aria-valuetext': fmtTimeInput(r.endMs),
      title: 'Arrastra o usa ←/→ (±1 s, Shift ±0.1 s) para fijar el fin del corte.',
    });

    const track = h(
      'div',
      { class: 'trimmer-track' },
      buildTimelineSvg(b),
      selEl,
      handleStart,
      handleEnd
    );

    const startInput = h('input', {
      class: 'input trimmer-time-input tabular',
      type: 'text',
      value: fmtTimeInput(r.startMs),
      'aria-label': 'Inicio (m:ss.s)',
      title: 'Tiempo de inicio del mapa (ej. 0:55 o 55.5). Vacío = principio del mapa.',
    });
    const endInput = h('input', {
      class: 'input trimmer-time-input tabular',
      type: 'text',
      value: fmtTimeInput(r.endMs),
      'aria-label': 'Fin (m:ss.s)',
      title: 'Tiempo de fin del mapa (ej. 1:05 o 65). Vacío = final del mapa.',
    });
    const metaSpan = h('span', { class: 'meta tabular' }, metaTxt);

    let curStart = r.startMs;
    let curEnd = r.endMs;

    function syncVisuals() {
      const f0 = Math.max(0, Math.min(1, (curStart - b.minMs) / b.spanMs));
      const f1 = Math.max(f0, Math.min(1, (curEnd - b.minMs) / b.spanMs));
      selEl.style.transform = `translateX(${f0 * 100}%) scaleX(${Math.max(0.002, f1 - f0)})`;
      handleStart.style.left = `${f0 * 100}%`;
      handleEnd.style.left = `${f1 * 100}%`;
      handleStart.setAttribute('aria-valuenow', String(curStart));
      handleStart.setAttribute('aria-valuetext', fmtTimeInput(curStart));
      handleEnd.setAttribute('aria-valuenow', String(curEnd));
      handleEnd.setAttribute('aria-valuetext', fmtTimeInput(curEnd));
      startInput.value = fmtTimeInput(curStart);
      endInput.value = fmtTimeInput(curEnd);
      const isTrim = curStart > b.minMs + 150 || curEnd < b.maxMs - 150;
      const durVideo = Math.round(Math.max(0, curEnd - curStart) / Math.max(0.25, rate));
      metaSpan.textContent = isTrim
        ? `${fmtTimeInput(curStart)} → ${fmtTimeInput(curEnd)} · ${fmtDur(durVideo)}`
        : `mapa completo · ${fmtDur(durVideo)}`;
    }
    syncVisuals();

    function msFromClientX(clientX) {
      const rect = track.getBoundingClientRect();
      if (!rect.width) return b.minMs;
      const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return Math.round((b.minMs + frac * b.spanMs) / 100) * 100;
    }

    function startDrag(which, e) {
      e.preventDefault();
      e.stopPropagation();
      const target = which === 'start' ? handleStart : handleEnd;
      target.setPointerCapture?.(e.pointerId);
      const onMove = (ev) => {
        const ms = msFromClientX(ev.clientX);
        if (which === 'start') curStart = Math.max(b.minMs, Math.min(curEnd - 500, ms));
        else curEnd = Math.min(b.maxMs, Math.max(curStart + 500, ms));
        syncVisuals();
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        commitTrim(curStart, curEnd, b);
        scheduleStill(which === 'start' ? curStart : curEnd);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    }

    handleStart.addEventListener('pointerdown', (e) => startDrag('start', e));
    handleEnd.addEventListener('pointerdown', (e) => startDrag('end', e));

    // Clic directo sobre la pista: mueve la manija más cercana y carga ese frame.
    track.addEventListener('pointerdown', (e) => {
      if (e.target === handleStart || e.target === handleEnd) return;
      const ms = msFromClientX(e.clientX);
      const which = Math.abs(ms - curStart) <= Math.abs(ms - curEnd) ? 'start' : 'end';
      if (which === 'start') curStart = Math.max(b.minMs, Math.min(curEnd - 500, ms));
      else curEnd = Math.min(b.maxMs, Math.max(curStart + 500, ms));
      syncVisuals();
      startDrag(which, e);
    });

    function onHandleKey(which, e) {
      const step = e.shiftKey ? 100 : 1000;
      let delta = 0;
      if (e.key === 'ArrowLeft') delta = -step;
      else if (e.key === 'ArrowRight') delta = step;
      else if (e.key === 'Home') delta = -b.spanMs;
      else if (e.key === 'End') delta = b.spanMs;
      else return;
      e.preventDefault();
      if (which === 'start') curStart = Math.max(b.minMs, Math.min(curEnd - 500, curStart + delta));
      else curEnd = Math.min(b.maxMs, Math.max(curStart + 500, curEnd + delta));
      syncVisuals();
      commitTrim(curStart, curEnd, b);
      scheduleStill(which === 'start' ? curStart : curEnd);
    }
    handleStart.addEventListener('keydown', (e) => onHandleKey('start', e));
    handleEnd.addEventListener('keydown', (e) => onHandleKey('end', e));

    startInput.addEventListener('change', () => {
      const parsed = parseTimeInput(startInput.value);
      if (parsed === null) curStart = b.minMs;
      else if (!Number.isFinite(parsed)) {
        startInput.value = fmtTimeInput(curStart);
        return;
      } else curStart = Math.max(b.minMs, Math.min(curEnd - 500, parsed));
      syncVisuals();
      commitTrim(curStart, curEnd, b);
      scheduleStill(curStart);
    });

    endInput.addEventListener('change', () => {
      const parsed = parseTimeInput(endInput.value);
      if (parsed === null) curEnd = b.maxMs;
      else if (!Number.isFinite(parsed)) {
        endInput.value = fmtTimeInput(curEnd);
        return;
      } else curEnd = Math.min(b.maxMs, Math.max(curStart + 500, parsed));
      syncVisuals();
      commitTrim(curStart, curEnd, b);
      scheduleStill(curEnd);
    });

    const previewStartBtn = btn('Ver inicio', {
      variant: 'secondary',
      size: 'sm',
      onClick: () => requestStill(curStart),
      title: 'Renderiza el frame exacto del inicio del corte (con combo, acc y PP).',
    });
    const previewEndBtn = btn('Ver fin', {
      variant: 'secondary',
      size: 'sm',
      onClick: () => requestStill(curEnd),
      title: 'Renderiza el frame exacto del final del corte.',
    });
    const resetBtn = btn('Mapa completo', {
      variant: 'quiet',
      size: 'sm',
      disabled: !r.isTrimmed,
      onClick: () => {
        curStart = b.minMs;
        curEnd = b.maxMs;
        syncVisuals();
        onTrimChange({ start: null, end: null, fade_in: false, fade_out: false });
        render();
      },
      title: 'Quita el recorte y vuelve a renderizar el mapa entero.',
    });

    let curFadeIn = r.fadeIn;
    let curFadeOut = r.fadeOut;
    const fadeInBtn = h(
      'button',
      {
        type: 'button',
        class: 'chip',
        'aria-pressed': curFadeIn ? 'true' : 'false',
        title: 'Añade un fade in suave (0.5 s de vídeo y audio) al empezar el recorte.',
      },
      'Fade in'
    );
    fadeInBtn.addEventListener('click', () => {
      curFadeIn = !curFadeIn;
      fadeInBtn.setAttribute('aria-pressed', curFadeIn ? 'true' : 'false');
      commitTrim(curStart, curEnd, b, { fade_in: curFadeIn, fade_out: curFadeOut });
    });
    const fadeOutBtn = h(
      'button',
      {
        type: 'button',
        class: 'chip',
        'aria-pressed': curFadeOut ? 'true' : 'false',
        title: 'Añade un fade out suave (0.5 s de vídeo y audio) al terminar el recorte.',
      },
      'Fade out'
    );
    fadeOutBtn.addEventListener('click', () => {
      curFadeOut = !curFadeOut;
      fadeOutBtn.setAttribute('aria-pressed', curFadeOut ? 'true' : 'false');
      commitTrim(curStart, curEnd, b, { fade_in: curFadeIn, fade_out: curFadeOut });
    });

    const missCount = b.timeline && Array.isArray(b.timeline.misses) ? b.timeline.misses.length : 0;
    const legendParts = [
      `${fmtTimeInput(b.minMs)} — ${fmtTimeInput(b.maxMs)}`,
      !b.timeline && rep.inspect_status === 'pending' ? 'cargando gráfica…' : null,
      missCount > 0 ? `${missCount} miss${missCount === 1 ? '' : 'es'} en rojo` : null,
    ].filter(Boolean);

    const hideBtn = btn('Ocultar', {
      variant: 'quiet',
      size: 'sm',
      onClick: () => {
        expanded = false;
        render();
      },
      title: 'Pliega el selector de recorte (si hay un corte marcado, se conserva activo).',
    });

    replace(
      panel,
      h(
        'div',
        { class: 'panel-head' },
        h('h3', { title: 'Marca el tramo del mapa que quieres renderizar. El vídeo conservará el combo, la accuracy, el score y el PP exactos de ese instante.' }, 'Recorte'),
        h('div', { class: 'row' }, metaSpan, hideBtn)
      ),
      stage,
      h('div', { class: 'row-between', style: { marginTop: '6px', marginBottom: '10px' } }, stageStamp, h('div', { class: 'row' }, previewStartBtn, previewEndBtn, resetBtn)),
      track,
      h(
        'div',
        { class: 'trimmer-controls' },
        h('label', { class: 'field' }, h('span', { class: 'trimmer-lbl' }, 'inicio'), startInput),
        h('label', { class: 'field' }, h('span', { class: 'trimmer-lbl' }, 'fin'), endInput),
        h('div', { class: 'row trimmer-legend' }, fadeInBtn, fadeOutBtn, h('span', { class: 'small muted tabular' }, legendParts.join(' · ')))
      )
    );
  }

  return {
    el: panel,
    render,
    destroy() {
      previewToken++;
      scheduleStill.cancel();
      if (previewUrl) {
        URL.revokeObjectURL(previewUrl);
        previewUrl = null;
      }
    },
  };
}
