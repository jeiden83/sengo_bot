const { SlashCommandBuilder } = require("discord.js");
const rsChatCommand = require("../chat/osu/rs.js");
const { addUsuarioOption, addModoOption, addServidorOption, parseOsuSlashArgs, wrapSlashMessage } = require("../utils/slashUtils.js");

const data = new SlashCommandBuilder()
    .setName("rs")
    .setDescription("Muestra la jugada reciente de un usuario")
    .addStringOption(addUsuarioOption)
    .addStringOption(addModoOption)
    .addStringOption(addServidorOption)
    .addIntegerOption(option =>
        option.setName("index")
            .setDescription("Índice de la jugada reciente a mostrar (ej: 1 para la última, 2 para la penúltima)")
            .setRequired(false)
            .setMinValue(1)
            .setMaxValue(100)
    )
    .addBooleanOption(option =>
        option.setName("list")
            .setDescription("¿Mostrar una lista paginada de las jugadas más recientes?")
            .setRequired(false)
    )
    .addBooleanOption(option =>
        option.setName("best")
            .setDescription("¿Ordenar las jugadas recientes por PP y mostrar la mejor?")
            .setRequired(false)
    )
    .addBooleanOption(option =>
        option.setName("rework")
            .setDescription("¿Evaluar la jugada reciente bajo el sistema de Rework (PP por estilo)?")
            .setRequired(false)
    )
    .addBooleanOption(option =>
        option.setName("pass")
            .setDescription("¿Mostrar únicamente jugadas aprobadas (sin fails)?")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("query")
            .setDescription("Filtrar por título, artista, dificultad o mapper (-?)")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("mods")
            .setDescription("Filtrar por mods exactos (ej: HDHR, NM) (-m)")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("sr")
            .setDescription("Filtrar por estrellas (ej: >6, <=7.5) (-sr)")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("scoring")
            .setDescription("Forzar estilo de puntuación (classic/stable o lazer)")
            .setRequired(false)
            .addChoices(
                { name: "Stable / Classic", value: "stable" },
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
    const { args, messages } = parseOsuSlashArgs(interaction, res);

    const index = interaction.options.getInteger("index");
    const lista = interaction.options.getBoolean("list");
    const mejor = interaction.options.getBoolean("best");
    const rework = interaction.options.getBoolean("rework");
    const passOnly = interaction.options.getBoolean("pass");
    const query = interaction.options.getString("query");
    const mods = interaction.options.getString("mods");
    const sr = interaction.options.getString("sr");
    const scoring = interaction.options.getString("scoring");

    if (index) {
        args.push(`-i${index}`);
    }
    if (lista) {
        args.push("-l");
    }
    if (mejor) {
        args.push("-b");
    }
    if (rework) {
        args.push("-rework");
    }
    if (passOnly) {
        args.push("-pass");
    }
    if (query) {
        args.push("-?", query);
    }
    if (mods) {
        args.push("-m", mods);
    }
    if (sr) {
        args.push("-sr", sr);
    }
    if (scoring === "stable") {
        args.push("-stable");
    } else if (scoring === "lazer") {
        args.push("-lazer");
    }

    messages.interaction = interaction;

    // Redirigimos el canal de envío virtual a la interacción deferida asegurando el proxy envoltorio
    messages.message.channel.send = async (options) => {
        const msg = await interaction.editReply(options);
        return wrapSlashMessage(msg, interaction, false);
    };

    const result = await rsChatCommand.run(messages, args);
    if (result) {
        if (typeof result === "string") {
            await interaction.editReply({ content: result });
        } else {
            await interaction.editReply(result);
        }
    }
    return true;
}

run.description = "Muestra la jugada reciente de un usuario";

module.exports = { data, run, description: run.description };
