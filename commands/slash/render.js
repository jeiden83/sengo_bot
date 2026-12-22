const { SlashCommandBuilder, Collection } = require("discord.js");
const renderChatCommand = require("../chat/osu/render.js");
const DroidSkinModel = require("../../models/DroidSkinModel.js");
const { listPresetsForDiscordUser } = require("../utils/renderDroid.js");
const { t } = require("../../utils/i18n.js");
const { createSlashMessagesContext } = require("../utils/slashUtils.js");

const data = new SlashCommandBuilder()
    .setName("render")
    .setDescription("Renderiza replays de osu!standard (Bancho vía o!rdr) o osu!droid (renderer de Sengo)")
    .addSubcommand(sub =>
        sub.setName("osu")
            .setDescription("Renderiza un replay .osr de osu!standard (Bancho) vía o!rdr")
            .addAttachmentOption(option =>
                option.setName("file")
                    .setDescription("Archivo de repetición (.osr)")
                    .setRequired(true)
            )
            .addStringOption(option =>
                option.setName("skin")
                    .setDescription("Nombre de la skin en o!rdr (si se omite usa tu preset)")
                    .setRequired(false)
            )
            .addStringOption(option =>
                option.setName("resolution")
                    .setDescription("Resolución del vídeo (por defecto: 720p)")
                    .setRequired(false)
                    .addChoices(
                        { name: "720p (1280x720)", value: "1280x720" },
                        { name: "1080p (1920x1080)", value: "1920x1080" }
                    )
            )
    )
    .addSubcommand(sub =>
        sub.setName("droid")
            .setDescription("Renderiza un replay .odr/.edr de osu!droid con el renderer de Sengo")
            .addAttachmentOption(option =>
                option.setName("file")
                    .setDescription("Archivo de repetición (.odr o .edr)")
                    .setRequired(true)
            )
            .addStringOption(option =>
                option.setName("skin")
                    .setDescription("Skin publicada de osu!droid (si se omite usa tu skin predeterminada)")
                    .setRequired(false)
                    .setAutocomplete(true)
            )
            .addStringOption(option =>
                option.setName("resolution")
                    .setDescription("Resolución del vídeo (por defecto: 720p)")
                    .setRequired(false)
                    .addChoices(
                        { name: "720p (1280x720)", value: "1280x720" },
                        { name: "1080p (1920x1080)", value: "1920x1080" }
                    )
            )
            .addIntegerOption(option =>
                option.setName("fps")
                    .setDescription("FPS del vídeo (por defecto: 30 FPS)")
                    .setRequired(false)
                    .addChoices(
                        { name: "30 FPS", value: 30 },
                        { name: "60 FPS", value: 60 },
                        { name: "120 FPS", value: 120 }
                    )
            )
            .addStringOption(option =>
                option.setName("preset")
                    .setDescription("Preset de Sengo Studio (gestiona los tuyos con /render studio)")
                    .setRequired(false)
                    .setAutocomplete(true)
            )
            .addStringOption(option =>
                option.setName("trim")
                    .setDescription("Tramo del mapa a renderizar (ej. 0:55-1:05 o 55-65)")
                    .setRequired(false)
            )
    )
    .addSubcommand(sub =>
        sub.setName("skins")
            .setDescription("Lista las skins publicadas de osu!droid o guarda tu skin predeterminada")
            .addStringOption(option =>
                option.setName("set")
                    .setDescription("Elige una skin para guardarla como predeterminada (o 'default' para restablecer)")
                    .setRequired(false)
                    .setAutocomplete(true)
            )
    )
    .addSubcommand(sub =>
        sub.setName("studio")
            .setDescription("Abre Sengo Studio online para gestionar presets, skins y renders de osu!droid")
    )
    .addSubcommand(sub =>
        sub.setName("config")
            .setDescription("Consulta tu configuración y preset actual de o!rdr (Bancho)")
    );

async function run(interaction, res) {
    const subcommand = interaction.options.getSubcommand();
    const locale = interaction.resolvedLocale || 'es';
    const messages = createSlashMessagesContext(interaction, res);

    let args = [];
    const attachments = new Collection();

    if (subcommand === "osu") {
        const archivo = interaction.options.getAttachment("file");
        if (!archivo?.name?.toLowerCase().endsWith(".osr")) {
            await interaction.editReply(t(locale, "render.err_expected_osr"));
            return true;
        }
        attachments.set(archivo.id, archivo);
        args.push("osu");
        const skin = interaction.options.getString("skin");
        const resolucion = interaction.options.getString("resolution");
        if (skin) args.push("-skin", skin);
        if (resolucion) args.push("-res", resolucion);
    } else if (subcommand === "droid") {
        const archivo = interaction.options.getAttachment("file");
        if (!/\.(odr|edr)$/i.test(archivo?.name || "")) {
            await interaction.editReply(t(locale, "render_droid.err_expected_droid"));
            return true;
        }
        attachments.set(archivo.id, archivo);
        args.push("droid");
        const skin = interaction.options.getString("skin");
        const resolucion = interaction.options.getString("resolution");
        const fps = interaction.options.getInteger("fps");
        const preset = interaction.options.getString("preset");
        const trim = interaction.options.getString("trim");
        if (skin) args.push("-skin", skin);
        if (resolucion) args.push("-res", resolucion);
        if (fps) args.push("-fps", String(fps));
        if (preset) args.push("-preset", preset);
        if (trim) args.push("-trim", trim);
    } else if (subcommand === "skins") {
        const setSkin = interaction.options.getString("set");
        args = setSkin ? ["setskin", setSkin] : ["skins"];
    } else if (subcommand === "studio") {
        args = ["studio"];
    } else if (subcommand === "config") {
        args = ["config"];
    }

    messages.message.attachments = attachments;

    const result = await renderChatCommand.run(messages, args);
    if (result) {
        await interaction.editReply(result);
    }

    return true;
}

/**
 * Autocompletado para `/render droid skin` y `/render skins set` (catálogo `droid_skins`).
 * @param {import('discord.js').AutocompleteInteraction} interaction
 */
async function autocomplete(interaction) {
    const subcommand = interaction.options.getSubcommand(false);
    const focused = interaction.options.getFocused(true);

    const isDroidSkin = subcommand === "droid" && focused.name === "skin";
    const isDroidPreset = subcommand === "droid" && focused.name === "preset";
    const isSkinsSet = subcommand === "skins" && focused.name === "set";
    if (!isDroidSkin && !isDroidPreset && !isSkinsSet) {
        return interaction.respond([]);
    }

    if (isDroidPreset) {
        try {
            const query = String(focused.value || "").trim().toLowerCase();
            const presets = await listPresetsForDiscordUser(interaction.user?.id);
            const choices = [];
            for (const p of presets) {
                if (choices.length >= 25) break;
                const name = String(p.name || "");
                if (!name) continue;
                if (!query || name.toLowerCase().includes(query)) {
                    const label = `${name}${p.builtin ? ' (integrado)' : ''}`;
                    choices.push({ name: label.slice(0, 100), value: name.slice(0, 100) });
                }
            }
            await interaction.respond(choices);
        } catch (err) {
            console.error("[/render autocomplete] Error al listar presets:", err.message);
            try { await interaction.respond([]); } catch {}
        }
        return;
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
    description: "Renderiza replays de osu!standard (Bancho vía o!rdr) o osu!droid (renderer de Sengo)"
};
