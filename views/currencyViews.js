/**
 * views/currencyViews.js
 *
 * Capa de presentación (MVC) para los comandos de divisas: cambio, bcv, binance y brecha.
 * Todo el texto visible se resuelve mediante i18n (es / en).
 */

const { EmbedBuilder } = require('discord.js');
const { t } = require('../utils/i18n.js');
const { formatAmount, formatNumber } = require('../models/CurrencyModel.js');

const BCV_NAMES = {
    es: {
        USD: 'USD 🇺🇸',
        EUR: 'EUR 🇪🇺',
        CNY: 'CNY 🇨🇳',
        TRY: 'TRY 🇹🇷',
        RUB: 'RUB 🇷🇺'
    },
    en: {
        USD: 'USD 🇺🇸',
        EUR: 'EUR 🇪🇺',
        CNY: 'CNY 🇨🇳',
        TRY: 'TRY 🇹🇷',
        RUB: 'RUB 🇷🇺'
    }
};

function formatDateByLocale(date, locale = 'es') {
    const d = date instanceof Date ? date : new Date(date);
    return d.toLocaleDateString(locale === 'en' ? 'en-US' : 'es-VE');
}

function formatTradeType(tradeType, locale = 'es') {
    return tradeType === 'BUY'
        ? t(locale, 'currency.trade_buy')
        : t(locale, 'currency.trade_sell');
}

/**
 * Renderiza el resultado de una conversión de divisas de forma rápida y concisa.
 */
function renderConversion(conv, locale = 'es') {
    if (!conv || conv.error) {
        if (conv?.error === 'invalid_amount') {
            return t(locale, 'currency.err_invalid_amount');
        }
        if (conv?.error === 'no_binance_ads') {
            return t(locale, 'currency.err_no_binance_ads', { pair: conv.pair || 'USDT/VES' });
        }
        if (conv?.error === 'unsupported_currency') {
            return t(locale, 'currency.err_unsupported_currency', { from: conv.from || '?', to: conv.to || '?' });
        }
        return t(locale, 'currency.err_parse');
    }

    const fromStr = formatAmount(conv.amount, conv.from, locale);
    const toStr = formatAmount(conv.result, conv.to, locale);

    if (conv.mode === 'bcv_to_ves' || conv.mode === 'ves_to_bcv') {
        const rateStr = `Bs. ${formatNumber(conv.bcvRate, locale)}`;
        const dateStr = formatDateByLocale(conv.bcvDate, locale);
        return t(locale, 'currency.conv_bcv', {
            from: fromStr,
            to: toStr,
            currency: conv.bcvCurrency,
            rate: rateStr,
            date: dateStr
        });
    }

    if (conv.mode === 'usdt_to_ves' || conv.mode === 'ves_to_usdt') {
        const rateStr = `Bs. ${formatNumber(conv.binanceRate, locale)}`;
        return t(locale, 'currency.conv_binance', {
            from: fromStr,
            to: toStr,
            tradeType: formatTradeType(conv.tradeType, locale),
            rate: rateStr
        });
    }

    if (conv.mode === 'usdt_to_bcv') {
        const bsStr = formatAmount(conv.bsAmount, 'VES', locale);
        return t(locale, 'currency.conv_usdt_to_bcv', {
            from: fromStr,
            to: toStr,
            bs: bsStr,
            tradeType: formatTradeType(conv.tradeType, locale),
            binanceRate: `Bs. ${formatNumber(conv.binanceRate, locale)}`,
            bcvCurrency: conv.bcvCurrency,
            bcvRate: `Bs. ${formatNumber(conv.bcvRate, locale)}`
        });
    }

    if (conv.mode === 'bcv_to_usdt') {
        const bsStr = formatAmount(conv.bsAmount, 'VES', locale);
        return t(locale, 'currency.conv_bcv_to_usdt', {
            from: fromStr,
            to: toStr,
            bs: bsStr,
            bcvCurrency: conv.bcvCurrency,
            bcvRate: `Bs. ${formatNumber(conv.bcvRate, locale)}`,
            tradeType: formatTradeType(conv.tradeType, locale),
            binanceRate: `Bs. ${formatNumber(conv.binanceRate, locale)}`
        });
    }

    if (conv.mode === 'fiat_to_bcv' || conv.mode === 'ves_to_fiat') {
        const usdStr = formatAmount(conv.usdEquivalent, 'USD', locale);
        return t(locale, 'currency.conv_via_bcv', {
            from: fromStr,
            to: toStr,
            usd: usdStr,
            bcvRate: `Bs. ${formatNumber(conv.bcvRate, locale)}`
        });
    }

    // Conversión genérica Fiat <-> Fiat / Cripto
    const unitDecimals = conv.unitRate < 0.1 ? 4 : 2;
    const invRate = conv.unitRate > 0 ? 1 / conv.unitRate : 0;
    const invDecimals = invRate < 0.1 ? 4 : 2;
    const rateLine = conv.unitRate >= 1
        ? `1 ${conv.from} = ${formatNumber(conv.unitRate, locale, unitDecimals)} ${conv.to}`
        : `1 ${conv.from} = ${formatNumber(conv.unitRate, locale, unitDecimals)} ${conv.to} • 1 ${conv.to} = ${formatNumber(invRate, locale, invDecimals)} ${conv.from}`;

    return t(locale, 'currency.conv_generic', {
        from: fromStr,
        to: toStr,
        rateLine
    });
}

/**
 * Renderiza la consulta simple de tasa oficial BCV.
 */
function renderBcvRate(bcvData, currencyCode = 'USD', locale = 'es') {
    const rateValue = bcvData.rawStrings?.[currencyCode] || formatNumber(bcvData.rates[currencyCode], locale);
    const label = (BCV_NAMES[locale] || BCV_NAMES.es)[currencyCode] || currencyCode;
    const dateStr = formatDateByLocale(bcvData.date, locale);

    return t(locale, 'currency.bcv_rate', {
        value: rateValue,
        currency: label,
        date: dateStr
    });
}

/**
 * Renderiza la consulta de tasa Binance P2P (texto plano o Embed detallado).
 */
function renderBinanceRate({
    result,
    matchedNames = [],
    sendEmbed = false,
    message,
    locale = 'es'
}) {
    const formatBinanceVal = (val, fiat) => {
        const num = parseFloat(val);
        if (isNaN(num)) return String(val);
        return formatAmount(num, fiat, locale);
    };

    const tradeLabel = formatTradeType(result.tradeType, locale);
    const methodsText = matchedNames.length > 0 ? matchedNames.join(', ') : t(locale, 'currency.binance_all_methods');
    const verifiedText = result.verifiedFilter === 'verified'
        ? t(locale, 'currency.binance_verified_only')
        : (result.verifiedFilter === 'unverified'
            ? t(locale, 'currency.binance_unverified_only')
            : t(locale, 'currency.binance_all_verified'));
    const fallbackNote = result.usedFallback ? ` ${t(locale, 'currency.binance_fallback')}` : '';
    const avgFormatted = formatBinanceVal(result.average, result.fiat);
    const amountFormatted = result.amount ? formatBinanceVal(result.amount, result.fiat) : t(locale, 'currency.binance_any_amount');

    if (!sendEmbed) {
        return t(locale, 'currency.binance_text', {
            average: avgFormatted,
            crypto: result.crypto,
            tradeType: tradeLabel,
            amount: amountFormatted,
            methods: methodsText,
            verified: verifiedText,
            fallback: fallbackNote
        });
    }

    const roleColor = message?.member?.roles?.highest?.color || '#F0B90B';
    const embed = new EmbedBuilder()
        .setAuthor({
            name: t(locale, 'currency.binance_embed_author'),
            iconURL: 'https://jeiden.s-ul.eu/3ssHl9Gd'
        })
        .setColor(roleColor)
        .setThumbnail('https://jeiden.s-ul.eu/3ssHl9Gd')
        .setDescription(t(locale, 'currency.binance_embed_desc'))
        .addFields(
            {
                name: t(locale, 'currency.binance_field_avg'),
                value: `\`\`\`ansi\n\u001b[1;33m${avgFormatted}\u001b[0m / \u001b[1;32m${result.crypto}\u001b[0m\n\`\`\``,
                inline: false
            },
            {
                name: t(locale, 'currency.binance_field_filters'),
                value: [
                    `• **${t(locale, 'currency.binance_lbl_op')}:** ${tradeLabel}`,
                    `• **${t(locale, 'currency.binance_lbl_pair')}:** \`${result.crypto}/${result.fiat}\``,
                    `• **${t(locale, 'currency.binance_lbl_amount')}:** \`${amountFormatted}\``,
                    `• **${t(locale, 'currency.binance_lbl_methods')}:** \`${methodsText}\``,
                    `• **${t(locale, 'currency.binance_lbl_filter')}:** \`${verifiedText}\`${fallbackNote}`
                ].join('\n'),
                inline: false
            }
        );

    if (message?.author) {
        embed.setFooter({
            text: t(locale, 'currency.binance_footer', { user: message.author.username }),
            iconURL: message.author.displayAvatarURL({ dynamic: true, size: 512 })
        });
    }
    embed.setTimestamp();

    return { embeds: [embed] };
}

/**
 * Renderiza la brecha cambiaria entre Binance P2P y BCV.
 */
function renderBrecha({ bcvPrice, binancePrice, brecha, porcentaje, locale = 'es' }) {
    return t(locale, 'currency.brecha_text', {
        brecha: formatNumber(brecha, locale),
        porcentaje: formatNumber(porcentaje, locale),
        bcv: formatNumber(bcvPrice, locale),
        usdt: formatNumber(binancePrice, locale)
    });
}

module.exports = {
    renderConversion,
    renderBcvRate,
    renderBinanceRate,
    renderBrecha
};
