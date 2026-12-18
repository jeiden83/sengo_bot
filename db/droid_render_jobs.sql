-- Cola de renders de osu!droid para Sengo.
-- El bot encola (INSERT) y hace polling del estado; un worker local (worker/worker.js del
-- proyecto del renderer) reclama los jobs 'queued', renderiza el .odr/.edr y sube el MP4
-- a Supabase Storage (bucket bot_db, prefijo droid_renders/).
-- Ejecutar una vez en el SQL editor de Supabase.

create table if not exists public.droid_render_jobs (
    id uuid primary key default gen_random_uuid(),
    status text not null default 'queued',          -- queued | processing | done | error
    stage text not null default 'queued',           -- queued | starting | downloading | preparing | rendering | uploading | done | error
    progress int not null default 0,                -- 0..100
    discord_id text,
    channel_id text,
    guild_id text,
    locale text not null default 'es',
    replay_name text,
    replay_path text,                               -- ruta dentro del bucket (bot_db/<replay_path>)
    replay_url text,                                -- alternativa: URL externa (.odr/.edr)
    options jsonb not null default '{}'::jsonb,     -- { width, height, fps, skin, preset: {...} }
    title text,                                     -- beatmap (rellenado por el worker con inspect)
    player text,                                    -- jugador (idem)
    replay_mods text,
    video_path text,                                -- ruta dentro del bucket (bot_db/<video_path>); null si se subió a Drive
    video_size bigint,
    video_url text,                                 -- URL directa (Google Drive: https://drive.google.com/file/d/<id>/view)
    drive_file_id text,                             -- id del archivo en Google Drive (si se subió allí)
    worker text,
    error text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    started_at timestamptz,
    finished_at timestamptz
);

create index if not exists droid_render_jobs_status_created_idx
    on public.droid_render_jobs (status, created_at);

create index if not exists droid_render_jobs_discord_idx
    on public.droid_render_jobs (discord_id, created_at desc);

-- RLS: el bot y el worker usan la clave de servicio (bypassa RLS); nadie más debe leer/escribir.
alter table public.droid_render_jobs enable row level security;
