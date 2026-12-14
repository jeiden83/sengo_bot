const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const https = require('https');
const ppEngine = require("../utils/ppEngine.js");
const { v2 } = require('osu-api-extended');
const OsuUserModel = require('./OsuUserModel.js');
const { localBeatmapStatus } = require("../commands/utils/admin.js");
const Logger = require("../utils/logger.js");
const { osuApiQueue, isExternalApiOutageError } = require('../utils/OsuApiQueue.js');
const { getSupabaseClient } = require("../db/database.js");
const TursoDB = require('../db/turso.js');

let osuDirectOnline = true;
let lastOsuDirectCheck = 0;
const OSU_DIRECT_COOLDOWN = 60000; // 1 minuto de cooldown si falla

const beatmapCache = new Map();
const beatmapsetCache = new Map();

function setWithLimit(map, key, value, limit = 100) {
    if (map.size >= limit) {
        const firstKey = map.keys().next().value;
        map.delete(firstKey);
    }
    map.set(key, value);
}

/**
 * Obtiene y descarga el beatmap.osu dado el ID del set y del mapa.
 * Usado principalmente para el cálculo de PP.
 */
async function getBeatmap_osu(beatmapset_id, beatmap_osu_id, beatmap_metadata, engineChoice = null) {
    const filePath = await downloadBeatmapOsuFile(beatmapset_id, beatmap_osu_id, beatmap_metadata);
    const engine = ppEngine.getEngine(engineChoice);
    return new engine.Beatmap(fs.readFileSync(filePath));
}

/**
 * Descarga el archivo .osu físicamente si no existe o ha cambiado, y actualiza el estado local.
 */
async function downloadBeatmapOsuFile(beatmapset_id, beatmap_osu_id, beatmap_metadata) {
    const unranked_statuses = new Set(['pending', 'graveyard', 'qualified']);
    
    // Ruta del archivo local en la base de datos de caché
    const beatmapsetPath = path.join(__dirname, '../db/local/beatmap.osu');
    const folderPath = path.join(beatmapsetPath, `${beatmapset_id}`);
    const filePath = path.join(folderPath, `${beatmap_osu_id}.osu`);

    let beatmap_index = null;
    let localFileIsValid = false;

    // 1. Verificar si el archivo ya existe en caché local y es válido
    if (fs.existsSync(filePath)) {
        if (beatmap_metadata && beatmap_metadata.checksum) {
            beatmap_index = await localBeatmapStatus(beatmap_osu_id);
            if (beatmap_index && beatmap_index.checksum) {
                if (beatmap_index.checksum === beatmap_metadata.checksum) {
                    localFileIsValid = true;
                }
            } else {
                const localMD5 = crypto.createHash('md5').update(fs.readFileSync(filePath)).digest('hex');
                if (localMD5 === beatmap_metadata.checksum) {
                    localFileIsValid = true;
                    localBeatmapStatus(beatmap_osu_id, { ...beatmap_metadata, checksum: localMD5 }).catch(() => {});
                }
            }
        } else if (!unranked_statuses.has(beatmap_metadata.status)) {
            beatmap_index = await localBeatmapStatus(beatmap_osu_id);
            if (!beatmap_index || !beatmap_metadata.last_updated || beatmap_index.last_updated == beatmap_metadata.last_updated) {
                localFileIsValid = true;
            }
        } else {
            beatmap_index = await localBeatmapStatus(beatmap_osu_id);
            if (beatmap_index && beatmap_index.last_updated == beatmap_metadata.last_updated) {
                localFileIsValid = true;
            }
        }
    }

    if (localFileIsValid) {
        return filePath;
    }

    // 2. Si no es válido o no está localmente, verificar si podemos recuperarlo desde Turso
    let tryTurso = false;
    if (!beatmap_index) {
        beatmap_index = await localBeatmapStatus(beatmap_osu_id);
    }

    if (beatmap_index) {
        if (beatmap_metadata && beatmap_metadata.checksum) {
            if (beatmap_index.checksum && beatmap_index.checksum === beatmap_metadata.checksum) {
                tryTurso = true;
            }
        } else if (!unranked_statuses.has(beatmap_metadata.status) || 
            (beatmap_index.last_updated == beatmap_metadata.last_updated)) {
            tryTurso = true;
        }
    }

    if (tryTurso && TursoDB.isTursoAvailable()) {
        try {
            const tursoBeatmap = await TursoDB.getBeatmapRawFile(beatmap_osu_id);
            if (tursoBeatmap && tursoBeatmap.data) {
                fs.mkdirSync(folderPath, { recursive: true });
                fs.writeFileSync(filePath, tursoBeatmap.data);
                console.log(`[BeatmapModel] Beatmap ${beatmap_osu_id} recuperado desde Turso.`);
                return filePath;
            }
        } catch (err) {
            console.warn(`[BeatmapModel] Error al descargar ${beatmap_osu_id} de Turso:`, err.message);
        }
    }

    // 3. Realizar la solicitud HTTP si el archivo no está en caché local ni en Supabase Storage
    let data;
    let downloadSuccess = false;
    const nowTime = Date.now();

    // Comprobar si debemos intentar con osu.direct (si está online o el cooldown expiró)
    const shouldTryDirect = osuDirectOnline || (nowTime - lastOsuDirectCheck > OSU_DIRECT_COOLDOWN);

    if (shouldTryDirect) {
        try {
            const response = await axios.get(`https://osu.direct/api/osu/${beatmap_osu_id}/raw`, {
                timeout: 2500, // Timeout reducido a 2.5s para no hacer esperar demasiado en caso de caída
                httpsAgent: new https.Agent({
                    rejectUnauthorized: false, // Ignorar certificados expirados
                }),
            });
            data = response.data;
            downloadSuccess = true;
            if (!osuDirectOnline) {
                osuDirectOnline = true;
                console.log("[BeatmapModel] osu.direct ha vuelto a estar online.");
            }
        } catch (error) {
            osuDirectOnline = false;
            lastOsuDirectCheck = Date.now();
            console.warn(`[BeatmapModel] osu.direct falló (${error.message}). Marcado como OFFLINE por 1 minuto. Intentando fallback a osu.ppy.sh...`);
        }
    }

    // Si falló osu.direct o está marcado como offline temporalmente, usar osu.ppy.sh como fallback inmediato a través de la cola de la API
    if (!downloadSuccess) {
        try {
            const response = await osuApiQueue.add(() => axios.get(`https://osu.ppy.sh/osu/${beatmap_osu_id}`, {
                timeout: 5000,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
                }
            }), 1);
            data = response.data;
            downloadSuccess = true;
        } catch (error) {
            console.error(`[BeatmapModel] Error crítico: No se pudo descargar el beatmap ${beatmap_osu_id} desde ninguna fuente.`, error.message);
            throw error;
        }
    }

    try {
        // Crear la carpeta recursivamente si no existe
        fs.mkdirSync(folderPath, { recursive: true });

        // Guardar el archivo físicamente
        fs.writeFileSync(filePath, data);

        const calculatedMD5 = crypto.createHash('md5').update(data).digest('hex');

        // Actualizar el index de beatmaps locales con el checksum
        await localBeatmapStatus(beatmap_osu_id, {
            ...beatmap_metadata,
            checksum: beatmap_metadata?.checksum || calculatedMD5
        });

        // Subir a Turso en segundo plano (reemplaza Supabase Storage para liberar cuota)
        if (TursoDB.isTursoAvailable()) {
            TursoDB.saveBeatmapRawFile(beatmap_osu_id, data, calculatedMD5)
                .then(saved => {
                    if (saved) {
                        console.log(`[BeatmapModel] Beatmap ${beatmap_osu_id} guardado exitosamente en Turso.`);
                    }
                })
                .catch(err => {
                    console.error(`[BeatmapModel] Excepción al guardar beatmap ${beatmap_osu_id} en Turso:`, err.message);
                });
        }

        return filePath;
    } catch (error) {
        console.error('Error al guardar el beatmap localmente:', error.message);
        throw error;
    }
}

const activeBeatmapPromises = new Map();

/**
 * Obtiene los detalles de dificultad de un beatmap dado, con caché de 1 hora.
 */
async function getBeatmap(beatmap_id, priority = 2) {
    if (typeof beatmap_id === 'string' && beatmap_id.startsWith('set/')) {
        const cached = beatmapCache.get(beatmap_id);
        const now = Date.now();
        if (cached && (now - cached.timestamp) < 3600000) {
            return cached.data;
        }

        const beatmapsetId = parseInt(beatmap_id.split('/')[1]);
        const beatmapset = await getBeatmapset(beatmapsetId, priority);
        if (beatmapset && beatmapset.beatmaps && beatmapset.beatmaps.length > 0) {
            // ponytail: picks the highest difficulty map from the set as a naive heuristic. Upgrade path: filter by target gamemode if specified.
            const sortedMaps = beatmapset.beatmaps.sort((a, b) => b.difficulty_rating - a.difficulty_rating);
            const chosenBeatmap = sortedMaps[0];
            
            const result = {
                id: chosenBeatmap.id,
                beatmapset_id: beatmapset.id,
                checksum: chosenBeatmap.checksum,
                max_combo: chosenBeatmap.max_combo || 0,
                status: beatmapset.status,
                ar: chosenBeatmap.ar,
                cs: chosenBeatmap.cs,
                accuracy: chosenBeatmap.accuracy,
                hp: chosenBeatmap.hp,
                bpm: chosenBeatmap.bpm || beatmapset.bpm,
                difficulty_rating: chosenBeatmap.difficulty_rating,
                mode: chosenBeatmap.mode,
                mode_int: chosenBeatmap.mode_int,
                version: chosenBeatmap.version,
                total_length: chosenBeatmap.total_length || 0,
                hit_length: chosenBeatmap.hit_length || 0,
                url: `https://osu.ppy.sh/beatmaps/${chosenBeatmap.id}`,
                beatmapset: {
                    id: beatmapset.id,
                    title: beatmapset.title,
                    artist: beatmapset.artist,
                    creator: beatmapset.creator,
                    covers: beatmapset.covers
                }
            };
            setWithLimit(beatmapCache, beatmap_id, { data: result, timestamp: Date.now() });
            return result;
        }
        throw new Error("No beatmaps found in beatmapset " + beatmapsetId);
    }

    let cleanId = beatmap_id;
    if (typeof beatmap_id === 'string') {
        const match = beatmap_id.match(/\/beatmaps\/(\d+)/) || beatmap_id.match(/\/b\/(\d+)/);
        if (match) {
            cleanId = parseInt(match[1]);
        } else if (/^\d+$/.test(beatmap_id)) {
            cleanId = parseInt(beatmap_id);
        }
    } else if (typeof beatmap_id === 'number') {
        cleanId = beatmap_id;
    }

    const cached = beatmapCache.get(cleanId);
    const now = Date.now();
    if (cached && (now - cached.timestamp) < 3600000) {
        return cached.data;
    }

    // 1. Intentar buscar en la base de datos local (ranked_beatmaps) primero
    try {
        const supabase = getSupabaseClient();
        if (supabase) {
            const { data: dbMaps, error } = await supabase
                .from('ranked_beatmaps')
                .select('*')
                .eq('beatmap_id', cleanId)
                .limit(1);

            const dbMap = dbMaps?.[0];

            if (!error && dbMap) {
                const STATUS_MAP = {
                    1: 'ranked',
                    2: 'approved',
                    3: 'qualified',
                    4: 'loved'
                };
                const result = {
                    id: dbMap.beatmap_id,
                    beatmapset_id: dbMap.beatmapset_id,
                    max_combo: dbMap.max_combo || 0,
                    status: STATUS_MAP[dbMap.ranked_status] || 'ranked',
                    ar: dbMap.ar,
                    cs: dbMap.cs,
                    accuracy: dbMap.od,
                    hp: dbMap.hp,
                    bpm: dbMap.bpm,
                    difficulty_rating: dbMap.stars,
                    mode: dbMap.mode === 0 ? 'osu' : dbMap.mode === 1 ? 'taiko' : dbMap.mode === 2 ? 'fruits' : 'mania',
                    mode_int: dbMap.mode,
                    version: dbMap.version,
                    total_length: dbMap.total_length || 0,
                    hit_length: dbMap.hit_length || 0,
                    url: `https://osu.ppy.sh/beatmaps/${dbMap.beatmap_id}`,
                    beatmapset: {
                        id: dbMap.beatmapset_id,
                        title: dbMap.title,
                        artist: dbMap.artist,
                        creator: dbMap.creator,
                        covers: {
                            cover: `https://assets.ppy.sh/beatmaps/${dbMap.beatmapset_id}/covers/cover.jpg`,
                            "cover@2x": `https://assets.ppy.sh/beatmaps/${dbMap.beatmapset_id}/covers/cover@2x.jpg`,
                            list: `https://assets.ppy.sh/beatmaps/${dbMap.beatmapset_id}/covers/list.jpg`,
                            "list@2x": `https://assets.ppy.sh/beatmaps/${dbMap.beatmapset_id}/covers/list@2x.jpg`,
                            card: `https://assets.ppy.sh/beatmaps/${dbMap.beatmapset_id}/covers/card.jpg`,
                            "card@2x": `https://assets.ppy.sh/beatmaps/${dbMap.beatmapset_id}/covers/card@2x.jpg`,
                            slimcover: `https://assets.ppy.sh/beatmaps/${dbMap.beatmapset_id}/covers/slimcover.jpg`,
                            "slimcover@2x": `https://assets.ppy.sh/beatmaps/${dbMap.beatmapset_id}/covers/slimcover@2x.jpg`
                        }
                    }
                };
                setWithLimit(beatmapCache, cleanId, { data: result, timestamp: Date.now() });
                return result;
            }
        }
    } catch (dbErr) {
        Logger.system(`Error al consultar ranked_beatmaps para beatmap ${cleanId}: ${dbErr.message}`);
    }

    if (activeBeatmapPromises.has(cleanId)) {
        return activeBeatmapPromises.get(cleanId);
    }

    const promise = (async () => {
        await OsuUserModel.NewloadToken();
        const result = await osuApiQueue.add(() => v2.beatmaps.details({
            type: 'difficulty',
            id: cleanId
        }), priority);
        setWithLimit(beatmapCache, cleanId, { data: result, timestamp: Date.now() });

        if (result && result.id) {
            try {
                const mapObj = {
                    beatmap_id: result.id,
                    beatmapset_id: result.beatmapset_id,
                    title: result.beatmapset?.title || '',
                    artist: result.beatmapset?.artist || '',
                    creator: result.beatmapset?.creator || '',
                    version: result.version || '',
                    stars: result.difficulty_rating || 0,
                    mode: result.mode_int !== undefined ? result.mode_int : 0,
                    bpm: result.bpm || 0,
                    ar: result.ar || 0,
                    od: result.accuracy || 0,
                    cs: result.cs || 0,
                    hp: result.drain || 0,
                    max_combo: result.max_combo || 0,
                    status: result.status || 'ranked',
                    updated_at: new Date().toISOString()
                };
                const TursoDB = require('../db/turso.js');
                await TursoDB.saveBeatmap(mapObj).catch(() => {});
                const { getSupabaseClient } = require('../db/database.js');
                const supabase = getSupabaseClient();
                if (supabase) {
                    await supabase.from('ranked_beatmaps').upsert({
                        ...mapObj,
                        ranked_status: result.status === 'ranked' ? 1 : (result.status === 'approved' ? 2 : 0)
                    }, { onConflict: 'beatmap_id' }).catch(() => {});
                }
            } catch (e) {}
        }

        return result;
    })();

    activeBeatmapPromises.set(cleanId, promise);
    try {
        return await promise;
    } finally {
        activeBeatmapPromises.delete(cleanId);
    }
}

/**
 * Garantiza que un objeto de beatmap cuente con su hash MD5 (`checksum`).
 * Necesario porque la tabla `ranked_beatmaps` en Supabase no almacena checksum.
 * @param {object} beatmap
 * @returns {Promise<string|null>}
 */
async function ensureBeatmapChecksum(beatmap) {
    if (!beatmap || !beatmap.id) return beatmap?.checksum || null;
    if (beatmap.checksum) return beatmap.checksum;

    const cleanId = Number(beatmap.id);
    if (!Number.isFinite(cleanId)) return null;

    // 1. Buscar primero en el índice local de beatmaps (Supabase `beatmaps`)
    try {
        const localStatus = await localBeatmapStatus(cleanId);
        if (localStatus?.checksum) {
            beatmap.checksum = localStatus.checksum;
            const cached = beatmapCache.get(cleanId);
            if (cached?.data) cached.data.checksum = localStatus.checksum;
            return localStatus.checksum;
        }
    } catch {}

    // 2. Fallback a la API v2 de Bancho
    try {
        await OsuUserModel.NewloadToken();
        const details = await osuApiQueue.add(() => v2.beatmaps.details({
            type: 'difficulty',
            id: cleanId
        }), 10);
        if (details?.checksum) {
            beatmap.checksum = details.checksum;
            const cached = beatmapCache.get(cleanId);
            if (cached?.data) cached.data.checksum = details.checksum;
            localBeatmapStatus(cleanId, { ...beatmap, checksum: details.checksum }).catch(() => {});
            return details.checksum;
        }
    } catch (err) {
        Logger.system(`[BeatmapModel] Error obteniendo checksum para beatmap ${cleanId}: ${err.message}`);
    }

    return null;
}

/**
 * Obtiene los detalles de un beatmapset (incluyendo todas sus dificultades).
 */
async function getBeatmapset(beatmapset_id, priority = 2) {
    const cleanId = typeof beatmapset_id === 'string' ? parseInt(beatmapset_id) : beatmapset_id;
    if (isNaN(cleanId)) return null;

    const cached = beatmapsetCache.get(cleanId);
    const now = Date.now();
    if (cached && (now - cached.timestamp) < 3600000) {
        return cached.data;
    }

    await OsuUserModel.NewloadToken();
    const result = await osuApiQueue.add(() => v2.beatmaps.details({
        type: 'set',
        id: cleanId
    }), priority);

    setWithLimit(beatmapsetCache, cleanId, { data: result, timestamp: Date.now() });
    return result;
}

/**
 * Obtiene los detalles de dificultad para múltiples beatmaps en lote consultando a la DB.
 * Esto evita consultas secuenciales individuales y peticiones HTTP.
 */
async function batchGetBeatmaps(beatmapIds) {
    if (!Array.isArray(beatmapIds) || beatmapIds.length === 0) {
        return [];
    }

    const cleanIds = beatmapIds.map(id => {
        if (typeof id === 'string') {
            return parseInt(id);
        }
        return id;
    }).filter(id => !isNaN(id));

    if (cleanIds.length === 0) return [];

    // Encontrar qué IDs NO están en la caché
    const idsToQuery = [];
    const now = Date.now();
    for (const id of cleanIds) {
        const cached = beatmapCache.get(id);
        if (!cached || (now - cached.timestamp) >= 3600000) {
            idsToQuery.push(id);
        }
    }

    if (idsToQuery.length > 0) {
        try {
            const supabase = getSupabaseClient();
            if (supabase) {
                const { data, error } = await supabase
                    .from('ranked_beatmaps')
                    .select('*')
                    .in('beatmap_id', idsToQuery);

                if (!error && data) {
                    const STATUS_MAP = {
                        1: 'ranked',
                        2: 'approved',
                        3: 'qualified',
                        4: 'loved'
                    };
                    for (const dbMap of data) {
                        const result = {
                            id: dbMap.beatmap_id,
                            beatmapset_id: dbMap.beatmapset_id,
                            max_combo: dbMap.max_combo || 0,
                            status: STATUS_MAP[dbMap.ranked_status] || 'ranked',
                            ar: dbMap.ar,
                            cs: dbMap.cs,
                            accuracy: dbMap.od,
                            hp: dbMap.hp,
                            bpm: dbMap.bpm,
                            difficulty_rating: dbMap.stars,
                            mode: dbMap.mode === 0 ? 'osu' : dbMap.mode === 1 ? 'taiko' : dbMap.mode === 2 ? 'fruits' : 'mania',
                            mode_int: dbMap.mode,
                            version: dbMap.version,
                            total_length: dbMap.total_length || 0,
                            hit_length: dbMap.hit_length || 0,
                            url: `https://osu.ppy.sh/beatmaps/${dbMap.beatmap_id}`,
                            beatmapset: {
                                id: dbMap.beatmapset_id,
                                title: dbMap.title,
                                artist: dbMap.artist,
                                creator: dbMap.creator,
                                covers: {
                                    cover: `https://assets.ppy.sh/beatmaps/${dbMap.beatmapset_id}/covers/cover.jpg`,
                                    "cover@2x": `https://assets.ppy.sh/beatmaps/${dbMap.beatmapset_id}/covers/cover@2x.jpg`,
                                    list: `https://assets.ppy.sh/beatmaps/${dbMap.beatmapset_id}/covers/list.jpg`,
                                    "list@2x": `https://assets.ppy.sh/beatmaps/${dbMap.beatmapset_id}/covers/list@2x.jpg`,
                                    card: `https://assets.ppy.sh/beatmaps/${dbMap.beatmapset_id}/covers/card.jpg`,
                                    "card@2x": `https://assets.ppy.sh/beatmaps/${dbMap.beatmapset_id}/covers/card@2x.jpg`,
                                    slimcover: `https://assets.ppy.sh/beatmaps/${dbMap.beatmapset_id}/covers/slimcover.jpg`,
                                    "slimcover@2x": `https://assets.ppy.sh/beatmaps/${dbMap.beatmapset_id}/covers/slimcover@2x.jpg`
                                }
                            }
                        };
                        setWithLimit(beatmapCache, dbMap.beatmap_id, { data: result, timestamp: Date.now() });
                    }
                }
            }
        } catch (dbErr) {
            Logger.system(`Error en consulta por lote de ranked_beatmaps: ${dbErr.message}`);
        }
    }

    // Retornar los mapas que ya están en caché (que ahora incluye los recién consultados de la DB)
    const results = [];
    for (const id of cleanIds) {
        const cached = beatmapCache.get(id);
        if (cached) {
            results.push(cached.data);
        }
    }
    return results;
}

const md5LookupCache = new Map();
const MAX_MD5_CACHE = 1000;

/**
 * Busca los detalles de dificultad de un beatmap dado su hash MD5 con caché en memoria y Supabase.
 */
async function lookupBeatmapByMD5(md5) {
    if (!md5) return null;
    const cleanMd5 = String(md5).trim().toLowerCase();
    if (md5LookupCache.has(cleanMd5)) {
        return md5LookupCache.get(cleanMd5);
    }

    // 1. Consultar base de datos local / Supabase (evita saturar el rate limit de osu! v2 API)
    try {
        const { getSupabaseClient } = require('../db/database.js');
        const supabase = getSupabaseClient();
        if (supabase) {
            const { data: rows } = await supabase
                .from('local_beatmaps')
                .select('*')
                .eq('checksum', cleanMd5)
                .limit(1);
            if (rows && rows[0]?.beatmap_id) {
                const bm = await getBeatmap(rows[0].beatmap_id).catch(() => null);
                if (bm && bm.id) {
                    if (md5LookupCache.size >= MAX_MD5_CACHE) {
                        const firstKey = md5LookupCache.keys().next().value;
                        md5LookupCache.delete(firstKey);
                    }
                    md5LookupCache.set(cleanMd5, bm);
                    return bm;
                }
            }
        }
    } catch {}

    // 2. Fallback a la API de osu! v2 si no está en la base de datos local
    await OsuUserModel.NewloadToken();
    try {
        const result = await osuApiQueue.add(() => v2.beatmaps.lookup({ type: 'difficulty', checksum: cleanMd5 }), 10);
        if (result && result.id) {
            if (md5LookupCache.size >= MAX_MD5_CACHE) {
                const firstKey = md5LookupCache.keys().next().value;
                md5LookupCache.delete(firstKey);
            }
            md5LookupCache.set(cleanMd5, result);

            // Guardar pasivamente en local_beatmaps para no volver a consultar la API
            try {
                const { getSupabaseClient } = require('../db/database.js');
                const supabase = getSupabaseClient();
                if (supabase) {
                    supabase.from('local_beatmaps').upsert({
                        beatmap_id: String(result.id),
                        checksum: cleanMd5,
                        status: result.status,
                        name: `[${result.version}]`
                    }, { onConflict: 'beatmap_id' }).catch(() => {});
                }
            } catch {}
        }
        return result;
    } catch (e) {
        return null;
    }
}

/**
 * Busca detalles de beatmaps en lote por sus hashes MD5 optimizado en una sola consulta a Supabase.
 */
async function lookupBeatmapsByMD5Batch(md5List) {
    if (!Array.isArray(md5List) || md5List.length === 0) return new Map();
    const result = new Map();
    const missing = [];

    for (const md5 of md5List) {
        if (!md5) continue;
        const clean = String(md5).trim().toLowerCase();
        if (md5LookupCache.has(clean)) {
            result.set(clean, md5LookupCache.get(clean));
        } else {
            missing.push(clean);
        }
    }

    if (missing.length === 0) return result;

    try {
        const { getSupabaseClient } = require('../db/database.js');
        const supabase = getSupabaseClient();
        if (supabase) {
            const { data: rows } = await supabase
                .from('local_beatmaps')
                .select('*')
                .in('checksum', missing);
            if (rows) {
                for (const row of rows) {
                    if (row.checksum && row.beatmap_id) {
                        const bm = await getBeatmap(row.beatmap_id).catch(() => null);
                        if (bm && bm.id) {
                            md5LookupCache.set(row.checksum.toLowerCase(), bm);
                            result.set(row.checksum.toLowerCase(), bm);
                        }
                    }
                }
            }
        }
    } catch {}

    const stillMissing = missing.filter(m => !result.has(m));
    if (stillMissing.length > 0) {
        for (const md5 of stillMissing) {
            const bm = await lookupBeatmapByMD5(md5);
            if (bm) result.set(md5, bm);
        }
    }

    return result;
}

const ppsCaches = {};
const PPS_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 horas

function parseCSV(csvText) {
    const lines = csvText.split(/\r?\n/).filter(line => line.trim().length > 0);
    if (lines.length === 0) return [];
    const headers = lines[0].split(",");
    
    return lines.slice(1).map(line => {
        const parts = [];
        let current = "";
        let inQuotes = false;
        for (let i = 0; i < line.length; i++) {
            const char = line[i];
            if (char === '"') {
                inQuotes = !inQuotes;
            } else if (char === ',' && !inQuotes) {
                parts.push(current);
                current = "";
            } else {
                current += char;
            }
        }
        parts.push(current);
        
        const row = {};
        headers.forEach((header, index) => {
            let val = parts[index] || "";
            if (val.startsWith('"') && val.endsWith('"')) {
                val = val.slice(1, -1);
            }
            row[header.trim()] = val.trim();
        });
        return row;
    });
}

async function getOsuPpsData(gamemode = 'osu') {
    const normalizedMode = (gamemode || 'osu').toLowerCase();
    const validModes = ['osu', 'taiko', 'mania', 'fruits'];
    const mode = validModes.includes(normalizedMode) ? normalizedMode : 'osu';

    const now = Date.now();
    const cached = ppsCaches[mode];
    if (cached && (now - cached.timestamp) < PPS_CACHE_TTL) {
        return cached.data;
    }

    const diffsUrl = `https://raw.githubusercontent.com/grumd/osu-pps/data/data/maps/${mode}/diffs.csv`;
    const mapsetsUrl = `https://raw.githubusercontent.com/grumd/osu-pps/data/data/maps/${mode}/mapsets.csv`;

    try {
        const [diffsRes, mapsetsRes] = await Promise.all([
            axios.get(diffsUrl, { timeout: 10000 }),
            axios.get(mapsetsUrl, { timeout: 10000 })
        ]);

        const diffs = parseCSV(diffsRes.data);
        const mapsets = parseCSV(mapsetsRes.data);

        const mapsetsMap = new Map();
        mapsets.forEach(set => {
            mapsetsMap.set(set.s, set);
        });

        const data = { diffs, mapsetsMap };
        ppsCaches[mode] = { data, timestamp: now };
        return data;
    } catch (error) {
        console.error(`Error al descargar datos de osu-pps para el modo ${mode}:`, error.message);
        if (cached) {
            return cached.data; // Fallback a la caché expirada
        }
        throw error;
    }
}

let lastScraperBlockTime = 0;
const tagsDetailCache = new Map();

const USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:123.0) Gecko/20100101 Firefox/123.0',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.3 Safari/605.1.15',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36 OPR/107.0.0.0'
];

async function getBeatmapsetTagsDetail(beatmapsetId, priority = 0) {
    const now = Date.now();
    
    // Si fuimos bloqueados recientemente por Cloudflare, evitar nuevas peticiones HTTP por 15 minutos
    if (now - lastScraperBlockTime < 15 * 60 * 1000) {
        return null;
    }

    const cached = tagsDetailCache.get(beatmapsetId);
    if (cached && (now - cached.timestamp) < (cached.isError ? 3600000 : 3600000 * 24)) { // Caché de error por 1 hora, tags por 24 horas
        return cached.isError ? null : cached.data;
    }

    return osuApiQueue.add(async () => {
        try {
            const randomUA = USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
            const url = `https://osu.ppy.sh/beatmapsets/${beatmapsetId}`;
            const res = await axios.get(url, {
                headers: { 
                    'User-Agent': randomUA,
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
                    'Accept-Language': 'es-ES,es;q=0.8,en-US;q=0.5,en;q=0.3',
                    'Referer': 'https://osu.ppy.sh/beatmapsets',
                    'Cache-Control': 'no-cache',
                    'Pragma': 'no-cache'
                },
                timeout: 5000
            });
            const cheerio = require('cheerio');
            const $ = cheerio.load(res.data);
            const jsonText = $('#json-beatmapset').html();
            if (!jsonText) {
                return null;
            }
            const data = JSON.parse(jsonText);
            const result = {
                related_tags: data.related_tags || [],
                beatmaps: (data.beatmaps || []).map(b => ({
                    id: b.id,
                    top_tag_ids: b.top_tag_ids || []
                }))
            };
            
            tagsDetailCache.set(beatmapsetId, { data: result, timestamp: Date.now(), isError: false });
            return result;
        } catch (e) {
            const is403 = e.response && e.response.status === 403;
            if (is403) {
                lastScraperBlockTime = Date.now();
                Logger.system(`Scraper: Bloqueo 403 por Cloudflare al obtener tags detallados para beatmapset ${beatmapsetId} (cooldown de scraping activado por 15 minutos).`);
                tagsDetailCache.set(beatmapsetId, { data: null, timestamp: Date.now(), isError: true });
            } else if (isExternalApiOutageError(e)) {
                osuApiQueue.recordOutage(e, 'BeatmapScraper');
            } else {
                Logger.system(`Scraper: Error al obtener tags detallados para beatmapset ${beatmapsetId}: ${e.message}`);
                tagsDetailCache.set(beatmapsetId, { data: null, timestamp: Date.now(), isError: true });
            }
            return null;
        }
    }, priority);
}

function getTagsForBeatmap(detail, beatmapId) {
    if (!detail || !detail.beatmaps || !detail.related_tags) return [];
    
    const bm = detail.beatmaps.find(b => b.id === parseInt(beatmapId));
    if (!bm || !bm.top_tag_ids || bm.top_tag_ids.length === 0) {
        // Evitamos heredar tags del set completo si el set tiene más de una dificultad
        if (detail.beatmaps.length > 1) {
            return [];
        }
        return detail.related_tags.map(t => t.name);
    }
    
    const tagMap = new Map();
    detail.related_tags.forEach(t => {
        tagMap.set(t.id, t.name);
    });
    
    // Solo consideramos tags que alcancen el umbral de visualización oficial de la UI de osu! (al menos 5 votos)
    return bm.top_tag_ids
        .filter(obj => obj.count >= 5)
        .map(obj => tagMap.get(obj.tag_id))
        .filter(Boolean);
}

async function updateBeatmapsetTagsInDB(beatmapsetId, detail, supabase = null) {
    const dbClient = supabase || getSupabaseClient();
    if (!dbClient || !detail) return;

    try {
        const promises = detail.beatmaps.map(async (bm) => {
            const tags = getTagsForBeatmap(detail, bm.id);
            const cleanTags = [...tags.map(t => t.toLowerCase().trim()).filter(t => t.length > 1), "meta/validated"];
            
            return dbClient
                .from('ranked_beatmaps')
                .update({ user_tags: cleanTags })
                .eq('beatmap_id', bm.id);
        });
        
        await Promise.all(promises);
    } catch (err) {
        Logger.system(`Error al actualizar tags por dificultad en BD para set ${beatmapsetId}: ${err.message}`);
    }
}

async function getBeatmapsetTags(beatmapsetId, priority = 0) {
    const detail = await getBeatmapsetTagsDetail(beatmapsetId, priority);
    if (!detail || !detail.related_tags) return null;
    return detail.related_tags.map(t => t.name);
}

function isScraperBlocked() {
    return (Date.now() - lastScraperBlockTime) < 15 * 60 * 1000;
}

/**
 * Guarda un beatmap en la tabla ranked_beatmaps de Supabase.
 */
async function saveBeatmapToDB(beatmap, supabase = null) {
    const dbClient = supabase || getSupabaseClient();
    if (!dbClient || !beatmap) return;

    try {
        const set = beatmap.beatmapset || {};
        
        let statusNum = 1; // ranked por defecto
        if (set.ranked !== undefined) {
            statusNum = set.ranked;
        } else if (beatmap.status !== undefined) {
            const STATUS_TO_NUM = {
                'ranked': 1,
                'approved': 2,
                'qualified': 3,
                'loved': 4
            };
            statusNum = STATUS_TO_NUM[beatmap.status.toLowerCase()] || 1;
        } else if (set.status !== undefined) {
            const STATUS_TO_NUM = {
                'ranked': 1,
                'approved': 2,
                'qualified': 3,
                'loved': 4
            };
            statusNum = STATUS_TO_NUM[set.status.toLowerCase()] || 1;
        }

        const beatmapData = {
            beatmap_id: beatmap.id,
            beatmapset_id: beatmap.beatmapset_id,
            title: set.title || 'Beatmap',
            artist: set.artist || 'Unknown',
            creator: set.creator || 'Unknown',
            version: beatmap.version || 'Normal',
            stars: beatmap.difficulty_rating || 0,
            mode: beatmap.mode_int !== undefined ? beatmap.mode_int : 0,
            bpm: beatmap.bpm || 0,
            total_length: beatmap.total_length || 0,
            hit_length: beatmap.hit_length || 0,
            ar: beatmap.ar || 0,
            cs: beatmap.cs || 0,
            od: beatmap.accuracy !== undefined ? beatmap.accuracy : 0,
            hp: beatmap.hp !== undefined ? beatmap.hp : (beatmap.drain !== undefined ? beatmap.drain : 0),
            max_combo: beatmap.max_combo || null,
            genre: (set.genre && set.genre.name) ? set.genre.name : 'Unspecified',
            language: (set.language && set.language.name) ? set.language.name : 'Unspecified',
            ranked_status: statusNum,
            created_at: new Date().toISOString()
        };

        const TursoDB = require('../db/turso.js');
        if (TursoDB.isTursoAvailable()) {
            try {
                await TursoDB.saveBeatmap(beatmapData);
                console.log(`[BeatmapModel] Beatmap ${beatmap.id} (${set.title}) guardado/actualizado en Turso.`);
            } catch (tursoMapErr) {
                console.error(`[BeatmapModel] Error al guardar beatmap ${beatmap.id} en Turso:`, tursoMapErr.message);
            }
        } else if (dbClient) {
            const { error } = await dbClient
                .from('ranked_beatmaps')
                .upsert(beatmapData, { onConflict: 'beatmap_id' });

            if (error) {
                Logger.system(`Error al guardar beatmap ${beatmap.id} en la base de datos: ${error.message}`);
            } else {
                console.log(`[BeatmapModel] Beatmap ${beatmap.id} (${set.title}) guardado/actualizado en ranked_beatmaps.`);
            }
        }
    } catch (err) {
        Logger.system(`Excepción al guardar beatmap ${beatmap.id} en la base de datos: ${err.message}`);
    }
}

const modeAttrCache = new Map();

/**
 * Obtiene los atributos de dificultad (estrellas, maxCombo, modo) para un modo de juego objetivo.
 * Si el modo coincide con el nativo del beatmap, devuelve los atributos nativos de inmediato.
 * Si el beatmap es convertido, calcula los atributos de dificultad convertidos con el motor de PP.
 */
async function getBeatmapModeAttributes(beatmap_metadata, targetMode, engineChoice = null) {
    if (!beatmap_metadata) {
        return { stars: 0, maxCombo: 0, mode: targetMode || 'osu' };
    }

    const rulesetMap = { 0: 'osu', 1: 'taiko', 2: 'fruits', 3: 'mania' };
    let normTargetMode = targetMode;
    if (typeof normTargetMode === 'number') {
        normTargetMode = rulesetMap[normTargetMode] || 'osu';
    }
    normTargetMode = (normTargetMode || beatmap_metadata.mode || 'osu').toLowerCase();

    let normNativeMode = beatmap_metadata.mode;
    if (typeof normNativeMode === 'number') {
        normNativeMode = rulesetMap[normNativeMode] || 'osu';
    }
    normNativeMode = (normNativeMode || 'osu').toLowerCase();

    const nativeStars = typeof beatmap_metadata.difficulty_rating === 'number'
        ? beatmap_metadata.difficulty_rating
        : parseFloat(beatmap_metadata.difficulty_rating || 0);

    // Si coincide con el modo nativo, no requiere conversión
    if (normTargetMode === normNativeMode) {
        return {
            stars: nativeStars,
            maxCombo: beatmap_metadata.max_combo || 0,
            mode: normNativeMode
        };
    }

    // Caché en memoria para evitar recalcular múltiples veces en paginaciones
    const cacheKey = `${beatmap_metadata.id}:${normTargetMode}:${engineChoice || 'default'}`;
    const cached = modeAttrCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < 3600000)) {
        return cached.data;
    }

    try {
        const engine = ppEngine.getEngine(engineChoice);
        const map = await getBeatmap_osu(beatmap_metadata.beatmapset_id, beatmap_metadata.id, beatmap_metadata, engineChoice);

        const gameModeMap = {
            'osu': engine.GameMode.Osu,
            'taiko': engine.GameMode.Taiko,
            'fruits': engine.GameMode.Catch,
            'mania': engine.GameMode.Mania,
            0: engine.GameMode.Osu,
            1: engine.GameMode.Taiko,
            2: engine.GameMode.Catch,
            3: engine.GameMode.Mania
        };

        const activeMode = gameModeMap[normTargetMode] !== undefined ? gameModeMap[normTargetMode] : engine.GameMode.Osu;
        if (map.mode !== activeMode) {
            map.convert(activeMode);
        }

        const baseAttrs = new engine.Difficulty({ mods: [] }).calculate(map);
        const stars = (baseAttrs && typeof baseAttrs.stars === 'number') ? baseAttrs.stars : nativeStars;
        const maxCombo = (baseAttrs && typeof baseAttrs.maxCombo === 'number') ? baseAttrs.maxCombo : (beatmap_metadata.max_combo || 0);
        map.free();

        const result = { stars, maxCombo, mode: normTargetMode };
        setWithLimit(modeAttrCache, cacheKey, { data: result, timestamp: Date.now() });
        return result;
    } catch (err) {
        console.error(`[BeatmapModel] Error al calcular estrellas para modo ${normTargetMode}:`, err.message);

        // Fallback a API de atributos oficial si hay token disponible
        try {
            const fs = require('fs');
            let globalToken = null;
            try {
                const tokenData = JSON.parse(fs.readFileSync('./osu_api_extended_token.json', 'utf8'));
                globalToken = tokenData.access_token;
            } catch {}

            if (globalToken) {
                const apiRes = await osuApiQueue.add(() => fetch(`https://osu.ppy.sh/api/v2/beatmaps/${beatmap_metadata.id}/attributes`, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${globalToken}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({ ruleset: normTargetMode })
                }), 10);
                if (apiRes.ok) {
                    const json = await apiRes.json();
                    if (json && json.attributes && typeof json.attributes.star_rating === 'number') {
                        const result = {
                            stars: json.attributes.star_rating,
                            maxCombo: json.attributes.max_combo || beatmap_metadata.max_combo || 0,
                            mode: normTargetMode
                        };
                        setWithLimit(modeAttrCache, cacheKey, { data: result, timestamp: Date.now() });
                        return result;
                    }
                }
            }
        } catch (apiErr) {
            console.error(`[BeatmapModel] Fallback API de atributos falló:`, apiErr.message);
        }

        return {
            stars: nativeStars,
            maxCombo: beatmap_metadata.max_combo || 0,
            mode: normTargetMode
        };
    }
}

/**
 * Calcula las estadísticas modificadas de un beatmap aplicando mods (DT, HT, HR, EZ, DA, etc.)
 * utilizando BeatmapAttributesBuilder de sengo-pp.
 * 
 * @param {Object} beatmap - Objeto con atributos del mapa (cs, ar, od/accuracy, hp/drain, bpm).
 * @param {Array|string} mods - Mods de la jugada (array de objetos { acronym } o strings, o mod string).
 * @param {string|number} mode - Modo de juego ('osu', 'taiko', 'fruits', 'mania' o 0, 1, 2, 3).
 * @returns {Object} Estadísticas ajustadas { cs, ar, od, hp, bpm, clockRate, baseCs, baseAr, baseOd, baseHp, baseBpm }
 */
function getBeatmapAdjustedStats(beatmap = {}, mods = [], mode = 'osu') {
    let baseCs = beatmap.cs !== undefined ? Number(beatmap.cs) : 0;
    let baseAr = beatmap.ar !== undefined ? Number(beatmap.ar) : (beatmap.accuracy !== undefined ? Number(beatmap.accuracy) : 0);
    let baseOd = beatmap.accuracy !== undefined ? Number(beatmap.accuracy) : (beatmap.od !== undefined ? Number(beatmap.od) : (beatmap.ar !== undefined ? Number(beatmap.ar) : 0));
    let baseHp = beatmap.drain !== undefined ? Number(beatmap.drain) : (beatmap.hp !== undefined ? Number(beatmap.hp) : 0);
    const baseBpm = Math.round(beatmap.bpm || 0);

    const originalBaseCs = baseCs;
    const originalBaseAr = baseAr;
    const originalBaseOd = baseOd;
    const originalBaseHp = baseHp;

    let explicitClockRate = null;
    let droidRateMultiplier = null;
    let hasDT = false;
    let hasHT = false;

    // Si hay mod DA (Difficulty Adjust) o rate adjust, extraer las sobreescrituras de atributos
    if (Array.isArray(mods)) {
        for (const m of mods) {
            const acr = (typeof m === 'string' ? m : (m?.acronym || '')).toUpperCase();
            if (acr === 'DT' || acr === 'NC') hasDT = true;
            if (acr === 'HT' || acr === 'DC') hasHT = true;

            if (typeof m === 'object' && m !== null) {
                if (acr === 'DA' && m.settings) {
                    if (m.settings.circle_size !== undefined && m.settings.circle_size !== null) {
                        baseCs = Number(m.settings.circle_size);
                    }
                    if (m.settings.approach_rate !== undefined && m.settings.approach_rate !== null) {
                        baseAr = Number(m.settings.approach_rate);
                    }
                    if (m.settings.overall_difficulty !== undefined && m.settings.overall_difficulty !== null) {
                        baseOd = Number(m.settings.overall_difficulty);
                    }
                    if (m.settings.drain_rate !== undefined && m.settings.drain_rate !== null) {
                        baseHp = Number(m.settings.drain_rate);
                    }
                }
                if (m.settings?.speed_change != null) {
                    explicitClockRate = Number(m.settings.speed_change);
                } else if (m.settings?.clock_rate != null) {
                    explicitClockRate = Number(m.settings.clock_rate);
                } else if (m.settings?.rateMultiplier != null) {
                    droidRateMultiplier = Number(m.settings.rateMultiplier);
                }
            } else if (typeof m === 'string') {
                const match = m.match(/^(\d+(?:\.\d+)?)x$/i);
                if (match) {
                    explicitClockRate = parseFloat(match[1]);
                }
            }
        }
    }

    // En osu!droid, CS(rateMultiplier) se multiplica con DT/NC (1.5x) o HT/DC (0.75x)
    if (droidRateMultiplier !== null && Number.isFinite(droidRateMultiplier) && droidRateMultiplier > 0) {
        const baseSpeedModRate = hasDT ? 1.5 : (hasHT ? 0.75 : 1.0);
        explicitClockRate = baseSpeedModRate * droidRateMultiplier;
    }

    const gameModeMap = {
        'osu': ppEngine.GameMode.Osu,
        'taiko': ppEngine.GameMode.Taiko,
        'fruits': ppEngine.GameMode.Catch,
        'catch': ppEngine.GameMode.Catch,
        'ctb': ppEngine.GameMode.Catch,
        'mania': ppEngine.GameMode.Mania,
        0: ppEngine.GameMode.Osu,
        1: ppEngine.GameMode.Taiko,
        2: ppEngine.GameMode.Catch,
        3: ppEngine.GameMode.Mania
    };
    const activeMode = gameModeMap[mode] !== undefined ? gameModeMap[mode] : ppEngine.GameMode.Osu;

    let modCs = baseCs;
    let modAr = baseAr;
    let modOd = baseOd;
    let modHp = baseHp;
    let clockRate = explicitClockRate || 1.0;

    try {
        const safeBuilderMods = Array.isArray(mods)
            ? mods.filter(m => {
                const acr = (typeof m === 'string' ? m : (m?.acronym || '')).toUpperCase();
                return !['CS', 'PR', 'RV', 'SU', 'RE', 'SC', 'S2'].includes(acr);
            })
            : (mods || []);
        const builderParams = {
            cs: baseCs,
            ar: baseAr,
            od: baseOd,
            hp: baseHp,
            mode: activeMode,
            mods: safeBuilderMods
        };
        if (explicitClockRate !== null && !isNaN(explicitClockRate) && explicitClockRate > 0) {
            builderParams.clockRate = explicitClockRate;
        }
        const builder = new ppEngine.BeatmapAttributesBuilder(builderParams);
        const attrs = builder.build();
        if (attrs) {
            modCs = attrs.cs !== undefined ? attrs.cs : baseCs;
            modAr = attrs.ar !== undefined ? attrs.ar : baseAr;
            modOd = attrs.od !== undefined ? attrs.od : baseOd;
            modHp = attrs.hp !== undefined ? attrs.hp : baseHp;
            clockRate = attrs.clockRate || explicitClockRate || 1.0;
        }
    } catch {
        // En caso de error, se mantienen las estadísticas base
    }

    const modBpm = Math.round(baseBpm * clockRate);

    return {
        cs: modCs,
        ar: modAr,
        od: modOd,
        hp: modHp,
        bpm: modBpm,
        clockRate,
        baseCs: originalBaseCs,
        baseAr: originalBaseAr,
        baseOd: originalBaseOd,
        baseHp: originalBaseHp,
        baseBpm
    };
}

/**
 * Enriquece los metadatos de un objeto beatmap destino con los atributos de un beatmap origen.
 * Asegura que campos clave como cs, ar, accuracy/od, hp/drain, bpm, total_length, etc., queden poblados
 * con prioridad en los datos del mapa oficial.
 */
function enrichBeatmapMetadata(target = {}, source = {}) {
    if (!source || typeof source !== 'object') return target;
    if (source.id != null) target.id = source.id;
    if (source.beatmapset_id != null) target.beatmapset_id = source.beatmapset_id;
    const isConvert = target.convert === true || (target.mode != null && source.mode != null && target.mode !== source.mode);
    if (!isConvert) {
        if (source.version != null) target.version = source.version;
        if (source.difficulty_rating != null) target.difficulty_rating = Number(source.difficulty_rating);
        if (source.cs != null) target.cs = Number(source.cs);
        if (source.mode != null) target.mode = source.mode;
        if (source.max_combo != null) target.max_combo = Number(source.max_combo);
    }
    if (source.ar != null) target.ar = Number(source.ar);
    const acc = source.accuracy ?? source.od;
    if (acc != null) target.accuracy = Number(acc);
    const hp = source.hp ?? source.drain;
    if (hp != null) target.hp = Number(hp);
    if (source.drain != null) target.drain = Number(source.drain);
    if (source.bpm != null) target.bpm = Number(source.bpm);
    if (source.total_length != null) target.total_length = Number(source.total_length);
    if (source.hit_length != null) target.hit_length = Number(source.hit_length);
    if (source.status != null) target.status = source.status;
    return target;
}

/**
 * Enriquece los metadatos de un objeto beatmapset destino con los atributos de un beatmapset origen.
 * Asegura que las portadas oficiales del mapa prevalezcan sobre el avatar del usuario utilizado como fallback.
 */
function enrichBeatmapsetMetadata(targetSet = {}, sourceSet = {}) {
    if (!sourceSet || typeof sourceSet !== 'object') return targetSet;
    if (sourceSet.id != null) targetSet.id = sourceSet.id;
    if (sourceSet.title != null) targetSet.title = sourceSet.title;
    if (sourceSet.artist != null) targetSet.artist = sourceSet.artist;
    if (sourceSet.creator != null) targetSet.creator = sourceSet.creator;
    if (sourceSet.covers) {
        targetSet.covers = {
            ...targetSet.covers,
            ...sourceSet.covers
        };
    }
    return targetSet;
}

let cachedApiExtendedToken = null;
let tokenReadTimestamp = 0;

async function getApiExtendedToken() {
    const now = Date.now();
    if (cachedApiExtendedToken && (now - tokenReadTimestamp) < 30000) {
        return cachedApiExtendedToken;
    }
    try {
        const tokenData = JSON.parse(await fs.promises.readFile('./osu_api_extended_token.json', 'utf8'));
        cachedApiExtendedToken = tokenData?.access_token || null;
        tokenReadTimestamp = now;
    } catch (_) {
        cachedApiExtendedToken = null;
    }
    return cachedApiExtendedToken;
}

/**
 * Busca beatmapsets en la API de osu! v2 a través de la cola centralizada.
 * @param {string} query
 * @param {Object} options
 * @returns {Promise<Array>}
 */
async function searchBeatmapsets(query, options = {}) {
    await OsuUserModel.NewloadToken();
    const token = await getApiExtendedToken();
    if (!token) return [];

    const params = {
        q: query || '',
        s: options.status || 'any',
        ...options.params
    };

    return osuApiQueue.add(async () => {
        const res = await axios.get('https://osu.ppy.sh/api/v2/beatmapsets/search', {
            params,
            headers: {
                'Authorization': `Bearer ${token}`,
                'Accept': 'application/json'
            }
        });
        return res.data?.beatmapsets || [];
    }, options.priority !== undefined ? options.priority : 10);
}

/**
 * Obtiene el Daily Challenge actual desde las salas de osu! v2 a través de la cola centralizada.
 * @returns {Promise<{ dailyRoom: Object, beatmap: Object }|null>}
 */
async function getDailyChallenge() {
    await OsuUserModel.NewloadToken();
    const token = await getApiExtendedToken();
    if (!token) return null;

    const rooms = await osuApiQueue.add(async () => {
        const res = await axios.get('https://osu.ppy.sh/api/v2/rooms', {
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json',
                'Accept': 'application/json'
            },
            params: {
                mode: 'all',
                limit: 250
            }
        });
        return res.data || [];
    }, 10);

    const dailyRoom = rooms.find(room => room.category === 'daily_challenge');
    if (!dailyRoom) return null;

    const beatmap = dailyRoom.current_playlist_item?.beatmap;
    return { dailyRoom, beatmap };
}

/**
 * Obtiene la tabla de clasificación de una sala de Daily Challenge a través de la cola centralizada.
 * @param {string|number} roomId
 * @returns {Promise<Array>}
 */
async function getDailyChallengeLeaderboard(roomId) {
    if (!roomId) return [];
    await OsuUserModel.NewloadToken();
    const token = await getApiExtendedToken();
    if (!token) return [];

    return osuApiQueue.add(async () => {
        const res = await axios.get(`https://osu.ppy.sh/api/v2/rooms/${roomId}/leaderboard`, {
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json',
                'Accept': 'application/json'
            }
        });
        return res.data?.leaderboard || [];
    }, 10);
}

const BeatmapModel = {
    getBeatmap_osu,
    downloadBeatmapOsuFile,
    getBeatmap,
    ensureBeatmapChecksum,
    getBeatmapset,
    batchGetBeatmaps,
    lookupBeatmapByMD5,
    lookupBeatmapsByMD5Batch,
    getOsuPpsData,
    getBeatmapsetTags,
    getBeatmapsetTagsDetail,
    getTagsForBeatmap,
    updateBeatmapsetTagsInDB,
    isScraperBlocked,
    saveBeatmapToDB,
    getBeatmapModeAttributes,
    getBeatmapAdjustedStats,
    enrichBeatmapMetadata,
    enrichBeatmapsetMetadata,
    searchBeatmapsets,
    getDailyChallenge,
    getDailyChallengeLeaderboard
};

module.exports = BeatmapModel;

