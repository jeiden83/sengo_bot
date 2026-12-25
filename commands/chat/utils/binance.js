const axios = require('axios');
const { t } = require('../../../utils/i18n.js');
const { getBinanceP2PRate, convertCurrency, parseAmount, parseCurrencyExpression } = require('../../../models/CurrencyModel.js');
const { renderBinanceRate, renderConversion } = require('../../../views/currencyViews.js');

function cleanString(str) {
    return str.toLowerCase().replace(/[^a-z0-9]/g, '');
}

async function run(messages, args) {
    const { message } = messages;
    const locale = message?.locale || 'es';

    let tradeType = 'SELL';
    let crypto = 'USDT';
    let fiat = 'VES';
    let amount = '500000';
    let customAmountProvided = false;
    let methodsRaw = null;
    let verifiedFilter = 'all'; // 'all', 'verified', 'unverified'
    let sendEmbed = false;
    const positionalArgs = [];

    // Parsear flags y argumentos
    for (let i = 0; i < args.length; i++) {
        if (!args[i] || typeof args[i] !== 'string') continue;
        const arg = args[i].toLowerCase();
        if (arg === '-buy') {
            tradeType = 'BUY';
        } else if (arg === '-sell') {
            tradeType = 'SELL';
        } else if (arg === '-cripto' || arg === '-crypto') {
            if (i + 1 < args.length && args[i + 1] && typeof args[i + 1] === 'string') {
                crypto = args[i + 1].toUpperCase();
                i++;
            }
        } else if (arg === '-fiat') {
            if (i + 1 < args.length && args[i + 1] && typeof args[i + 1] === 'string') {
                fiat = args[i + 1].toUpperCase();
                i++;
            }
        } else if (arg === '-amount') {
            if (i + 1 < args.length && args[i + 1]) {
                amount = String(args[i + 1]);
                customAmountProvided = true;
                i++;
            }
        } else if (arg === '-methods') {
            if (i + 1 < args.length) {
                const tempMethods = [];
                let j = i + 1;
                while (j < args.length && args[j] && typeof args[j] === 'string' && !args[j].startsWith('-')) {
                    tempMethods.push(args[j]);
                    j++;
                }
                methodsRaw = tempMethods.join(' ');
                i = j - 1;
            }
        } else if (arg === '-verified') {
            verifiedFilter = 'verified';
        } else if (arg === '-unverified' || arg === '-nonverified') {
            verifiedFilter = 'unverified';
        } else if (arg === '-d') {
            sendEmbed = true;
        } else if (!arg.startsWith('-')) {
            positionalArgs.push(args[i]);
        }
    }

    // Si el usuario pasó un monto posicional sin flags de filtro (ej: "s.binance 100", "s.usdt 50 a bcv"),
    // ejecutar conversión rápida directa
    if (positionalArgs.length > 0 && !methodsRaw && !sendEmbed && verifiedFilter === 'all' && !customAmountProvided) {
        const joinedPos = positionalArgs.join(' ');
        const hasAmount = positionalArgs.some(a => parseAmount(a) !== null);
        if (hasAmount) {
            try {
                const parsed = parseCurrencyExpression(joinedPos);
                if (parsed) {
                    parsed.tradeType = tradeType;
                    const conv = await convertCurrency(parsed);
                    return renderConversion(conv, locale);
                }
                const num = parseAmount(positionalArgs[0]);
                if (num !== null) {
                    const conv = await convertCurrency({
                        amount: num,
                        from: crypto,
                        to: fiat,
                        tradeType
                    });
                    return renderConversion(conv, locale);
                }
            } catch (error) {
                console.error('❌ Error Binance P2P (conversión):', error.message);
                return t(locale, 'currency.binance_error', { error: error.message });
            }
        }
    }

    // Si cambió el fiat y no especificó -amount, no enviar '500000' de VES a otros fiats
    if (fiat !== 'VES' && !customAmountProvided) {
        amount = '';
    }

    // Resolver tipos de pago (payTypes)
    const payTypes = [];
    const matchedNames = [];
    if (methodsRaw) {
        const userMethods = methodsRaw.split(',').map(m => m.trim()).filter(m => m.length > 0);
        try {
            const methodsUrl = `https://www.binance.com/bapi/c2c/v1/public/c2c/agent/trade-methods?fiat=${fiat}`;
            const resMethods = await axios.get(methodsUrl, { timeout: 6000 });
            if (resMethods.data && resMethods.data.data) {
                const available = resMethods.data.data;
                for (const userM of userMethods) {
                    const cleanedUser = cleanString(userM);
                    const match = available.find(item => {
                        const cleanedId = cleanString(item.identifier || '');
                        const cleanedName = cleanString(item.tradeMethodName || '');
                        const cleanedShort = cleanString(item.tradeMethodShortName || '');
                        return cleanedId.includes(cleanedUser) || cleanedName.includes(cleanedUser) || cleanedShort.includes(cleanedUser);
                    });
                    if (match) {
                        payTypes.push(match.identifier);
                        matchedNames.push(match.tradeMethodName);
                    }
                }
            }
        } catch (err) {
            console.error('❌ Error obteniendo métodos de pago Binance:', err.message);
        }
    }

    try {
        const result = await getBinanceP2PRate({
            crypto,
            fiat,
            tradeType,
            amount,
            payTypes,
            verifiedFilter
        });

        if (!result) {
            return t(locale, 'currency.err_no_binance_ads', { pair: `${crypto}/${fiat}` });
        }

        return renderBinanceRate({
            result,
            matchedNames,
            sendEmbed,
            message,
            locale
        });
    } catch (error) {
        console.error('❌ Error Binance P2P:', error.message);
        return t(locale, 'currency.binance_error', { error: error.message });
    }
}

run.alias = {
    'p2p': {
        'args': ''
    },
    'usdt': {
        'args': ''
    }
};

run.flags = ['binance_options'];

run.description = {
    header: 'Consulta el promedio de la tasa P2P en Binance con filtros personalizados o convierte USDT',
    body: 'Muestra el precio promedio del mercado P2P calculado en base a los 3 anuncios más competitivos (con caché rápido) o convierte montos directamente.\n\n**Opciones / Flags:**\n- `-buy` / `-sell` : Especifica compra o venta (Default: Venta).\n- `-cripto [siglas]` : Criptomoneda a consultar (Ej: USDT, BTC, ETH). Default: USDT.\n- `-fiat [siglas]` : Moneda local a consultar (Ej: VES, COP, USD, MXN). Default: VES.\n- `-amount [monto]` : Filtrar anuncios por límites del monto (Default: 500000 para VES).\n- `-methods [bancos]` : Filtrar por métodos de pago separados por comas (Ej: pago movil, banesco).\n- `-verified` : Filtrar solo anunciantes verificados.\n- `-unverified` : Filtrar solo anunciantes no verificados.\n- `-d` : Mostrar la información detallada en un Discord Embed en lugar de texto plano.',
    usage: 's.binance\ns.binance 100\ns.binance 100 a bcv\ns.binance -sell -amount 250000\ns.binance -cripto BTC -methods banesco, pago movil\ns.binance -fiat COP -amount 100000'
};

module.exports = { run };
