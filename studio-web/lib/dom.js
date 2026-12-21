// Helpers de DOM y formato (sin dependencias).

export function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
        for (const [k, v] of Object.entries(attrs)) {
            if (v === undefined || v === null || v === false) continue;
            if (k === 'class') el.className = v;
            else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
            else if (k === 'dataset') Object.assign(el.dataset, v);
            else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
            else if (k === 'html') el.innerHTML = v;
            else if (v === true) el.setAttribute(k, '');
            else el.setAttribute(k, String(v));
        }
    }
    append(el, children);
    return el;
}

export function append(el, children) {
    for (const c of children.flat(Infinity)) {
        if (c === undefined || c === null || c === false) continue;
        el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
}

export function clear(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
    return el;
}

export function replace(el, ...children) {
    clear(el);
    append(el, children);
    return el;
}

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function fmtBytes(n) {
    if (n == null || !Number.isFinite(Number(n))) return '—';
    const v = Number(n);
    if (v < 1024) return `${v} B`;
    if (v < 1048576) return `${(v / 1024).toFixed(1)} KB`;
    if (v < 1073741824) return `${(v / 1048576).toFixed(1)} MB`;
    return `${(v / 1073741824).toFixed(2)} GB`;
}

export function fmtDur(ms) {
    if (ms == null || !Number.isFinite(Number(ms))) return '—';
    const s = Math.max(0, Number(ms) / 1000);
    if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
    const total = Math.round(s);
    const m = Math.floor(total / 60);
    const sec = total % 60;
    if (m < 60) return `${m}:${String(sec).padStart(2, '0')}`;
    return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

export function fmtEta(sec) {
    if (sec == null || !Number.isFinite(Number(sec))) return '—';
    const s = Math.max(0, Math.round(Number(sec)));
    if (s < 60) return `${s} s`;
    const m = Math.floor(s / 60);
    return `${m} min ${String(s % 60).padStart(2, '0')} s`;
}

export function fmtClock(ms) {
    if (ms == null || !Number.isFinite(Number(ms))) return '0:00.00';
    const t = Math.max(0, Number(ms) / 1000);
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return `${m}:${s < 10 ? '0' : ''}${s.toFixed(2)}`;
}

export function fmtDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('es', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export function fmtAgo(iso) {
    if (!iso) return '—';
    const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
    if (s < 60) return `hace ${s} s`;
    if (s < 3600) return `hace ${Math.floor(s / 60)} min`;
    if (s < 86400) return `hace ${Math.floor(s / 3600)} h`;
    return `hace ${Math.floor(s / 86400)} d`;
}

export function fmtLeft(sec) {
    if (sec == null) return '—';
    if (sec <= 0) return 'vencido';
    const d = Math.floor(sec / 86400);
    const hh = Math.floor((sec % 86400) / 3600);
    const mm = Math.floor((sec % 3600) / 60);
    if (d > 0) return `${d} d ${hh} h`;
    if (hh > 0) return `${hh} h ${mm} min`;
    return `${Math.max(1, mm)} min`;
}

export function debounce(fn, ms = 250) {
    let t = null;
    const wrapped = (...args) => {
        clearTimeout(t);
        t = setTimeout(() => fn(...args), ms);
    };
    wrapped.cancel = () => clearTimeout(t);
    return wrapped;
}

export function icon(name) {
    const paths = {
        play: '<path d="M6 4l12 8-12 8z" fill="currentColor"/>',
        pause: '<path d="M6 4h4v16H6zM14 4h4v16h-4z" fill="currentColor"/>',
        prev: '<path d="M6 5h2v14H6zM18 5v14L9 12z" fill="currentColor"/>',
        next: '<path d="M16 5h2v14h-2zM6 5l9 7-9 7z" fill="currentColor"/>',
        upload: '<path d="M12 3l5 5h-3v6h-4V8H7zM4 18h16v2H4z" fill="currentColor"/>',
        download: '<path d="M12 16l-5-5h3V5h4v6h3zM4 18h16v2H4z" fill="currentColor"/>',
        trash: '<path d="M7 7h10l-1 12H8zM9 4h6l1 2H8z" fill="currentColor"/>',
        copy: '<path d="M8 8h10v12H8zM6 4h10v2H7v9H5V4z" fill="currentColor"/>',
        rerun: '<path d="M12 5a7 7 0 107 7h-2a5 5 0 11-5-5v3l4-4-4-4z" fill="currentColor"/>',
    };
    const wrap = document.createElement('span');
    wrap.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" width="16" height="16">${paths[name] || ''}</svg>`;
    return wrap.firstChild;
}

/** Botón con icono y texto; el icono es SVG inline (no emoji). */
export function btn(label, { variant = 'secondary', iconName = null, size = '', onClick, type = 'button', title, disabled = false, attrs = {} } = {}) {
    const b = h('button', { type, class: `btn btn-${variant}${size ? ' btn-' + size : ''}`, title: title || label, disabled, ...attrs }, iconName ? icon(iconName) : null, h('span', null, label));
    if (onClick) b.addEventListener('click', onClick);
    return b;
}
