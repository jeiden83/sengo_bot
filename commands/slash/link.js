const { SlashCommandBuilder } = require("discord.js");
const linkChatCommand = require("../chat/osu/link.js");
const { addModoOption, addServidorOption, parseOsuSlashArgs } = require("../utils/slashUtils.js");

const data = new SlashCommandBuilder()
    .setName("link")
    .setDescription("Vincula o desvincula tu cuenta de discord con un usuario de osu!")
    .addStringOption(option =>
        option.setName("user")
            .setDescription("Usuario/UID (para osu!droid) o escribe 'unlink'/'desvincular' para desvincular")
            .setRequired(false)
    )
    .addStringOption(addModoOption)
    .addStringOption(addServidorOption)
    .addBooleanOption(option =>
        option.setName("default")
            .setDescription("Guardar el servidor seleccionado como tu servidor predeterminado")
            .setRequired(false)
    );

if (typeof data.setIntegrationTypes === "function") {
    data.setIntegrationTypes([0, 1]);
}
if (typeof data.setContexts === "function") {
    data.setContexts([0, 1, 2]);
}

async function run(interaction, res) {
    const { args, messages } = parseOsuSlashArgs(interaction, res);
    if (interaction.options.getBoolean("default")) {
        args.push("-default");
    }
    messages.isSlash = true;
    const result = await linkChatCommand.run(messages, args);
    return result || true;
}

run.description = "Vincula o desvincula tu cuenta de discord con un usuario de osu!";
run.noDefer = true;

module.exports = { data, run, description: run.description };