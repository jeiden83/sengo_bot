// models/StudioModel.js
// Acceso a datos Supabase para Sengo Studio online (tablas studio_* + vista de droid_render_jobs).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getSupabaseClient } = require('../db/database.js');
const { TABLE: JOBS_TABLE, BUCKET, formatReplayMods } = require('./DroidRenderModel.js');
const opt = require('../vendor/studio/options.js');
const skinParse = require('../vendor/studio/skin_parse.js');
const mapsLib = require('../vendor/studio/maps.js');
const studioDrive = require('../services/studioDrive.js');
const { isR2PublicUrl } = require('../services/studioR2.js');

const PRESETS_DIR = path.join(process.cwd(), 'presets');
const REPLAY_TTL_DAYS = Math.max(1, Number(process.env.STUDIO_REPLAY_TTL_DAYS || 7));
const MAX_MAP_BYTES = studioDrive.MAX_SKIN_BYTES;
const SESSION_TTL_DAYS = 30;
const WORKER_ALIVE_MS = 75000;

let builtinPresetsCache = null;

function hashToken(token) {
    return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function getAdminOsuId() {
    return String(process.env.STUDIO_ADMIN_OSU_ID || '').trim();
}

function isAdminProfile(profile) {
    const adminId = getAdminOsuId();
    return !!(adminId && profile && String(profile.osu_id) === adminId);
}

/** Carga los presets integrados desde presets/*.json (cacheado en memoria). */
function loadBuiltinPresets() {
    if (builtinPresetsCache) return builtinPresetsCache;
    const list = [];
    if (fs.existsSync(PRESETS_DIR)) {
        for (const file of fs.readdirSync(PRESETS_DIR).sort()) {
            if (!file.endsWith('.json')) continue;
            try {
                const rawText = fs.readFileSync(path.join(PRESETS_DIR, file), 'utf8').replace(/^\uFEFF/, '');
                const raw = JSON.parse(rawText);
                const id = file.replace(/\.json$/i, '');
                const options = opt.normalize(raw.options || raw, { strict: false });
                list.push({
                    id: `builtin:${id}`,
                    name: raw.name || id,
                    description: raw.description || '',
                    options,
                    builtin: true,
                    is_default: id === 'default',
                    summary: opt.summary(options)
                });
            } catch (err) {
                console.warn(`[StudioModel] Preset integrado inválido (${file}):`, err.message);
            }
        }
    }
    builtinPresetsCache = list;
    return list;
}

// ---------------------------------------------------------------------------
// Sesiones y perfiles
// ---------------------------------------------------------------------------

async function createSession({ ownerId, kind = 'anon' }) {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error('Base de datos no disponible');
    const token = crypto.randomBytes(24).toString('base64url');
    const tokenHash = hashToken(token);
    const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 86400000).toISOString();
    const { data, error } = await supabase
        .from('studio_sessions')
        .insert({ token_hash: tokenHash, owner_id: ownerId, kind, expires_at: expiresAt })
        .select('id, owner_id, kind, expires_at')
        .single();
    if (error) throw new Error(`Error creando sesión: ${error.message}`);
    return { token, session: data };
}

async function getSessionByToken(token) {
    if (!token || typeof token !== 'string' || token.length < 16) return null;
    const supabase = getSupabaseClient();
    if (!supabase) return null;
    const tokenHash = hashToken(token);
    const { data, error } = await supabase
        .from('studio_sessions')
        .select('id, owner_id, kind, expires_at, revoked_at')
        .eq('token_hash', tokenHash)
        .maybeSingle();
    if (error || !data) return null;
    if (data.revoked_at) return null;
    if (Date.parse(data.expires_at) <= Date.now()) return null;
    return data;
}

async function revokeSession(sessionId) {
    const supabase = getSupabaseClient();
    if (!supabase || !sessionId) return;
    await supabase
        .from('studio_sessions')
        .update({ revoked_at: new Date().toISOString() })
        .eq('id', sessionId);
}

async function upsertProfile({ osuId, osuUsername, osuAvatar, discordId = null }) {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error('Base de datos no disponible');
    const now = new Date().toISOString();
    const payload = {
        osu_id: String(osuId),
        osu_username: osuUsername || null,
        osu_avatar: osuAvatar || null,
        updated_at: now
    };
    if (discordId) payload.discord_id = String(discordId);
    const { data, error } = await supabase
        .from('studio_profiles')
        .upsert(payload, { onConflict: 'osu_id' })
        .select('*')
        .single();
    if (error) throw new Error(`Error guardando perfil Studio: ${error.message}`);
    return data;
}

async function getProfileById(profileId) {
    const supabase = getSupabaseClient();
    if (!supabase || !profileId) return null;
    const { data } = await supabase.from('studio_profiles').select('*').eq('id', profileId).maybeSingle();
    return data || null;
}

/** Migra filas de un owner anónimo al perfil autenticado. */
async function migrateAnonOwner(anonOwnerId, profileId) {
    if (!anonOwnerId || !anonOwnerId.startsWith('anon:') || !profileId) return;
    const supabase = getSupabaseClient();
    if (!supabase) return;
    const newOwner = `user:${profileId}`;
    try {
        await supabase.from('studio_presets').update({ owner_id: newOwner }).eq('owner_id', anonOwnerId);
        await supabase.from(JOBS_TABLE).update({ studio_owner_id: newOwner }).eq('studio_owner_id', anonOwnerId);
        // En replays y skins puede haber unique(owner_id, sha256): mover fila por fila ignorando colisiones.
        for (const tbl of ['studio_replays', 'studio_skins']) {
            const { data: rows } = await supabase.from(tbl).select('id').eq('owner_id', anonOwnerId);
            for (const r of rows || []) {
                await supabase.from(tbl).update({ owner_id: newOwner }).eq('id', r.id).catch(() => {});
            }
        }
        await supabase.from('studio_anon_links').insert({
            anon_owner_id: anonOwnerId,
            profile_id: profileId
        });
    } catch (err) {
        console.warn('[StudioModel] Error migrando datos anónimos:', err.message);
    }
}

// ---------------------------------------------------------------------------
// Workers / Health
// ---------------------------------------------------------------------------

let lastGoodWorkers = null; // ponytail: evita falsos "worker parado" por un error/timeout puntual de Supabase

async function getWorkersStatus() {
    const supabase = getSupabaseClient();
    if (!supabase) return lastGoodWorkers || { online: false, workers: [], activeJobs: 0 };
    const { data, error } = await supabase.from('studio_workers').select('*');
    if (error || !Array.isArray(data)) {
        if (lastGoodWorkers && Date.now() - lastGoodWorkers._at < 120000) return lastGoodWorkers;
        return { online: false, workers: [], activeJobs: 0 };
    }
    const now = Date.now();
    const alive = data.filter((w) => now - Date.parse(w.last_seen || 0) <= WORKER_ALIVE_MS);
    const activeJobs = alive.reduce((acc, w) => acc + (Number(w.active_jobs) || 0), 0);
    const res = {
        online: alive.length > 0,
        workers: alive,
        latest: alive[0] || data[0] || null,
        activeJobs,
        _at: now
    };
    if (res.online) lastGoodWorkers = res;
    return res;
}

// ---------------------------------------------------------------------------
// Replays (TTL 7 días)
// ---------------------------------------------------------------------------

function mapReplayRow(r) {
    if (!r) return null;
    const meta = r.meta && typeof r.meta === 'object' ? r.meta : {};
    const mapMeta = meta.map && typeof meta.map === 'object' ? meta.map : null;
    const rawCustom = meta.map_custom && typeof meta.map_custom === 'object' ? meta.map_custom : null;
    const mapCustom = rawCustom
        ? {
              name: rawCustom.name || 'mapa.osz',
              size: Number(rawCustom.size) || 0,
              sha256: rawCustom.sha256 || null,
              file: rawCustom.file || null,
              version: rawCustom.version || null,
              md5: rawCustom.md5 || null
          }
        : null;
    const modsText = meta.mods_text || (Array.isArray(meta.mods) ? meta.mods.join(' ') : (typeof meta.mods === 'string' ? meta.mods : ''));
    return {
        id: r.id,
        name: r.name,
        ext: r.ext,
        size: Number(r.size) || 0,
        sha256: r.sha256,
        inspect_status: r.inspect_status || 'pending',
        inspect_error: r.inspect_error || null,
        title: meta.title || r.name.replace(/\.(odr|edr)$/i, ''),
        player: meta.player || null,
        mods: modsText || '',
        mods_list: Array.isArray(meta.mods) ? meta.mods : [],
        mods_text: modsText || '',
        score: meta.score ?? null,
        max_combo: meta.max_combo ?? null,
        hit300: meta.hit300 ?? null,
        hit100: meta.hit100 ?? null,
        hit50: meta.hit50 ?? null,
        misses: meta.misses ?? null,
        beatmapset_id: meta.beatmapset_id || null,
        md5: meta.md5 || null,
        cursor_end_ms: meta.cursor_end_ms ?? null,
        replay_objects: meta.replay_objects ?? null,
        objects: mapMeta ? mapMeta.objects : null,
        map_start_ms: mapMeta ? mapMeta.start_ms : null,
        map_end_ms: mapMeta ? mapMeta.end_ms : null,
        map_meta: mapMeta,
        map_custom: mapCustom,
        has_map: !!(mapMeta || mapCustom),
        created_at: r.created_at,
        expires_at: r.expires_at
    };
}

async function listReplays(ownerId, limit = 100) {
    const supabase = getSupabaseClient();
    if (!supabase) return [];
    const { data, error } = await supabase
        .from('studio_replays')
        .select('*')
        .eq('owner_id', ownerId)
        .gt('expires_at', new Date().toISOString())
        .order('created_at', { ascending: false })
        .limit(limit);
    if (error) throw new Error(error.message);
    return (data || []).map(mapReplayRow);
}

async function getReplay(ownerId, replayId) {
    const supabase = getSupabaseClient();
    if (!supabase) return null;
    const { data } = await supabase
        .from('studio_replays')
        .select('*')
        .eq('id', replayId)
        .eq('owner_id', ownerId)
        .maybeSingle();
    return data || null;
}

async function createReplay({ ownerId, name, buffer }) {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error('Base de datos no disponible');
    const cleanName = String(name || 'replay.odr').replace(/[^a-zA-Z0-9._ -]/g, '_').slice(0, 120);
    const ext = /\.edr$/i.test(cleanName) ? 'edr' : 'odr';
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

    // Dedupe por (owner_id, sha256)
    const { data: existing } = await supabase
        .from('studio_replays')
        .select('*')
        .eq('owner_id', ownerId)
        .eq('sha256', sha256)
        .maybeSingle();
    if (existing) return { replay: mapReplayRow(existing), raw: existing, deduped: true };

    const id = crypto.randomUUID();
    const storagePath = `droid_renders/studio_replays/${sha256}_${id.slice(0, 8)}.${ext}`;
    const up = await supabase.storage
        .from(BUCKET)
        .upload(storagePath, buffer, { contentType: 'application/octet-stream', upsert: true });
    if (up.error) throw new Error(`No se pudo subir el replay: ${up.error.message}`);

    const expiresAt = new Date(Date.now() + REPLAY_TTL_DAYS * 86400000).toISOString();
    const { data, error } = await supabase
        .from('studio_replays')
        .insert({
            id,
            owner_id: ownerId,
            name: cleanName,
            ext,
            size: buffer.length,
            sha256,
            storage_path: storagePath,
            inspect_status: 'pending',
            meta: {},
            expires_at: expiresAt
        })
        .select('*')
        .single();
    if (error) {
        await supabase.storage.from(BUCKET).remove([storagePath]).catch(() => {});
        throw new Error(`No se pudo registrar el replay: ${error.message}`);
    }

    // Encolar tarea inspect de alta prioridad (priority = 1)
    await createTask({
        type: 'inspect',
        ownerId,
        priority: 1,
        dedupeKey: `inspect:${id}`,
        payload: { replay_id: id, storage_path: storagePath, name: cleanName }
    }).catch((err) => console.warn('[StudioModel] No se pudo encolar inspect:', err.message));

    return { replay: mapReplayRow(data), raw: data, deduped: false };
}

/** Re-encola inspect para un replay antiguo que aún no tiene map_meta.timeline (densidad/misses/breaks). */
async function reinspectReplay(ownerId, replayId) {
    const supabase = getSupabaseClient();
    if (!supabase || !replayId) return null;
    const row = await getReplay(ownerId, replayId);
    if (!row) return null;
    const hasTimeline = !!(row.meta && row.meta.map && row.meta.map.timeline && Array.isArray(row.meta.map.timeline.buckets));
    if (hasTimeline) return { replay: mapReplayRow(row), queued: false };
    if (row.inspect_status === 'pending') return { replay: mapReplayRow(row), queued: true };

    await supabase
        .from('studio_replays')
        .update({ inspect_status: 'pending', inspect_error: null })
        .eq('id', row.id)
        .eq('owner_id', ownerId);

    await createTask({
        type: 'inspect',
        ownerId,
        priority: 1,
        dedupeKey: `reinspect:${row.id}`,
        payload: { replay_id: row.id, storage_path: row.storage_path, name: row.name }
    });

    return { replay: mapReplayRow({ ...row, inspect_status: 'pending' }), queued: true };
}

async function deleteCustomMapAsset(customMap) {
    if (!customMap || typeof customMap !== 'object') return;
    if (customMap.drive_file_id) {
        await studioDrive.deleteFromDrive(customMap.drive_file_id).catch(() => {});
    }
    if (customMap.storage_path) {
        const supabase = getSupabaseClient();
        if (supabase) await supabase.storage.from(BUCKET).remove([customMap.storage_path]).catch(() => {});
    }
}

/** Asocia un mapa propio ya subido (directo o por trozos) al replay y re-encola inspect. */
async function attachReplayCustomMap(ownerId, replayRow, mapCustom) {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error('Base de datos no disponible');
    const prevMeta = replayRow.meta && typeof replayRow.meta === 'object' ? replayRow.meta : {};
    const prevCustom = prevMeta.map_custom && typeof prevMeta.map_custom === 'object' ? prevMeta.map_custom : null;
    const nextMeta = { ...prevMeta, map: null, map_custom: mapCustom };

    const { data, error } = await supabase
        .from('studio_replays')
        .update({ inspect_status: 'pending', inspect_error: null, meta: nextMeta })
        .eq('id', replayRow.id)
        .eq('owner_id', ownerId)
        .select('*')
        .single();
    if (error || !data) {
        throw new Error(`No se pudo asociar el mapa al replay: ${error?.message || 'sin filas'}`);
    }

    if (
        prevCustom &&
        (prevCustom.drive_file_id !== mapCustom.drive_file_id || prevCustom.storage_path !== mapCustom.storage_path)
    ) {
        await deleteCustomMapAsset(prevCustom);
    }

    await createTask({
        type: 'inspect',
        ownerId,
        priority: 1,
        dedupeKey: `inspect:${replayRow.id}:map:${String(mapCustom.sha256 || '').slice(0, 12)}`,
        payload: { replay_id: replayRow.id, storage_path: replayRow.storage_path, name: replayRow.name }
    }).catch((err) => console.warn('[StudioModel] No se pudo re-encolar inspect con mapa propio:', err.message));

    return { replay: mapReplayRow(data), raw: data };
}

/** Valida (.osz/.osk/.zip + MD5 del replay), sube a Drive/Storage y asocia el mapa propio. */
async function setReplayCustomMap({ ownerId, replayId, name, buffer }) {
    const replayRow = await getReplay(ownerId, replayId);
    if (!replayRow) throw Object.assign(new Error('replay no encontrado'), { status: 404 });
    const replayMd5 = String(replayRow.meta?.md5 || '').toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(replayMd5)) {
        throw Object.assign(
            new Error('El replay aún se está inspeccionando; espera unos segundos e intenta de nuevo'),
            { status: 409 }
        );
    }
    const cleanName = path.basename(String(name || 'mapa.osz')).replace(/[^a-zA-Z0-9._ -]/g, '_').slice(0, 120);
    if (!/\.(osz|osk|zip)$/i.test(cleanName)) {
        throw Object.assign(new Error('Solo se aceptan mapas .osz, .osk o .zip'), { status: 400 });
    }
    if (!Buffer.isBuffer(buffer) || buffer.length < 64) {
        throw Object.assign(new Error('Archivo de mapa vacío o inválido'), { status: 400 });
    }
    if (buffer.length > MAX_MAP_BYTES) {
        throw Object.assign(
            new Error(`El mapa excede el límite de ${Math.round(MAX_MAP_BYTES / 1048576)} MB`),
            { status: 413 }
        );
    }

    const maps = mapsLib.inspectMapBuffer(buffer);
    const match = mapsLib.matchReplayMap(maps, replayMd5);
    if (!match) {
        const found = maps
            .slice(0, 8)
            .map((m) => `${m.version || m.file} (${m.md5.slice(0, 8)})`)
            .join(', ');
        throw Object.assign(
            new Error(
                `Ese mapa no corresponde a este replay: hace falta el .osu con md5 ${replayMd5} (diff/versión exacta que se jugó); encontrados: ${found || 'ninguno'}`
            ),
            { status: 400 }
        );
    }

    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    let driveFileId = null;
    let storagePath = null;
    if (studioDrive.isDriveConfigured()) {
        const up = await studioDrive.uploadPrivateSkin(buffer, `sengo_map_${replayRow.id.slice(0, 8)}_${sha256.slice(0, 12)}.osz`);
        driveFileId = up.id;
    } else {
        const supabase = getSupabaseClient();
        if (!supabase) throw new Error('Base de datos no disponible');
        storagePath = `droid_renders/studio_maps/${replayRow.id}_${sha256.slice(0, 12)}.osz`;
        const up = await supabase.storage
            .from(BUCKET)
            .upload(storagePath, buffer, { contentType: 'application/zip', upsert: true });
        if (up.error) throw new Error(`No se pudo subir el mapa: ${up.error.message}`);
    }

    const mapCustom = {
        name: cleanName,
        size: buffer.length,
        sha256,
        drive_file_id: driveFileId,
        storage_path: storagePath,
        file: match.file,
        version: match.version || null,
        md5: match.md5
    };
    try {
        const out = await attachReplayCustomMap(ownerId, replayRow, mapCustom);
        return { replay: out.replay, map: { file: match.file, version: match.version, md5: match.md5 } };
    } catch (err) {
        await deleteCustomMapAsset(mapCustom);
        throw err;
    }
}

/** Quita el mapa propio asociado a un replay, borra el archivo remoto y re-encola inspect. */
async function removeReplayCustomMap(ownerId, replayId) {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error('Base de datos no disponible');
    const replayRow = await getReplay(ownerId, replayId);
    if (!replayRow) return null;
    const prevMeta = replayRow.meta && typeof replayRow.meta === 'object' ? { ...replayRow.meta } : {};
    const prevCustom = prevMeta.map_custom && typeof prevMeta.map_custom === 'object' ? prevMeta.map_custom : null;
    delete prevMeta.map_custom;
    prevMeta.map = null;

    const { data, error } = await supabase
        .from('studio_replays')
        .update({ inspect_status: 'pending', inspect_error: null, meta: prevMeta })
        .eq('id', replayRow.id)
        .eq('owner_id', ownerId)
        .select('*')
        .single();
    if (error || !data) throw new Error(`No se pudo quitar el mapa propio: ${error?.message || 'sin filas'}`);

    if (prevCustom) await deleteCustomMapAsset(prevCustom);

    await createTask({
        type: 'inspect',
        ownerId,
        priority: 1,
        dedupeKey: `inspect:${replayRow.id}:nomap:${Date.now()}`,
        payload: { replay_id: replayRow.id, storage_path: replayRow.storage_path, name: replayRow.name }
    }).catch((err) => console.warn('[StudioModel] No se pudo re-encolar inspect tras quitar mapa:', err.message));

    return mapReplayRow(data);
}

async function deleteReplay(ownerId, replayId) {
    const supabase = getSupabaseClient();
    if (!supabase) return false;
    const row = await getReplay(ownerId, replayId);
    if (!row) return false;
    await supabase.storage.from(BUCKET).remove([row.storage_path]).catch(() => {});
    if (row.meta && row.meta.map_custom) await deleteCustomMapAsset(row.meta.map_custom);
    const { error } = await supabase.from('studio_replays').delete().eq('id', replayId).eq('owner_id', ownerId);
    return !error;
}

async function cleanupExpiredReplays() {
    const supabase = getSupabaseClient();
    if (!supabase) return 0;
    const nowIso = new Date().toISOString();
    const { data } = await supabase
        .from('studio_replays')
        .select('id, storage_path, meta')
        .lt('expires_at', nowIso)
        .limit(100);
    if (!data || !data.length) return 0;
    const paths = data.map((r) => r.storage_path).filter(Boolean);
    if (paths.length) await supabase.storage.from(BUCKET).remove(paths).catch(() => {});
    for (const r of data) {
        if (r.meta && r.meta.map_custom) await deleteCustomMapAsset(r.meta.map_custom);
    }
    const ids = data.map((r) => r.id);
    await supabase.from('studio_replays').delete().in('id', ids);
    return ids.length;
}

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

async function listPresets(ownerId) {
    const builtins = loadBuiltinPresets().map((b) => ({ ...b }));
    const supabase = getSupabaseClient();
    if (!supabase) return builtins;
    const { data } = await supabase
        .from('studio_presets')
        .select('*')
        .eq('owner_id', ownerId)
        .order('created_at', { ascending: false });
    const userPresets = (data || []).map((p) => {
        const options = opt.normalize(p.options || {}, { strict: false });
        return {
            id: p.id,
            name: p.name,
            options,
            builtin: false,
            is_default: !!p.is_default,
            summary: opt.summary(options),
            created_at: p.created_at,
            updated_at: p.updated_at
        };
    });
    if (userPresets.some((p) => p.is_default)) {
        for (const b of builtins) b.is_default = false;
    }
    return [...builtins, ...userPresets];
}

async function createPreset(ownerId, { name, options }) {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error('Base de datos no disponible');
    const cleanName = String(name || '').trim().slice(0, 64);
    if (!cleanName) throw new Error('Nombre de preset requerido');
    const norm = opt.normalize(options || {}, { strict: false });
    const { data, error } = await supabase
        .from('studio_presets')
        .insert({ owner_id: ownerId, name: cleanName, options: norm, is_default: false })
        .select('*')
        .single();
    if (error) throw new Error(error.message);
    return { ...data, builtin: false, summary: opt.summary(norm) };
}

async function updatePreset(ownerId, presetId, { name, options, is_default }) {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error('Base de datos no disponible');
    const patch = { updated_at: new Date().toISOString() };
    if (name !== undefined) patch.name = String(name).trim().slice(0, 64);
    if (options !== undefined) patch.options = opt.normalize(options, { strict: false });
    if (is_default !== undefined) {
        if (is_default) {
            await supabase
                .from('studio_presets')
                .update({ is_default: false })
                .eq('owner_id', ownerId);
        }
        patch.is_default = !!is_default;
    }
    const { data, error } = await supabase
        .from('studio_presets')
        .update(patch)
        .eq('id', presetId)
        .eq('owner_id', ownerId)
        .select('*')
        .single();
    if (error || !data) return null;
    return { ...data, builtin: false, summary: opt.summary(data.options) };
}

async function deletePreset(ownerId, presetId) {
    const supabase = getSupabaseClient();
    if (!supabase) return false;
    const { error } = await supabase
        .from('studio_presets')
        .delete()
        .eq('id', presetId)
        .eq('owner_id', ownerId);
    return !error;
}

// ---------------------------------------------------------------------------
// Tareas auxiliares (studio_tasks)
// ---------------------------------------------------------------------------

async function createTask({ type, ownerId = null, payload = {}, priority = 10, dedupeKey = null }) {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error('Base de datos no disponible');
    if (dedupeKey) {
        const { data: existing } = await supabase
            .from('studio_tasks')
            .select('*')
            .eq('dedupe_key', dedupeKey)
            .in('status', ['queued', 'processing', 'done'])
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();
        if (existing) return existing;
    }
    const { data, error } = await supabase
        .from('studio_tasks')
        .insert({
            type,
            owner_id: ownerId,
            payload,
            status: 'queued',
            priority,
            dedupe_key: dedupeKey
        })
        .select('*')
        .single();
    if (error) throw new Error(error.message);
    return data;
}

async function getTask(ownerId, taskId) {
    const supabase = getSupabaseClient();
    if (!supabase) return null;
    const { data } = await supabase
        .from('studio_tasks')
        .select('*')
        .eq('id', taskId)
        .eq('owner_id', ownerId)
        .maybeSingle();
    return data || null;
}

// ---------------------------------------------------------------------------
// Skins privadas (Google Drive privado con fallback a Supabase Storage)
// ---------------------------------------------------------------------------

function mapSkinRow(s) {
    if (!s) return null;
    return {
        id: s.id,
        name: s.name,
        sha256: s.sha256,
        size: Number(s.size) || 0,
        storage: s.drive_file_id ? 'gdrive' : 'storage',
        meta: s.meta || {},
        enabled: s.enabled !== false,
        created_at: s.created_at
    };
}

async function listSkins(ownerId) {
    const supabase = getSupabaseClient();
    if (!supabase) return [];
    const { data } = await supabase
        .from('studio_skins')
        .select('*')
        .eq('owner_id', ownerId)
        .eq('enabled', true)
        .order('created_at', { ascending: false });
    return (data || []).map(mapSkinRow);
}

async function getSkin(ownerId, skinId) {
    const supabase = getSupabaseClient();
    if (!supabase) return null;
    const { data } = await supabase
        .from('studio_skins')
        .select('*')
        .eq('id', skinId)
        .eq('owner_id', ownerId)
        .maybeSingle();
    return data || null;
}

async function createSkin({ ownerId, name, buffer }) {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error('Base de datos no disponible');
    const cleanName = String(name || 'skin.osk').replace(/[^a-zA-Z0-9._ -]/g, '_').slice(0, 120);
    if (!/\.(osk|zip)$/i.test(cleanName)) {
        throw Object.assign(new Error('Solo se aceptan skins .osk o .zip'), { status: 400 });
    }
    if (buffer.length > studioDrive.MAX_SKIN_BYTES) {
        throw Object.assign(
            new Error(`La skin excede el límite de ${Math.round(studioDrive.MAX_SKIN_BYTES / 1048576)} MB`),
            { status: 413 }
        );
    }

    // Validar y analizar antes de subir (rechaza zips que no parezcan skin)
    let meta;
    try {
        meta = skinParse.parseSkinBuffer(buffer, cleanName);
    } catch (err) {
        throw Object.assign(new Error(`Skin inválida: ${err.message}`), { status: 400 });
    }

    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const { data: existing } = await supabase
        .from('studio_skins')
        .select('*')
        .eq('owner_id', ownerId)
        .eq('sha256', sha256)
        .maybeSingle();
    if (existing) return { skin: mapSkinRow(existing), existed: true };

    let driveFileId = null;
    let storagePath = null;
    if (studioDrive.isDriveConfigured()) {
        const up = await studioDrive.uploadPrivateSkin(buffer, `sengo_skin_${sha256.slice(0, 12)}.zip`);
        driveFileId = up.id;
    } else {
        storagePath = `droid_renders/studio_skins/${sha256}.zip`;
        const up = await supabase.storage
            .from(BUCKET)
            .upload(storagePath, buffer, { contentType: 'application/zip', upsert: true });
        if (up.error) throw new Error(`No se pudo subir la skin: ${up.error.message}`);
    }

    const displayName = cleanName.replace(/\.(osk|zip)$/i, '').slice(0, 80);
    const { data, error } = await supabase
        .from('studio_skins')
        .insert({
            owner_id: ownerId,
            name: displayName,
            sha256,
            size: buffer.length,
            drive_file_id: driveFileId,
            storage_path: storagePath,
            meta,
            enabled: true
        })
        .select('*')
        .single();
    if (error) {
        if (driveFileId) studioDrive.deleteFromDrive(driveFileId).catch(() => {});
        if (storagePath) supabase.storage.from(BUCKET).remove([storagePath]).catch(() => {});
        throw new Error(`No se pudo registrar la skin: ${error.message}`);
    }
    return { skin: mapSkinRow(data), existed: false };
}

async function getSkinBuffer(skinRow) {
    if (!skinRow) return null;
    if (skinRow.drive_file_id) {
        return studioDrive.downloadFromDrive(skinRow.drive_file_id, studioDrive.MAX_SKIN_BYTES);
    }
    if (skinRow.storage_path) {
        const supabase = getSupabaseClient();
        const { data, error } = await supabase.storage.from(BUCKET).download(skinRow.storage_path);
        if (error || !data) throw new Error(error?.message || 'No se pudo descargar la skin');
        return Buffer.from(await data.arrayBuffer());
    }
    throw new Error('Skin sin ubicación de almacenamiento');
}

async function deleteSkin(ownerId, skinId) {
    const supabase = getSupabaseClient();
    if (!supabase) return false;
    const row = await getSkin(ownerId, skinId);
    if (!row) return false;
    if (row.drive_file_id) await studioDrive.deleteFromDrive(row.drive_file_id).catch(() => {});
    if (row.storage_path) await supabase.storage.from(BUCKET).remove([row.storage_path]).catch(() => {});
    const { error } = await supabase.from('studio_skins').delete().eq('id', skinId).eq('owner_id', ownerId);
    return !error;
}

// ---------------------------------------------------------------------------
// Renders (vista Studio sobre droid_render_jobs)
// ---------------------------------------------------------------------------

function mapJobToStudioRender(job, { includeLog = false } = {}) {
    if (!job) return null;
    const status = job.status === 'processing' ? 'running' : job.status;
    const hasVideo = !!(job.status === 'done' && !job.deleted_at && (isR2PublicUrl(job.video_url) || job.drive_file_id || job.video_path));
    const title = job.title || (job.replay_name ? String(job.replay_name).replace(/\.(odr|edr)$/i, '') : 'Replay');
    const modsText = formatReplayMods(job.replay_mods);
    const opts = job.options && typeof job.options === 'object' ? job.options : {};
    const studioOpts = opts.studio_options && typeof opts.studio_options === 'object' ? opts.studio_options : opts;
    let summary = '';
    try {
        summary = opt.summary(opt.normalize(studioOpts, { strict: false }));
    } catch {
        summary = `${opts.width || 1280}×${opts.height || 720}@${opts.fps || 60}`;
    }
    return {
        id: job.id,
        replay_id: job.studio_replay_id || null,
        replay_name: job.replay_name || null,
        replay: {
            title,
            name: job.replay_name || null,
            player: job.player || null,
            mods: modsText
        },
        version: job.version || 1,
        preset_name: job.preset_name || null,
        summary,
        status,
        stage: job.stage || job.status,
        progress: Number(job.progress) || 0,
        title,
        player: job.player || null,
        mods: modsText,
        options: opts,
        error: job.error || null,
        cached: !!job.cached,
        has_video: hasVideo,
        video_url: isR2PublicUrl(job.video_url) ? String(job.video_url) : null,
        deleted_at: job.deleted_at || null,
        video_size: Number(job.video_size) || null,
        video_duration_ms: job.video_duration_ms || null,
        video_fps: job.video_fps || null,
        video_width: job.video_width || null,
        video_height: job.video_height || null,
        total_frames: job.total_frames || null,
        render_ms: job.render_ms || null,
        log_tail: (includeLog || status === 'error' || status === 'canceled') ? (job.log_tail || null) : null,
        engine_version: job.engine_version || null,
        worker: job.worker || null,
        watch_url: hasVideo ? `/watch/${job.id}` : null,
        created_at: job.created_at,
        started_at: job.started_at || null,
        finished_at: job.finished_at || null,
        updated_at: job.updated_at || job.created_at
    };
}

async function listRenders(ownerId, limit = 100) {
    const supabase = getSupabaseClient();
    if (!supabase) return [];
    const { data, error } = await supabase
        .from(JOBS_TABLE)
        .select('*')
        .eq('studio_owner_id', ownerId)
        .order('created_at', { ascending: false })
        .limit(limit);
    if (error) throw new Error(error.message);
    return (data || []).map((row) => mapJobToStudioRender(row, { includeLog: false }));
}

async function getRender(ownerId, jobId, isAdmin = false) {
    const supabase = getSupabaseClient();
    if (!supabase) return null;
    let q = supabase.from(JOBS_TABLE).select('*').eq('id', jobId);
    if (!isAdmin) q = q.eq('studio_owner_id', ownerId);
    const { data } = await q.maybeSingle();
    return data || null;
}

async function getNextRenderVersion(ownerId, studioReplayId) {
    const supabase = getSupabaseClient();
    if (!supabase || !studioReplayId) return 1;
    const { count } = await supabase
        .from(JOBS_TABLE)
        .select('id', { count: 'exact', head: true })
        .eq('studio_owner_id', ownerId)
        .eq('studio_replay_id', studioReplayId);
    return (count || 0) + 1;
}

async function countActiveRendersByOwner(ownerId) {
    const supabase = getSupabaseClient();
    if (!supabase) return 0;
    const { count } = await supabase
        .from(JOBS_TABLE)
        .select('id', { count: 'exact', head: true })
        .eq('studio_owner_id', ownerId)
        .in('status', ['queued', 'processing']);
    return count || 0;
}

async function countActiveRendersGlobal() {
    const supabase = getSupabaseClient();
    if (!supabase) return 0;
    const { count } = await supabase
        .from(JOBS_TABLE)
        .select('id', { count: 'exact', head: true })
        .in('status', ['queued', 'processing']);
    return count || 0;
}

module.exports = {
    REPLAY_TTL_DAYS,
    WORKER_ALIVE_MS,
    isAdminProfile,
    loadBuiltinPresets,
    createSession,
    getSessionByToken,
    revokeSession,
    upsertProfile,
    getProfileById,
    migrateAnonOwner,
    getWorkersStatus,
    mapReplayRow,
    listReplays,
    getReplay,
    createReplay,
    reinspectReplay,
    attachReplayCustomMap,
    setReplayCustomMap,
    removeReplayCustomMap,
    deleteReplay,
    cleanupExpiredReplays,
    listPresets,
    createPreset,
    updatePreset,
    deletePreset,
    createTask,
    getTask,
    mapSkinRow,
    listSkins,
    getSkin,
    createSkin,
    getSkinBuffer,
    deleteSkin,
    mapJobToStudioRender,
    listRenders,
    getRender,
    getNextRenderVersion,
    countActiveRendersByOwner,
    countActiveRendersGlobal
};
