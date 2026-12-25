/**
 * commands/chat/utils/cambio.js
 *
 * Controlador de conversión rápida de divisas (BCV, Binance P2P USDT, VES, fiat internacional y cripto).
 * Ejemplos:
 *   s.cambio 100$ a bcv
 *   s.cambio 100 usdt a bcv
 *   s.cambio 100 bcv a usdt
 *   s.cambio 500 mxn a usd
 *   s.cambio 5000 bs a usdt
 */

const { t } = require('../../../utils/i18n.js');
const { convertCurrency, parseCurrencyExpression } = require('../../../models/CurrencyModel.js');
const { renderConversion } = require('../../../views/currencyViews.js');

async function run(messages, args) {
    const { message } = messages;
    const locale = message?.locale || 'es';

    const cleanArgs = (args || []).filter(a => a !== null && a !== undefined && String(a).trim() !== '');
    if (cleanArgs.length === 0) {
        return t(locale, 'currency.err_parse');
    }

    const rawText = cleanArgs.join(' ');
    const parsed = parseCurrencyExpression(rawText);

    if (!parsed) {
        return t(locale, 'currency.err_parse');
    }

    try {
        const result = await convertCurrency(parsed);
        return renderConversion(result, locale);
    } catch (error) {
        console.error('❌ Error en conversión de divisas:', error.message);
        return t(locale, 'currency.err_generic', { error: error.message });
    }
}

run.alias = {
    'convertir': { 'args': '' },
    'conv': { 'args': '' },
    'divisa': { 'args': '' },
    'divisas': { 'args': '' },
    'fx': { 'args': '' },
    'tasa': { 'args': '' }
};

run.flags = ['currency_conversion'];

run.description = {
    header: 'Convierte montos entre BCV, Binance P2P (USDT), bolívares, divisas internacionales y cripto',
    body: 'Calcula de forma rápida y concisa conversiones entre monedas locales (MXN, COP, CLP, ARS, PEN, BRL, EUR, USD, etc.), tasas de Venezuela (BCV oficial y Binance P2P USDT) y criptomonedas (BTC, ETH, SOL, etc.).\n\n**Opciones / Flags:**\n- `-buy` / `-sell` : Usa tasa de compra o venta en Binance P2P (Default: Venta).\n\n**Ejemplos:**\n- `s.cambio 100$ a bcv` (Dólares a bolívares BCV)\n- `s.cambio 100 usdt a bcv` (USDT de Binance a dólares BCV y bolívares)\n- `s.cambio 100 bcv a usdt` (Dólares BCV a USDT en Binance)\n- `s.cambio 500 mxn a usd` (Pesos mexicanos a dólares)\n- `s.cambio 5000 bs a usdt` (Bolívares a USDT)\n- `s.cambio 0.05 btc a usd` (Cripto a fiat)',
    usage: 's.cambio <monto> <origen> [a] <destino> [-buy|-sell]\nEj: s.cambio 100$ a bcv\ns.cambio 100 usdt a bcv\ns.cambio 500 mxn a usd'
};

module.exports = { run };
