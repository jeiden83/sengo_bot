const { SlashCommandBuilder } = require("discord.js");
const fumoChatCommand = require("../chat/meme/fumo.js");
const { t } = require("../../utils/i18n.js");

const data = new SlashCommandBuilder()
    .setName("fumo")
    .setDescription("Comando para ver, subir y gestionar fotos de fumo")
    .addSubcommand(subcommand =>
        subcommand.setName("ver")
            .setDescription("Muestra una foto de fumo aleatoria o específica por ID")
            .addIntegerOption(option =>
                option.setName("id")
                    .setDescription("ID del fumo específico")
                    .setRequired(false)
            )
    )
    .addSubcommand(subcommand =>
        subcommand.setName("subir")
            .setDescription("Sube una o varias imágenes de fumo (Soporte batch)")
            .addAttachmentOption(option => option.setName("image1").setDescription("Imagen de fumo a subir").setRequired(true))
            .addAttachmentOption(option => option.setName("image2").setDescription("Imagen adicional").setRequired(false))
            .addAttachmentOption(option => option.setName("image3").setDescription("Imagen adicional").setRequired(false))
            .addAttachmentOption(option => option.setName("image4").setDescription("Imagen adicional").setRequired(false))
            .addAttachmentOption(option => option.setName("image5").setDescription("Imagen adicional").setRequired(false))
    )
    .addSubcommand(subcommand =>
        subcommand.setName("listar")
            .setDescription("Lista todas las fotos de fumo por páginas (Admins)")
            .addIntegerOption(option =>
                option.setName("page")
                    .setDescription("Número de página a visualizar")
                    .setRequired(false)
            )
    )
    .addSubcommand(subcommand =>
        subcommand.setName("borrar")
            .setDescription("Borra una foto de fumo por su ID (Admins)")
            .addIntegerOption(option =>
                option.setName("id")
                    .setDescription("ID del fumo a borrar")
                    .setRequired(true)
            )
    )
    .addSubcommand(subcommand =>
        subcommand.setName("editar")
            .setDescription("Reemplaza la imagen de un fumo existente (Admins)")
            .addIntegerOption(option =>
                option.setName("id")
                    .setDescription("ID del fumo a editar")
                    .setRequired(true)
            )
            .addAttachmentOption(option =>
                option.setName("new_image")
                    .setDescription("La nueva imagen del fumo")
                    .setRequired(true)
            )
    )
    .addSubcommand(subcommand =>
        subcommand.setName("blacklist")
            .setDescription("Gestiona la lista negra de usuarios que no pueden subir fumos (Admins)")
            .addStringOption(option =>
                option.setName("action")
                    .setDescription("Acción a realizar")
                    .setRequired(true)
                    .addChoices(
                        { name: "Agregar a Blacklist", value: "add" },
                        { name: "Quitar de Blacklist", value: "remove" },
                        { name: "Listar Blacklist", value: "list" }
                    )
            )
            .addUserOption(option =>
                option.setName("user")
                    .setDescription("Usuario a agregar o quitar de la blacklist")
                    .setRequired(false)
            )
    );

// Permitir instalación de usuario y contextos (Guilds, DMs, User apps)
if (typeof data.setIntegrationTypes === 'function') {
    data.setIntegrationTypes([0, 1]);
}
if (typeof data.setContexts === 'function') {
    data.setContexts([0, 1, 2]);
}

async function run(interaction, res, chat_commands) {
    const { getSupabaseClient } = require("../../db/database.js");
    const supabase = getSupabaseClient();

    if (!supabase) {
        return "❌ Error: La base de datos no está disponible.";
    }



    await fumoChatCommand.ensureBucketExists(supabase);

    const sub = interaction.options.getSubcommand();

    if (sub === "ver") {
        const id = interaction.options.getInteger("id");
        const result = await fumoChatCommand.handleShow(supabase, interaction.user, id, interaction);
        if (typeof result === 'string') {
            await interaction.editReply(result);
        }
        return true;
    }

    if (sub === "subir") {
        const attachments = [];
        for (let i = 1; i <= 5; i++) {
            const att = interaction.options.getAttachment(`image${i}`);
            if (att) attachments.push(att);
        }
        const result = await fumoChatCommand.handleUpload(supabase, interaction.user, interaction.guild, attachments, interaction);
        return result || true;
    }

    if (sub === "listar") {
        const page = interaction.options.getInteger("page");
        const result = await fumoChatCommand.handleList(supabase, interaction.user, interaction.member, page, interaction);
        return result || true;
    }

    if (sub === "borrar") {
        const id = interaction.options.getInteger("id");
        const result = await fumoChatCommand.handleDelete(supabase, interaction.user, interaction.member, id, interaction);
        return result || true;
    }

    if (sub === "editar") {
        const id = interaction.options.getInteger("id");
        const attachment = interaction.options.getAttachment("new_image");
        const result = await fumoChatCommand.handleEdit(supabase, interaction.user, interaction.member, id, [attachment], interaction);
        return result || true;
    }

    if (sub === "blacklist") {
        const action = interaction.options.getString("action");
        const userOpt = interaction.options.getUser("user");
        const targetUserId = userOpt ? userOpt.id : null;
        const result = await fumoChatCommand.handleBlacklist(supabase, interaction.user, interaction.member, action, targetUserId, interaction);
        return result || true;
    }

    return "❌ Subcomando desconocido.";
}

module.exports = {
    data,
    run,
    description: "Comando para ver, subir y gestionar fotos de fumo"
};
