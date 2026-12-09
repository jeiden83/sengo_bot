const { SlashCommandBuilder } = require("discord.js");
const rankedChatCommand = require("../chat/osu/ranked.js");

const data = new SlashCommandBuilder()
    .setName("ranked")
    .setDescription("Muestra las estadísticas de Ranked Play (lazer)")
    .addStringOption(option =>
        option.setName("user")
            .setDescription("Usuario de osu! a consultar")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("scope")
            .setDescription("Clasificación global o del servidor actual")
            .setRequired(false)
            .addChoices(
                { name: "Global (-top)", value: "global" },
                { name: "Guild (-server)", value: "guild" }
            )
    )
    .addStringOption(option =>
        option.setName("guild_id")
            .setDescription("ID de un servidor específico")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("sort")
            .setDescription("Criterio de ordenamiento (por defecto: rating ELO)")
            .setRequired(false)
            .addChoices(
                { name: "Wins (-wins)", value: "wins" },
                { name: "Winrate (-wr)", value: "winrate" },
                { name: "Plays (-plays)", value: "plays" }
            )
    )
    .addIntegerOption(option =>
        option.setName("page")
            .setDescription("Página de la clasificación a mostrar")
            .setRequired(false)
    );

async function run(interaction, res) {
    const user = interaction.options.getString("user");
    const scope = interaction.options.getString("scope");
    const guildId = interaction.options.getString("guild_id");
    const sort = interaction.options.getString("sort");
    const page = interaction.options.getInteger("page");

    const args = [];
    if (user) {
        args.push(user);
    }
    if (scope === "global") {
        args.push("-top");
    } else if (scope === "guild" || guildId) {
        args.push("-server");
        if (guildId) {
            args.push(guildId);
        }
    }
    if (sort === "wins") {
        args.push("-wins");
    } else if (sort === "winrate") {
        args.push("-wr");
    } else if (sort === "plays") {
        args.push("-plays");
    }
    if (page) {
        args.push("-p", page.toString());
    }

    const { createSlashMessagesContext } = require("../utils/slashUtils.js");
    const messages = createSlashMessagesContext(interaction, res);

    const result = await rankedChatCommand.run(messages, args);
    return result || true;
}

run.description = "Muestra las estadísticas de Ranked Play (lazer)";

module.exports = { data, run, description: run.description };
