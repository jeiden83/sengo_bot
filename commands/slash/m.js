const { SlashCommandBuilder } = require("discord.js");
const mapChatCommand = require("../chat/osu/m.js");
const { createSlashMessagesContext, addModoOption, addServidorOption } = require("../utils/slashUtils.js");

const data = new SlashCommandBuilder()
    .setName("m")
    .setDescription("Muestra detalles, estadísticas y valores de PP de un beatmap")
    .addStringOption(option =>
        option.setName("map")
            .setDescription("ID o URL del beatmap de osu!")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("mods")
            .setDescription("Mods a aplicar (ej: HDHR, DT, FL)")
            .setRequired(false)
    )
    .addStringOption(addModoOption)
    .addStringOption(addServidorOption)
    .addBooleanOption(option =>
        option.setName("mapset")
            .setDescription("¿Mostrar todo el mapset en una lista?")
            .setRequired(false)
    );

if (typeof data.setIntegrationTypes === "function") {
    data.setIntegrationTypes([0, 1]);
}
if (typeof data.setContexts === "function") {
    data.setContexts([0, 1, 2]);
}

async function run(interaction, res) {
    const mapa = interaction.options.getString("map");
    const mods = interaction.options.getString("mods");
    const modo = interaction.options.getString("mode");
    const servidor = interaction.options.getString("server");
    const mapset = interaction.options.getBoolean("mapset");

    const args = [];
    if (mapa) args.push(mapa);
    if (mods) {
        // En los comandos de chat, los mods suelen pasarse con un "+" al principio (ej: +HDHR).
        // Agregamos "+" si no está presente para máxima compatibilidad con el parser.
        args.push(mods.startsWith("+") ? mods : `+${mods}`);
    }
    if (modo) args.push(`-${modo}`);
    if (servidor) args.push(`-${servidor}`);
    if (mapset) {
        args.push("-mapset");
    }

    const messages = createSlashMessagesContext(interaction, res);

    const result = await mapChatCommand.run(messages, args);
    return result || true;
}

run.description = "Muestra detalles, estadísticas y valores de PP de un beatmap";

module.exports = { data, run, description: run.description };
