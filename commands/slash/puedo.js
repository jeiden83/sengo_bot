const { SlashCommandBuilder } = require("discord.js");
const puedoChatCommand = require("../chat/osu/puedo.js");
const { createSlashMessagesContext, addModoOption, addServidorOption } = require("../utils/slashUtils.js");

const data = new SlashCommandBuilder()
    .setName("puedo")
    .setDescription("Determina si te puedes pasar o fcear un mapa analizando tus habilidades e historial.")
    .addStringOption(option =>
        option.setName("map")
            .setDescription("Link o ID del mapa (ej: https://osu.ppy.sh/b/123456)")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("mods")
            .setDescription("Mods opcionales (ej: HDDT, HR, EZ)")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("user")
            .setDescription("Usuario de osu! a evaluar (por defecto tu cuenta vinculada)")
            .setRequired(false)
    )
    .addStringOption(addModoOption)
    .addStringOption(addServidorOption);

if (typeof data.setIntegrationTypes === "function") {
    data.setIntegrationTypes([0, 1]);
}
if (typeof data.setContexts === "function") {
    data.setContexts([0, 1, 2]);
}

async function run(interaction, res) {
    const messages = createSlashMessagesContext(interaction, res);
    const args = [];

    const mapa = interaction.options.getString("map");
    if (mapa) args.push(mapa);

    const mods = interaction.options.getString("mods");
    if (mods) {
        const cleanMods = mods.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
        if (cleanMods) args.push(`+${cleanMods}`);
    }

    const usuario = interaction.options.getString("user");
    if (usuario) args.push(usuario);

    const modo = interaction.options.getString("mode");
    if (modo) args.push("-modo", modo);

    const servidor = interaction.options.getString("server");
    if (servidor) args.push(`-${servidor}`);

    const result = await puedoChatCommand.run(messages, args);
    return result || true;
}

run.description = "Determina si te puedes pasar o fcear un beatmap analizando tus skills, historial y cinemática.";

module.exports = { data, run, description: run.description };
