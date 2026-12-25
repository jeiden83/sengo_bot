const { t } = require('../../../utils/i18n.js');
const { getBcvRates, convertCurrency, parseAmount, parseCurrencyExpression } = require('../../../models/CurrencyModel.js');
const { renderBcvRate, renderConversion } = require('../../../views/currencyViews.js');

const BCV_INPUT_TO_CODE = {
    dolar: 'USD',
    usd: 'USD',
    '$': 'USD',
    euro: 'EUR',
    eur: 'EUR',
    '€': 'EUR',
    yuan: 'CNY',
    cny: 'CNY',
    lira: 'TRY',
    try: 'TRY',
    rublo: 'RUB',
    rub: 'RUB'
};

async function run(messages, args) {
    const { message } = messages;
    const locale = message?.locale || 'es';

    const cleanArgs = (args || []).filter(a => a !== null && a !== undefined && String(a).trim() !== '');
    const joined = cleanArgs.join(' ').trim();

    // Si incluye un monto (ej: "s.bcv 100", "s.bcv 100 euro", "s.bcv 5000 bs", "s.bcv 100 usdt")
    const firstAmount = cleanArgs.find(a => parseAmount(String(a)) !== null);
    if (firstAmount) {
        try {
            const parsed = parseCurrencyExpression(joined);
            if (parsed) {
                const conv = await convertCurrency(parsed);
                return renderConversion(conv, locale);
            }
            // Fallback: solo número ("s.bcv 100") -> USD a BCV (Bs.)
            const num = parseAmount(String(firstAmount));
            if (num !== null) {
                const otherToken = cleanArgs.find(a => a !== firstAmount)?.toLowerCase();
                const code = BCV_INPUT_TO_CODE[otherToken] || 'USD';
                const from = code === 'EUR' ? 'EUR' : (code === 'USD' ? 'USD' : code);
                const conv = await convertCurrency({ amount: num, from, to: 'BCV' });
                return renderConversion(conv, locale);
            }
        } catch (error) {
            console.error('❌ Error BCV (conversión):', error.message);
            return t(locale, 'currency.bcv_error', { error: error.message });
        }
    }

    // Consulta simple de tasa oficial (dolar por defecto)
    const rawMoneda = (cleanArgs[0] || 'dolar').toLowerCase();
    const currencyCode = BCV_INPUT_TO_CODE[rawMoneda];

    if (!currencyCode) {
        return t(locale, 'currency.bcv_unsupported', { currency: rawMoneda });
    }

    try {
        const bcvData = await getBcvRates();
        if (!bcvData.rates[currencyCode]) {
            return t(locale, 'currency.bcv_unsupported', { currency: rawMoneda });
        }
        return renderBcvRate(bcvData, currencyCode, locale);
    } catch (error) {
        console.error('❌ Error BCV:', error.message);
        return t(locale, 'currency.bcv_error', { error: error.message });
    }
}

run.alias = {
    "dolar": {
        "args": ""
    },
    "euro": {
        "args": "euro"
    }
};

run.flags = ['bcv_options'];

run.description = {
    header: 'Consulta la tasa oficial de cambio según el Banco Central de Venezuela (BCV) o convierte montos',
    body: 'Permite consultar el valor del Dólar y otras divisas extranjeras desde el portal oficial del BCV (con caché rápido) y convertir montos directamente.\n\n**Monedas soportadas:**\n- `dolar` / `usd` (Dólar estadounidense 🇺🇸)\n- `euro` / `eur` (Euro 🇪🇺)\n- `yuan` / `cny` (Yuan chino 🇨🇳)\n- `lira` / `try` (Lira turca 🇹🇷)\n- `rublo` / `rub` (Rublo ruso 🇷🇺)',
    usage: 's.bcv [moneda|monto]\ns.bcv 100\ns.bcv 100 euro\ns.bcv 5000 bs\ns.dolar\ns.euro'
};

module.exports = { run };
