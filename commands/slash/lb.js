const { SlashCommandBuilder } = require("discord.js");
const lbChatCommand = require("../chat/osu/lb.js");
const { addModoOption, addServidorOption, parseOsuSlashArgs, wrapSlashMessage } = require("../utils/slashUtils.js");

const data = new SlashCommandBuilder()
    .setName("lb")
    .setDescription("Muestra la tabla de clasificación (leaderboard) de osu! en el último mapa enviado")
    .addStringOption(addModoOption)
    .addStringOption(addServidorOption)
    .addStringOption(option =>
        option.setName("map")
            .setDescription("ID o URL del beatmap de osu!")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("country")
            .setDescription("Filtrar por código de país (ej: CL, VE). Escribe SELF para autodetectar tu país.")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("friends")
            .setDescription("Ranking de amigos o del servidor (escribe SELF para el servidor actual, o un usuario)")
            .setRequired(false)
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

    const map = interaction.options.getString("map");
    const country = interaction.options.getString("country");
    const friends = interaction.options.getString("friends");
    const page = interaction.options.getInteger("page");
    const mods = interaction.options.getString("mods");
    const modsInclude = interaction.options.getString("mods_include");
    const scoring = interaction.options.getString("scoring");

    if (map) {
        args.push(map);
    }
    if (country !== null && country !== undefined) {
        args.push("-pais", country);
    }
    if (friends !== null && friends !== undefined) {
        if (friends.trim().toUpperCase() === "SELF") {
            args.push("-friends");
        } else {
            args.push("-friends", friends);
        }
    }
    if (page) {
        args.push(`-p${page}`);
    }
    if (mods) {
        args.push("-m", mods);
    }
    if (modsInclude) {
        args.push("-mx", modsInclude);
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

    const result = await lbChatCommand.run(messages, args);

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

run.description = "Muestra la tabla de clasificación (leaderboard) de osu! en el último mapa enviado";

module.exports = { data, run, description: run.description };
