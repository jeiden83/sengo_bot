const { SlashCommandBuilder } = require("discord.js");
const skillsChatCommand = require("../chat/osu/skills.js");
const { createSlashMessagesContext, addUsuarioOption, addServidorOption } = require("../utils/slashUtils.js");

const data = new SlashCommandBuilder()
    .setName("skills")
    .setDescription("Desglosa las habilidades de osu! de la tarjeta (.card) con sus mejores jugadas")
    .addStringOption(addUsuarioOption)
    .addStringOption(option =>
        option.setName("mode")
            .setDescription("Modo de juego")
            .addChoices(
                { name: "osu! (Standard)", value: "osu" },
                { name: "osu!taiko", value: "taiko" },
                { name: "osu!catch", value: "fruits" },
                { name: "osu!mania", value: "mania" }
            )
    )
    .addStringOption(addServidorOption)
    .addStringOption(option =>
        option.setName("view")
            .setDescription("Vista a mostrar (perfil, top de jugadas, ranking nacional o del servidor)")
            .addChoices(
                { name: "Top plays (-top)", value: "top" },
                { name: "Country ranking (-nacional)", value: "country" },
                { name: "Guild ranking (-server)", value: "guild" }
            )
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
    .addStringOption(option =>
        option.setName("country")
            .setDescription("Código de país de 2 letras (ej: VE, CL, MX) para ranking nacional")
    )
    .addStringOption(option =>
        option.setName("guild_id")
            .setDescription("ID de Discord de un servidor específico para ranking de servidor")
    )
    .addBooleanOption(option =>
        option.setName("force")
            .setDescription("Forzar recálculo ignorando la caché (-force)")
    );

// Permitir instalación de usuario y servidores externos
if (typeof data.setIntegrationTypes === "function") {
    data.setIntegrationTypes([0, 1]);
}
if (typeof data.setContexts === "function") {
    data.setContexts([0, 1, 2]);
}

async function run(interaction, res, chat_commands) {
    const targetUser = interaction.options.getString("user");
    const modo = interaction.options.getString("mode");
    const osuServer = interaction.options.getString("server");
    const view = interaction.options.getString("view");
    const skill = interaction.options.getString("skill");
    const mods = interaction.options.getString("mods");
    const page = interaction.options.getInteger("page");
    const index = interaction.options.getInteger("index");
    const country = interaction.options.getString("country");
    const guildId = interaction.options.getString("guild_id");
    const isForce = interaction.options.getBoolean("force");

    const args = [];
    if (view === "guild" || guildId) {
        args.push("-server");
        if (guildId) args.push(guildId);
        if (skill) args.push(`-${skill}`);
        if (modo) args.push(`-${modo}`);
        if (osuServer) args.push(`-${osuServer}`);
    } else if (view === "country" || country) {
        args.push("-nacional");
        if (country) args.push("-pais", country);
        if (skill) args.push(`-${skill}`);
        if (modo) args.push(`-${modo}`);
        if (osuServer) args.push(`-${osuServer}`);
    } else {
        if (targetUser) args.push(targetUser);
        if (modo) args.push(`-${modo}`);
        if (osuServer) args.push(`-${osuServer}`);
        if (view === "top" || skill || page || index) args.push("-top");
        if (skill) args.push(`-${skill}`);
        if (mods) args.push("-m", mods);
        if (page) args.push("-p", String(page));
        if (index) args.push("-i", String(index));
        if (isForce) args.push("-force");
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
