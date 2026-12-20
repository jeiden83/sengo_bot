const { SlashCommandBuilder, Collection } = require("discord.js");
const renderChatCommand = require("../chat/osu/render.js");
const DroidSkinModel = require("../../models/DroidSkinModel.js");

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
            .setDescription("Skin a utilizar (o!rdr o slug/nombre de osu!droid)")
            .setRequired(false)
            .setAutocomplete(true)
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

/**
 * Autocompletado para la opción `skin` de `/render` (catálogo `droid_skins`).
 * @param {import('discord.js').AutocompleteInteraction} interaction
 */
async function autocomplete(interaction) {
    const focused = interaction.options.getFocused(true);
    if (focused.name !== "skin") {
        return interaction.respond([]);
    }

    try {
        const query = String(focused.value || "").trim().toLowerCase();
        const skins = await DroidSkinModel.listSkins();
        const choices = [];

        if (!query || "default".includes(query)) {
            choices.push({ name: "Default (osu!droid)", value: "default" });
        }

        for (const s of skins) {
            if (choices.length >= 25) break;
            const slug = String(s.slug || "");
            const name = String(s.name || slug);
            if (!query || slug.toLowerCase().includes(query) || name.toLowerCase().includes(query)) {
                const label = `${name} (${slug})`;
                choices.push({
                    name: label.length > 100 ? `${label.slice(0, 97)}...` : label,
                    value: slug
                });
            }
        }

        await interaction.respond(choices.slice(0, 25));
    } catch (err) {
        console.error("[/render autocomplete] Error al listar skins:", err.message);
        try {
            await interaction.respond([]);
        } catch {}
    }
}

module.exports = {
    data,
    run,
    autocomplete,
    description: "Renderiza un replay (.osr de osu!standard vía o!rdr o .odr/.edr de osu!droid)"
};
