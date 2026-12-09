const { SlashCommandBuilder } = require("discord.js");
const amigosChatCommand = require("../chat/osu/amigos.js");

const data = new SlashCommandBuilder()
    .setName("amigos")
    .setDescription("Muestra tu lista de amigos de osu! por páginas")
    .addStringOption(option =>
        option.setName("country")
            .setDescription("Filtra amigos por código de país (ej. CL, AR) o 'self'")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("filter")
            .setDescription("Filtrar por amigos mutuales o no mutuales")
            .setRequired(false)
            .addChoices(
                { name: "Mutuals only", value: "mutuals" },
                { name: "Non-mutuals only", value: "nomutuals" }
            )
    )
    .addStringOption(option =>
        option.setName("track")
            .setDescription("Configura el canal para tracking de mutuales cada 8h (Solo Creador)")
            .setRequired(false)
            .addChoices(
                { name: "Enable in this channel", value: "on" },
                { name: "Disable", value: "off" },
                { name: "Check now", value: "check" }
            )
    );

async function run(interaction, res) {
    const args = [];
    const country = interaction.options.getString("country");
    const filter = interaction.options.getString("filter");
    const track = interaction.options.getString("track");

    if (country) {
        args.push("-pais", country);
    }
    if (filter === "mutuals") {
        args.push("-mutuals");
    } else if (filter === "nomutuals") {
        args.push("-nomutuals");
    }
    if (track) {
        args.push("-track");
        if (track === "off" || track === "check") {
            args.push(track);
        }
    }

    const { createSlashMessagesContext } = require("../utils/slashUtils.js");
    const messages = createSlashMessagesContext(interaction, res);

    const result = await amigosChatCommand.run(messages, args);

    if (result) {
        await interaction.editReply(result);
    }

    return true; // Auto-gestionado
}

module.exports = { data, run, description: "Muestra tu lista de amigos de osu! por páginas" };
