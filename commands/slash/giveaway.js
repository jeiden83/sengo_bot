const { SlashCommandBuilder, ChannelType } = require("discord.js");
const giveawayChatCommand = require("../chat/moderation/giveaway.js");

const data = new SlashCommandBuilder()
    .setName("giveaway")
    .setDescription("Gestión de sorteos en el servidor")
    .addSubcommand(sub =>
        sub.setName("crear")
            .setDescription("Crea un nuevo sorteo")
            .addChannelOption(opt =>
                opt.setName("channel")
                    .setDescription("Canal de destino donde se enviará el sorteo")
                    .addChannelTypes(ChannelType.GuildText)
                    .setRequired(true)
            )
            .addIntegerOption(opt =>
                opt.setName("winners")
                    .setDescription("Cantidad de ganadores")
                    .setMinValue(1)
                    .setRequired(true)
            )
            .addStringOption(opt =>
                opt.setName("duration")
                    .setDescription("Duración del sorteo (ej: 10s, 5m, 2h, 1d)")
                    .setRequired(true)
            )
            .addStringOption(opt =>
                opt.setName("prize")
                    .setDescription("Premio del sorteo")
                    .setRequired(true)
            )
    )
    .addSubcommand(sub =>
        sub.setName("terminar")
            .setDescription("Termina un sorteo en curso de inmediato")
            .addStringOption(opt =>
                opt.setName("message")
                    .setDescription("ID del mensaje o enlace del sorteo")
                    .setRequired(true)
            )
    )
    .addSubcommand(sub =>
        sub.setName("reroll")
            .setDescription("Selecciona nuevos ganadores para un sorteo finalizado")
            .addStringOption(opt =>
                opt.setName("message")
                    .setDescription("ID del mensaje o enlace del sorteo")
                    .setRequired(true)
            )
    );

// Permitir instalación de usuario y contextos
if (typeof data.setIntegrationTypes === 'function') {
    data.setIntegrationTypes([0, 1]);
}
if (typeof data.setContexts === 'function') {
    data.setContexts([0, 1, 2]);
}

async function run(interaction, res, chat_commands) {
    const subcommand = interaction.options.getSubcommand();
    const args = [subcommand];

    if (subcommand === "crear") {
        const canal = interaction.options.getChannel("channel");
        const ganadores = interaction.options.getInteger("winners");
        const tiempo = interaction.options.getString("duration");
        const premio = interaction.options.getString("prize");

        args.push(canal.id, ganadores.toString(), tiempo, premio);
    } else {
        const mensaje = interaction.options.getString("message");
        args.push(mensaje);
    }

    const { createSlashMessagesContext } = require("../utils/slashUtils.js");
    const messages = createSlashMessagesContext(interaction, res);

    const result = await giveawayChatCommand.run(messages, args, chat_commands);
    return result || true;
}

module.exports = { data, run, description: "Gestión de sorteos en el servidor" };
