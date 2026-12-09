const { SlashCommandBuilder } = require("discord.js");
const topChatCommand = require("../chat/osu/top.js");
const { addUsuarioOption, addModoOption, addServidorOption, parseOsuSlashArgs, wrapSlashMessage } = require("../utils/slashUtils.js");

const data = new SlashCommandBuilder()
    .setName("top")
    .setDescription("Muestra las mejores jugadas de un usuario en osu!")
    .addStringOption(addUsuarioOption)
    .addStringOption(addModoOption)
    .addStringOption(addServidorOption)
    .addIntegerOption(option =>
        option.setName("index")
            .setDescription("Índice de la jugada específica a mostrar (ej: 1 para la mejor)")
            .setRequired(false)
            .setMinValue(1)
            .setMaxValue(100)
    )
    .addStringOption(option =>
        option.setName("search")
            .setDescription("Filtrar por título, artista o dificultad del mapa")
            .setRequired(false)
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
    .addStringOption(option =>
        option.setName("sort")
            .setDescription("Criterio de ordenamiento alternativo para las jugadas")
            .setRequired(false)
            .addChoices(
                { name: "Recent (-r)", value: "recent" },
                { name: "Combo (-c)", value: "combo" },
                { name: "Accuracy (-acc)", value: "acc" },
                { name: "BPM (-bpm)", value: "bpm" },
                { name: "Circle Size / CS (-cs)", value: "cs" },
                { name: "Approach Rate / AR (-ar)", value: "ar" },
                { name: "Overall Difficulty / OD (-od)", value: "od" },
                { name: "HP Drain (-hp)", value: "hp" },
                { name: "Length (-len)", value: "length" }
            )
    )
    .addBooleanOption(option =>
        option.setName("nochoke")
            .setDescription("¿Mostrar el top de PP recalculado como si todas las jugadas fueran Full Combo?")
            .setRequired(false)
    )
    .addBooleanOption(option =>
        option.setName("reverse")
            .setDescription("¿Invertir el orden de la lista? (ej: menor a mayor)")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("sr")
            .setDescription("Filtra por Star Rating (ej: >5, >=5.5, <7, =5)")
            .setRequired(false)
    );

async function run(interaction, res) {
    const { args, messages } = parseOsuSlashArgs(interaction, res);

    const index = interaction.options.getInteger("index");
    const search = interaction.options.getString("search");
    const mods = interaction.options.getString("mods");
    const modsInclude = interaction.options.getString("mods_include");
    const minPp = interaction.options.getInteger("min_pp");
    const sort = interaction.options.getString("sort");
    const nochoke = interaction.options.getBoolean("nochoke");
    const reverse = interaction.options.getBoolean("reverse");
    const sr = interaction.options.getString("sr");

    if (index) {
        args.push(`-i${index}`);
    }
    if (search) {
        args.push("-?", search);
    }
    if (mods) {
        args.push("-m", mods);
    }
    if (modsInclude) {
        args.push("-mx", modsInclude);
    }
    if (minPp !== null && minPp !== undefined) {
        args.push("-g", minPp.toString());
    }
    if (sort === "recent") {
        args.push("-r");
    } else if (sort === "combo") {
        args.push("-c");
    } else if (sort === "acc") {
        args.push("-acc");
    } else if (sort === "bpm") {
        args.push("-bpm");
    } else if (sort === "cs") {
        args.push("-cs");
    } else if (sort === "ar") {
        args.push("-ar");
    } else if (sort === "od") {
        args.push("-od");
    } else if (sort === "hp") {
        args.push("-hp");
    } else if (sort === "length") {
        args.push("-len");
    }
    if (nochoke) {
        args.push("-nc");
    }
    if (reverse) {
        args.push("-rev");
    }
    if (sr) {
        args.push("-sr", sr);
    }

    messages.interaction = interaction;

    // Redirigimos el canal de envío virtual a la interacción deferida asegurando el proxy envoltorio
    messages.message.channel.send = async (options) => {
        const msg = await interaction.editReply(options);
        return wrapSlashMessage(msg, interaction, false);
    };

    const result = await topChatCommand.run(messages, args);

    if (result) {
        // Si el comando devolvió una respuesta simple
        if (typeof result === "string") {
            await interaction.editReply({ content: result });
        } else {
            await interaction.editReply(result);
        }
    }

    return true; // Auto-gestionado
}

module.exports = { data, run, description: "Muestra las mejores jugadas de un usuario en osu!" };
