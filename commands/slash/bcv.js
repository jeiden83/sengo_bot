const { SlashCommandBuilder } = require("discord.js");
const bcvChatCommand = require("../chat/utils/bcv.js");

const data = new SlashCommandBuilder()
    .setName("bcv")
    .setDescription("Consulta la tasa oficial de cambio del Banco Central de Venezuela")
    .addStringOption(option =>
        option.setName("currency")
            .setDescription("Moneda a consultar (Por defecto: Dólar)")
            .setRequired(false)
            .addChoices(
                { name: "Dólar (USD) 🇺🇸", value: "dolar" },
                { name: "Euro (EUR) 🇪🇺", value: "euro" },
                { name: "Yuan (CNY) 🇨🇳", value: "yuan" },
                { name: "Lira (TRY) 🇹🇷", value: "lira" },
                { name: "Rublo (RUB) 🇷🇺", value: "rublo" }
            )
    )
    .addNumberOption(option =>
        option.setName("amount")
            .setDescription("Monto opcional a convertir a bolívares BCV (Ej: 100)")
            .setRequired(false)
            .setMinValue(0.000001)
    );

async function run(interaction, res) {
    const { createSlashMessagesContext } = require("../utils/slashUtils.js");
    const messages = createSlashMessagesContext(interaction, res);

    const moneda = interaction.options.getString("currency") || "dolar";
    const amount = interaction.options.getNumber("amount");
    const args = amount !== null ? [String(amount), moneda] : [moneda];

    const result = await bcvChatCommand.run(messages, args);

    if (result) {
        await interaction.editReply(result);
    }
    return true;
}

run.description = "Consulta la tasa oficial de cambio del Banco Central de Venezuela";

module.exports = { data, run, description: run.description };
