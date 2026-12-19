const { SlashCommandBuilder, Collection } = require("discord.js");
const renderChatCommand = require("../chat/osu/render.js");

const data = new SlashCommandBuilder()
    .setName("render")
    .setDescription("Renderiza un replay (.osr de osu!standard vía o!rdr o .odr/.edr de osu!droid)")
    .addAttachmentOption(option =>
        option.setName("file")
            .setDescription("Archivo de repetición (.osr, .odr o .edr)")
            .setRequired(true)
    )
    .addStringOption(option =>
        option.setName("skin")
            .setDescription("Nombre de la skin a utilizar en el render (solo o!rdr)")
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName("resolution")
            .setDescription("Resolución del video (por defecto: 720p)")
            .setRequired(false)
            .addChoices(
                { name: "720p (1280x720)", value: "1280x720" },
                { name: "1080p (1920x1080)", value: "1920x1080" }
            )
    )
    .addIntegerOption(option =>
        option.setName("fps")
            .setDescription("FPS del video en osu!droid (por defecto: 30 FPS)")
            .setRequired(false)
            .addChoices(
                { name: "30 FPS", value: 30 },
                { name: "60 FPS", value: 60 },
                { name: "120 FPS", value: 120 }
            )
    );

async function run(interaction, res) {
    const archivo = interaction.options.getAttachment("file");
    const skin = interaction.options.getString("skin");
    const resolucion = interaction.options.getString("resolution");
    const fps = interaction.options.getInteger("fps");

    const attachments = new Collection();
    if (archivo) {
        attachments.set(archivo.id, archivo);
    }

    const args = [];
    if (skin) {
        args.push("-skin", skin);
    }
    if (resolucion) {
        args.push("-res", resolucion);
    }
    if (fps) {
        args.push("-fps", String(fps));
    }

    const { createSlashMessagesContext } = require("../utils/slashUtils.js");
    const messages = createSlashMessagesContext(interaction, res);
    messages.message.attachments = attachments;

    // Invocar al comando de chat original
    const result = await renderChatCommand.run(messages, args);

    if (result) {
        // Si devolvió un string de error o un embed inicial directamente (ej: validaciones fallidas antes del WebSocket)
        await interaction.editReply(result);
    }

    return true;
}

module.exports = {
    data,
    run,
    description: "Renderiza un replay (.osr de osu!standard vía o!rdr o .odr/.edr de osu!droid)"
};
