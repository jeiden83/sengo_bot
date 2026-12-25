const { t } = require('../../../utils/i18n.js');
const { getBcvRates, getBinanceP2PRate } = require('../../../models/CurrencyModel.js');
const { renderBrecha } = require('../../../views/currencyViews.js');

async function run(messages) {
    const { message } = messages;
    const locale = message?.locale || 'es';

    try {
        const [bcvData, p2p] = await Promise.all([
            getBcvRates(),
            getBinanceP2PRate({ crypto: 'USDT', fiat: 'VES', tradeType: 'SELL' })
        ]);

        if (!p2p) {
            return t(locale, 'currency.err_no_binance_ads', { pair: 'USDT/VES' });
        }

        const bcvPrice = bcvData.rates.USD;
        const binancePrice = p2p.average;
        const brecha = binancePrice - bcvPrice;
        const porcentaje = bcvPrice > 0 ? ((binancePrice - bcvPrice) / bcvPrice) * 100 : 0;

        return renderBrecha({ bcvPrice, binancePrice, brecha, porcentaje, locale });
    } catch (error) {
        console.error('❌ Error al calcular la brecha:', error.message);
        return t(locale, 'currency.brecha_error', { error: error.message });
    }
}

run.description = {
    header: 'Calcula la brecha cambiaria en Venezuela',
    body: 'Compara la tasa oficial del Dólar estadounidense del Banco Central de Venezuela (BCV) con el promedio del mercado de Binance P2P (USDT/VES) para mostrar la diferencia en bolívares.',
    usage: 's.brecha'
};

module.exports = { run };
