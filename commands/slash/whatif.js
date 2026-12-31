const { SlashCommandBuilder } = require("discord.js");
const whatifChatCommand = require("../chat/osu/whatif.js");
const { addUsuarioOption, addModoOption, createSlashMessagesContext } = require("../utils/slashUtils.js");

const data = new SlashCommandBuilder()
    .setName("whatif")
    .setDescription("Simula cuánto PP y rango aproximado ganarías con una nueva jugada de X pp")
    .addNumberOption(option =>
        option.setName("pp")
            .setDescription("Cantidad de PP de la jugada hipotética (ej: 400)")
            .setRequired(true)
            .setMinValue(1)
            .setMaxValue(100000)
    )
    .addStringOption(addUsuarioOption)
    .addStringOption(addModoOption)
    .addStringOption(option =>
        option.setName("servidor")
            .setDescription("Servidor de osu! (Bancho por defecto o osu!droid)")
            .setRequired(false)
            .addChoices(
                { name: "Bancho (Oficial)", value: "bancho" },
                { name: "osu!droid", value: "droid" }
            )
    )
    .addStringOption(option =>
        option.setName("cliente")
            .setDescription("Modalidad de puntuación (Classic/Stable o Lazer)")
            .setRequired(false)
            .addChoices(
                { name: "Classic / Stable", value: "stable" },
                { name: "Lazer", value: "lazer" }
            )
    );

if (typeof data.setIntegrationTypes === "function") {
    data.setIntegrationTypes([0, 1]);
}
if (typeof data.setContexts === "function") {
    data.setContexts([0, 1, 2]);
}

async function run(interaction, res) {
    const pp = interaction.options.getNumber("pp");
    const usuario = interaction.options.getString("user");
    const modo = interaction.options.getString("mode");
    const servidor = interaction.options.getString("servidor");
    const cliente = interaction.options.getString("cliente");

    const args = [`${pp}pp`];
    if (usuario) args.push(usuario);
    if (modo) args.push(`-${modo}`);
    if (servidor) args.push(`-${servidor}`);
    if (cliente) args.push(`-${cliente}`);

    const messages = createSlashMessagesContext(interaction, res);
    const result = await whatifChatCommand.run(messages, args);
    return result || true;
}

module.exports = {
    data,
    run,
    description: whatifChatCommand.run.description
};
