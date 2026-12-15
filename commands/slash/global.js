const { SlashCommandBuilder } = require("discord.js");
const globalChatCommand = require("../chat/osu/global.js");
const { addModoOption, addServidorOption, parseOsuSlashArgs, createSlashMessagesContext } = require("../utils/slashUtils.js");

const data = new SlashCommandBuilder()
    .setName("global")
    .setDescription("Muestra el ranking global de osu!, amigos, servidor Discord o top plays globales")
    .addStringOption(addModoOption)
    .addStringOption(addServidorOption)
    .addStringOption(option =>
        option.setName("vista")
            .setDescription("Tipo de tabla a mostrar")
            .setRequired(false)
            .addChoices(
                { name: "Ranking Global (PP)", value: "global" },
                { name: "Ranking Global (Ranked Score)", value: "score" },
                { name: "Ranking de Amigos (-friends)", value: "friends" },
                { name: "Ranking de Amigos (Score)", value: "friends_score" },
                { name: "Ranking del Servidor Discord (-server)", value: "discord_server" },
                { name: "Top Plays Globales (-plays)", value: "plays" }
            )
    )
    .addStringOption(option =>
        option.setName("variante")
            .setDescription("Variante de teclas para osu!mania (4K o 7K)")
            .setRequired(false)
            .addChoices(
                { name: "4K", value: "4k" },
                { name: "7K", value: "7k" }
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
    )
    .addStringOption(option =>
        option.setName("pais")
            .setDescription("Filtra top plays globales por código de país (ej: VE, MX, ES)")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("mods")
            .setDescription("Filtra top plays globales por mods exactos (ej: HDDT)")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("search")
            .setDescription("Busca en top plays globales por mapa, artista o jugador")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("sr")
            .setDescription("Filtra top plays globales por estrellas (ej: >7, <=8.5)")
            .setRequired(false)
    )
    .addNumberOption(option =>
        option.setName("min_pp")
            .setDescription("Filtra top plays globales por PP mínimo (ej: 1500)")
            .setRequired(false)
    )
    .addIntegerOption(option =>
        option.setName("index")
            .setDescription("Muestra una jugada individual en detalle en modo -plays (-i)")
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
    const variante = interaction.options.getString("variante");
    const amigosUsuario = interaction.options.getString("amigos_usuario");
    const page = interaction.options.getInteger("page");
    const pais = interaction.options.getString("pais");
    const mods = interaction.options.getString("mods");
    const search = interaction.options.getString("search");
    const sr = interaction.options.getString("sr");
    const minPp = interaction.options.getNumber("min_pp");
    const index = interaction.options.getInteger("index");

    if (vista === "plays") {
        args.push("-plays");
    } else if (vista === "score") {
        args.push("-score");
    } else if (vista === "friends_score") {
        args.push("-score");
        if (amigosUsuario) args.push("-friends", amigosUsuario);
        else args.push("-friends");
    } else if (vista === "discord_server") {
        args.push("-servidor");
    } else if (vista === "friends" || amigosUsuario) {
        if (amigosUsuario) args.push("-friends", amigosUsuario);
        else args.push("-friends");
    }

    if (variante) {
        args.push(`-${variante}`);
    }
    if (page) {
        args.push(`-p${page}`);
    }
    if (pais) {
        args.push("-pais", pais);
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

    const messages = createSlashMessagesContext(interaction, res);
    const result = await globalChatCommand.run(messages, args);

    if (result && typeof result === 'string') {
        await interaction.editReply(result);
    }

    return result || true;
}

run.description = "Muestra el ranking global de osu!, amigos, servidor Discord o top plays globales";

module.exports = { data, run, description: run.description };
