const { SlashCommandBuilder } = require("discord.js");
const cambioChatCommand = require("../chat/utils/cambio.js");

const data = new SlashCommandBuilder()
    .setName("cambio")
    .setDescription("Convierte montos entre BCV, Binance P2P (USDT), bolívares, divisas y cripto")
    .addNumberOption(option =>
        option.setName("amount")
            .setDescription("Monto a convertir (Ej: 100)")
            .setRequired(true)
            .setMinValue(0.000001)
    )
    .addStringOption(option =>
        option.setName("from")
            .setDescription("Moneda origen (Ej: USD, USDT, BCV, VES, MXN, COP, EUR, BTC)")
            .setRequired(true)
    )
    .addStringOption(option =>
        option.setName("to")
            .setDescription("Moneda destino (Ej: BCV, VES, USDT, USD, MXN, COP, EUR)")
            .setRequired(true)
    )
    .addStringOption(option =>
        option.setName("type")
            .setDescription("Operación de Binance P2P si aplica (Por defecto: Venta)")
            .setRequired(false)
            .addChoices(
                { name: "Venta 🔴", value: "sell" },
                { name: "Compra 🟢", value: "buy" }
            )
    );

async function run(interaction, res) {
    const { createSlashMessagesContext } = require("../utils/slashUtils.js");
    const messages = createSlashMessagesContext(interaction, res);

    const amount = interaction.options.getNumber("amount");
    const from = interaction.options.getString("from");
    const to = interaction.options.getString("to");
    const type = interaction.options.getString("type");

    const args = [String(amount), from, "a", to];
    if (type === "buy") args.push("-buy");
    if (type === "sell") args.push("-sell");

    const result = await cambioChatCommand.run(messages, args);

    if (result) {
        await interaction.editReply(result);
    }
    return true;
}

run.description = "Convierte montos entre BCV, Binance P2P (USDT), bolívares, divisas y cripto";

module.exports = { data, run, description: run.description };
