// i18n ligero ES/EN para Sengo Studio online (persiste en localStorage).
// ponytail: usa diccionario exacto + MutationObserver para traducir sin tocar las 6 vistas;
// al volver a 'es' recarga la página para garantizar 100% fidelidad al texto original.

const LANG_KEY = 'studio.lang';

export function getLang() {
  try {
    const saved = localStorage.getItem(LANG_KEY);
    if (saved === 'en' || saved === 'es') return saved;
  } catch {
    /* ignorar */
  }
  return 'es';
}

export function setLang(lang) {
  const next = lang === 'en' ? 'en' : 'es';
  try {
    localStorage.setItem(LANG_KEY, next);
  } catch {
    /* ignorar */
  }
  location.reload();
}

const EN = {
  // Topbar y navegación
  'Saltar al contenido': 'Skip to content',
  'Render': 'Render',
  'Historial': 'History',
  'Presets': 'Presets',
  'Skins': 'Skins',
  'anónimo': 'anonymous',
  'Iniciar sesión con osu!': 'Sign in with osu!',
  'Cerrar sesión': 'Sign out',
  'Sesión anónima. Vincula tu cuenta de osu! para guardar tus presets, skins e historial entre dispositivos.':
    'Anonymous session. Link your osu! account to keep your presets, skins, and history across devices.',
  'Sesión iniciada con osu! OAuth.': 'Signed in with osu! OAuth.',

  // Vista Render
  'Sube un replay, elige preset, resolución y skin y renderiza en esta máquina. El resultado y todas las versiones se revisan en el Historial, con reproductor frame a frame.':
    'Upload a replay, pick a preset, resolution, and skin, and render via the worker. Results and versions live in History with a frame-by-frame player.',
  'Replay': 'Replay',
  'Arrastra un replay .odr o .edr aquí': 'Drop an .odr or .edr replay here',
  'Subir replay': 'Upload replay',
  'Jugador': 'Player',
  'Score': 'Score',
  'Mods': 'Mods',
  'Objetos': 'Objects',
  'Mapa': 'Map',
  'Resultados': 'Results',
  'mapa sin caché': 'map not cached',
  'Preset': 'Preset',
  'Administrar presets': 'Manage presets',
  'Resolución / fps': 'Resolution / fps',
  'Skin': 'Skin',
  'Estimado': 'Estimate',
  'Sube un replay para ver cuánto tardaría con cada resolución.': 'Upload a replay to see how long each resolution would take.',
  'duración exacta del mapa': 'exact map duration',
  'aproximado sin mapa en caché': 'approximate without cached map',
  'Frames': 'Frames',
  'Tiempo': 'Time',
  'Renderizar': 'Render',
  'Cola de render': 'Render queue',
  'se actualiza en vivo': 'updates live',
  'Cancelar': 'Cancel',
  'Generaciones de este replay': 'Versions of this replay',
  'Ver todo el historial': 'View full history',
  'Ver': 'View',
  'Ver detalle': 'View details',
  'Aún no hay renders de este replay con tu cuenta.': 'No renders for this replay on your account yet.',
  'No usar caché local (renderizar de nuevo aunque sea idéntico)': 'Bypass cache (re-render even if identical)',
  'Gameplay, HUD, audio, recorte, motion blur y demás opciones finas se editan en el editor de Presets, con vista previa antes/después.':
    'Gameplay, HUD, audio, trim, motion blur, and other fine options are edited in the Presets view with before/after preview.',

  // Estados
  'listo': 'done',
  'en cola': 'queued',
  'caché': 'cached',
  'vídeo borrado': 'video deleted',
  'error': 'error',
  'mío': 'mine',
  'integrado': 'built-in',
  'predeterminado': 'default',
  'se conserva': 'kept',

  // Historial y Player
  'Cada render queda versionado por replay. Elige uno para reproducirlo y revisar frames (o ábrelo en grande con Ampliar / Pantalla completa); los vídeos se borran solos al vencer la retención y la fila se conserva.':
    'Each render is versioned per replay. Pick one to play and inspect frames (or expand/fullscreen); videos expire automatically after retention while history rows are kept.',
  'Todos los estados': 'All statuses',
  'Actualizar': 'Refresh',
  'Versión': 'Version',
  'Opciones': 'Options',
  'Estado': 'Status',
  'Expira': 'Expires',
  'Acciones': 'Actions',
  'Detalle': 'Details',
  'Descargar MP4': 'Download MP4',
  'Copiar contexto': 'Copy context',
  'Copiar enlace': 'Copy link',
  'Re-renderizar': 'Re-render',
  'Ampliar': 'Expand',
  'Reducir': 'Collapse',
  'Pantalla completa': 'Fullscreen',
  'Salir de pantalla completa': 'Exit fullscreen',
  'Frame exacto': 'Exact frame',

  // Presets
  'Edita cualquier preset con controles y mira el antes y el después en un frame del mapa antes de guardarlo. Los integrados se pueden editar; al guardar se crea una copia tuya.':
    'Edit any preset and preview before/after on a frame from your replay before saving. Built-in presets can be edited; saving creates your own copy.',
  'Antes y después': 'Before and after',
  'still en CPU, no cuenta para el límite ni el historial': 'CPU still, does not count toward limits or history',
  'Agrandar': 'Enlarge',
  'Editar': 'Edit',
  'Editar preset': 'Edit preset',
  'Nombre': 'Name',
  'Guardar cambios': 'Save changes',
  'Revertir': 'Revert',
  'Duplicar': 'Duplicate',
  'Hacer predeterminado': 'Set as default',
  'Usar en Render': 'Use in Render',
  'Borrar': 'Delete',
  'Antes': 'Before',
  'Después': 'After',
  'guardado': 'saved',
  'sin cambios': 'no changes',
  'cambios sin guardar': 'unsaved changes',

  // Skins
  'Sube tus skins de droid (.osk/.zip) para usarlas en los renders. Cada usuario ve solo las suyas; se analizan skin.ini/skin.json y las texturas clave.':
    'Upload your osu!droid skins (.osk/.zip) to use in renders. Each user only sees their own; skin.ini/skin.json and key textures are analyzed.',
  'Subir skin': 'Upload skin',
  'Arrastra una skin .osk o .zip aquí': 'Drop an .osk or .zip skin here',
  'se usa en Render → Skin': 'used in Render → Skin',
  'Tus skins': 'Your skins',
  'Todavía no has subido skins': 'No skins uploaded yet',
  'Sube un .osk o .zip para ver aquí sus texturas clave, colores y configuración.':
    'Upload an .osk or .zip to inspect its key textures, colors, and config.',
  'Ver texturas': 'Show textures',
  'Ocultar': 'Hide',
  'Texturas clave': 'Key textures',
  'Publicar en el bot': 'Publish to bot',
  'Quitar del bot': 'Unpublish',
  'Skin borrada': 'Skin deleted',
  'Esa skin ya estaba subida': 'That skin was already uploaded',

  // Grupos y campos de opciones
  'Resolución': 'Resolution',
  'FPS': 'FPS',
  'Video': 'Video',
  'Audio': 'Audio',
  'Gameplay': 'Gameplay',
  'HUD': 'HUD',
  'Recorte': 'Trim',
  'Bitrate de audio': 'Audio bitrate',
  'Volumen': 'Volume',
  'Hitsounds': 'Hitsounds',
  'Usar hitsounds del mapa': 'Use beatmap hitsounds',
  'Animación de burst (círculos)': 'Circle burst animation',
  'Accuracy': 'Accuracy',
  'Combo': 'Combo',
  'Progreso': 'Progress',
  'Barra de salud': 'Health bar',
  'Card final de resultados': 'End results card',
  'Duración de la card (s)': 'Results card duration (s)',
  'Offset de audio (ms)': 'Audio offset (ms)',
  'Enlace copiado': 'Link copied',
};

function translateString(str) {
  if (!str) return str;
  const trimmed = str.trim();
  if (!trimmed) return str;
  if (Object.prototype.hasOwnProperty.call(EN, trimmed)) {
    return str.replace(trimmed, EN[trimmed]);
  }
  // Patrones dinámicos comunes del topbar y estados
  if (trimmed.startsWith('motor ')) {
    return str
      .replace('motor ', 'engine ')
      .replace('worker activo', 'worker online')
      .replace('worker bajo demanda', 'on-demand worker')
      .replace('worker parado', 'worker offline');
  }
  if (trimmed.startsWith('Cuenta: ')) return str.replace('Cuenta: ', 'Account: ');
  if (trimmed.startsWith('renderizando ')) return str.replace('renderizando ', 'rendering ');
  if (trimmed.startsWith('enviando al worker')) return str.replace('enviando al worker', 'sending to worker');
  if (trimmed.startsWith('en cola del worker')) return str.replace('en cola del worker', 'queued for worker');
  if (trimmed.startsWith('renderizando en worker')) return str.replace('renderizando en worker', 'rendering on worker');
  if (trimmed.startsWith('descargando imagen')) return str.replace('descargando imagen', 'downloading image');
  if (trimmed === 'sin replay') return str.replace('sin replay', 'no replay');
  if (trimmed === 'sin cambios') return str.replace('sin cambios', 'no changes');
  if (trimmed.endsWith(' cargados')) return str.replace(' cargados', ' uploaded');
  if (trimmed.endsWith(' cargado')) return str.replace(' cargado', ' uploaded');
  return str;
}

function translateNode(root) {
  if (!root || getLang() !== 'en') return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const tag = node.parentElement && node.parentElement.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'CODE' || tag === 'PRE') {
        return NodeFilter.FILTER_REJECT;
      }
      return node.nodeValue && node.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    }
  });
  let node;
  while ((node = walker.nextNode())) {
    const next = translateString(node.nodeValue);
    if (next !== node.nodeValue) node.nodeValue = next;
  }
  if (root.querySelectorAll) {
    for (const el of root.querySelectorAll('[placeholder],[title],[aria-label]')) {
      for (const attr of ['placeholder', 'title', 'aria-label']) {
        const v = el.getAttribute(attr);
        if (!v) continue;
        const next = translateString(v);
        if (next !== v) el.setAttribute(attr, next);
      }
    }
  }
}

export function initI18n() {
  const lang = getLang();
  document.documentElement.lang = lang;
  const btn = document.getElementById('lang-btn');
  if (btn) {
    btn.textContent = lang === 'en' ? 'ES' : 'EN';
    btn.title = lang === 'en' ? 'Cambiar a español' : 'Switch to English';
    btn.addEventListener('click', () => setLang(lang === 'en' ? 'es' : 'en'));
  }
  if (lang !== 'en') return;

  translateNode(document.body);
  const obs = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === 'characterData') {
        const next = translateString(m.target.nodeValue);
        if (next !== m.target.nodeValue) m.target.nodeValue = next;
      } else {
        for (const n of m.addedNodes) {
          if (n.nodeType === Node.TEXT_NODE) {
            const next = translateString(n.nodeValue);
            if (next !== n.nodeValue) n.nodeValue = next;
          } else if (n.nodeType === Node.ELEMENT_NODE) {
            translateNode(n);
          }
        }
      }
    }
  });
  obs.observe(document.body, { childList: true, subtree: true, characterData: true });
}
