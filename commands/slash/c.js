const { SlashCommandBuilder } = require("discord.js");
const compareChatCommand = require("../chat/osu/c.js");
const { addUsuarioOption, addModoOption, addServidorOption, parseOsuSlashArgs, wrapSlashMessage } = require("../utils/slashUtils.js");

const data = new SlashCommandBuilder()
    .setName("c")
    .setDescription("Compara tus scores (o las de otro usuario) en el último mapa enviado en el canal o en uno específico")
    .addStringOption(addUsuarioOption)
    .addStringOption(option =>
        option.setName("map")
            .setDescription("ID o URL del beatmap de osu!")
            .setRequired(false)
    )
    .addStringOption(addModoOption)
    .addStringOption(addServidorOption)
    .addIntegerOption(option =>
        option.setName("index")
            .setDescription("Índice de la score específica a mostrar (ej: 1 para la mejor)")
            .setRequired(false)
            .setMinValue(1)
    )
    .addIntegerOption(option =>
        option.setName("page")
            .setDescription("Página de la lista de puntuaciones a mostrar")
            .setRequired(false)
            .setMinValue(1)
    )
    .addStringOption(option =>
        option.setName("mods")
            .setDescription("Filtrar por combinación exacta de mods (ej: HDDT). NM para no mod.")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("mods_include")
            .setDescription("Filtrar por jugadas que contengan estos mods (ej: HR)")
            .setRequired(false)
    )
    .addIntegerOption(option =>
        option.setName("min_pp")
            .setDescription("Mostrar solo jugadas con esta cantidad o más de PP")
            .setRequired(false)
            .setMinValue(0)
    )
    .addBooleanOption(option =>
        option.setName("pass")
            .setDescription("¿Mostrar únicamente jugadas aprobadas (sin fails)?")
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

    const mapa = interaction.options.getString("map");
    const index = interaction.options.getInteger("index");
    const pagina = interaction.options.getInteger("page");
    const modsExactos = interaction.options.getString("mods");
    const modsContiene = interaction.options.getString("mods_include");
    const umbralPp = interaction.options.getInteger("min_pp");
    const passOnly = interaction.options.getBoolean("pass");
    const scoring = interaction.options.getString("scoring");

    if (mapa) {
        args.push(mapa);
    }
    if (index) {
        args.push(`-i${index}`);
    }
    if (pagina) {
        args.push(`-p${pagina}`);
    }
    if (modsExactos) {
        args.push("-m", modsExactos);
    }
    if (modsContiene) {
        args.push("-mx", modsContiene);
    }
    if (umbralPp !== null && umbralPp !== undefined) {
        args.push("-g", umbralPp.toString());
    }
    if (passOnly) {
        args.push("-pass");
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

    const result = await compareChatCommand.run(messages, args);

    if (result) {
        // Si el comando devolvió una respuesta simple (como un string con error)
        if (typeof result === "string") {
            await interaction.editReply({ content: result });
        } else {
            await interaction.editReply(result);
        }
    }

    return true; // Auto-gestionado
}

run.description = "Compara tus scores (o las de otro usuario) en el último mapa enviado en el canal";

module.exports = { data, run, description: run.description };
