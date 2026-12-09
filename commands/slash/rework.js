const { SlashCommandBuilder } = require("discord.js");
const reworkChatCommand = require("../chat/osu/rework.js");

const data = new SlashCommandBuilder()
    .setName("rework")
    .setDescription("Calcula estimaciones de PP de reworks o muestra perfiles de usuario en reworks")
    .addStringOption(option =>
        option.setName("map")
            .setDescription("ID o URL del beatmap de osu!")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("mods")
            .setDescription("Mods a aplicar (ej: HDHR, DT, FL)")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("rework")
            .setDescription("Nombre o ID del rework (ej: q1-2026, 198)")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("user")
            .setDescription("Usuario a comparar PP de rework")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("view")
            .setDescription("Modo de consulta del rework (comparar perfil, top plays o lista de reworks)")
            .setRequired(false)
            .addChoices(
                { name: "Compare profile (-o)", value: "compare" },
                { name: "Top plays (-top)", value: "top" },
                { name: "Reworks list (-lista)", value: "list" }
            )
    )
    .addBooleanOption(option =>
        option.setName("nochoke")
            .setDescription("¿Mostrar el top de PP recalculado como si todas las jugadas fueran Full Combo?")
            .setRequired(false)
    );

async function run(interaction, res) {
    const map = interaction.options.getString("map");
    const mods = interaction.options.getString("mods");
    const rework = interaction.options.getString("rework");
    const user = interaction.options.getString("user");
    const view = interaction.options.getString("view");
    const nochoke = interaction.options.getBoolean("nochoke");

    const args = [];
    if (view === "list") {
        args.push("-lista");
    } else if (view === "top") {
        args.push("-top");
        if (user) args.push(user);
    } else if (view === "compare" || user) {
        args.push("-o");
        if (user) args.push(user);
    }
    if (rework) {
        args.push("-rework", rework);
    }
    if (map) {
        args.push(map);
    }
    if (mods) {
        args.push(mods.startsWith("+") ? mods : `+${mods}`);
    }
    if (nochoke) {
        args.push("-nc");
    }

    const { createSlashMessagesContext } = require("../utils/slashUtils.js");
    const messages = createSlashMessagesContext(interaction, res);

    const result = await reworkChatCommand.run(messages, args);
    return result || true;
}

run.description = "Calcula estimaciones de PP de reworks o muestra perfiles de usuario en reworks";

module.exports = { data, run, description: run.description };
