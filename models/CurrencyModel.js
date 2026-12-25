/**
 * models/CurrencyModel.js
 *
 * Modelo unificado de tasas de cambio y conversión de divisas para Sengo.
 * Centraliza BCV (oficial VE), Binance P2P, Binance Spot (cripto) y tasas fiat globales
 * con caché en memoria (TTL) para respuestas rápidas y resilientes.
 *
 * ponytail: 0 dependencias nuevas; usa axios/cheerio ya instalados y fetch nativo de Node.
 */

const axios = require('axios');
const cheerio = require('cheerio');
const https = require('https');

const BCV_TTL_MS = 15 * 60 * 1000;      // 15 minutos
const BINANCE_P2P_TTL_MS = 90 * 1000;   // 90 segundos
const BINANCE_SPOT_TTL_MS = 60 * 1000;  // 60 segundos
const FIAT_TTL_MS = 30 * 60 * 1000;     // 30 minutos

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// Cachés en memoria con respaldo stale en caso de caída temporal de API externa
let bcvCache = { data: null, expiresAt: 0 };
let fiatCache = { data: null, expiresAt: 0 };
const binanceP2pCache = new Map();
const binanceSpotCache = new Map();

const BCV_DOM_MAP = {
    USD: 'dolar',
    EUR: 'euro',
    CNY: 'yuan',
    TRY: 'lira',
    RUB: 'rublo'
};

const CRYPTO_CODES = new Set([
    'USDT', 'USDC', 'BTC', 'ETH', 'BNB', 'SOL', 'LTC', 'XRP',
    'DOGE', 'TRX', 'TON', 'ADA', 'AVAX', 'DOT', 'LINK', 'POL', 'MATIC'
]);

// Símbolos de moneda conocidos para formateo conciso
const CURRENCY_SYMBOLS = {
    VES: 'Bs. ',
    USD: '$',
    BCV: '$',
    EUR: '€',
    EUR_BCV: '€',
    GBP: '£',
    JPY: '¥',
    CNY: '¥',
    BRL: 'R$'
};

// Alias coloquiales y códigos ISO -> código canónico interno
// Códigos especiales venezolanos: 'BCV' (USD a tasa BCV), 'EUR_BCV' (EUR a tasa BCV), 'USDT' (Binance P2P), 'VES' (Bolívares)
const CURRENCY_ALIASES = {
    // BCV
    'bcv': 'BCV',
    'oficial': 'BCV',
    'dolarbcv': 'BCV',
    'dolaresbcv': 'BCV',
    'usdbcv': 'BCV',
    'eurobcv': 'EUR_BCV',
    'eurosbcv': 'EUR_BCV',
    'eurbcv': 'EUR_BCV',

    // Bolívares
    'bs': 'VES',
    'ves': 'VES',
    'bolivar': 'VES',
    'bolivares': 'VES',
    'bolívar': 'VES',
    'bolívares': 'VES',
    'bsf': 'VES',
    'bss': 'VES',
    'bsd': 'VES',

    // Dólar estadounidense
    'usd': 'USD',
    'dolar': 'USD',
    'dolares': 'USD',
    'dólar': 'USD',
    'dólares': 'USD',
    'dollar': 'USD',
    'dollars': 'USD',
    'bucks': 'USD',
    'verdes': 'USD',
    '$': 'USD',

    // USDT / Binance P2P
    'usdt': 'USDT',
    'binance': 'USDT',
    'p2p': 'USDT',
    'tether': 'USDT',
    'paralelo': 'USDT',

    // Euro
    'eur': 'EUR',
    'euro': 'EUR',
    'euros': 'EUR',
    '€': 'EUR',

    // LatAm & Internacionales frecuentes
    'mxn': 'MXN',
    'mex': 'MXN',
    'mx$': 'MXN',
    'cop': 'COP',
    'col': 'COP',
    'clp': 'CLP',
    'ars': 'ARS',
    'pen': 'PEN',
    'sol': 'PEN', // Nota: SOL cripto se resuelve si viene como 'sol' en contexto cripto o 'solana'
    'soles': 'PEN',
    'brl': 'BRL',
    'real': 'BRL',
    'reales': 'BRL',
    'reais': 'BRL',
    'gbp': 'GBP',
    'libra': 'GBP',
    'libras': 'GBP',
    '£': 'GBP',
    'cad': 'CAD',
    'jpy': 'JPY',
    'yen': 'JPY',
    'yenes': 'JPY',
    '¥': 'JPY',
    'cny': 'CNY',
    'yuan': 'CNY',
    'yuanes': 'CNY',
    'try': 'TRY',
    'lira': 'TRY',
    'liras': 'TRY',
    'rub': 'RUB',
    'rublo': 'RUB',
    'rublos': 'RUB',
    'dop': 'DOP',
    'uyu': 'UYU',
    'bob': 'BOB',
    'pyg': 'PYG',
    'gtq': 'GTQ',
    'hnl': 'HNL',
    'crc': 'CRC',
    'nio': 'NIO',
    'pab': 'PAB',
    'chf': 'CHF',
    'aud': 'AUD',
    'nzd': 'NZD',
    'krw': 'KRW',
    'inr': 'INR',

    // Criptomonedas
    'btc': 'BTC',
    'bitcoin': 'BTC',
    'eth': 'ETH',
    'ethereum': 'ETH',
    'bnb': 'BNB',
    'solana': 'SOL',
    'usdc': 'USDC',
    'ltc': 'LTC',
    'litecoin': 'LTC',
    'xrp': 'XRP',
    'doge': 'DOGE',
    'dogecoin': 'DOGE',
    'trx': 'TRX',
    'tron': 'TRX',
    'ton': 'TON',
    'ada': 'ADA',
    'cardano': 'ADA',
    'avax': 'AVAX',
    'dot': 'DOT',
    'link': 'LINK',
    'pol': 'POL',
    'matic': 'MATIC'
};

// Frases compuestas multi-palabra que deben normalizarse antes de tokenizar
const MULTIWORD_REPLACEMENTS = [
    [/\b(?:pesos?\s+mexicanos?)\b/gi, 'MXN'],
    [/\b(?:pesos?\s+colombianos?)\b/gi, 'COP'],
    [/\b(?:pesos?\s+chilenos?)\b/gi, 'CLP'],
    [/\b(?:pesos?\s+argentinos?)\b/gi, 'ARS'],
    [/\b(?:pesos?\s+dominicanos?)\b/gi, 'DOP'],
    [/\b(?:pesos?\s+uruguayos?)\b/gi, 'UYU'],
    [/\b(?:soles?\s+peruanos?)\b/gi, 'PEN'],
    [/\b(?:d[oó]lar(?:es)?\s+canadienses?)\b/gi, 'CAD'],
    [/\b(?:d[oó]lar(?:es)?\s+australianos?)\b/gi, 'AUD'],
    [/\b(?:d[oó]lar(?:es)?\s+(?:de\s+)?(?:la\s+)?(?:tasa\s+)?bcv|\$\s*bcv|usd\s+bcv|tasa\s+bcv|oficial\s+bcv)\b/gi, 'BCV'],
    [/\b(?:euros?\s+(?:a\s+)?(?:tasa\s+)?bcv|€\s*bcv|eur\s+bcv)\b/gi, 'EUR_BCV'],
    [/\b(?:d[oó]lar(?:es)?\s+(?:de\s+)?binance|\$\s*binance|tasa\s+binance|d[oó]lar\s+paralelo|tasa\s+paralel[ao])\b/gi, 'USDT'],
    [/\b(?:libras?\s+esterlinas?)\b/gi, 'GBP'],
    [/\b(?:bs\.?\s*[sdf]?)\b/gi, 'VES']
];

function stripAccents(str) {
    return String(str || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * Normaliza un token de moneda a su código canónico interno o null si no se reconoce.
 */
function normalizeCurrency(token) {
    if (!token || typeof token !== 'string') return null;
    const raw = token.trim();
    if (!raw) return null;

    if (raw === '$') return 'USD';
    if (raw === '€') return 'EUR';
    if (raw === '£') return 'GBP';
    if (raw === '¥') return 'JPY';

    const upper = raw.toUpperCase();
    if (upper === 'EUR_BCV' || upper === 'BCV') return upper;

    const cleaned = stripAccents(raw).toLowerCase().replace(/[^a-z0-9$€£¥]/g, '');
    if (CURRENCY_ALIASES[cleaned]) {
        return CURRENCY_ALIASES[cleaned];
    }

    // Permitir códigos ISO-4217 de 3 letras si existen en fiatCache o son cripto
    if (/^[A-Z]{3}$/.test(upper)) {
        if (CRYPTO_CODES.has(upper)) return upper;
        if (fiatCache.data?.rates?.[upper]) return upper;
    }

    return null;
}

/**
 * Parsea un monto numérico soportando formatos US (1,500.50), ES/VE (1.500,50) y sufijos k/m (10k, 2.5m).
 */
function parseAmount(rawStr) {
    if (typeof rawStr === 'number') {
        return Number.isFinite(rawStr) && rawStr > 0 ? rawStr : null;
    }
    if (!rawStr || typeof rawStr !== 'string') return null;

    let s = rawStr.trim().replace(/^[$€£¥]+|[$€£¥]+$/g, '').trim();
    if (!s) return null;

    let multiplier = 1;
    const suffixMatch = s.match(/^([0-9.,]+)\s*([km])$/i);
    if (suffixMatch) {
        s = suffixMatch[1];
        multiplier = suffixMatch[2].toLowerCase() === 'k' ? 1000 : 1000000;
    }

    if (!/^[0-9.,]+$/.test(s)) return null;

    const hasDot = s.includes('.');
    const hasComma = s.includes(',');

    if (hasDot && hasComma) {
        // El último separador es el decimal
        if (s.lastIndexOf(',') > s.lastIndexOf('.')) {
            s = s.replace(/\./g, '').replace(',', '.');
        } else {
            s = s.replace(/,/g, '');
        }
    } else if (hasComma) {
        const parts = s.split(',');
        // Si hay varias comas (1,000,000) o exactamente 3 dígitos tras la coma y parte entera > 0 (ej: 1,500), asumir miles
        if (parts.length > 2 || (parts[1].length === 3 && parts[0].length <= 3 && parts[0] !== '0')) {
            s = s.replace(/,/g, '');
        } else {
            s = s.replace(',', '.');
        }
    } else if (hasDot) {
        const parts = s.split('.');
        if (parts.length > 2) {
            s = s.replace(/\./g, '');
        }
        // Un solo punto con 3 dígitos (ej: 1.500 vs 0.005): solo tratar como miles si hay >= 1 dígito distinto de 0 antes y es entero >= 1.000?
        // ponytail: en entradas de chat, "1.500" suele ser 1500 en español, pero "0.005" es decimal; dejamos "1.500" como 1.5 salvo que tenga múltiples puntos para evitar romper "1.250 BTC".
    }

    const num = parseFloat(s) * multiplier;
    return Number.isFinite(num) && num > 0 ? num : null;
}

/**
 * Normaliza un texto en lenguaje natural para extraer { amount, from, to, tradeType }.
 * Soporta preguntas directas ("100$ a bcv", "500 mxn a usd", "100 usdt a bcv") e invertidas
 * ("cuántos dólares son 500 mxn", "cuántos usdt son 100$ bcv", "cuántos bs son 50 euros").
 */
function parseCurrencyExpression(rawText) {
    if (!rawText || typeof rawText !== 'string') return null;

    let text = rawText.trim();
    if (!text) return null;

    // Detectar tipo de operación Binance (compra vs venta)
    let tradeType = 'SELL';
    if (/\b(?:compra|comprar|comprando|buy)\b/i.test(text) || /(?:^|\s)-buy\b/i.test(text)) {
        tradeType = 'BUY';
    }

    // Pre-normalizar frases compuestas
    for (const [regex, replacement] of MULTIWORD_REPLACEMENTS) {
        text = text.replace(regex, ` ${replacement} `);
    }

    // Separar símbolos pegados a números: "100$" -> "100 USD", "$100" -> "100 USD", "50€" -> "50 EUR"
    text = text
        .replace(/\$\s*(\d+(?:[.,]\d+)*[km]?)\b/gi, '$1 USD')
        .replace(/\b(\d+(?:[.,]\d+)*[km]?)\s*\$/gi, '$1 USD')
        .replace(/€\s*(\d+(?:[.,]\d+)*[km]?)\b/gi, '$1 EUR')
        .replace(/\b(\d+(?:[.,]\d+)*[km]?)\s*€/gi, '$1 EUR')
        .replace(/£\s*(\d+(?:[.,]\d+)*[km]?)\b/gi, '$1 GBP')
        .replace(/\b(\d+(?:[.,]\d+)*[km]?)\s*£/gi, '$1 GBP')
        .replace(/¥\s*(\d+(?:[.,]\d+)*[km]?)\b/gi, '$1 JPY')
        .replace(/\b(\d+(?:[.,]\d+)*[km]?)\s*¥/gi, '$1 JPY');

    // Limpiar signos de interrogación/exclamación y espacios extra
    text = text.replace(/[¿?¡!]/g, ' ').replace(/\s+/g, ' ').trim();

    // Tokenizar conservando números y palabras
    const tokens = text.split(' ').filter(Boolean);
    const numRegex = /^\d+(?:[.,]\d+)*[km]?$/i;

    // Encontrar posición del primer monto numérico válido
    let amountIdx = -1;
    let amount = null;
    for (let i = 0; i < tokens.length; i++) {
        const cleanTok = tokens[i].replace(/^[,;:]+|[,;:]+$/g, '');
        if (numRegex.test(cleanTok)) {
            const parsed = parseAmount(cleanTok);
            if (parsed !== null) {
                amountIdx = i;
                amount = parsed;
                break;
            }
        }
    }

    if (amountIdx === -1 || amount === null) {
        return null;
    }

    const resolveToken = (tok) => normalizeCurrency((tok || '').replace(/^[,;:]+|[,;:]+$/g, ''));

    // Recolectar monedas antes y después del número
    const beforeCurrencies = [];
    for (let i = 0; i < amountIdx; i++) {
        const cur = resolveToken(tokens[i]);
        if (cur) beforeCurrencies.push({ cur, idx: i });
    }

    const afterCurrencies = [];
    for (let i = amountIdx + 1; i < tokens.length; i++) {
        const cur = resolveToken(tokens[i]);
        if (cur) afterCurrencies.push({ cur, idx: i });
    }

    // Caso 1: Al menos 2 monedas después del número -> "<amount> <from> [a/en/to] <to>"
    // Ej: "cuanto es 100 USD a BCV", "500 mxn a usd", "100 usdt a bcv", "100 USD BCV a usdt"
    if (afterCurrencies.length >= 2) {
        let from = afterCurrencies[0].cur;
        let to = afterCurrencies[afterCurrencies.length - 1].cur;

        // Caso especial: "100 USD BCV a USDT" -> afterCurrencies = [USD, BCV, USDT] => from = BCV, to = USDT
        if (afterCurrencies.length >= 3 && afterCurrencies[0].cur === 'USD' && afterCurrencies[1].cur === 'BCV') {
            from = 'BCV';
            to = afterCurrencies[afterCurrencies.length - 1].cur;
        }
        // Caso especial: "100 EUR BCV a USDT" -> from = EUR_BCV
        if (afterCurrencies.length >= 3 && afterCurrencies[0].cur === 'EUR' && afterCurrencies[1].cur === 'BCV') {
            from = 'EUR_BCV';
            to = afterCurrencies[afterCurrencies.length - 1].cur;
        }
        // Caso especial: "5000 VES a USD BCV" -> afterCurrencies = [VES, USD, BCV] => from = VES, to = BCV
        if (afterCurrencies.length >= 3 && afterCurrencies[afterCurrencies.length - 2].cur === 'USD' && to === 'BCV') {
            to = 'BCV';
        }
        // Caso especial: "100 USD a VES BCV" -> from = USD, to = BCV
        if (afterCurrencies.length >= 3 && afterCurrencies[afterCurrencies.length - 2].cur === 'VES' && to === 'BCV') {
            to = 'BCV';
        }

        return { amount, from, to, tradeType };
    }

    // Caso 2: Una moneda antes y una moneda después -> pregunta invertida
    // Ej: "cuantos dolares son 500 mxn", "cuantos usdt son 100 bcv", "cuantos bs son 100 usd", "en usd cuanto es 500 mxn"
    if (beforeCurrencies.length >= 1 && afterCurrencies.length === 1) {
        const to = beforeCurrencies[beforeCurrencies.length - 1].cur;
        const from = afterCurrencies[0].cur;

        // Si dijo "cuantos bs son 100 USD" (sin mencionar binance), usar BCV
        if (from === 'USD' && to === 'VES') {
            return { amount, from: 'USD', to: 'BCV', tradeType };
        }
        // Si dijo "cuantos bs son 100 EUR", usar EUR_BCV
        if (from === 'EUR' && to === 'VES') {
            return { amount, from: 'EUR', to: 'EUR_BCV', tradeType };
        }
        return { amount, from, to, tradeType };
    }

    // Caso 3: Una sola moneda después del número (sin destino explícito)
    // Ej: "100 BCV" -> 100 USD a BCV (Bs.), "100 USDT" -> 100 USDT a VES, "5000 VES" -> 5000 VES a BCV
    if (afterCurrencies.length === 1 && beforeCurrencies.length === 0) {
        const from = afterCurrencies[0].cur;
        if (from === 'BCV' || from === 'USD') return { amount, from: 'USD', to: 'BCV', tradeType };
        if (from === 'EUR_BCV' || from === 'EUR') return { amount, from: 'EUR', to: 'EUR_BCV', tradeType };
        if (from === 'USDT') return { amount, from: 'USDT', to: 'VES', tradeType };
        if (from === 'VES') return { amount, from: 'VES', to: 'BCV', tradeType };
        // Para otra moneda (ej: "500 mxn") convertir por defecto a USD
        return { amount, from, to: 'USD', tradeType };
    }

    // Caso 4: Monedas solo antes del número (ej: "bcv 100", "binance 50", "euro 20")
    if (beforeCurrencies.length >= 1 && afterCurrencies.length === 0) {
        const cur = beforeCurrencies[beforeCurrencies.length - 1].cur;
        if (cur === 'BCV' || cur === 'USD') return { amount, from: 'USD', to: 'BCV', tradeType };
        if (cur === 'EUR_BCV' || cur === 'EUR') return { amount, from: 'EUR', to: 'EUR_BCV', tradeType };
        if (cur === 'USDT') return { amount, from: 'USDT', to: 'VES', tradeType };
        if (cur === 'VES') return { amount, from: 'VES', to: 'BCV', tradeType };
        return { amount, from: cur, to: 'USD', tradeType };
    }

    return null;
}

/**
 * Obtiene todas las tasas oficiales del BCV con caché de 15 minutos.
 */
async function getBcvRates(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && bcvCache.data && now < bcvCache.expiresAt) {
        return bcvCache.data;
    }

    try {
        const agent = new https.Agent({ rejectUnauthorized: false });
        const { data } = await axios.get('https://www.bcv.org.ve/', {
            httpsAgent: agent,
            timeout: 10000,
            headers: { 'User-Agent': USER_AGENT }
        });
        const $ = cheerio.load(data);

        const rates = {};
        const rawStrings = {};
        for (const [code, domId] of Object.entries(BCV_DOM_MAP)) {
            const text = $(`#${domId} strong`).text().trim();
            if (text) {
                const parsed = parseFloat(text.replace(',', '.'));
                if (Number.isFinite(parsed) && parsed > 0) {
                    rates[code] = parsed;
                    rawStrings[code] = text;
                }
            }
        }

        if (!rates.USD) {
            throw new Error('No se encontró la tasa USD en el portal del BCV');
        }

        const fechaAttr = $('span.date-display-single').attr('content');
        const date = fechaAttr ? new Date(fechaAttr) : new Date();

        const result = { rates, rawStrings, date, cachedAt: now };
        bcvCache = { data: result, expiresAt: now + BCV_TTL_MS };
        return result;
    } catch (err) {
        if (bcvCache.data) {
            console.warn('[CURRENCY] Falló BCV en vivo, usando caché previo:', err.message);
            return bcvCache.data;
        }
        throw err;
    }
}

// Métodos de pago excluidos por defecto en VES cuando son el único método aceptado por el anuncio
const VES_EXCLUDED_PAY_METHODS = new Set(['recargapines', 'bancamiga', 'pagomovil']);

function calcMedian(values) {
    if (!values || values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 !== 0
        ? sorted[mid]
        : (sorted[mid - 1] + sorted[mid]) / 2;
}

function isOnlyExcludedVesMethods(tradeMethods) {
    if (!Array.isArray(tradeMethods) || tradeMethods.length === 0) return false;
    return tradeMethods.every(m => {
        const id = stripAccents(m.identifier || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const name = stripAccents(m.tradeMethodName || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const shortName = stripAccents(m.tradeMethodShortName || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        return VES_EXCLUDED_PAY_METHODS.has(id)
            || VES_EXCLUDED_PAY_METHODS.has(name)
            || VES_EXCLUDED_PAY_METHODS.has(shortName);
    });
}

/**
 * Filtra anuncios de Binance P2P y calcula la media aritmética de los 5 mejores:
 * 1. Orgánicos y transables (sin anuncios promocionados ni no transables).
 * 2. Filtro opcional de verificación del anunciante (con fallback si queda vacío).
 * 3. En VES (sin -methods explícito), descarta anuncios que solo acepten Recarga Pines, Bancamiga o Pago Móvil.
 * 4. Filtro anti-outliers sobre los primeros 10 anuncios usando mediana y MAD: |p - mediana| <= max(2% * mediana, 3 * MAD).
 * 5. Historial del anunciante: si quedan >= 3 anuncios con >= 50 órdenes mensuales, usa solo esos.
 * 6. Media de los 5 mejores anuncios resultantes, redondeada a 2 decimales.
 */
function selectBinanceP2PAds(ads, { fiat = 'VES', payTypes = [], verifiedFilter = 'all' } = {}) {
    if (!Array.isArray(ads) || ads.length === 0) return null;

    const upperFiat = String(fiat).toUpperCase();

    // 1. Orgánicos y transables
    const organic = ads.filter(item => {
        if (!item?.adv) return false;
        if (item.adv.isTradable === false) return false;
        const isPromoted = item.privilegeType === 8
            || item.adv.privilegeType === 8
            || Boolean(item.privilegeDesc || item.adv.privilegeDesc);
        if (isPromoted) return false;
        const price = parseFloat(item.adv.price);
        return Number.isFinite(price) && price > 0;
    });

    if (organic.length === 0) return null;

    // Filtro de verificación del anunciante
    let filtered = organic.filter(item => {
        const userType = item.advertiser?.userType;
        const isVerified = userType === 'merchant' || userType === 'pro_merchant';
        if (verifiedFilter === 'verified') return isVerified;
        if (verifiedFilter === 'unverified') return !isVerified;
        return true;
    });

    let usedFallback = false;
    if (filtered.length === 0) {
        filtered = organic;
        usedFallback = true;
    }

    // 2. Métodos de pago excluidos en VES (solo si el usuario no pidió métodos específicos)
    if (upperFiat === 'VES' && (!Array.isArray(payTypes) || payTypes.length === 0)) {
        const withoutExcludedMethods = filtered.filter(item => !isOnlyExcludedVesMethods(item.adv.tradeMethods));
        if (withoutExcludedMethods.length > 0) {
            filtered = withoutExcludedMethods;
        }
    }

    // 3. Filtro anti-outliers con mediana + MAD sobre los primeros 10 anuncios
    const first10Prices = filtered.slice(0, 10).map(item => parseFloat(item.adv.price));
    if (first10Prices.length >= 3) {
        const med = calcMedian(first10Prices);
        const mad = calcMedian(first10Prices.map(p => Math.abs(p - med)));
        const threshold = Math.max(med * 0.02, 3 * mad);
        const withoutOutliers = filtered.filter(item => Math.abs(parseFloat(item.adv.price) - med) <= threshold);
        if (withoutOutliers.length > 0) {
            filtered = withoutOutliers;
        }
    }

    // 4. Historial del anunciante (>= 50 órdenes mensuales si quedan al menos 3 anuncios válidos)
    const experienced = filtered.filter(item => (item.advertiser?.monthOrderCount || 0) >= 50);
    if (experienced.length >= 3) {
        filtered = experienced;
    }

    // 5. Promedio final de los 5 mejores anuncios resultantes, redondeado a 2 decimales
    const topAds = filtered.slice(0, 5);
    if (topAds.length === 0) return null;

    const sum = topAds.reduce((acc, item) => acc + parseFloat(item.adv.price), 0);
    const rawAverage = sum / topAds.length;
    const average = rawAverage >= 1 ? Math.round(rawAverage * 100) / 100 : rawAverage;

    return {
        average,
        usedFallback,
        sampleCount: topAds.length
    };
}

/**
 * Obtiene el promedio P2P de Binance (media de los 5 mejores anuncios filtrados) con caché de 90 segundos.
 */
async function getBinanceP2PRate({
    crypto = 'USDT',
    fiat = 'VES',
    tradeType = 'SELL',
    amount = '',
    payTypes = [],
    verifiedFilter = 'all'
} = {}) {
    const upperCrypto = String(crypto).toUpperCase();
    const upperFiat = String(fiat).toUpperCase();
    const upperType = String(tradeType).toUpperCase() === 'BUY' ? 'BUY' : 'SELL';
    const effectiveAmount = amount !== undefined && amount !== null ? String(amount).trim() : '';
    const cacheKey = `${upperCrypto}|${upperFiat}|${upperType}|${effectiveAmount}|${payTypes.join(',')}|${verifiedFilter}`;

    const now = Date.now();
    const cached = binanceP2pCache.get(cacheKey);
    if (cached && now < cached.expiresAt) {
        return cached.data;
    }

    try {
        const resSearch = await axios.post('https://p2p.binance.com/bapi/c2c/v2/friendly/c2c/adv/search', {
            asset: upperCrypto,
            fiat: upperFiat,
            tradeType: upperType,
            page: 1,
            rows: 20,
            payTypes: payTypes,
            transAmount: effectiveAmount,
            publisherType: null,
            merchantCheck: false
        }, {
            headers: {
                'Content-Type': 'application/json',
                'User-Agent': USER_AGENT
            },
            timeout: 8000
        });

        const ads = (resSearch.data && resSearch.data.data) || [];
        const selected = selectBinanceP2PAds(ads, {
            fiat: upperFiat,
            payTypes,
            verifiedFilter
        });
        if (!selected) {
            return null;
        }

        const result = {
            average: selected.average,
            crypto: upperCrypto,
            fiat: upperFiat,
            tradeType: upperType,
            amount: effectiveAmount,
            verifiedFilter,
            usedFallback: selected.usedFallback,
            sampleCount: selected.sampleCount
        };

        // Limitar tamaño del mapa de caché
        if (binanceP2pCache.size > 100) {
            const firstKey = binanceP2pCache.keys().next().value;
            binanceP2pCache.delete(firstKey);
        }
        binanceP2pCache.set(cacheKey, { data: result, expiresAt: now + BINANCE_P2P_TTL_MS });
        return result;
    } catch (err) {
        if (cached) {
            console.warn('[CURRENCY] Falló Binance P2P en vivo, usando caché previo:', err.message);
            return cached.data;
        }
        throw err;
    }
}

/**
 * Obtiene el precio spot en USDT de una criptomoneda en Binance (caché 60s).
 */
async function getCryptoPriceInUsd(cryptoCode) {
    const code = String(cryptoCode).toUpperCase();
    if (code === 'USDT' || code === 'USDC') return 1;

    const now = Date.now();
    const cached = binanceSpotCache.get(code);
    if (cached && now < cached.expiresAt) {
        return cached.price;
    }

    const symbol = `${code === 'MATIC' ? 'POL' : code}USDT`;
    const res = await fetch(`https://api.binance.com/api/v3/ticker/price?symbol=${symbol}`, {
        signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) {
        throw new Error(`No se encontró el par ${symbol} en Binance`);
    }
    const json = await res.json();
    const price = parseFloat(json.price);
    if (!Number.isFinite(price) || price <= 0) {
        throw new Error(`Precio inválido para ${symbol}`);
    }

    binanceSpotCache.set(code, { price, expiresAt: now + BINANCE_SPOT_TTL_MS });
    return price;
}

/**
 * Obtiene las tasas fiat globales (base USD) con caché de 30 minutos y fallback CDN.
 */
async function getFiatRates(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && fiatCache.data && now < fiatCache.expiresAt) {
        return fiatCache.data;
    }

    try {
        const res = await fetch('https://open.er-api.com/v6/latest/USD', {
            signal: AbortSignal.timeout(6000)
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        if (!json?.rates?.EUR) throw new Error('Respuesta incompleta de open.er-api.com');

        const result = {
            rates: json.rates,
            updatedAt: json.time_last_update_utc || new Date().toUTCString()
        };
        fiatCache = { data: result, expiresAt: now + FIAT_TTL_MS };
        return result;
    } catch (primaryErr) {
        try {
            const res = await fetch('https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json', {
                signal: AbortSignal.timeout(6000)
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const json = await res.json();
            const upperRates = {};
            for (const [k, v] of Object.entries(json.usd || {})) {
                upperRates[k.toUpperCase()] = v;
            }
            const result = { rates: upperRates, updatedAt: json.date || new Date().toUTCString() };
            fiatCache = { data: result, expiresAt: now + FIAT_TTL_MS };
            return result;
        } catch (fallbackErr) {
            if (fiatCache.data) {
                console.warn('[CURRENCY] Fallaron APIs fiat, usando caché previo:', primaryErr.message);
                return fiatCache.data;
            }
            throw primaryErr;
        }
    }
}

/**
 * Formatea un monto con precisión inteligente (más decimales para cripto/valores pequeños).
 */
function formatAmount(value, code, locale = 'es') {
    const num = Number(value);
    if (!Number.isFinite(num)) return String(value);

    const isCrypto = CRYPTO_CODES.has(code) && code !== 'USDT' && code !== 'USDC';
    let maxDecimals = 2;
    if (isCrypto) {
        maxDecimals = num < 1 ? 6 : 4;
    } else if (Math.abs(num) > 0 && Math.abs(num) < 0.01) {
        maxDecimals = 6;
    }

    const intlLocale = locale === 'en' ? 'en-US' : 'es-VE';
    const formatted = num.toLocaleString(intlLocale, {
        minimumFractionDigits: isCrypto ? 2 : 2,
        maximumFractionDigits: maxDecimals
    });

    const sym = CURRENCY_SYMBOLS[code];
    if (code === 'VES') return `Bs. ${formatted}`;
    if (code === 'BCV') return `$${formatted} BCV`;
    if (code === 'EUR_BCV') return `€${formatted} BCV`;
    if (sym) return `${sym}${formatted} ${code}`;
    return `${formatted} ${code}`;
}

function formatNumber(value, locale = 'es', maxDecimals = 2) {
    const intlLocale = locale === 'en' ? 'en-US' : 'es-VE';
    return Number(value).toLocaleString(intlLocale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: maxDecimals
    });
}

/**
 * Motor unificado de conversión entre BCV, Binance P2P (USDT), VES, Fiat internacional y Cripto.
 * Retorna un objeto estructurado listo para la capa de vistas (views/currencyViews.js).
 */
async function convertCurrency({ amount, from, to, tradeType = 'SELL' }) {
    const src = normalizeCurrency(from) || String(from || '').toUpperCase();
    const dst = normalizeCurrency(to) || String(to || '').toUpperCase();

    if (!Number.isFinite(amount) || amount <= 0) {
        return { error: 'invalid_amount' };
    }
    if (!src || !dst) {
        return { error: 'unsupported_currency', from: from || '?', to: to || '?' };
    }

    // --- 1. Casos directos BCV (USD/EUR -> Bs. a tasa BCV) ---
    // Ej: "100$ a bcv", "100 usd a bcv", "100 bcv a bs", "100 euros a bcv"
    if ((src === 'USD' || src === 'BCV') && (dst === 'BCV' || dst === 'VES')) {
        const bcv = await getBcvRates();
        const rate = bcv.rates.USD;
        const resultBs = amount * rate;
        return {
            mode: 'bcv_to_ves',
            amount,
            from: 'BCV',
            to: 'VES',
            result: resultBs,
            bcvRate: rate,
            bcvCurrency: 'USD',
            bcvDate: bcv.date
        };
    }

    if ((src === 'EUR' || src === 'EUR_BCV') && (dst === 'BCV' || dst === 'EUR_BCV' || dst === 'VES')) {
        const bcv = await getBcvRates();
        const rate = bcv.rates.EUR;
        const resultBs = amount * rate;
        return {
            mode: 'bcv_to_ves',
            amount,
            from: 'EUR_BCV',
            to: 'VES',
            result: resultBs,
            bcvRate: rate,
            bcvCurrency: 'EUR',
            bcvDate: bcv.date
        };
    }

    // --- 2. USDT (Binance P2P) -> VES (Bolívares) ---
    // Ej: "100 usdt a bs", "100 binance a bs"
    if (src === 'USDT' && dst === 'VES') {
        const p2p = await getBinanceP2PRate({ crypto: 'USDT', fiat: 'VES', tradeType });
        if (!p2p) return { error: 'no_binance_ads', pair: 'USDT/VES' };
        return {
            mode: 'usdt_to_ves',
            amount,
            from: 'USDT',
            to: 'VES',
            result: amount * p2p.average,
            binanceRate: p2p.average,
            tradeType: p2p.tradeType
        };
    }

    // --- 3. USDT (Binance P2P) -> BCV ($ BCV o € BCV) ---
    // Ej: "100 usdt a bcv" -> vendes 100 USDT en Binance -> recibes Bs -> equivalen a $X BCV
    if (src === 'USDT' && (dst === 'BCV' || dst === 'EUR_BCV')) {
        const [bcv, p2p] = await Promise.all([
            getBcvRates(),
            getBinanceP2PRate({ crypto: 'USDT', fiat: 'VES', tradeType })
        ]);
        if (!p2p) return { error: 'no_binance_ads', pair: 'USDT/VES' };
        const bcvKey = dst === 'EUR_BCV' ? 'EUR' : 'USD';
        const bcvRate = bcv.rates[bcvKey];
        const bsAmount = amount * p2p.average;
        const resultBcv = bsAmount / bcvRate;
        return {
            mode: 'usdt_to_bcv',
            amount,
            from: 'USDT',
            to: dst,
            result: resultBcv,
            bsAmount,
            binanceRate: p2p.average,
            bcvRate,
            bcvCurrency: bcvKey,
            tradeType: p2p.tradeType
        };
    }

    // --- 4. BCV ($ BCV / USD / € BCV) -> USDT (Binance P2P) ---
    // Ej: "100$ bcv a usdt", "100 bcv a usdt", "100$ a usdt"
    if ((src === 'BCV' || src === 'USD' || src === 'EUR_BCV') && dst === 'USDT') {
        const [bcv, p2p] = await Promise.all([
            getBcvRates(),
            getBinanceP2PRate({ crypto: 'USDT', fiat: 'VES', tradeType })
        ]);
        if (!p2p) return { error: 'no_binance_ads', pair: 'USDT/VES' };
        const bcvKey = src === 'EUR_BCV' ? 'EUR' : 'USD';
        const bcvRate = bcv.rates[bcvKey];
        const bsAmount = amount * bcvRate;
        const resultUsdt = bsAmount / p2p.average;
        return {
            mode: 'bcv_to_usdt',
            amount,
            from: src === 'EUR_BCV' ? 'EUR_BCV' : 'BCV',
            to: 'USDT',
            result: resultUsdt,
            bsAmount,
            bcvRate,
            binanceRate: p2p.average,
            bcvCurrency: bcvKey,
            tradeType: p2p.tradeType
        };
    }

    // --- 5. VES (Bolívares) -> BCV / USD / EUR / USDT ---
    if (src === 'VES' && (dst === 'BCV' || dst === 'USD' || dst === 'EUR' || dst === 'EUR_BCV' || BCV_DOM_MAP[dst])) {
        const bcv = await getBcvRates();
        const bcvKey = (dst === 'BCV' || dst === 'USD') ? 'USD' : (dst === 'EUR_BCV' ? 'EUR' : dst);
        const rate = bcv.rates[bcvKey];
        if (!rate) return { error: 'unsupported_currency', from: src, to: dst };
        return {
            mode: 'ves_to_bcv',
            amount,
            from: 'VES',
            to: bcvKey === 'USD' ? 'BCV' : (bcvKey === 'EUR' ? 'EUR_BCV' : bcvKey),
            result: amount / rate,
            bcvRate: rate,
            bcvCurrency: bcvKey,
            bcvDate: bcv.date
        };
    }

    if (src === 'VES' && dst === 'USDT') {
        const p2p = await getBinanceP2PRate({ crypto: 'USDT', fiat: 'VES', tradeType });
        if (!p2p) return { error: 'no_binance_ads', pair: 'USDT/VES' };
        return {
            mode: 'ves_to_usdt',
            amount,
            from: 'VES',
            to: 'USDT',
            result: amount / p2p.average,
            binanceRate: p2p.average,
            tradeType: p2p.tradeType
        };
    }

    // --- 6. Cualquier otra moneda (Fiat o Cripto) -> BCV / VES ---
    // Ej: "500 mxn a bcv", "500 mxn a bs", "0.01 btc a bs"
    if (dst === 'BCV' || dst === 'VES') {
        const [usdValue, bcv] = await Promise.all([
            toUsdValue(amount, src),
            getBcvRates()
        ]);
        if (usdValue === null) return { error: 'unsupported_currency', from: src, to: dst };
        const rate = bcv.rates.USD;
        const resultBs = usdValue * rate;
        return {
            mode: 'fiat_to_bcv',
            amount,
            from: src,
            to: 'VES',
            usdEquivalent: usdValue,
            result: resultBs,
            bcvRate: rate,
            bcvCurrency: 'USD'
        };
    }

    // --- 7. VES -> Fiat internacional (ej: "10000 bs a mxn") ---
    if (src === 'VES') {
        const [bcv, fiat] = await Promise.all([getBcvRates(), getFiatRates()]);
        const usdValue = amount / bcv.rates.USD;
        const converted = await fromUsdValue(usdValue, dst, fiat.rates);
        if (converted === null) return { error: 'unsupported_currency', from: src, to: dst };
        return {
            mode: 'ves_to_fiat',
            amount,
            from: 'VES',
            to: dst,
            usdEquivalent: usdValue,
            result: converted,
            bcvRate: bcv.rates.USD
        };
    }

    // --- 8. Conversión general Fiat <-> Fiat, Cripto <-> Fiat, Cripto <-> Cripto ---
    // Ej: "500 mxn a usd", "50 usd a mxn", "500 mxn a cop", "0.05 btc a usd", "100 usdt a mxn"
    if (src === dst) {
        return {
            mode: 'generic',
            amount,
            from: src,
            to: dst,
            result: amount,
            unitRate: 1
        };
    }

    const fiat = await getFiatRates();
    const usdValue = await toUsdValue(amount, src, fiat.rates);
    if (usdValue === null) return { error: 'unsupported_currency', from: src, to: dst };

    const result = await fromUsdValue(usdValue, dst, fiat.rates);
    if (result === null) return { error: 'unsupported_currency', from: src, to: dst };

    const unitRate = result / amount;
    return {
        mode: 'generic',
        amount,
        from: src,
        to: dst,
        result,
        unitRate
    };
}

/**
 * Convierte un monto desde cualquier moneda fiat o cripto a USD.
 */
async function toUsdValue(amount, code, preloadedFiatRates = null) {
    if (code === 'USD' || code === 'BCV' || code === 'USDT' || code === 'USDC') {
        return amount;
    }
    if (CRYPTO_CODES.has(code)) {
        const price = await getCryptoPriceInUsd(code);
        return amount * price;
    }
    const rates = preloadedFiatRates || (await getFiatRates()).rates;
    const rate = rates[code];
    if (!rate) return null;
    return amount / rate;
}

/**
 * Convierte un monto en USD hacia cualquier moneda fiat o cripto.
 */
async function fromUsdValue(usdAmount, code, preloadedFiatRates = null) {
    if (code === 'USD' || code === 'BCV' || code === 'USDT' || code === 'USDC') {
        return usdAmount;
    }
    if (CRYPTO_CODES.has(code)) {
        const price = await getCryptoPriceInUsd(code);
        return usdAmount / price;
    }
    const rates = preloadedFiatRates || (await getFiatRates()).rates;
    const rate = rates[code];
    if (!rate) return null;
    return usdAmount * rate;
}

module.exports = {
    getBcvRates,
    getBinanceP2PRate,
    selectBinanceP2PAds,
    getCryptoPriceInUsd,
    getFiatRates,
    convertCurrency,
    normalizeCurrency,
    parseAmount,
    parseCurrencyExpression,
    formatAmount,
    formatNumber,
    BCV_DOM_MAP,
    CRYPTO_CODES
};
