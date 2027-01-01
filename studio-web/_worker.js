// studio-web/_worker.js
// Enrutador para Cloudflare Pages (sengo-studio-web.pages.dev):
// - Sirve los estáticos de studio-web/ desde el CDN de Cloudflare (0 carga en Wispbyte).
// - Reenvía /studio/api/*, /watch/*, /auth/* y /oauth/* a https://sengo-bot.wispbyte.app
//   manteniendo cookies de sesión en el mismo origen (sin errores de CORS).

const DEFAULT_BACKEND = 'https://sengo-bot.wispbyte.app';
const PROXY_PREFIXES = ['/studio/api/', '/watch/', '/embed/', '/api/watch/', '/auth/', '/oauth/'];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const backendOrigin = (env && env.BACKEND_ORIGIN) || DEFAULT_BACKEND;

    // 1. Proxy transparente de API, Watch y OAuth hacia Wispbyte
    if (PROXY_PREFIXES.some((p) => url.pathname.startsWith(p))) {
      const isVideoEndpoint =
        (request.method === 'GET' || request.method === 'HEAD') &&
        (/^\/watch\/[^/]+\/video\/?$/.test(url.pathname) || /^\/studio\/api\/renders\/[^/]+\/video\/?$/.test(url.pathname));
      const userAskedDownload = url.searchParams.get('download') === '1';

      // Para reproducción inline de videos en Google Drive: pedir a Wispbyte solo el 302 (?download=1)
      // y streamear los bytes desde el edge de Cloudflare quitando CORP: same-site (0 bytes por Wispbyte).
      if (isVideoEndpoint && !userAskedDownload) {
        const lookupUrl = new URL(url.pathname + url.search, backendOrigin);
        lookupUrl.searchParams.set('download', '1');
        const lookupHeaders = new Headers(request.headers);
        lookupHeaders.delete('range');
        lookupHeaders.set('host', lookupUrl.host);
        lookupHeaders.set('x-forwarded-host', url.host);
        lookupHeaders.set('x-forwarded-proto', url.protocol.replace(':', ''));

        const metaRes = await fetch(lookupUrl.toString(), {
          method: 'GET',
          headers: lookupHeaders,
          redirect: 'manual'
        });
        const loc = metaRes.headers.get('location') || '';
        if (metaRes.status === 302 && loc.startsWith('https://drive.usercontent.google.com/')) {
          try { await metaRes.body?.cancel(); } catch {}
          const isHead = request.method === 'HEAD';
          const driveHeaders = new Headers();
          if (isHead) {
            driveHeaders.set('range', 'bytes=0-0');
          } else {
            const range = request.headers.get('range');
            if (range) driveHeaders.set('range', range);
          }
          driveHeaders.set('user-agent', 'Mozilla/5.0');

          const driveRes = await fetch(loc, {
            method: 'GET',
            headers: driveHeaders,
            redirect: 'follow'
          });
          const videoHeaders = new Headers(driveRes.headers);
          videoHeaders.delete('cross-origin-resource-policy');
          videoHeaders.delete('cross-origin-opener-policy');
          videoHeaders.delete('cross-origin-embedder-policy');
          videoHeaders.delete('content-disposition');
          if (!videoHeaders.get('content-type')?.startsWith('video/')) {
            videoHeaders.set('content-type', 'video/mp4');
          }
          videoHeaders.set('accept-ranges', 'bytes');
          videoHeaders.set('cache-control', 'public, max-age=3600');
          if (isHead) {
            try { await driveRes.body?.cancel(); } catch {}
            const cr = driveRes.headers.get('content-range') || '';
            const total = (cr.match(/\/(\d+)$/) || [])[1] || driveRes.headers.get('content-length');
            if (total && /^\d+$/.test(String(total))) videoHeaders.set('content-length', String(total));
            videoHeaders.delete('content-range');
            return new Response(null, { status: 200, headers: videoHeaders });
          }
          return new Response(driveRes.body, {
            status: driveRes.status,
            statusText: driveRes.statusText,
            headers: videoHeaders
          });
        }
        // Si no es Drive (ej. Supabase Storage o R2), devolver directamente el 302
        if (metaRes.status === 302 && loc) {
          try { await metaRes.body?.cancel(); } catch {}
          return Response.redirect(loc, 302);
        }
        // Si el backend devolvió error (404, 401, 429, etc.), devolverlo sin duplicar petición
        if (metaRes.status >= 400) {
          return metaRes;
        }
        try { await metaRes.body?.cancel(); } catch {}
      }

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

      // Blindaje contra la página "Web server offline (Subdomain proxy 502)" de Wispbyte,
      // que devuelve HTTP 200 HTML sin Cache-Control y queda cacheada en el navegador.
      let outStatus = upstream.status;
      if (url.pathname.startsWith('/studio/api/') && !url.pathname.endsWith('/events')) {
        outHeaders.set('cache-control', 'no-store, no-cache, must-revalidate');
        const ct = String(outHeaders.get('content-type') || '').toLowerCase();
        if (outStatus === 200 && ct.includes('text/html')) {
          outStatus = 503;
        }
      }

      return new Response(upstream.body, {
        status: outStatus,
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
