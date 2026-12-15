const { SlashCommandBuilder } = require("discord.js");
const globalChatCommand = require("../chat/osu/global.js");
const { addModoOption, addServidorOption, parseOsuSlashArgs, createSlashMessagesContext } = require("../utils/slashUtils.js");

const data = new SlashCommandBuilder()
    .setName("global")
    .setDescription("Muestra el ranking global de osu!, ranking de amigos o top plays globales")
    .addStringOption(addModoOption)
    .addStringOption(addServidorOption)
    .addStringOption(option =>
        option.setName("vista")
            .setDescription("Tipo de tabla global a mostrar")
            .setRequired(false)
            .addChoices(
                { name: "Ranking Global (PP)", value: "global" },
                { name: "Ranking de Amigos (-friends)", value: "friends" },
                { name: "Top Plays Globales (-plays)", value: "plays" }
            )
    )
    .addStringOption(option =>
        option.setName("amigos_usuario")
            .setDescription("Usuario vinculado cuyo ranking de amigos consultar (opcional)")
            .setRequired(false)
    )
    .addIntegerOption(option =>
        option.setName("page")
            .setDescription("Página del ranking a mostrar")
            .setRequired(false)
            .setMinValue(1)
    );

if (typeof data.setIntegrationTypes === "function") {
    data.setIntegrationTypes([0, 1]);
}
if (typeof data.setContexts === "function") {
    data.setContexts([0, 1, 2]);
}

async function run(interaction, res) {
    const { args } = parseOsuSlashArgs(interaction, res);

    const vista = interaction.options.getString("vista");
    const amigosUsuario = interaction.options.getString("amigos_usuario");
    const page = interaction.options.getInteger("page");

    if (vista === "plays") {
        args.push("-plays");
    } else if (vista === "friends" || amigosUsuario) {
        if (amigosUsuario) {
            args.push("-friends", amigosUsuario);
        } else {
            args.push("-friends");
        }
    }

    if (page) {
        args.push(`-p${page}`);
    }

    const messages = createSlashMessagesContext(interaction, res);
    const result = await globalChatCommand.run(messages, args);

    if (result && typeof result === 'string') {
        await interaction.editReply(result);
    }

    return result || true;
}

run.description = "Muestra el ranking global de osu!, ranking de amigos o top plays globales";

module.exports = { data, run, description: run.description };
