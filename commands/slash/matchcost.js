const { SlashCommandBuilder } = require('discord.js');
const matchCostChatCommand = require('../chat/osu/matchcost.js');
const { createSlashMessagesContext } = require('../utils/slashUtils.js');

const data = new SlashCommandBuilder()
    .setName('matchcost')
    .setDescription('Calcula el rendimiento (match cost) de cada jugador en una sala multijugador de osu!')
    .addStringOption(option =>
        option.setName('match')
            .setDescription('URL o ID de la sala multijugador (Bancho, osu! Lazer u osu!droid)')
            .setRequired(true)
    )
    .addStringOption(option =>
        option.setName('server')
            .setDescription('Servidor de la sala (se detecta automáticamente si envías URL)')
            .setRequired(false)
            .addChoices(
                { name: 'Bancho', value: 'bancho' },
                { name: 'osu! Lazer', value: 'lazer' },
                { name: 'osu!droid', value: 'droid' }
            )
    )
    .addIntegerOption(option =>
        option.setName('warmups')
            .setDescription('Cantidad de mapas iniciales (warmups) a ignorar (por defecto 0)')
            .setMinValue(0)
            .setRequired(false)
    )
    .addNumberOption(option =>
        option.setName('ez_mult')
            .setDescription('Multiplicador para puntuaciones con mod EZ (ej. 1.5)')
            .setMinValue(0.1)
            .setMaxValue(100)
            .setRequired(false)
    )
    .addIntegerOption(option =>
        option.setName('skip_last')
            .setDescription('Cantidad de mapas finales a ignorar (por defecto 0)')
            .setMinValue(0)
            .setRequired(false)
    )
    .addStringOption(option =>
        option.setName('display')
            .setDescription('Formato de visualización')
            .setRequired(false)
            .addChoices(
                { name: 'Compacto', value: 'compact' },
                { name: 'Completo', value: 'full' }
            )
    );

if (typeof data.setIntegrationTypes === 'function') {
    data.setIntegrationTypes([0, 1]);
}
if (typeof data.setContexts === 'function') {
    data.setContexts([0, 1, 2]);
}

async function run(interaction, res) {
    const messages = createSlashMessagesContext(interaction, res);
    const args = [];

    const matchInput = interaction.options.getString('match');
    const server = interaction.options.getString('server');
    const warmups = interaction.options.getInteger('warmups');
    const ezMult = interaction.options.getNumber('ez_mult');
    const skipLast = interaction.options.getInteger('skip_last');
    const display = interaction.options.getString('display');

    if (matchInput) args.push(matchInput);
    if (server === 'droid') args.push('-droid');
    else if (server === 'lazer') args.push('-lazer');
    else if (server === 'bancho') args.push('-bancho');
    if (warmups !== null && warmups !== undefined) {
        args.push('-w', String(warmups));
    }
    if (ezMult !== null && ezMult !== undefined) {
        args.push('-ez', String(ezMult));
    }
    if (skipLast !== null && skipLast !== undefined) {
        args.push('-skip', String(skipLast));
    }
    if (display === 'full') {
        args.push('-full');
    }

    const result = await matchCostChatCommand.run(messages, args);
    return result || true;
}

run.description = 'Calcula el rendimiento (match cost) de cada jugador en una sala multijugador de osu!';

module.exports = { data, run, description: run.description };
