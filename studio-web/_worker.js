// studio-web/_worker.js
// Enrutador para Cloudflare Pages (sengo-studio-web.pages.dev):
// - Sirve los estáticos de studio-web/ desde el CDN de Cloudflare (0 carga en Wispbyte).
// - Reenvía /studio/api/*, /watch/*, /auth/* y /oauth/* a https://sengo-bot.wispbyte.app
//   manteniendo cookies de sesión en el mismo origen (sin errores de CORS).

const DEFAULT_BACKEND = 'https://sengo-bot.wispbyte.app';
const PROXY_PREFIXES = ['/studio/api/', '/watch/', '/auth/', '/oauth/'];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const backendOrigin = (env && env.BACKEND_ORIGIN) || DEFAULT_BACKEND;

    // 1. Proxy transparente de API, Watch y OAuth hacia Wispbyte
    if (PROXY_PREFIXES.some((p) => url.pathname.startsWith(p))) {
      const targetUrl = new URL(url.pathname + url.search, backendOrigin);
      const headers = new Headers(request.headers);
      headers.set('host', targetUrl.host);
      headers.set('x-forwarded-host', url.host);
      headers.set('x-forwarded-proto', url.protocol.replace(':', ''));

      const init = {
        method: request.method,
        headers,
        redirect: 'manual'
      };
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        init.body = request.body;
      }

      const upstream = await fetch(targetUrl.toString(), init);
      const outHeaders = new Headers(upstream.headers);

      // Si el backend redirige a sí mismo (ej: OAuth), conservar Location relativa si apunta al proxy
      const loc = outHeaders.get('location');
      if (loc && loc.startsWith(backendOrigin + '/studio/')) {
        outHeaders.set('location', loc.slice(backendOrigin.length));
      }

      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: outHeaders
      });
    }

    // 2. Redirigir "/" a "/studio/" para mantener consistencia con las rutas del frontend
    if (url.pathname === '/' || url.pathname === '/studio') {
      return Response.redirect(new URL('/studio/', url.origin).toString(), 302);
    }

    // 3. Servir archivos estáticos bajo /studio/* desde env.ASSETS (quitando el prefijo /studio)
    if (url.pathname.startsWith('/studio/')) {
      let assetPath = url.pathname.slice('/studio'.length);
      if (!assetPath || assetPath === '/' || assetPath === '/index.html') assetPath = '/';
      const assetUrl = new URL(assetPath + url.search, url.origin);
      const res = await env.ASSETS.fetch(new Request(assetUrl.toString(), request));
      if (res.status !== 404 || assetPath.includes('.')) {
        return res;
      }
      // Fallback SPA a index.html (vía "/" para evitar redirección 308 de Pages)
      return env.ASSETS.fetch(new Request(new URL('/', url.origin).toString(), request));
    }

    return env.ASSETS.fetch(request);
  }
};
