const dns = require('dns').promises;
const net = require('net');

/**
 * Determina si una dirección IPv4 o IPv6 pertenece a un rango privado, loopback,
 * link-local, multicast o reservado (protección contra SSRF).
 */
function isPrivateOrReservedIp(ip) {
    if (!ip || typeof ip !== 'string') return true;
    const clean = ip.trim().toLowerCase();

    // IPv4 mapeada en IPv6 (ej. ::ffff:127.0.0.1)
    if (clean.startsWith('::ffff:')) {
        const mapped = clean.slice(7);
        if (net.isIPv4(mapped)) return isPrivateOrReservedIp(mapped);
    }

    if (net.isIPv4(clean)) {
        const parts = clean.split('.').map(Number);
        if (parts.length !== 4 || parts.some(n => isNaN(n) || n < 0 || n > 255)) return true;
        const [a, b] = parts;
        if (a === 0) return true;                          // 0.0.0.0/8
        if (a === 10) return true;                         // 10.0.0.0/8 (RFC1918)
        if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
        if (a === 127) return true;                        // 127.0.0.0/8 (loopback)
        if (a === 169 && b === 254) return true;           // 169.254.0.0/16 (link-local / metadata)
        if (a === 172 && b >= 16 && b <= 31) return true;  // 172.16.0.0/12 (RFC1918)
        if (a === 192 && b === 168) return true;           // 192.168.0.0/16 (RFC1918)
        if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmark)
        if (a >= 224) return true;                         // multicast / reservado
        return false;
    }

    if (net.isIPv6(clean)) {
        if (clean === '::' || clean === '::1') return true;
        if (clean.startsWith('fc') || clean.startsWith('fd')) return true; // fc00::/7 (ULA)
        if (clean.startsWith('fe8') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb')) return true; // fe80::/10
        if (clean.startsWith('ff')) return true; // multicast
        return false;
    }

    return true;
}

/**
 * Valida una URL (protocolo, lista blanca opcional de hosts y resolución DNS no privada).
 */
async function assertSafeUrl(rawUrl, { allowedHosts = null } = {}) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw Object.assign(new Error('URL inválida'), { statusCode: 400 });
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw Object.assign(new Error('Protocolo no permitido'), { statusCode: 400 });
    }

    const hostname = parsed.hostname.toLowerCase();
    if (!hostname) {
        throw Object.assign(new Error('Host inválido'), { statusCode: 400 });
    }

    if (allowedHosts) {
        const isAllowed = allowedHosts instanceof Set
            ? allowedHosts.has(hostname)
            : Array.isArray(allowedHosts) && allowedHosts.includes(hostname);
        if (!isAllowed) {
            throw Object.assign(new Error('Dominio no permitido'), { statusCode: 403 });
        }
    }

    if (net.isIP(hostname)) {
        if (isPrivateOrReservedIp(hostname)) {
            throw Object.assign(new Error('Dirección IP no permitida'), { statusCode: 403 });
        }
        return parsed;
    }

    let records;
    try {
        records = await dns.lookup(hostname, { all: true });
    } catch {
        throw Object.assign(new Error('No se pudo resolver el host'), { statusCode: 502 });
    }

    if (!records || records.length === 0 || records.some(r => isPrivateOrReservedIp(r.address))) {
        throw Object.assign(new Error('Destino bloqueado por política SSRF'), { statusCode: 403 });
    }

    return parsed;
}

/**
 * Descarga un recurso HTTP/HTTPS de forma segura:
 * - Valida protocolo, whitelist opcional y DNS (sin IPs privadas) en cada salto de redirección.
 * - Aplica timeout total y límite estricto de bytes en streaming.
 */
async function safeFetchBuffer(rawUrl, options = {}) {
    const {
        allowedHosts = null,
        maxBytes = 5 * 1024 * 1024,
        timeoutMs = 8000,
        maxRedirects = 2,
        headers = {}
    } = options;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        let currentUrl = rawUrl;
        let response = null;

        for (let hop = 0; hop <= maxRedirects; hop++) {
            const parsed = await assertSafeUrl(currentUrl, { allowedHosts });
            response = await fetch(parsed.toString(), {
                method: 'GET',
                headers,
                redirect: 'manual',
                signal: controller.signal
            });

            if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
                if (hop === maxRedirects) {
                    throw Object.assign(new Error('Demasiadas redirecciones'), { statusCode: 502 });
                }
                currentUrl = new URL(response.headers.get('location'), parsed).toString();
                continue;
            }
            break;
        }

        if (!response || !response.ok) {
            throw Object.assign(new Error(`Error HTTP ${response ? response.status : 'desconocido'}`), {
                statusCode: response ? response.status : 502
            });
        }

        const contentLength = Number(response.headers.get('content-length'));
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
            throw Object.assign(new Error('Contenido excede el límite permitido'), { statusCode: 413 });
        }

        const chunks = [];
        let total = 0;

        if (response.body && typeof response.body.getReader === 'function') {
            const reader = response.body.getReader();
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                total += value.byteLength;
                if (total > maxBytes) {
                    try { await reader.cancel(); } catch {}
                    throw Object.assign(new Error('Contenido excede el límite permitido'), { statusCode: 413 });
                }
                chunks.push(Buffer.from(value));
            }
        } else {
            const ab = await response.arrayBuffer();
            if (ab.byteLength > maxBytes) {
                throw Object.assign(new Error('Contenido excede el límite permitido'), { statusCode: 413 });
            }
            chunks.push(Buffer.from(ab));
        }

        return {
            buffer: Buffer.concat(chunks),
            contentType: response.headers.get('content-type') || '',
            status: response.status,
            finalUrl: currentUrl
        };
    } finally {
        clearTimeout(timer);
    }
}

module.exports = {
    isPrivateOrReservedIp,
    assertSafeUrl,
    safeFetchBuffer
};
