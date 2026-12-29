// Vista Skins: subida, listado, análisis (skin.ini/skin.json, texturas) y borrado por usuario.
import { h, replace, btn, fmtBytes, fmtDate } from '../lib/dom.js';
import { api, state, toast } from '../lib/store.js';

const FORMAT_LABEL = {
  json: 'skin.json',
  ini: 'skin.ini',
  mixed: 'skin.ini + skin.json',
  none: 'solo texturas',
};

function texUrl(skinId, entry) {
  return `/studio/api/skins/${encodeURIComponent(skinId)}/tex?entry=${encodeURIComponent(entry)}`;
}

function swatch(hex) {
  return h('span', { class: 'skin-swatch', title: hex }, h('span', { class: 'skin-swatch-dot', style: { background: hex } }), h('span', { class: 'small muted' }, hex));
}

function metaDetail(s, meta) {
  const parts = [];
  const compat = meta.compat;
  if (compat && Array.isArray(compat.notes)) {
    parts.push(
      h(
        'div',
        { class: 'skin-block' },
        h('h4', null, 'Compatibilidad con el renderer'),
        h('p', { class: 'small muted' }, `${compat.label || ''} · ${compat.textures_provided}/${compat.textures_expected} texturas del renderer (${compat.coverage}%) · texturas base ${compat.core_provided}/${compat.core_total}`),
        h('ul', { class: 'skin-compat' }, ...compat.notes.map((n) => h('li', { class: 'small' }, n)))
      )
    );
  }
  const info = [];
  if (meta.author) info.push(['Autor', meta.author]);
  if (meta.version) info.push(['Versión', meta.version]);
  if (meta.name) info.push(['Nombre interno', meta.name]);
  if (meta.folder) info.push(['Carpeta', meta.folder]);
  if (info.length) {
    parts.push(
      h(
        'dl',
        { class: 'skin-kv' },
        ...info.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)])
      )
    );
  }

  if (meta.combo_colors && meta.combo_colors.length) {
    parts.push(h('div', { class: 'skin-block' }, h('h4', null, `Colores de combo (${meta.combo_colors.length})`), h('div', { class: 'skin-swatches' }, ...meta.combo_colors.map((c) => swatch(c)))));
  }

  if (meta.previews && meta.previews.length) {
    parts.push(
      h(
        'div',
        { class: 'skin-block' },
        h('h4', null, 'Texturas clave'),
        h(
          'div',
          { class: 'skin-preview-grid' },
          ...meta.previews.map((p) =>
            h(
              'figure',
              { class: 'skin-preview' },
              h('div', { class: 'skin-preview-stage' }, h('img', { src: texUrl(s.id, p.entry), alt: p.label, loading: 'lazy', decoding: 'async' })),
              h('figcaption', { class: 'small muted' }, p.label)
            )
          )
        )
      )
    );
  } else {
    parts.push(h('p', { class: 'small muted' }, 'Sin texturas clave reconocibles para vista previa.'));
  }

  if (meta.hud_elements && meta.hud_elements.length) {
    parts.push(h('div', { class: 'skin-block' }, h('h4', null, `HUD v2 de skin.json (${meta.hud_elements.length})`), h('div', { class: 'chips' }, ...meta.hud_elements.map((t) => h('span', { class: 'tag' }, t)))));
  }

  if (meta.animations && meta.animations.length) {
    parts.push(h('div', { class: 'skin-block' }, h('h4', null, `Animaciones (${meta.animations.length})`), h('div', { class: 'chips' }, ...meta.animations.map((a) => h('span', { class: 'tag' }, `${a.name} ×${a.frames}`)))));
  }

  const fontBits = [];
  if (meta.fonts) {
    if (meta.fonts.hitcircle_prefix) fontBits.push(`hitcircle: ${meta.fonts.hitcircle_prefix} (overlap ${meta.fonts.hitcircle_overlap ?? 0})`);
    if (meta.fonts.score_prefix) fontBits.push(`score: ${meta.fonts.score_prefix} (overlap ${meta.fonts.score_overlap ?? 0})`);
    if (meta.fonts.combo_prefix) fontBits.push(`combo: ${meta.fonts.combo_prefix} (overlap ${meta.fonts.combo_overlap ?? 0})`);
  }
  if (meta.ini) {
    if (meta.ini.animation_framerate != null) fontBits.push(`animationFramerate: ${meta.ini.animation_framerate}`);
    if (meta.ini.cursor_middle != null) fontBits.push(`CursorMiddle: ${meta.ini.cursor_middle ? 'sí' : 'no'}`);
    if (meta.ini.cursor_trail_rotate != null) fontBits.push(`CursorTrailRotate: ${meta.ini.cursor_trail_rotate ? 'sí' : 'no'}`);
    if (meta.ini.cursor_trail_expand != null) fontBits.push(`CursorTrailExpand: ${meta.ini.cursor_trail_expand ? 'sí' : 'no'}`);
  }
  if (fontBits.length) {
    parts.push(h('div', { class: 'skin-block' }, h('h4', null, 'skin.ini / fuentes'), h('div', { class: 'chips' }, ...fontBits.map((t) => h('span', { class: 'tag' }, t)))));
  }

  return parts.length ? h('div', { class: 'skin-details' }, ...parts) : h('div', { class: 'skin-details' }, h('p', { class: 'small muted' }, 'La skin no declara skin.ini ni skin.json.'));
}

function skinCard(s, ctx = {}) {
  const meta = s.meta || {};
  const counts = meta.counts || { files: 0, images: 0, sounds: 0, other: 0 };
  const warnings = meta.warnings || [];
  const details = metaDetail(s, meta);
  details.hidden = true;
  const published = ctx.published || null;

  const toggle = btn('Ver texturas', {
    variant: 'secondary',
    size: 'sm',
    attrs: { 'aria-expanded': 'false' },
    title: 'Muestra las texturas clave de la skin, colores, HUD y datos de skin.ini/skin.json.',
  });
  toggle.addEventListener('click', () => {
    const open = details.hidden;
    details.hidden = !open;
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    toggle.querySelector('span').textContent = open ? 'Ocultar' : 'Ver texturas';
  });

  const delBtn = btn('Borrar', { variant: 'danger', size: 'sm', iconName: 'trash', title: 'Borra la skin y su archivo. Los renders ya hechos no se tocan.' });
  delBtn.addEventListener('click', async () => {
    if (!confirm(`¿Borrar la skin «${s.name}»?`)) return;
    try {
      await api(`/api/skins/${s.id}`, { method: 'DELETE' });
      state.skins = state.skins.filter((x) => x.id !== s.id);
      toast('Skin borrada', 'ok');
      if (ctx && typeof ctx.onDeleted === 'function') ctx.onDeleted();
    } catch (e) {
      toast(e.message, 'error');
    }
  });

  const compat = meta.compat;
  const tags = [
    h('span', { class: `tag ${meta.format === 'none' ? 'tag-warn' : 'tag-accent'}`, title: 'Configuración detectada dentro del .osk/.zip' }, FORMAT_LABEL[meta.format] || meta.format || 'texturas'),
  ];
  if (compat) {
    const missingCore = (compat.core_missing || []).length;
    tags.push(
      h(
        'span',
        { class: `tag ${missingCore ? 'tag-warn' : 'tag-ok'}`, title: `Compatibilidad con el renderer: ${compat.label}. Texturas que leerá: ${compat.textures_provided}/${compat.textures_expected}. Texturas base que trae la skin: ${compat.core_provided}/${compat.core_total}.` },
        `${compat.textures_provided}/${compat.textures_expected} texturas · base ${compat.core_provided}/${compat.core_total}`
      )
    );
  }
  tags.push(
    h('span', { class: 'tag', title: 'Número de archivos en la skin' }, `${counts.files} ${counts.files === 1 ? 'archivo' : 'archivos'}`),
    h('span', { class: 'tag', title: 'Texturas de imagen (PNG/JPG)' }, `${counts.images} texturas`),
    h('span', { class: 'tag', title: 'Sonidos (hitsounds, aplausos, UI)' }, `${counts.sounds} sonidos`)
  );
  if (meta.hud_elements && meta.hud_elements.length) tags.push(h('span', { class: 'tag', title: 'Elementos del HUD v2 definidos en skin.json' }, `${meta.hud_elements.length} HUD`));
  if (meta.combo_colors && meta.combo_colors.length) tags.push(h('span', { class: 'tag', title: 'Colores de combo de la skin' }, `${meta.combo_colors.length} colores`));
  if (meta.author) tags.push(h('span', { class: 'tag', title: 'Autor de la skin (skin.ini)' }, meta.author));
  if (ctx.isAdmin && published) tags.push(h('span', { class: 'tag tag-ok', title: `Publicada en el catálogo del bot como «${published.slug}»` }, `en el bot: ${published.slug}`));

  const subBits = [s.filename, fmtBytes(s.size), fmtDate(s.created_at)].filter(Boolean);
  if (s.exists === false) subBits.push('archivo no encontrado');

  let pubBtn = null;
  if (ctx.isAdmin) {
    pubBtn = btn(published ? 'Quitar del bot' : 'Publicar en el bot', {
      variant: 'secondary',
      size: 'sm',
      iconName: 'upload',
      title: published
        ? 'Quita esta skin del catálogo que leen el worker y Sengo Bot (no borra tu copia local).'
        : 'Sube la skin al catálogo de Supabase para que el worker y Sengo Bot puedan usarla por su id/slug.',
      onClick: () => ctx.onPublish && ctx.onPublish(s, published),
    });
  }

  return h(
    'article',
    { class: 'skin-card' },
    h(
      'div',
      { class: 'skin-card-head' },
      h('div', { class: 'skin-title' }, h('h3', null, s.name), h('div', { class: 'small muted' }, subBits.join(' · '))),
      h('div', { class: 'row' }, pubBtn, toggle, delBtn)
    ),
    h('div', { class: 'chips skin-tags' }, ...tags),
    ...(warnings.length ? [h('div', { class: 'skin-warnings' }, ...warnings.map((w) => h('p', { class: 'small' }, h('span', { class: 'tag tag-warn' }, 'aviso'), ' ', w)))] : []),
    details
  );
}

export async function mount(root) {
  const listPanel = h('section', { class: 'panel' });
  const uploadPanel = h('section', { class: 'panel' });
  const fileInput = h('input', { type: 'file', accept: '.osk,.zip', class: 'hidden' });
  fileInput.addEventListener('change', () => {
    if (fileInput.files && fileInput.files[0]) upload(fileInput.files[0]);
    fileInput.value = '';
  });
  const drop = h(
    'div',
    { class: 'dropzone' },
    h('div', null, 'Arrastra una skin .osk o .zip aquí'),
    btn('Subir skin', { variant: 'secondary', size: 'sm', iconName: 'upload', onClick: () => fileInput.click() }),
    fileInput
  );
  drop.addEventListener('dragover', (e) => {
    e.preventDefault();
    drop.classList.add('dragover');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('dragover'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('dragover');
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) upload(f);
  });

  let busy = false;
  const uploadProgressWrap = h('div', { class: 'skin-upload-bar', hidden: true });
  const uploadProgressLabel = h('span', { class: 'small muted' }, '');
  const uploadMeter = h('div', { class: 'meter', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0' }, h('span', { style: { transform: 'scaleX(0)' } }));
  const uploadIndet = h('div', { class: 'meter-indeterminate', hidden: true, style: { margin: '0', maxWidth: 'none' } }, h('span'));
  uploadProgressWrap.append(uploadProgressLabel, uploadMeter, uploadIndet);

  const DIRECT_LIMIT_BYTES = 20 * 1024 * 1024;
  const MAX_SKIN_BYTES = 100 * 1024 * 1024;

  function parseXhrError(xhr) {
    if (xhr.status === 413 && /nginx/i.test(xhr.responseText || '')) {
      return 'El archivo supera el límite permitido por el servidor (32 MB por petición).';
    }
    try {
      const data = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      if (data && data.error) return data.error;
    } catch {
      /* no JSON */
    }
    return `Error ${xhr.status}`;
  }

  function xhrSend(method, url, body, headers, onProgress) {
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
      xhr.ontimeout = () => reject(new Error('Tiempo de espera agotado subiendo la skin'));
      xhr.onerror = () => reject(new Error('No hay conexión con el servidor'));
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(xhr.responseText ? JSON.parse(xhr.responseText) : null);
          } catch {
            resolve(null);
          }
        } else {
          reject(new Error(parseXhrError(xhr)));
        }
      };
      xhr.send(body);
    });
  }

  function uploadSkinWithProgress(file, onProgress) {
    return xhrSend(
      'POST',
      '/studio/api/skins',
      file,
      { 'x-filename': encodeURIComponent(file.name), 'Content-Type': 'application/octet-stream' },
      (loaded, total, processing) => onProgress(total ? Math.round((loaded / total) * 100) : 0, loaded, total, processing)
    );
  }

  async function uploadSkinChunked(file, onProgress) {
    const init = await api('/api/skins/upload/init', { method: 'POST', body: { name: file.name, size: file.size } });
    const uploadId = init.upload_id;
    const chunkSize = init.chunk_size || 10 * 1024 * 1024;
    let offset = 0;
    let lastRes = null;
    while (offset < file.size) {
      const end = Math.min(offset + chunkSize, file.size);
      const chunk = file.slice(offset, end);
      const base = offset;
      lastRes = await xhrSend(
        'PUT',
        `/studio/api/skins/upload/${encodeURIComponent(uploadId)}?offset=${base}`,
        chunk,
        { 'Content-Type': 'application/octet-stream' },
        (loaded, _total, flushing) => {
          const cur = Math.min(file.size, base + loaded);
          const pct = Math.round((cur / file.size) * 100);
          onProgress(pct, cur, file.size, flushing && end >= file.size);
        }
      );
      offset = end;
    }
    return lastRes;
  }

  async function upload(file) {
    if (busy) return;
    if (!/\.(osk|zip)$/i.test(file.name)) {
      toast('Solo se aceptan skins .osk o .zip', 'error');
      return;
    }
    if (file.size > MAX_SKIN_BYTES) {
      toast(`La skin supera el límite de ${Math.round(MAX_SKIN_BYTES / 1048576)} MB`, 'error');
      return;
    }
    busy = true;
    const status = drop.firstChild;
    const prev = status.textContent;
    uploadProgressWrap.hidden = false;
    uploadMeter.hidden = false;
    uploadIndet.hidden = true;
    uploadMeter.firstChild.style.transform = 'scaleX(0)';
    uploadProgressLabel.textContent = `Subiendo ${file.name} (0%)…`;
    status.textContent = `Subiendo ${file.name} (${fmtBytes(file.size)})…`;
    try {
      const fn = file.size > DIRECT_LIMIT_BYTES ? uploadSkinChunked : uploadSkinWithProgress;
      const res = await fn(file, (pct, loaded, total, processing) => {
        if (processing) {
          uploadMeter.hidden = true;
          uploadIndet.hidden = false;
          uploadProgressLabel.textContent = 'Analizando skin y subiendo a Google Drive…';
          status.textContent = 'Analizando y guardando skin…';
        } else {
          uploadMeter.setAttribute('aria-valuenow', String(pct));
          uploadMeter.firstChild.style.transform = `scaleX(${pct / 100})`;
          uploadProgressLabel.textContent = `Subiendo ${file.name} (${pct}% · ${fmtBytes(loaded)} / ${fmtBytes(total)})…`;
        }
      });
      if (!res || !res.skin) throw new Error('Respuesta inesperada del servidor al subir la skin');
      const meta = res.skin.meta;
      const info = meta && meta.counts && meta.counts.files ? ` (${meta.counts.images} texturas, ${meta.counts.sounds} sonidos)` : '';
      toast(res.existed ? 'Esa skin ya estaba subida' : `Skin subida: ${res.skin.name}${info}`, 'ok');
      state.skins = (await api('/api/skins')).skins || [];
      render();
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      uploadProgressWrap.hidden = true;
      status.textContent = prev;
      busy = false;
    }
  }

  const isAdmin = !!(state.me && state.me.is_admin);
  let catalog = { configured: false, skins: [] };
  let publishedBySha = new Map();
  let publishing = false;

  async function loadCatalog() {
    if (!isAdmin) return;
    try {
      catalog = await api('/api/skins/catalog');
      publishedBySha = new Map((catalog.skins || []).map((c) => [c.sha256, c]));
    } catch (e) {
      catalog = { configured: false, skins: [], error: e.message };
      publishedBySha = new Map();
    }
  }

  async function publishToggle(s, published) {
    if (publishing) return;
    try {
      if (published) {
        if (!confirm(`¿Quitar la skin «${s.name}» del catálogo del bot?`)) return;
        publishing = true;
        await api(`/api/skins/${s.id}/publish`, { method: 'DELETE' });
        toast('Skin quitada del catálogo del bot', 'ok');
      } else {
        publishing = true;
        await api(`/api/skins/${s.id}/publish`, { method: 'POST', body: {} });
        toast('Skin publicada en el catálogo del bot', 'ok');
      }
      await loadCatalog();
      render();
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      publishing = false;
    }
  }

  function render() {
    replace(
      uploadPanel,
      h('div', { class: 'panel-head' }, h('h3', null, 'Subir skin'), h('span', { class: 'meta' }, 'se usa en Render → Skin')),
      drop,
      uploadProgressWrap,
      h('p', { class: 'small muted', style: { marginTop: '10px' } }, 'Formatos .osk o .zip (son el mismo contenedor zip). Se rechaza cualquier zip que no parezca una skin: tiene que traer skin.ini, skin.json o texturas/hitsounds reconocidos. Se analizan skin.ini / skin.json, texturas y compatibilidad con el renderer; las skins de osu!stable (skin.ini) también se aceptan y renderizan con el HUD por defecto de droid. El renderer la extrae en su caché la primera vez que se usa.'),
      isAdmin && catalog.error ? h('p', { class: 'small muted', style: { marginTop: '8px' } }, `Publicación al bot no disponible: ${catalog.error}`) : null
    );
    if (!state.skins.length) {
      replace(
        listPanel,
        h('div', { class: 'panel-head' }, h('h3', null, 'Tus skins'), h('span', { class: 'meta' }, '0')),
        h('div', { class: 'empty' }, h('strong', null, 'Todavía no has subido skins'), h('span', null, 'Sube un .osk o .zip para ver aquí sus texturas clave, colores y configuración.'))
      );
      return;
    }
    const ctx = { isAdmin, onPublish: publishToggle, onDeleted: render };
    replace(
      listPanel,
      h('div', { class: 'panel-head' }, h('h3', null, 'Tus skins'), h('span', { class: 'meta' }, String(state.skins.length))),
      h('div', { class: 'skin-list' }, ...state.skins.map((s) => skinCard(s, { ...ctx, published: publishedBySha.get(s.sha256) || null })))
    );
  }

  replace(
    root,
    h('div', { class: 'page-head' }, h('h1', null, 'Skins'), h('p', null, 'Sube tus skins de droid (.osk/.zip) para usarlas en los renders. Cada usuario ve solo las suyas; se analizan skin.ini/skin.json y las texturas clave.')),
    h('div', { class: 'stack' }, uploadPanel, listPanel)
  );
  state.skins = (await api('/api/skins')).skins || [];
  await loadCatalog();
  render();
}
