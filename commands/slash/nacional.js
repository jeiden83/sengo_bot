const { SlashCommandBuilder } = require("discord.js");
const nacionalChatCommand = require("../chat/osu/nacional.js");
const { addModoOption, addServidorOption, parseOsuSlashArgs, createSlashMessagesContext } = require("../utils/slashUtils.js");

const data = new SlashCommandBuilder()
    .setName("nacional")
    .setDescription("Muestra la tabla de clasificación por Performance Points (pp) de un país")
    .addStringOption(addModoOption)
    .addStringOption(addServidorOption)
    .addStringOption(option =>
        option.setName("country")
            .setDescription("Código de país de 2 letras (ej: MX, CL, VE). Escribe SELF para autodetectar.")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("ranking")
            .setDescription("Tipo de tabla nacional a mostrar")
            .setRequired(false)
            .addChoices(
                { name: "Top PP Plays (-pp)", value: "pp" },
                { name: "National #1s / Snipes (-tops)", value: "tops" },
                { name: "Accuracy (-acc)", value: "acc" },
                { name: "Ranked Score (-score)", value: "score" },
                { name: "Total Score (-totalscore)", value: "totalscore" }
            )
    )
    .addIntegerOption(option =>
        option.setName("page")
            .setDescription("Página del ranking nacional a mostrar")
            .setRequired(false)
            .setMinValue(1)
    )
    .addStringOption(option =>
        option.setName("mods")
            .setDescription("Filtra las jugadas por mods exactos (ej: HDDT) en modo -pp")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("search")
            .setDescription("Busca jugadas por nombre de mapa, artista o creador en modo -pp")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("sr")
            .setDescription("Filtra por dificultad de estrellas (ej: >7, <=6.5) en modo -pp")
            .setRequired(false)
    )
    .addNumberOption(option =>
        option.setName("min_pp")
            .setDescription("Filtra por umbral mínimo de PP (ej: 600) en modo -pp")
            .setRequired(false)
    )
    .addIntegerOption(option =>
        option.setName("index")
            .setDescription("Muestra una jugada individual en la posición indicada (-i)")
            .setRequired(false)
            .setMinValue(1)
    )
    .addStringOption(option =>
        option.setName("region")
            .setDescription("Nombre o código de la región para mostrar, o 'lista' para ver las opciones")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("skill")
            .setDescription("Muestra el ranking nacional por habilidad (aim, speed, acc, reading, stamina)")
            .setRequired(false)
            .addChoices(
                { name: "Aim", value: "aim" },
                { name: "Speed", value: "speed" },
                { name: "Accuracy", value: "acc" },
                { name: "Reading", value: "reading" },
                { name: "Stamina", value: "stamina" }
            )
    );

if (typeof data.setIntegrationTypes === "function") {
    data.setIntegrationTypes([0, 1]);
}
if (typeof data.setContexts === "function") {
    data.setContexts([0, 1, 2]);
}

async function run(interaction, res) {
    const { args } = parseOsuSlashArgs(interaction, res);

    const country = interaction.options.getString("country");
    const ranking = interaction.options.getString("ranking");
    const page = interaction.options.getInteger("page");
    const mods = interaction.options.getString("mods");
    const search = interaction.options.getString("search");
    const sr = interaction.options.getString("sr");
    const minPp = interaction.options.getNumber("min_pp");
    const index = interaction.options.getInteger("index");
    const region = interaction.options.getString("region");
    const skill = interaction.options.getString("skill");

    if (country !== null && country !== undefined) {
        args.push("-pais", country);
    }
    if (skill) {
        args.push("-skills", skill);
    }
    if (page) {
        args.push(`-p${page}`);
    }
    if (ranking === "pp") {
        args.push("-pp");
    } else if (ranking === "tops") {
        args.push("-tops");
    } else if (ranking === "acc") {
        args.push("-acc");
    } else if (ranking === "score") {
        args.push("-score");
    } else if (ranking === "totalscore") {
        args.push("-totalscore");
    }
    if (mods) {
        args.push("-m", mods);
    }
    if (search) {
        args.push("-?", `"${search}"`);
    }
    if (sr) {
        const cleanSr = sr.trim().startsWith("-sr") ? sr.trim() : `-sr${sr.trim()}`;
        args.push(cleanSr);
    }
    if (minPp !== null && minPp !== undefined) {
        args.push("-g", minPp.toString());
    }
    if (index) {
        args.push("-i", index.toString());
    }
    if (region !== null && region !== undefined) {
        args.push("-regional", region);
    }

    const messages = createSlashMessagesContext(interaction, res);
    const result = await nacionalChatCommand.run(messages, args);

    if (result && typeof result === 'string') {
        await interaction.editReply(result);
    }

    return result || true;
}

run.description = "Muestra la tabla de clasificación por Performance Points (pp) de un país";

module.exports = { data, run, description: run.description };
