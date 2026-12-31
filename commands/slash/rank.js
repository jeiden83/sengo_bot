const { SlashCommandBuilder } = require("discord.js");
const rankChatCommand = require("../chat/osu/rank.js");
const { addUsuarioOption, addModoOption, createSlashMessagesContext } = require("../utils/slashUtils.js");

const data = new SlashCommandBuilder()
    .setName("rank")
    .setDescription("Calcula cuánto PP y qué jugadas necesitas para alcanzar un rango objetivo")
    .addStringOption(option =>
        option.setName("rango")
            .setDescription("Rango objetivo (ej: 10000, #50, 10k)")
            .setRequired(true)
    )
    .addStringOption(option =>
        option.setName("pais")
            .setDescription("Código ISO de país para meta nacional (ej: VE, ES, CL, MX)")
            .setRequired(false)
            .setMaxLength(2)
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
    );

if (typeof data.setIntegrationTypes === "function") {
    data.setIntegrationTypes([0, 1]);
}
if (typeof data.setContexts === "function") {
    data.setContexts([0, 1, 2]);
}

async function run(interaction, res) {
    const rango = interaction.options.getString("rango");
    const pais = interaction.options.getString("pais");
    const usuario = interaction.options.getString("user");
    const modo = interaction.options.getString("mode");
    const servidor = interaction.options.getString("servidor");

    const args = [rango];
    if (pais) args.push("-pais", pais.toUpperCase());
    if (usuario) args.push(usuario);
    if (modo) args.push(`-${modo}`);
    if (servidor) args.push(`-${servidor}`);

    const messages = createSlashMessagesContext(interaction, res);
    const result = await rankChatCommand.run(messages, args);
    return result || true;
}

module.exports = {
    data,
    run,
    description: rankChatCommand.run.description
};
