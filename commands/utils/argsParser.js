function parseSrCondition(condStr) {
    const match = condStr.trim().match(/^(>=|<=|>|<|==|=)?\s*([0-9]+(?:\.[0-9]+)?)$/);
    if (!match) return null;

    const op = match[1] || '=';
    const valStr = match[2];
    const val = parseFloat(valStr);
    const hasDecimal = valStr.includes('.');

    return { op, val, hasDecimal, valStr };
}

const OsuUserModel = require("../../models/OsuUserModel.js");
const { t } = require("../../utils/i18n.js");

const getGamemodeFromMessage = (msg) => {
    if (!msg) return null;

    const clean = (text) => {
        if (!text) return '';
        return text
            .replace(/https?:\/\/\S+/gi, '')
            .replace(/\S*osu\.ppy\.sh\S*/gi, '')
            .replace(/\S*osu\.direct\S*/gi, '')
            .replace(/on\s+osu!\s+bancho\s+server/gi, '')
            .replace(/osu!\s+bancho/gi, '')
            .replace(/bancho\s+server/gi, '');
    };

    const maniaRegex = /\b(?:mania|\d+k)\b/i;
    const taikoRegex = /\btaiko\b/i;
    const fruitsRegex = /\b(?:fruits|ctb|catch)\b/i;
    const explicitStdRegex = /\b(?:std|standard|osu!std|osu!standard)\b/i;

    const e = msg.embeds?.[0];
    const content = clean(msg.content || '').toLowerCase();
    const authorText = clean(e?.author?.name || '').toLowerCase();
    const footerText = clean(e?.footer?.text || '').toLowerCase();
    const titleText = clean(e?.title || '').toLowerCase();
    const descText = clean(e?.description || '').toLowerCase();

    // 1. Autor, contenido del mensaje o título (máxima prioridad)
    const primaryCombined = `${content} | ${authorText} | ${titleText}`;
    if (maniaRegex.test(primaryCombined)) return 'mania';
    if (taikoRegex.test(primaryCombined)) return 'taiko';
    if (fruitsRegex.test(primaryCombined)) return 'fruits';
    if (explicitStdRegex.test(primaryCombined)) return 'osu';

    // 2. Descripción y footer
    const secondaryCombined = `${descText} | ${footerText}`;
    if (maniaRegex.test(secondaryCombined)) return 'mania';
    if (taikoRegex.test(secondaryCombined)) return 'taiko';
    if (fruitsRegex.test(secondaryCombined)) return 'fruits';
    if (explicitStdRegex.test(secondaryCombined)) return 'osu';

    // 3. Fallback a presencia de 'osu' si no es ninguno de los modos especiales
    if (/\bosu\b/i.test(`${primaryCombined} | ${secondaryCombined}`)) return 'osu';

    return null;
};

const extractUserFromLeaderboardMessage = (msg, targetIndex = 1) => {
    if (!msg) return null;
    const e = msg.embeds?.[0];
    if (!e || !e.description) return null;

    const description = e.description;
    const entryRegex = /(?:#|\*\*#|\*\*#\*\*)\s*(\d+)[\s\S]*?\[([^\]]+)\]\(https:\/\/osu\.ppy\.sh\/users\/(\d+)\)/g;

    const entries = [];
    let match;
    while ((match = entryRegex.exec(description)) !== null) {
        entries.push({
            rank: parseInt(match[1]),
            username: match[2],
            userId: match[3]
        });
    }

    if (entries.length === 0) return null;

    // 1. Intentar buscar coincidencia por rango absoluto (ej. rango 3)
    const absoluteMatch = entries.find(entry => entry.rank === targetIndex);
    if (absoluteMatch) {
        return absoluteMatch;
    }

    // 2. Fallback a coincidencia por índice relativo en pantalla (1-indexed)
    if (targetIndex >= 1 && targetIndex <= entries.length) {
        return entries[targetIndex - 1];
    }

    return null;
};

async function findBeatmapInChannel(message, isReply, targetIndex = 1) {
    const extractAllIds = str => {
        if (!str) return [];
        const ids = [];
        const regex = /(?:https?:\/\/)?osu\.ppy\.sh\/beatmapsets\/(\d+)(?:#(osu|taiko|fruits|mania)\/(\d+))?|(?:https?:\/\/)?osu\.ppy\.sh\/b(?:eatmaps)?\/(\d+)|#(osu|taiko|fruits|mania)\/(\d+)/g;
        let match;
        while ((match = regex.exec(str)) !== null) {
            if (match[3]) {
                ids.push(match[3]);
            } else if (match[1]) {
                ids.push('set/' + match[1]);
            } else if (match[4]) {
                ids.push(match[4]);
            } else if (match[6]) {
                ids.push(match[6]);
            }
        }
        return ids;
    };

    const getBeatmapIdFromMessage = (msg, index = 1) => {
        if (!msg) return { beatmap_url: null, fromList: false };
        const e = msg.embeds?.[0];

        // 1. Check description
        if (e?.description) {
            const ids = extractAllIds(e.description);
            if (ids.length > 0) {
                if (index >= 1 && index <= ids.length) {
                    return { beatmap_url: ids[index - 1], fromList: ids.length > 1 };
                }
                return { beatmap_url: null, fromList: false };
            }
        }

        // 2. Check fields
        if (e?.fields) {
            let ids = [];
            for (const field of e.fields) {
                ids.push(...extractAllIds(field.value));
                ids.push(...extractAllIds(field.name));
            }
            if (ids.length > 0) {
                if (index >= 1 && index <= ids.length) {
                    return { beatmap_url: ids[index - 1], fromList: ids.length > 1 };
                }
                return { beatmap_url: null, fromList: false };
            }
        }

        // 3. Check other elements
        let otherIds = [];
        if (msg.content) otherIds.push(...extractAllIds(msg.content));
        if (e?.url) otherIds.push(...extractAllIds(e.url));
        if (e?.author?.url) otherIds.push(...extractAllIds(e.author.url));
        if (e?.title) otherIds.push(...extractAllIds(e.title));

        if (otherIds.length > 0) {
            const uniqueOther = [];
            for (const id of otherIds) {
                if (!uniqueOther.includes(id)) {
                    uniqueOther.push(id);
                }
            }
            if (uniqueOther.length > 0) {
                if (index >= 1 && index <= uniqueOther.length) {
                    return { beatmap_url: uniqueOther[index - 1], fromList: uniqueOther.length > 1 };
                }
                return { beatmap_url: null, fromList: false };
            }
        }

        return { beatmap_url: null, fromList: false };
    };

    const discordLinkRegex = /https?:\/\/(?:ptb\.|canary\.)?discord\.com\/(?:channels\/(\d+|@me)\/(\d+)\/(\d+)|messages\/(\d+)\/(\d+))/i;

    const resolveDiscordLink = async (channelId, messageId) => {
        let targetChannel;
        try {
            targetChannel = await message.client.channels.fetch(channelId);
        } catch (err) {
            const errMsg = err.code === 50001 || err.message?.includes('Missing Access')
                ? 'No tengo acceso a ese servidor/canal. Asegúrate de que el bot esté en ese servidor y tenga permisos para ver el canal.'
                : `Error al acceder al canal: ${err.message || err}`;
            return { error: errMsg };
        }

        if (!targetChannel) {
            return { error: 'No se pudo acceder al canal enlazado.' };
        }

        let aroundMessages;
        try {
            aroundMessages = await targetChannel.messages.fetch({ limit: 10, around: messageId });
        } catch (err) {
            // Fallback a solo el mensaje exacto
            try {
                const targetMsg = await targetChannel.messages.fetch(messageId);
                aroundMessages = new Map([[messageId, targetMsg]]);
            } catch (fallbackErr) {
                const errMsg = fallbackErr.code === 50001 || fallbackErr.message?.includes('Missing Access')
                    ? 'No tengo permisos para leer los mensajes de ese canal.'
                    : (fallbackErr.code === 10008 || fallbackErr.message?.includes('Unknown Message')
                        ? 'El mensaje enlazado no existe o fue eliminado.'
                        : `No se pudo obtener el mensaje: ${fallbackErr.message || fallbackErr}`);
                return { error: errMsg };
            }
        }

        if (aroundMessages && aroundMessages.size > 0) {
            // 1. Comprobar el mensaje exacto
            const exactMsg = aroundMessages.get(messageId);
            if (exactMsg) {
                const { beatmap_url, fromList } = getBeatmapIdFromMessage(exactMsg, targetIndex);
                if (beatmap_url) {
                    const gamemode = getGamemodeFromMessage(exactMsg);
                    return { beatmap_url, gamemode, fromList };
                }
                // Si el mensaje exacto es una respuesta, comprobar la referencia
                if (exactMsg.reference?.messageId) {
                    try {
                        const refMsg = await targetChannel.messages.fetch(exactMsg.reference.messageId);
                        if (refMsg) {
                            const { beatmap_url, fromList } = getBeatmapIdFromMessage(refMsg, targetIndex);
                            if (beatmap_url) {
                                const gamemode = getGamemodeFromMessage(refMsg);
                                return { beatmap_url, gamemode, fromList };
                            }
                        }
                    } catch (err) {
                        // Ignorar fallos al obtener la referencia en segundo plano
                    }
                }
            }

            // 2. Comprobar mensajes de alrededor (más cercanos en tiempo primero)
            const sortedMsgs = Array.from(aroundMessages.values()).sort((a, b) => b.createdTimestamp - a.createdTimestamp);
            for (const msg of sortedMsgs) {
                if (msg.id === messageId) continue;
                const { beatmap_url, fromList } = getBeatmapIdFromMessage(msg, targetIndex);
                if (beatmap_url) {
                    const gamemode = getGamemodeFromMessage(msg);
                    return { beatmap_url, gamemode, fromList };
                }
            }
        }

        return { error: 'No se encontró ningún mapa de osu! en el mensaje enlazado ni en los mensajes cercanos.' };
    };

    try {
        if (isReply) {
            // Comprobar si el mensaje al que se responde contiene un enlace de Discord
            const linkMatch = message.content?.match(discordLinkRegex);
            if (linkMatch) {
                const channelId = linkMatch[2] || linkMatch[4];
                const messageId = linkMatch[3] || linkMatch[5];
                if (channelId && messageId) {
                    const resolved = await resolveDiscordLink(channelId, messageId);
                    if (resolved) {
                        if (resolved.error) {
                            return { beatmap_url: null, gamemode: null, fromList: false, bad_response: `❌ Error al acceder al enlace de Discord: ${resolved.error}` };
                        }
                        return { ...resolved, bad_response: 'shh' };
                    }
                }
            }

            const { beatmap_url, fromList } = getBeatmapIdFromMessage(message, targetIndex);
            const gamemode = getGamemodeFromMessage(message);
            return beatmap_url
                ? { beatmap_url, gamemode, fromList, bad_response: 'shh' }
                : { beatmap_url: null, gamemode: null, fromList: false, bad_response: '❌ No se encontró un mapa al cual hacerle c' };
        }

        // ponytail: Reutilizar lógica de escaneo para buscar primero en la caché en memoria (0 HTTP) y solo llamar a la API si es necesario
        const scanMessages = async (messagesIterable) => {
            for (const msg of messagesIterable) {
                const linkMatch = msg.content?.match(discordLinkRegex);
                if (linkMatch) {
                    const channelId = linkMatch[2] || linkMatch[4];
                    const messageId = linkMatch[3] || linkMatch[5];
                    if (channelId && messageId) {
                        const resolved = await resolveDiscordLink(channelId, messageId);
                        if (resolved) {
                            if (resolved.error) {
                                if (msg.id === message.id) {
                                    return { beatmap_url: null, gamemode: null, fromList: false, bad_response: `❌ Error al acceder al enlace de Discord: ${resolved.error}` };
                                }
                                continue;
                            }
                            return { ...resolved, bad_response: 'shh' };
                        }
                    }
                }

                const { beatmap_url, fromList } = getBeatmapIdFromMessage(msg, targetIndex);
                if (beatmap_url) {
                    const gamemode = getGamemodeFromMessage(msg);
                    return { beatmap_url, gamemode, fromList, bad_response: 'shh' };
                }
            }
            return null;
        };

        // 1. Escanear primero la caché en memoria del WebSocket (0 peticiones REST)
        if (message.channel?.messages?.cache?.size > 0) {
            const cachedMessages = Array.from(message.channel.messages.cache.values())
                .sort((a, b) => b.createdTimestamp - a.createdTimestamp)
                .slice(0, 30);
            const foundInCache = await scanMessages(cachedMessages);
            if (foundInCache) return foundInCache;
        }

        // 2. Si no se encontró en caché, consultar el historial vía API como fallback
        const fetch_messages = await message.channel.messages.fetch({ limit: 30 });
        const foundInFetch = await scanMessages(fetch_messages.values());
        if (foundInFetch) return foundInFetch;

        return { beatmap_url: null, gamemode: null, fromList: false, bad_response: '❌ No se encontró ningún mapa en el historial del canal ni se especificó un ID válido.' };
    } catch (error) {
        console.error("<#> findBeatmapInChannel error:", error);
        return { beatmap_url: null, gamemode: null, fromList: false, bad_response: '❌ Ocurrió un error al buscar un mapa en el canal.' };
    }
}

async function parsingCommandFunction(parsed_args, command_parameters) {
    const { message, res, command_function, beatmap_url, gamemode } = command_parameters;
    const discord_id = message.author.id;
    let user_found;

    // Buscamos el user linkeado con el bot 
    user_found = await OsuUserModel.getLinkedUser(res.User, discord_id);

    // Si no se indicó servidor explícitamente, aplicar preferencia guardada (o droid si solo tiene droid vinculado)
    if (!parsed_args.explicitServer && user_found) {
        const defaultServer = OsuUserModel.resolveDefaultServer(user_found);
        if (defaultServer && defaultServer !== 'bancho') {
            parsed_args.server = defaultServer;
        }
    }

    // Si el parámetro resolveUserByIndex está habilitado, el usuario especificó un índice y es una respuesta
    if (command_parameters.resolveUserByIndex && parsed_args.explicitIndex && message.reference?.messageId && (!parsed_args.username || parsed_args.username.length === 0 || parsed_args.username[0] === "")) {
        try {
            const targetChannel = message.channel;
            const refMsg = await targetChannel.messages.fetch(message.reference.messageId);
            const extracted = extractUserFromLeaderboardMessage(refMsg, parsed_args.index || 1);
            if (extracted) {
                if (!parsed_args.username) parsed_args.username = [];
                parsed_args.username[0] = extracted.userId;
                parsed_args.explicitIndex = false; // Limpiar para evitar conflictos con la lógica posterior del comando
            }
        } catch (err) {
            console.error("Error al extraer usuario por índice en parsingCommandFunction:", err);
        }
    }

    const config = require("../../config.js");
    const prefix = config.BOT_PREFIX || "s.";
    const locale = message?.locale || 'es';
    parsed_args.locale = locale;

    // Si no hay args
    const no_args = Object.values(parsed_args).flat().filter(el => el !== '').length == 0;
    if (no_args || parsed_args.override === 'rm' && parsed_args.username[0] == '') {

        if (parsed_args.server === 'droid') {
            if (!user_found || !user_found.droid_uid) {
                return {
                    'fn_response': t(locale, 'droid.not_linked_full', { prefix }),
                    'user_found': user_found,
                    'reparsed_args': parsed_args
                };
            }
            parsed_args.username[0] = user_found.droid_uid;
            const fn_response = await command_function({ 'username': [user_found.droid_uid], 'beatmap_url': beatmap_url, 'gamemode': 'osu', 'server': 'droid', 'locale': locale });
            return { 'fn_response': fn_response, 'user_found': user_found, 'reparsed_args': parsed_args };
        }

        // si no hay uno linkeado al bot
        if (!user_found || !user_found.osu_id) return { 'fn_response': t(locale, 'general.err_not_linked_user', { username: message.author.username, prefix }), 'user_found': user_found, 'reparsed_args': parsed_args };

        // Aplicamos el comando con el linkeado al bot
        const defaultMode = (command_parameters.ignore_main_gamemode && gamemode) ? gamemode : user_found.main_gamemode;
        parsed_args.gamemode = defaultMode;
        const fn_response = await command_function({ 'username': [user_found.osu_id], 'beatmap_url': beatmap_url, 'gamemode': defaultMode, 'server': parsed_args.server, 'locale': locale });
        return { 'fn_response': fn_response, 'user_found': user_found, 'reparsed_args': parsed_args };
        // Si hay args
    } else {

        // Si entre los args hubo uno de username
        if (parsed_args.username.length != 0 && parsed_args.username[0] != "") {

            // Para manejar mejor el username
            let arg_user = parsed_args.username[0].split(" ")[0];

            // Si es un enlace de perfil de osu!, extraemos el usuario/ID
            const profileLinkMatch = arg_user.match(/osu\.ppy\.sh\/u(?:sers)?\/([^\/\s\?#]+)/i);
            if (profileLinkMatch) {
                try {
                    arg_user = decodeURIComponent(profileLinkMatch[1]);
                } catch (e) {
                    arg_user = profileLinkMatch[1];
                }
                parsed_args.username[0] = arg_user;
            }

            // Si es una id de discord (de 17 a 20 dígitos), buscamos en la db y actualizamos el parsed_arg con la id de osu/droid vinculada
            const isDiscordId = /^\d{17,20}$/.test(arg_user);
            if (isDiscordId) {
                user_found = await OsuUserModel.getLinkedUser(res.User, arg_user);

                if (!parsed_args.explicitServer && user_found) {
                    parsed_args.server = OsuUserModel.resolveDefaultServer(user_found);
                }

                if (parsed_args.server === 'droid') {
                    if (!user_found || !user_found.droid_uid) {
                        return { 'fn_response': t(locale, 'droid.not_linked_full', { prefix }), 'user_found': user_found, 'reparsed_args': parsed_args };
                    }
                    parsed_args.username[0] = user_found.droid_uid;
                } else {
                    if (!user_found || !user_found.osu_id) return { 'fn_response': t(locale, 'general.err_discord_user_not_linked'), 'user_found': user_found, 'reparsed_args': parsed_args };
                    parsed_args.username[0] = user_found.osu_id;
                }

                // Se busca el nombre de osu 
            } else {

                // Se actualiza para cambiarlo a la id
                const osuUser = await OsuUserModel.getOsuUser(parsed_args);
                if (typeof osuUser === 'string') {
                    return { 'fn_response': osuUser, 'user_found': user_found, 'reparsed_args': parsed_args };
                }
                parsed_args.username[0] = osuUser.id;
            }

            // Si no hubo un username entre los args
        } else {
            // Se usa el linkeado al bot
            if (parsed_args.server === 'droid') {
                if (!user_found || !user_found.droid_uid) {
                    return {
                        'fn_response': t(locale, 'droid.not_linked_full', { prefix }),
                        'user_found': user_found,
                        'reparsed_args': parsed_args
                    };
                }
                parsed_args.username[0] = user_found.droid_uid;
            } else {
                if (!user_found || !user_found.osu_id) return { 'fn_response': t(locale, 'general.err_not_linked_user', { username: message.author.username, prefix }), 'user_found': user_found, 'reparsed_args': parsed_args };
                parsed_args.username[0] = user_found.osu_id;
            }
        }

        // Se hace la peticion con los args
        parsed_args['beatmap_url'] = beatmap_url;   // agregamos para el >c
        if (!parsed_args.gamemode) {
            if (command_parameters.ignore_main_gamemode && gamemode) {
                parsed_args.gamemode = gamemode;
            } else if (user_found && user_found.main_gamemode) {
                parsed_args.gamemode = user_found.main_gamemode;
            } else if (gamemode) {
                parsed_args.gamemode = gamemode;
            }
        } else if (!parsed_args.gamemode && gamemode) {
            parsed_args.gamemode = gamemode;
        }

        const fn_response = await command_function(parsed_args);

        return { 'fn_response': fn_response, 'user_found': user_found, 'reparsed_args': parsed_args };
    }
}

function argsParserNoCommand(args, options = {}) {
    const ignoreBeatmap = options.ignoreBeatmap || false;
    let username = [];
    let gamemode = options.gamemode || args.gamemode || "";
    let server = options.server || args.server || "bancho";
    let explicitServer = Boolean(options.server || args.server);
    let index = 1;
    let explicitIndex = false;
    let page = 1;
    let listMode = false;
    let modFilter = null;
    let modContainFilter = null;
    let invalidModsWarning = false;
    let searchFilter = null;
    let ppThreshold = null;
    let recentSort = false;
    let comboSort = false;
    let accSort = false;
    let bpmSort = false;
    let csSort = false;
    let arSort = false;
    let odSort = false;
    let hpSort = false;
    let durationSort = false;
    let reverseSort = false;
    let scoreSort = false;
    let totalScoreSort = false;
    let bestSort = false;
    let detailed = false;
    let promedio = false;
    let isMeow = false;
    let filterPass = false;
    let targetGuildId = null;
    let country = null;
    let friendsFilter = null;
    let beatmap_url = null;
    let discordMessageId = null;
    let discordMessageLink = null;
    let args_aux = new String(args);
    let reworkQuery = null;
    let reworkMode = false;
    let reworkCompare = false;
    let reworkTop = false;
    let sortByPPChange = false;
    let stableMode = false;
    let lazerMode = false;
    let regional = null;
    let nochoke = false;
    let mapset = false;
    let nemesis = false;
    let srFilters = [];
    let ppEngine = null;
    let ppBenchmark = false;
    let topsSort = false;
    let ppSort = false;
    let skillFilter = null;

    const extractId = str => {
        if (!str) return null;
        const bmMatch = str.match(/#(?:osu|taiko|fruits|mania)\/(\d+)/) ||
                        str.match(/osu\.ppy\.sh\/b(?:eatmaps)?\/(\d+)/) ||
                        str.match(/osu\.ppy\.sh\/beatmapsets\/\d+#(?:osu|taiko|fruits|mania)\/(\d+)/);
        if (bmMatch) return bmMatch[1];
        
        const setMatch = str.match(/osu\.ppy\.sh\/beatmapsets\/(\d+)/);
        if (setMatch) return 'set/' + setMatch[1];
        
        if (!ignoreBeatmap && str.match(/^\d{5,10}$/)) return str;
        return null;
    };

    const isBeatmapUrlOrId = str => {
        if (!str) return false;
        const clean = str.trim();
        const match = clean.match(/#(?:osu|taiko|fruits|mania)\/(\d+)/) ||
            clean.match(/osu\.ppy\.sh\/b(?:eatmaps)?\/(\d+)/) ||
            clean.match(/osu\.ppy\.sh\/beatmapsets\/\d+#(?:osu|taiko|fruits|mania)\/(\d+)/) ||
            clean.match(/osu\.ppy\.sh\/beatmapsets\/(\d+)/) ||
            (!ignoreBeatmap && clean.match(/^\d{5,10}$/));
        return !!match;
    };

    const gamemode_set = {
        'mania': 'mania', 'osu': 'osu', 'std': 'osu', 'taiko': 'taiko', 'ctb': 'fruits', 'fruits': 'fruits', 'catch': 'fruits'
    };
    const server_set = {
        'gatari': 'gatari', 'bancho': 'bancho', 'mameosu': 'mameosu', 'mamesosu': 'mameosu', 'mosu': 'mameosu',
        'droid': 'droid', 'osudroid': 'droid', 'odroid': 'droid', 'dpp': 'droid'
    };

    const args_commands = [

        // Si empieza con un guion o selector de servidor/modo
        function (args) {
            const cleanArg = args.replace(/^--?/, '').toLowerCase();
            if (gamemode_set[cleanArg]) {
                gamemode = gamemode_set[cleanArg];
                return true;
            }
            if (server_set[cleanArg]) {
                server = server_set[cleanArg];
                explicitServer = true;
                return true;
            }
            if (['droid', 'osudroid'].includes(cleanArg)) {
                server = 'droid';
                explicitServer = true;
                return true;
            }
            return false;
        },

        // Si empieza con el selector de modo
        function (args) {
            if (args.startsWith("m=")) {
                gamemode = gamemode_set[args.split("=")[1]];
                return true;
            }
            if (args.startsWith("mode") || args.startsWith("modo")) {
                gamemode = gamemode_set[args.split("=")[1]];
                return true;
            }
            return false;
        },

        // Si empieza con <@ y termina con > (discord_tag)
        function (args) {
            if (args.startsWith("<@") && args.endsWith(">")) {
                username.push(args.match(/\d+/)[0]);
                return true;
            }
            return false;
        },

        // Si el argumento es un numero de tamaño 18 (discord_id)
        function (args) {
            if (args.length >= 17) {
                username.push(args);
                return true;
            }
            return false;
        }
    ];

    // Separamos por las comas y revisamos cada args_commands por cada args del mensaje
    let args_list = args_aux.split(",");

    let grouped_args = [];
    let inside_quotes = false;
    let quote_char = "";
    let temp_quote_arg = "";

    for (let j = 0; j < args_list.length; j++) {
        let current = args_list[j];

        // Soportar -?"texto con espacios" o -?'texto con espacios' sin espacio tras -?
        if (!inside_quotes && (current.startsWith('-?"') || current.startsWith("-?'"))) {
            grouped_args.push('-?');
            current = current.slice(2);
        }

        // Si empieza y termina con la misma comilla (ya sea " o ')
        if ((current.startsWith('"') && current.endsWith('"') && current.length > 1) ||
            (current.startsWith("'") && current.endsWith("'") && current.length > 1)) {
            grouped_args.push(current.slice(1, -1));
            continue;
        }

        if (!inside_quotes && (current.startsWith('"') || current.startsWith("'"))) {
            inside_quotes = true;
            quote_char = current[0];
            temp_quote_arg = current.slice(1);
            continue;
        }

        if (inside_quotes && current.endsWith(quote_char)) {
            inside_quotes = false;
            temp_quote_arg += " " + current.slice(0, -1);
            grouped_args.push(temp_quote_arg);
            temp_quote_arg = "";
            continue;
        }

        if (inside_quotes) {
            temp_quote_arg += " " + current;
        } else {
            grouped_args.push(current);
        }
    }
    if (inside_quotes && temp_quote_arg) {
        grouped_args.push(temp_quote_arg);
    }
    args_list = grouped_args;

    let skip_next = false;

    for (let i = 0; i < args_list.length; i++) {
        if (skip_next) {
            skip_next = false;
            continue;
        }
        let arg = args_list[i].trim();
        if (!arg) continue;

        if (arg.startsWith("-sr") || arg.startsWith("-diff")) {
            let filterStr = '';
            
            if (arg === '-sr' || arg === '-diff') {
                if (i + 1 < args_list.length) {
                    const nextArg = args_list[i + 1].trim();
                    if (/^(>=|<=|>|<|==|=)?\s*[0-9]/.test(nextArg)) {
                        filterStr = nextArg;
                        i++;
                    } else if (/^(>=|<=|>|<|==|=)$/.test(nextArg)) {
                        if (i + 2 < args_list.length && /^[0-9]/.test(args_list[i + 2].trim())) {
                            filterStr = nextArg + args_list[i + 2].trim();
                            i += 2;
                        }
                    }
                }
            } else {
                const prefix = arg.startsWith('-sr') ? '-sr' : '-diff';
                filterStr = arg.slice(prefix.length).trim();
            }
            
            if (filterStr) {
                const cond = parseSrCondition(filterStr);
                if (cond) {
                    srFilters.push(cond);
                }
            }
            continue;
        }

        // Si es un enlace de mensaje de Discord, lo ignoramos para que no se guarde en username y extraemos la ID y link
        const discordLinkRegex = /https?:\/\/(?:ptb\.|canary\.)?discord\.com\/(?:channels\/(\d+|@me)\/(\d+)\/(\d+)|messages\/(\d+)\/(\d+))/i;
        const linkMatch = arg.match(discordLinkRegex);
        if (linkMatch) {
            discordMessageLink = arg;
            discordMessageId = linkMatch[3] || linkMatch[5];
            continue;
        }

        // Si es una ID de mensaje de Discord cruda (17-20 dígitos), la registramos pero permitimos que siga su curso
        const msgIdMatch = arg.match(/^(\d{17,20})$/);
        if (msgIdMatch) {
            discordMessageId = msgIdMatch[1];
        }

        // Si empieza con '+' (para mods exactos, ej: +HDHR)
        if (arg.startsWith("+")) {
            const possible_mods = arg.slice(1).toUpperCase().trim();
            if (possible_mods.length > 0) {
                modFilter = possible_mods;
                continue;
            }
        }

        // Si es el flag de -pais o -country
        if (arg === "-pais" || arg === "-country") {
            if (i + 1 < args_list.length) {
                let next_arg = args_list[i + 1].trim();
                if (next_arg !== "" && !next_arg.startsWith("-") && !next_arg.startsWith("+") && !isBeatmapUrlOrId(next_arg)) {
                    country = next_arg.toUpperCase();
                    skip_next = true;
                    continue;
                }
            }
            country = "SELF";
            continue;
        }
        if (arg.startsWith("-pais") && arg !== "-pais") {
            let next = arg.slice(5).trim();
            if (isBeatmapUrlOrId(next)) {
                country = "SELF";
                const possible_id = extractId(next);
                if (possible_id) beatmap_url = possible_id;
                continue;
            } else if (next.length === 2 && /^[A-Za-z]{2}$/.test(next)) {
                country = next.toUpperCase();
                continue;
            }
        }
        if (arg.startsWith("-country") && arg !== "-country") {
            let next = arg.slice(8).trim();
            if (isBeatmapUrlOrId(next)) {
                country = "SELF";
                const possible_id = extractId(next);
                if (possible_id) beatmap_url = possible_id;
                continue;
            } else if (next.length === 2 && /^[A-Za-z]{2}$/.test(next)) {
                country = next.toUpperCase();
                continue;
            }
        }

        // Si es el flag de -regional o -region
        if (arg === "-regional" || arg === "-region") {
            if (i + 1 < args_list.length) {
                let next_arg = args_list[i + 1].trim();
                if (next_arg !== "" && !next_arg.startsWith("-") && !next_arg.startsWith("+") && !isBeatmapUrlOrId(next_arg)) {
                    regional = next_arg;
                    skip_next = true;
                    continue;
                }
            }
            regional = "SELF";
            continue;
        }
        if (arg.startsWith("-regional") && arg !== "-regional") {
            let next = arg.slice(9).trim();
            if (isBeatmapUrlOrId(next)) {
                regional = "SELF";
                const possible_id = extractId(next);
                if (possible_id) beatmap_url = possible_id;
                continue;
            } else if (next.length > 0) {
                regional = next;
                continue;
            }
        }
        if (arg.startsWith("-region") && arg !== "-region") {
            let next = arg.slice(7).trim();
            if (isBeatmapUrlOrId(next)) {
                regional = "SELF";
                const possible_id = extractId(next);
                if (possible_id) beatmap_url = possible_id;
                continue;
            } else if (next.length > 0) {
                regional = next;
                continue;
            }
        }

        // Si es el flag de -friends o -amigo o -amigos
        if (arg === "-friends" || arg === "-amigo" || arg === "-amigos") {
            if (i + 1 < args_list.length) {
                let next_arg = args_list[i + 1].trim();
                if (next_arg !== "" && !next_arg.startsWith("-") && !next_arg.startsWith("+") && !isBeatmapUrlOrId(next_arg)) {
                    friendsFilter = next_arg;
                    skip_next = true;
                    continue;
                }
            }
            friendsFilter = "SELF";
            continue;
        }
        if (arg.startsWith("-friends") && arg !== "-friends") {
            let next = arg.slice(8).trim();
            if (isBeatmapUrlOrId(next)) {
                friendsFilter = "SELF";
                const possible_id = extractId(next);
                if (possible_id) beatmap_url = possible_id;
                continue;
            } else if (next.length > 0) {
                friendsFilter = next;
                continue;
            }
        }
        if (arg.startsWith("-amigos") && arg !== "-amigos") {
            let next = arg.slice(7).trim();
            if (isBeatmapUrlOrId(next)) {
                friendsFilter = "SELF";
                const possible_id = extractId(next);
                if (possible_id) beatmap_url = possible_id;
                continue;
            } else if (next.length > 0) {
                friendsFilter = next;
                continue;
            }
        }
        if (arg.startsWith("-amigo") && arg !== "-amigo") {
            let next = arg.slice(6).trim();
            if (isBeatmapUrlOrId(next)) {
                friendsFilter = "SELF";
                const possible_id = extractId(next);
                if (possible_id) beatmap_url = possible_id;
                continue;
            } else if (next.length > 0) {
                friendsFilter = next;
                continue;
            }
        }
        // Si es una URL o ID de beatmap (evitando IDs de discord que son >= 17 digitos)
        const possible_id = extractId(arg);
        if (possible_id) {
            beatmap_url = possible_id;
            continue;
        }

        // Si es un modo de juego o servidor, los capturamos antes de cualquier otra regla (como -m)
        if (arg.startsWith("-")) {
            const possible_val = arg.slice(1).toLowerCase();
            if (gamemode_set[possible_val]) {
                gamemode = gamemode_set[possible_val];
                continue;
            }
            if (server_set[possible_val]) {
                server = server_set[possible_val];
                explicitServer = true;
                continue;
            }
        }

        // Si es exactamente "-l", "-list" o "-lista"
        if (arg === "-l" || arg === "-list" || arg === "-lista") {
            listMode = true;
            continue;
        }

        // Si es exactamente "-r" o "-recent"
        if (arg === "-r" || arg === "-recent") {
            recentSort = true;
            continue;
        }

        // Si es exactamente "-c"
        if (arg === "-c") {
            comboSort = true;
            continue;
        }

        // Si es exactamente "-acc"
        if (arg === "-acc") {
            accSort = true;
            continue;
        }

        // Si es exactamente "-bpm" o "--bpm"
        if (arg === "-bpm" || arg === "--bpm") {
            bpmSort = true;
            continue;
        }

        // Si es exactamente "-cs" o "--cs"
        if (arg === "-cs" || arg === "--cs") {
            csSort = true;
            continue;
        }

        // Si es exactamente "-ar" o "--ar"
        if (arg === "-ar" || arg === "--ar") {
            arSort = true;
            continue;
        }

        // Si es exactamente "-od" o "--od"
        if (arg === "-od" || arg === "--od") {
            odSort = true;
            continue;
        }

        // Si es exactamente "-hp" o "--hp"
        if (arg === "-hp" || arg === "--hp") {
            hpSort = true;
            continue;
        }

        // Si es "-len", "-length", "-time", "-dur", "-duracion", etc.
        if (arg === "-len" || arg === "--len" || arg === "-length" || arg === "--length" || arg === "-time" || arg === "--time" || arg === "-dur" || arg === "--dur" || arg === "-duracion" || arg === "--duracion" || arg === "-duration" || arg === "--duration") {
            durationSort = true;
            continue;
        }

        // Si es "-rev", "--rev", "-reverse", "--reverse", "-inv" o "--inv"
        if (arg === "-rev" || arg === "--rev" || arg === "-reverse" || arg === "--reverse" || arg === "-inv" || arg === "--inv") {
            reverseSort = true;
            continue;
        }

        // Si es exactamente "-score"
        if (arg === "-score") {
            scoreSort = true;
            continue;
        }

        // Si es exactamente "-totalscore"
        if (arg === "-totalscore") {
            totalScoreSort = true;
            continue;
        }

        // Si es exactamente "-nc" o "-nochoke"
        if (arg === "-nc" || arg === "-nochoke") {
            nochoke = true;
            continue;
        }

        // Si es exactamente "-mapset" o "--mapset"
        if (arg === "-mapset" || arg === "--mapset") {
            mapset = true;
            continue;
        }

        // Si es exactamente "-b"
        if (arg === "-b") {
            bestSort = true;
            continue;
        }

        // Si es exactamente "-d"
        if (arg === "-d") {
            detailed = true;
            continue;
        }

        // Si es "-promedio", "--promedio", "-stats", "--stats", etc., o flag secreto "-meow"
        if (arg === "-promedio" || arg === "--promedio" || arg === "-stats" || arg === "--stats" || arg === "-average" || arg === "--average" || arg === "-t100" || arg === "-t200" || arg === "-meow" || arg === "--meow") {
            promedio = true;
            if (arg === "-meow" || arg === "--meow") {
                isMeow = true;
            }
            continue;
        }

        // Si es exactamente "-nemesis" o "-n"
        if (arg === "-nemesis" || arg === "-n") {
            nemesis = true;
            continue;
        }

        // Si es exactamente "-ps"
        if (arg === "-ps") {
            filterPass = true;
            continue;
        }

        // Si es exactamente "-stable"
        if (arg === "-stable") {
            stableMode = true;
            continue;
        }

        // Si es exactamente "-lazer")
        if (arg === "-lazer") {
            lazerMode = true;
            continue;
        }

        // Si es selector de motor de PP (-sengo / -rust / -native)
        if (arg === "-sengo" || arg === "--sengo" || arg === "-rust" || arg === "-native") {
            ppEngine = 'sengo';
            continue;
        }
        if (arg.startsWith("-pp=") || arg.startsWith("--pp=")) {
            ppEngine = arg.split("=")[1]?.toLowerCase().trim();
            continue;
        }
        if (arg.startsWith("-engine=") || arg.startsWith("--engine=")) {
            ppEngine = arg.split("=")[1]?.toLowerCase().trim();
            continue;
        }

        // Si es modo benchmark / comparador (-bench / -benchmark)
        if (arg === "-bench" || arg === "--bench" || arg === "-benchmark" || arg === "--benchmark") {
            ppBenchmark = true;
            continue;
        }

        // Si es exactamente "-server" o "-srv"
        if (arg === "-server" || arg === "-srv" || arg === "--server" || arg === "--srv") {
            if (i + 1 < args_list.length) {
                let next_arg = args_list[i + 1].trim();
                const nextClean = next_arg.toLowerCase().replace(/^--?/, '');
                if (server_set[nextClean]) {
                    server = server_set[nextClean];
                    explicitServer = true;
                    skip_next = true;
                    continue;
                } else if (!next_arg.startsWith("-") && !next_arg.startsWith("+")) {
                    targetGuildId = next_arg;
                    skip_next = true;
                    continue;
                }
            }
        }
        if (arg.startsWith("-server=") || arg.startsWith("--server=") || arg.startsWith("-srv=") || arg.startsWith("--srv=")) {
            let next = arg.split("=")[1]?.toLowerCase().trim().replace(/^--?/, '');
            if (server_set[next]) {
                server = server_set[next];
                explicitServer = true;
                continue;
            }
        }
        if (arg.startsWith("-server")) {
            let next = arg.slice(7).trim();
            const nextClean = next.toLowerCase().replace(/^--?/, '');
            if (server_set[nextClean]) {
                server = server_set[nextClean];
                explicitServer = true;
                continue;
            } else if (next.length > 0 && !next.startsWith("-") && !next.startsWith("+")) {
                targetGuildId = next;
                continue;
            }
        }
        if (arg.startsWith("-srv")) {
            let next = arg.slice(4).trim();
            const nextClean = next.toLowerCase().replace(/^--?/, '');
            if (server_set[nextClean]) {
                server = server_set[nextClean];
                explicitServer = true;
                continue;
            } else if (next.length > 0 && !next.startsWith("-") && !next.startsWith("+")) {
                targetGuildId = next;
                continue;
            }
        }

        // Si es exactamente "-i"
        if (arg === "-i") {
            if (i + 1 < args_list.length) {
                let next_arg = args_list[i + 1].trim();
                let num = parseInt(next_arg);
                if (!isNaN(num)) {
                    index = num;
                    explicitIndex = true;
                    skip_next = true;
                    continue;
                }
            }
        }
        // Si empieza con "-i" seguido de un numero (ej: "-i2")
        if (arg.startsWith("-i")) {
            let num = parseInt(arg.slice(2));
            if (!isNaN(num)) {
                index = num;
                explicitIndex = true;
                continue;
            }
        }

        // Si empieza con "#" seguido de un número (ej: "#2")
        if (arg.startsWith("#")) {
            let num = parseInt(arg.slice(1));
            if (!isNaN(num)) {
                index = num;
                explicitIndex = true;
                continue;
            }
        }

        // Si es exactamente "-p", "-pagina" o "-page"
        if (arg === "-p" || arg === "-pagina" || arg === "-page") {
            if (i + 1 < args_list.length) {
                let next_arg = args_list[i + 1].trim();
                let num = parseInt(next_arg);
                if (!isNaN(num)) {
                    page = num;
                    skip_next = true;
                    continue;
                }
            }
        }
        // Si empieza con "-p", "-pagina" o "-page" seguido de un numero (ej: "-p2", "-pagina2", "-page2")
        if (arg.startsWith("-p")) {
            let num;
            if (arg.startsWith("-pagina")) {
                num = parseInt(arg.slice(7));
            } else if (arg.startsWith("-page")) {
                num = parseInt(arg.slice(5));
            } else {
                num = parseInt(arg.slice(2));
            }
            if (!isNaN(num)) {
                page = num;
                continue;
            }
        }

        // Detectar si el usuario usó por error la sintaxis de mods incorrecta o incompleta
        const lowerArg = arg.toLowerCase();
        if (lowerArg === "mods" || lowerArg === "mod") {
            invalidModsWarning = true;
            continue;
        }

        // Si empieza con "+" (ej: "+HDDT")
        if (arg.startsWith("+")) {
            const possibleMods = arg.slice(1).toUpperCase();
            if (/^[A-Z]{2,}$/.test(possibleMods)) {
                const validModChars = new Set(['H', 'D', 'R', 'F', 'E', 'T', 'S', 'N', 'P', 'C', 'L', 'V', 'K', 'M', 'O', 'Z']);
                const chars = possibleMods.split('');
                if (chars.every(c => validModChars.has(c)) && possibleMods.length % 2 === 0) {
                    modFilter = possibleMods;
                    continue;
                }
            }
        }

        // Si empieza con "-" y coincide con una combinación de mods válidos, pero no es un flag oficial (ej: "-HDDT")
        if (arg.startsWith("-") && !arg.startsWith("-mods") && !arg.startsWith("-mod")) {
            const potentialMods = arg.slice(1).toUpperCase();
            const validModPairs = new Set([
                'NF', 'EZ', 'TD', 'HD', 'HR', 'SD', 'DT', 'HT', 'NC', 'FL', 'AT', 'SO', 'AP', 'PF',
                '4K', '5K', '6K', '7K', '8K', '9K', 'RN', 'CN', 'RD', 'FI', 'MR', 'CL', 'RX', 'NM',
                'SV', 'TR', 'WG', 'SI', 'GR', 'DF', 'WU', 'WD', 'TC', 'BR', 'AD', 'DC'
            ]);
            const pairs = potentialMods.match(/.{2}/g) || [];
            const isAllMods = potentialMods.length >= 2 && potentialMods.length % 2 === 0 && pairs.every(p => validModPairs.has(p));

            const knownFlags = new Set([
                'pm', 'mx', 'pp', 'ps', 'server', 'srv', 'regional', 'region',
                'pais', 'country', 'friends', 'amigo', 'amigos', 'page', 'pagina',
                'wins', 'w', 'wr', 'winrate', 'nc', 'nochoke', 'tops', 'top',
                // ponytail: flags de skin y modos de juego para evitar falsos positivos
                'delete', 'set', 'nombre', 'name', 'borrar',
                'osu', 'std', 'standard', 'ctb', 'catch', 'fruits', 'fruit',
                'taiko', 'tko', 'mania', 'man', 'mna',
                // flags de torneos, queue y comandos generales para evitar falsos positivos de mods
                'test', 'force', 'canal', 'prueba', 'oauth', 'link', 'unlink',
                'update', 'discord', 'all', 'bot', 'help', 'info', 'add', 'remove',
                'stop', 'parar', 'allow', 'permitir', 'lista', 'l', 'poblar', 'pop', 'populate',
                'modo', 'mode', 'abrir', 'cerrar', 'aceptar', 'negar', 'colocar', 'queue', 'linkname', 'linknombre'
            ]);
            if (isAllMods && !knownFlags.has(potentialMods.toLowerCase())) {
                invalidModsWarning = true;
                continue;
            }
        }

        // Si es exactamente "-mods" o "-mod" (soportar sintaxis alternativa antes de -m genérico)
        if (arg === "-mods" || arg === "-mod") {
            if (i + 1 < args_list.length) {
                let next_arg = args_list[i + 1].trim();
                if (!next_arg.startsWith("-")) {
                    if (next_arg.startsWith("+")) {
                        next_arg = next_arg.slice(1);
                    }
                    modFilter = next_arg.toUpperCase();
                    skip_next = true;
                    continue;
                }
            }
        }
        if (arg.startsWith("-mods") || arg.startsWith("-mod")) {
            const prefixLen = arg.startsWith("-mods") ? 5 : 4;
            let next = arg.slice(prefixLen).trim();
            if (next.length > 0) {
                if (next.startsWith("+")) {
                    next = next.slice(1);
                }
                const possibleMods = next.toUpperCase();
                const validModChars = new Set(['H', 'D', 'R', 'F', 'E', 'T', 'S', 'N', 'P', 'C', 'L', 'V', 'K', 'M', 'O', 'Z']);
                const chars = possibleMods.split('');
                const isAllValidMods = chars.length >= 2 && chars.length % 2 === 0 && chars.every(c => validModChars.has(c));
                if (isAllValidMods || possibleMods === "NM" || possibleMods === "NONE") {
                    modFilter = possibleMods;
                    continue;
                }
            }
        }

        // Si es exactamente "-mx" (revisar antes de -m para evitar falsos positivos)
        if (arg === "-mx") {
            if (i + 1 < args_list.length) {
                let next_arg = args_list[i + 1].trim();
                if (!next_arg.startsWith("-")) {
                    if (next_arg.startsWith("+")) {
                        next_arg = next_arg.slice(1);
                    }
                    modContainFilter = next_arg.toUpperCase();
                    skip_next = true;
                    continue;
                }
            }
        }
        if (arg.startsWith("-mx") && arg !== "-mx") {
            let next = arg.slice(3).trim();
            if (next.length > 0) {
                if (next.startsWith("+")) {
                    next = next.slice(1);
                }
                const possibleMods = next.toUpperCase();
                const validModChars = new Set(['H', 'D', 'R', 'F', 'E', 'T', 'S', 'N', 'P', 'C', 'L', 'V', 'K', 'M', 'O', 'Z']);
                const chars = possibleMods.split('');
                const isAllValidMods = chars.length >= 2 && chars.length % 2 === 0 && chars.every(c => validModChars.has(c));
                if (isAllValidMods || possibleMods === "NM" || possibleMods === "NONE") {
                    modContainFilter = possibleMods;
                    continue;
                }
            }
        }

        // Si es exactamente "-m"
        if (arg === "-m") {
            if (i + 1 < args_list.length) {
                let next_arg = args_list[i + 1].trim();
                if (!next_arg.startsWith("-")) {
                    if (next_arg.startsWith("+")) {
                        next_arg = next_arg.slice(1);
                    }
                    modFilter = next_arg.toUpperCase();
                    skip_next = true;
                    continue;
                }
            }
        }
        if (arg.startsWith("-m") && arg !== "-m") {
            let next = arg.slice(2).trim();
            if (next.length > 0) {
                if (next.startsWith("+")) {
                    next = next.slice(1);
                }
                const possibleMods = next.toUpperCase();
                const validModChars = new Set(['H', 'D', 'R', 'F', 'E', 'T', 'S', 'N', 'P', 'C', 'L', 'V', 'K', 'M', 'O', 'Z']);
                const chars = possibleMods.split('');
                const isAllValidMods = chars.length >= 2 && chars.length % 2 === 0 && chars.every(c => validModChars.has(c));
                if (isAllValidMods || possibleMods === "NM" || possibleMods === "NONE") {
                    modFilter = possibleMods;
                    continue;
                }
            }
        }

        // Si es exactamente "-?"
        if (arg === "-?") {
            if (i + 1 < args_list.length) {
                let next_arg = args_list[i + 1].trim();
                searchFilter = next_arg.toLowerCase();
                skip_next = true;
                continue;
            }
        }
        if (arg.startsWith("-?") && arg !== "-?") {
            let next = arg.slice(2).trim();
            if (next.length > 0) {
                searchFilter = next.toLowerCase();
                continue;
            }
        }

        // Si es exactamente "-g", "-pp" o "-plays"
        if (arg === "-g" || arg === "-pp" || arg === "-plays") {
            if (arg === "-pp" || arg === "-plays") {
                sortByPPChange = true;
                ppSort = true;
            }
            if (i + 1 < args_list.length) {
                let next_arg = args_list[i + 1].trim();
                if (/^\d{17,20}$/.test(next_arg)) {
                    username.push(next_arg);
                    skip_next = true;
                } else {
                    let num = parseFloat(next_arg);
                    if (!isNaN(num)) {
                        ppThreshold = num;
                        skip_next = true;
                    }
                }
            }
            continue;
        }
        if (arg.startsWith("-g") && arg !== "-g") {
            let val = arg.slice(2).trim();
            if (/^\d{17,20}$/.test(val)) {
                username.push(val);
                continue;
            } else {
                let num = parseFloat(val);
                if (!isNaN(num)) {
                    ppThreshold = num;
                    continue;
                }
            }
        }
        if (arg.startsWith("-pp") && arg !== "-pp") {
            sortByPPChange = true;
            ppSort = true;
            let val = arg.slice(3).trim();
            if (/^\d{17,20}$/.test(val)) {
                username.push(val);
                continue;
            } else {
                let num = parseFloat(val);
                if (!isNaN(num)) {
                    ppThreshold = num;
                    continue;
                }
            }
        }

        // Si es exactamente "-o" o "-osu"
        if (arg === "-o" || arg === "-osu") {
            reworkCompare = true;
            continue;
        }

        // Si es exactamente "-tops"
        if (arg === "-tops") {
            topsSort = true;
            continue;
        }

        // Si es exactamente "-top"
        if (arg === "-top") {
            reworkTop = true;
            topsSort = true;
            continue;
        }

        // Si es un flag de habilidad (ej: -aim, -speed, -reading, -acc, -stamina, -tech, etc.)
        const potentialSkill = arg.toLowerCase().replace(/^--?/, "");
        const SKILL_FLAGS = new Set([
            'aim', 'speed', 'acc', 'accuracy', 'precision', 'reading', 'read',
            'stamina', 'stam', 'color', 'colour', 'rhythm', 'movement', 'move',
            'stream', 'jack', 'jacks', 'tech', 'ln'
        ]);
        if (arg.startsWith("-") && SKILL_FLAGS.has(potentialSkill)) {
            const SKILL_NORMALIZE = {
                accuracy: 'acc',
                precision: 'acc',
                read: 'reading',
                stam: 'stamina',
                colour: 'color',
                move: 'movement',
                jacks: 'jack',
                ln: 'tech'
            };
            skillFilter = SKILL_NORMALIZE[potentialSkill] || potentialSkill;
            continue;
        }
        if (arg === "-skill" || arg === "--skill" || arg === "-skills" || arg === "--skills") {
            skillFilter = "ALL";
            if (i + 1 < args_list.length) {
                let next_arg = args_list[i + 1].trim();
                const norm = next_arg.toLowerCase().replace(/^--?/, "");
                if (SKILL_FLAGS.has(norm)) {
                    const SKILL_NORMALIZE = {
                        accuracy: 'acc',
                        precision: 'acc',
                        read: 'reading',
                        stam: 'stamina',
                        colour: 'color',
                        move: 'movement',
                        jacks: 'jack',
                        ln: 'tech'
                    };
                    skillFilter = SKILL_NORMALIZE[norm] || norm;
                    skip_next = true;
                    continue;
                }
            }
            continue;
        }
        if (arg.startsWith("-skill=") || arg.startsWith("--skill=")) {
            let val = arg.split("=")[1]?.toLowerCase().trim();
            if (val) {
                const SKILL_NORMALIZE = {
                    accuracy: 'acc',
                    precision: 'acc',
                    read: 'reading',
                    stam: 'stamina',
                    colour: 'color',
                    move: 'movement',
                    jacks: 'jack',
                    ln: 'tech'
                };
                skillFilter = SKILL_NORMALIZE[val] || val;
                continue;
            }
        }

        // Si es exactamente "-rework" o "-rew"
        if (arg === "-rework" || arg === "-rew") {
            reworkMode = true;
            if (i + 1 < args_list.length) {
                let next_arg = args_list[i + 1].trim();
                if (!next_arg.startsWith("-") && !next_arg.startsWith("+") && !isBeatmapUrlOrId(next_arg)) {
                    reworkQuery = next_arg;
                    skip_next = true;
                    continue;
                }
            }
            continue;
        }
        if (arg.startsWith("-rework") || arg.startsWith("-rew")) {
            reworkMode = true;
            let prefixLen = arg.startsWith("-rework") ? 7 : 4;
            let next = arg.slice(prefixLen).trim();
            if (next.length > 0) {
                reworkQuery = next.startsWith("=") ? next.slice(1).trim() : next;
                continue;
            }
        }

        let handled = false;

        args_commands.forEach(fn => {
            if (fn(arg)) {
                handled = true;
            }
        });

        if (!handled) {
            username.push(arg);
        }
    }


    let parsed_args = {
        'username': [username.map(x => x.replace(/"/g, "")).join(" ").trim()],
        'gamemode': gamemode,
        'server': server,
        'explicitServer': explicitServer,
        'index': index,
        'explicitIndex': explicitIndex,
        'page': page,
        'listMode': listMode,
        'modFilter': modFilter,
        'modContainFilter': modContainFilter,
        'searchFilter': searchFilter,
        'ppThreshold': ppThreshold,
        'recentSort': recentSort,
        'comboSort': comboSort,
        'accSort': accSort,
        'bpmSort': bpmSort,
        'csSort': csSort,
        'arSort': arSort,
        'odSort': odSort,
        'hpSort': hpSort,
        'durationSort': durationSort,
        'reverseSort': reverseSort,
        'scoreSort': scoreSort,
        'totalScoreSort': totalScoreSort,
        'bestSort': bestSort,
        'detailed': detailed,
        'promedio': promedio,
        'isMeow': isMeow,
        'filterPass': filterPass,
        'targetGuildId': targetGuildId,
        'country': country,
        'friendsFilter': friendsFilter,
        'regional': regional,
        'beatmap_url': beatmap_url,
        'discordMessageId': discordMessageId,
        'discordMessageLink': discordMessageLink,
        'reworkMode': reworkMode,
        'reworkQuery': reworkQuery,
        'reworkCompare': reworkCompare,
        'reworkTop': reworkTop,
        'sortByPPChange': sortByPPChange,
        'invalidModsWarning': invalidModsWarning,
        'stableMode': stableMode,
        'lazerMode': lazerMode,
        'nochoke': nochoke,
        'mapset': mapset,
        'nemesis': nemesis,
        'srFilters': srFilters,
        'ppEngine': ppEngine,
        'ppBenchmark': ppBenchmark,
        'topsSort': topsSort,
        'ppSort': ppSort,
        'skillFilter': skillFilter
    };
    return parsed_args;
}

async function argsParser(args, command_parameters = {}) {
    const parsed_args = argsParserNoCommand(args, command_parameters);
    const { fn_response, user_found, reparsed_args } = await parsingCommandFunction(parsed_args, command_parameters);

    return {
        'fn_response': fn_response,
        'parsed_args': reparsed_args,
        'user_found': user_found
    };
}

module.exports = {
    argsParser,
    argsParserNoCommand,
    findBeatmapInChannel,
    parsingCommandFunction
};
