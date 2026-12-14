const { SlashCommandBuilder } = require("discord.js");
const snipesChatCommand = require("../chat/osu/snipes.js");
const { addUsuarioOption, addModoOption, parseOsuSlashArgs } = require("../utils/slashUtils.js");

const data = new SlashCommandBuilder()
    .setName("snipes")
    .setDescription("Muestra estadísticas de tops nacionales (#1) en osu!std de un usuario")
    .addStringOption(addUsuarioOption)
    .addStringOption(addModoOption)
    .addStringOption(option =>
        option.setName("view")
            .setDescription("Vista a mostrar (detallado, némesis, top jugadas o ranking nacional)")
            .setRequired(false)
            .addChoices(
                { name: "Detailed (-d)", value: "detailed" },
                { name: "Nemesis (-nemesis)", value: "nemesis" },
                { name: "Top plays (-top)", value: "top" },
                { name: "Country ranking (-nacional)", value: "country" }
            )
    )
    .addStringOption(option =>
        option.setName("sr")
            .setDescription("Filtra por Star Rating (ej: >5, >=5.5, <7, =5)")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("country")
            .setDescription("Código de país de 2 letras (ej: MX, VE, CL)")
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
    
    const view = interaction.options.getString("view");
    if (view === "detailed") {
        args.push("-d");
    } else if (view === "nemesis") {
        args.push("-nemesis");
    } else if (view === "top") {
        args.push("-top");
    } else if (view === "country") {
        args.push("-nacional");
    }

    const country = interaction.options.getString("country");
    if (country) {
        args.push("-pais", country);
    }

    const sr = interaction.options.getString("sr");
    if (sr) {
        args.push("-sr", sr);
    }

    const result = await snipesChatCommand.run(messages, args);
    return result || true;
}

run.description = "Muestra estadísticas de tops nacionales (#1) en osu!std de un usuario";

module.exports = { data, run, description: run.description };
