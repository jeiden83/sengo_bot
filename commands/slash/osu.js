const { SlashCommandBuilder } = require("discord.js");
const osuChatCommand = require("../chat/osu/osu.js");
const { addUsuarioOption, addModoOption, addServidorOption, parseOsuSlashArgs } = require("../utils/slashUtils.js");

const data = new SlashCommandBuilder()
    .setName("osu")
    .setDescription("Muestra el perfil de un usuario en osu!")
    .addStringOption(addUsuarioOption)
    .addStringOption(addModoOption)
    .addStringOption(addServidorOption)
    .addBooleanOption(option =>
        option.setName("average")
            .setDescription("Muestra las estadísticas y promedios de las 200 mejores jugadas")
    )
    .addBooleanOption(option =>
        option.setName("detailed")
            .setDescription("Muestra el perfil detallado incluyendo estadísticas extendidas e insignias (-d)")
    );

if (typeof data.setIntegrationTypes === "function") {
    data.setIntegrationTypes([0, 1]);
}
if (typeof data.setContexts === "function") {
    data.setContexts([0, 1, 2]);
}

async function run(interaction, res) {
    const { args, messages } = parseOsuSlashArgs(interaction, res);
    if (interaction.options.getBoolean("detailed")) {
        args.push("-d");
    }
    const result = await osuChatCommand.run(messages, args);
    return result || true;
}

run.description = "Muestra el perfil de un usuario en osu!";

module.exports = { data, run, description: run.description };
