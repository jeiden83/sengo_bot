'use strict';
/**
 * Validación de mapas propios (.osz/.osk/.zip) para Sengo Studio online.
 * Inspecciona únicamente los archivos .osu dentro del ZIP (máx 4 MB c/u, máx 40 archivos)
 * sin descomprimir audio ni vídeo en RAM, y verifica que algún .osu coincida con el MD5 del replay.
 */
const crypto = require('crypto');
const skinParse = require('./skin_parse.js');

const MAX_OSU = 4 * 1024 * 1024;
const MAX_OSU_FILES = 40;

function headerField(text, key) {
    const m = text.match(new RegExp(`^${key}:(.*)$`, 'm'));
    return m ? m[1].trim() : null;
}

/** Lista los .osu de un zip de mapa con su md5 y cabecera (o lanza 400 si no es un mapa). */
function inspectMapBuffer(buf) {
    let entries;
    try {
        entries = skinParse.readZipEntries(buf);
    } catch (e) {
        throw Object.assign(new Error(`mapa inválido: ${e.message}`), { status: 400 });
    }
    const osuEntries = entries
        .filter((e) => /\.osu$/i.test(e.name) && !e.name.includes('..'))
        .slice(0, MAX_OSU_FILES);
    if (!osuEntries.length) {
        throw Object.assign(
            new Error('el archivo no contiene ningún .osu (sube el mapa .osz/.osk tal como lo exportaste)'),
            { status: 400 }
        );
    }
    const maps = [];
    for (const e of osuEntries) {
        if (e.usize > MAX_OSU) continue;
        let data;
        try {
            data = skinParse.readEntryBuffer(buf, e.name, MAX_OSU);
        } catch {
            continue;
        }
        if (!data) continue;
        const text = data.toString('utf8');
        maps.push({
            file: e.name,
            md5: crypto.createHash('md5').update(data).digest('hex'),
            title: headerField(text, 'Title'),
            artist: headerField(text, 'Artist'),
            creator: headerField(text, 'Creator'),
            version: headerField(text, 'Version'),
            beatmap_id: headerField(text, 'BeatmapID'),
            beatmapset_id: headerField(text, 'BeatmapSetID')
        });
    }
    if (!maps.length) {
        throw Object.assign(new Error('no se pudo leer ningún .osu del mapa'), { status: 400 });
    }
    return maps;
}

/** Devuelve el .osu cuyo md5 es el del replay, o null si el mapa es otra versión/diff. */
function matchReplayMap(maps, replayMd5) {
    const want = String(replayMd5 || '').toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(want)) return null;
    return maps.find((m) => m.md5 === want) || null;
}

module.exports = { inspectMapBuffer, matchReplayMap };
