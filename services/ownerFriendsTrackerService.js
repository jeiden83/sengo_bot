const Logger = require('../utils/logger.js');
const BotSettingsModel = require('../models/BotSettingsModel.js');
const OsuUserModel = require('../models/OsuUserModel.js');
const { doOsuFriendsTrackerEmbed } = require('../views/osuUserViews.js');
const { osuApiQueue } = require('../utils/OsuApiQueue.js');

const CHECK_INTERVAL = 8 * 60 * 60 * 1000; // 8 horas en milisegundos

/**
 * Ejecuta una comprobación del estado de seguidores y amigos mutuales del creador.
 * 
 * @param {import('discord.js').Client} client - Cliente de Discord
 * @param {Object} [options={}]
 * @param {boolean} [options.force=false] - Si es true, ignora el chequeo previo de followers y fuerza la comparación.
 * @param {string} [options.targetChannelId=null] - Canal de destino opcional (para pruebas inmediatas).
 * @returns {Promise<{ changed: boolean, followers?: number, error?: string }>}
 */
async function runOwnerFriendsCheck(client, { force = false, targetChannelId = null } = {}) {
    if (!force && osuApiQueue.isInCooldown()) {
        Logger.system('[FRIENDS-TRACKER] Omitido por cooldown activo de la API de osu!.');
        return { changed: false, reason: 'api_cooldown' };
    }

    const channelId = targetChannelId || await BotSettingsModel.getSetting('owner_friends_tracker_channel');
    if (!channelId) {
        return { changed: false, reason: 'no_channel' };
    }

    const ownerDiscordId = process.env.OWNER_ID;
    if (!ownerDiscordId) {
        Logger.system('[FRIENDS-TRACKER] Omitido: No hay OWNER_ID en las variables de entorno.');
        return { changed: false, reason: 'no_owner_id' };
    }

    try {
        const lastFollowersStr = await BotSettingsModel.getSetting('owner_friends_tracker_followers');
        const prevSnapshotStr = await BotSettingsModel.getSetting('owner_friends_tracker_snapshot');

        let ownerOsuId = await BotSettingsModel.getSetting('owner_friends_tracker_osu_id');
        let ownerProfile = null;
        if (ownerOsuId) {
            ownerProfile = await OsuUserModel.getOsuUser({ username: [ownerOsuId], gamemode: 'osu' }).catch(() => null);
        }

        const currentFollowers = ownerProfile?.follower_count ?? null;
        const oldFollowers = lastFollowersStr !== null ? Number(lastFollowersStr) : (currentFollowers ?? 0);

        // Si ya había registro previo y no es forzado, verificar si cambiaron los seguidores
        if (!force && lastFollowersStr !== null && currentFollowers !== null && currentFollowers === oldFollowers) {
            Logger.system(`[FRIENDS-TRACKER] Seguidores del creador sin cambios (${currentFollowers}). No se requiere consultar amigos.`);
            return { changed: false, followers: currentFollowers };
        }

        // Consultar perfil y lista de amigos vía API oficial OAuth (sin scraping web)
        const meDetails = await OsuUserModel.fetchMeDetails(ownerDiscordId);
        const rawFriends = await OsuUserModel.getFriendsList(ownerDiscordId);
        if (!meDetails || !Array.isArray(rawFriends)) {
            Logger.system('[FRIENDS-TRACKER] No se pudieron obtener los datos de amigos vía OAuth (verifica vinculación y scope friends.read).');
            return { changed: false, followers: currentFollowers, error: 'fetch_failed' };
        }

        if (!ownerOsuId && meDetails.id) {
            ownerOsuId = String(meDetails.id);
            await BotSettingsModel.setSetting('owner_friends_tracker_osu_id', ownerOsuId);
        }

        const supportsMutuals = rawFriends.some(f => Object.prototype.hasOwnProperty.call(f, 'mutual') || Object.prototype.hasOwnProperty.call(f, 'is_mutual'));
        const friends = rawFriends.map(f => {
            const isMutual = Boolean(f.mutual || f.is_mutual);
            return {
                id: f.id,
                username: f.username || `User_${f.id}`,
                country_code: f.country_code || (f.country ? f.country.code : null),
                country: f.country?.name || f.country_code || '??',
                avatar_url: f.avatar_url || `https://a.ppy.sh/${f.id}`,
                is_online: Boolean(f.is_online),
                is_supporter: Boolean(f.is_supporter),
                mutual: isMutual ? 'yes' : 'no',
                is_mutual: isMutual,
                last_visit: f.last_visit || null
            };
        });
        const totalMutuals = supportsMutuals ? friends.filter(f => f.is_mutual).length : 0;

        const freshProfile = ownerProfile || await OsuUserModel.getOsuUser({ username: [String(meDetails.id)], gamemode: 'osu' }).catch(() => null);
        const effectiveFollowers = freshProfile?.follower_count ?? meDetails.follower_count ?? oldFollowers;

        const currentUser = {
            id: meDetails.id,
            username: meDetails.username,
            avatar_url: meDetails.avatar_url,
            follower_count: effectiveFollowers
        };

        let newMutuals = [];
        let lostMutuals = [];
        let newFriends = [];
        let removedFriends = [];
        let hasChanges = false;

        if (prevSnapshotStr) {
            try {
                const prevFriends = JSON.parse(prevSnapshotStr);
                const prevMap = new Map(prevFriends.map(f => [f.id, f]));
                const currMap = new Map(friends.map(f => [f.id, f]));

                // ponytail: /api/v2/friends no expone mutual; evitar falsos positivos contra snapshots web antiguos.
                if (supportsMutuals) {
                    newMutuals = friends.filter(c => {
                        const isNowMutual = c.mutual === 'yes' || c.is_mutual;
                        const wasPrevMutual = prevMap.has(c.id) && (prevMap.get(c.id).mutual === 'yes' || prevMap.get(c.id).is_mutual);
                        return isNowMutual && !wasPrevMutual;
                    });

                    lostMutuals = prevFriends.filter(p => {
                        const wasPrevMutual = p.mutual === 'yes' || p.is_mutual;
                        const isNowMutual = currMap.has(p.id) && (currMap.get(p.id).mutual === 'yes' || currMap.get(p.id).is_mutual);
                        return wasPrevMutual && !isNowMutual;
                    });
                }

                // Detectar amigos añadidos y eliminados
                newFriends = friends.filter(c => !prevMap.has(c.id));
                removedFriends = prevFriends.filter(p => !currMap.has(p.id));

                hasChanges = (effectiveFollowers !== oldFollowers) ||
                    newMutuals.length > 0 ||
                    lostMutuals.length > 0 ||
                    newFriends.length > 0 ||
                    removedFriends.length > 0;
            } catch (err) {
                Logger.system(`[FRIENDS-TRACKER] Error al parsear snapshot previo: ${err.message}`);
                hasChanges = true;
            }
        }

        // Si hubo cambios o es forzado y hay variaciones, enviar alerta a Discord
        if (hasChanges && client) {
            try {
                const channel = client.channels.cache.get(channelId) || await client.channels.fetch(channelId).catch(() => null);
                if (channel && typeof channel.send === 'function') {
                    const embed = doOsuFriendsTrackerEmbed(channel, {
                        oldFollowers,
                        newFollowers: effectiveFollowers,
                        newMutuals,
                        lostMutuals,
                        newFriends,
                        removedFriends,
                        totalFriends: friends.length,
                        totalMutuals,
                        user: currentUser
                    });

                    await channel.send({ embeds: [embed] });
                    Logger.system(`[FRIENDS-TRACKER] Alerta de cambios enviada al canal ${channelId}.`);
                } else {
                    Logger.system(`[FRIENDS-TRACKER] No se pudo encontrar el canal ${channelId} para enviar la alerta.`);
                }
            } catch (err) {
                Logger.system(`[FRIENDS-TRACKER] Error al enviar embed al canal ${channelId}: ${err.message}`);
            }
        }

        // Guardar snapshot actualizado en Supabase (bot_settings)
        await BotSettingsModel.setSetting('owner_friends_tracker_followers', effectiveFollowers.toString());
        await BotSettingsModel.setSetting('owner_friends_tracker_snapshot', JSON.stringify(friends));
        await BotSettingsModel.setSetting('owner_friends_tracker_last_check', new Date().toISOString());

        return {
            changed: hasChanges,
            followers: effectiveFollowers,
            newMutuals: newMutuals.length,
            lostMutuals: lostMutuals.length
        };
    } catch (err) {
        Logger.system(`[FRIENDS-TRACKER] Error inesperado en runOwnerFriendsCheck: ${err.message}`);
        return { changed: false, error: err.message };
    }
}

/**
 * Inicializa el servicio en segundo plano que ejecuta el tracking de amigos cada 8 horas.
 * 
 * @param {import('discord.js').Client} client - Cliente de Discord
 */
function initOwnerFriendsTracker(client) {
    Logger.system('Inicializando servicio de Tracking de Amigos y Mutuales del Creador (cada 8h)...');

    // Primera verificación tras 3 minutos de encendido del bot
    setTimeout(() => {
        runOwnerFriendsCheck(client).catch(err => {
            Logger.system(`[FRIENDS-TRACKER] Error en la verificación inicial: ${err.message}`);
        });
    }, 3 * 60 * 1000);

    // Intervalo recurrente de 8 horas
    setInterval(() => {
        runOwnerFriendsCheck(client).catch(err => {
            Logger.system(`[FRIENDS-TRACKER] Error en la verificación periódica de 8h: ${err.message}`);
        });
    }, CHECK_INTERVAL);
}

module.exports = {
    initOwnerFriendsTracker,
    runOwnerFriendsCheck
};
