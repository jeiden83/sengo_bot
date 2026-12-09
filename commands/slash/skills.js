const { SlashCommandBuilder } = require("discord.js");
const skillsChatCommand = require("../chat/osu/skills.js");
const { createSlashMessagesContext, addUsuarioOption } = require("../utils/slashUtils.js");

const data = new SlashCommandBuilder()
    .setName("skills")
    .setDescription("Desglosa las habilidades de osu! de la tarjeta (.card) con sus mejores jugadas")
    .addStringOption(addUsuarioOption)
    .addStringOption(option =>
        option.setName("modo")
            .setDescription("Modo de juego")
            .addChoices(
                { name: "osu! (Standard)", value: "osu" },
                { name: "osu!taiko", value: "taiko" },
                { name: "osu!catch", value: "fruits" },
                { name: "osu!mania", value: "mania" }
            )
    )
    .addStringOption(option =>
        option.setName("server")
            .setDescription("Servidor de osu! (Bancho, Gatari, Mamesosu u osu!droid)")
            .setRequired(false)
            .addChoices(
                { name: "Bancho", value: "bancho" },
                { name: "Gatari", value: "gatari" },
                { name: "Mamesosu", value: "mameosu" },
                { name: "osu!droid", value: "droid" }
            )
    )
    .addBooleanOption(option =>
        option.setName("top")
            .setDescription("Desglosar habilidades en formato de lista de mejores jugadas (.top)")
    )
    .addStringOption(option =>
        option.setName("skill")
            .setDescription("Filtrar por habilidad específica")
            .addChoices(
                { name: "Aim (osu!)", value: "aim" },
                { name: "Speed (osu! / catch)", value: "speed" },
                { name: "Accuracy (todos)", value: "acc" },
                { name: "Reading (osu! / catch)", value: "reading" },
                { name: "Stamina (taiko)", value: "stamina" },
                { name: "Color / Switching (taiko)", value: "color" },
                { name: "Rhythm (taiko)", value: "rhythm" },
                { name: "Movement (catch)", value: "movement" },
                { name: "Stream / Speed (mania)", value: "stream" },
                { name: "Jack / Stamina (mania)", value: "jack" },
                { name: "LN / Tech (mania)", value: "tech" }
            )
    )
    .addStringOption(option =>
        option.setName("mods")
            .setDescription("Filtrar por mods (ej: HDHR o NM)")
    )
    .addIntegerOption(option =>
        option.setName("page")
            .setDescription("Número de página de la lista")
            .setMinValue(1)
    )
    .addIntegerOption(option =>
        option.setName("index")
            .setDescription("Mostrar una jugada específica (1-100)")
            .setMinValue(1)
            .setMaxValue(100)
    )
    .addBooleanOption(option =>
        option.setName("nacional")
            .setDescription("Mostrar tabla de clasificación nacional de habilidades")
    )
    .addStringOption(option =>
        option.setName("pais")
            .setDescription("Código de país de 2 letras (ej: VE, CL, MX, CO, AR)")
    )
    .addBooleanOption(option =>
        option.setName("servidor")
            .setDescription("Mostrar tabla de clasificación de habilidades del servidor actual")
    )
    .addStringOption(option =>
        option.setName("servidor_id")
            .setDescription("ID de Discord de un servidor específico (opcional)")
    );

// Permitir instalación de usuario y servidores externos
if (typeof data.setIntegrationTypes === "function") {
    data.setIntegrationTypes([0, 1]);
}
if (typeof data.setContexts === "function") {
    data.setContexts([0, 1, 2]);
}

async function run(interaction, res, chat_commands) {
    const targetUser = interaction.options.getString("usuario");
    const modo = interaction.options.getString("modo");
    const osuServer = interaction.options.getString("server");
    const isTop = interaction.options.getBoolean("top");
    const skill = interaction.options.getString("skill");
    const mods = interaction.options.getString("mods");
    const page = interaction.options.getInteger("page");
    const index = interaction.options.getInteger("index");
    const isNacional = interaction.options.getBoolean("nacional");
    const pais = interaction.options.getString("pais");
    const isServidor = interaction.options.getBoolean("servidor");
    const servidorId = interaction.options.getString("servidor_id");

    const args = [];
    if (isServidor || servidorId) {
        args.push("-server");
        if (servidorId) args.push(servidorId);
        if (skill) args.push(`-${skill}`);
        if (modo) args.push(`-${modo}`);
    } else if (isNacional || pais) {
        args.push("-nacional");
        if (pais) args.push("-pais", pais);
        if (skill) args.push(`-${skill}`);
        if (modo) args.push(`-${modo}`);
    } else {
        if (targetUser) args.push(targetUser);
        if (modo) args.push(`-${modo}`);
        if (osuServer) args.push(`-${osuServer}`);
        if (isTop || skill || page || index) args.push("-top");
        if (skill) args.push(`-${skill}`);
        if (mods) args.push("-m", mods);
        if (page) args.push("-p", String(page));
        if (index) args.push("-i", String(index));
    }

    const messages = createSlashMessagesContext(interaction, res);

    const result = await skillsChatCommand.run(messages, args, chat_commands);
    if (result && (result.embeds || result.content || typeof result === "string")) {
        await interaction.editReply(result);
    }
    return result || true;
}

run.description = "Desglosa las habilidades de osu! de la tarjeta (.card) con sus mejores jugadas";

module.exports = { data, run, description: run.description };
