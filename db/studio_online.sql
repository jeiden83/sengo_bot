-- Migración de Sengo Studio online en Wispbyte.
-- Crea las tablas studio_* y extiende droid_render_jobs de forma idempotente y compatible con Discord.
-- NO edita db/droid_render_jobs.sql (esquema histórico base).
-- Ejecutar una vez en el SQL editor de Supabase.

-- ---------------------------------------------------------------------------
-- 1. Tablas nuevas de Sengo Studio
-- ---------------------------------------------------------------------------

create table if not exists public.studio_profiles (
    id uuid primary key default gen_random_uuid(),
    osu_id text unique not null,
    osu_username text,
    osu_avatar text,
    discord_id text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);

create index if not exists studio_profiles_discord_idx
    on public.studio_profiles (discord_id)
    where discord_id is not null;

create table if not exists public.studio_sessions (
    id uuid primary key default gen_random_uuid(),
    token_hash text unique not null,
    owner_id text not null,                         -- anon:<uuid> | user:<profile_id>
    kind text not null default 'anon',              -- anon | user
    expires_at timestamptz not null,
    created_at timestamptz not null default now(),
    revoked_at timestamptz
);

create index if not exists studio_sessions_owner_idx
    on public.studio_sessions (owner_id);

create index if not exists studio_sessions_expires_idx
    on public.studio_sessions (expires_at);

create table if not exists public.studio_replays (
    id uuid primary key default gen_random_uuid(),
    owner_id text not null,
    name text not null,
    ext text not null default 'odr',                -- odr | edr
    size bigint not null default 0,
    sha256 text not null,
    storage_path text not null,
    inspect_status text not null default 'pending', -- pending | ready | error
    inspect_error text,
    meta jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null,
    unique (owner_id, sha256)
);

create index if not exists studio_replays_owner_created_idx
    on public.studio_replays (owner_id, created_at desc);

create index if not exists studio_replays_expires_idx
    on public.studio_replays (expires_at);

create table if not exists public.studio_presets (
    id uuid primary key default gen_random_uuid(),
    owner_id text not null,
    name text not null,
    options jsonb not null default '{}'::jsonb,
    is_default boolean not null default false,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);

create index if not exists studio_presets_owner_idx
    on public.studio_presets (owner_id, name);

create table if not exists public.studio_skins (
    id uuid primary key default gen_random_uuid(),
    owner_id text not null,
    name text not null,
    sha256 text not null,
    size bigint not null default 0,
    drive_file_id text,
    storage_path text,
    meta jsonb not null default '{}'::jsonb,
    enabled boolean not null default true,
    created_at timestamptz not null default now(),
    unique (owner_id, sha256)
);

create index if not exists studio_skins_owner_idx
    on public.studio_skins (owner_id, created_at desc);

create table if not exists public.studio_tasks (
    id uuid primary key default gen_random_uuid(),
    type text not null,                             -- inspect | preview_still | frame
    owner_id text,
    payload jsonb not null default '{}'::jsonb,
    status text not null default 'queued',          -- queued | processing | done | error
    result jsonb,
    error text,
    worker text,
    priority int not null default 10,               -- menor = más urgente (1=inspect, 5=frame, 10=preview_still)
    dedupe_key text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    started_at timestamptz,
    finished_at timestamptz
);

create index if not exists studio_tasks_queue_idx
    on public.studio_tasks (status, priority, created_at);

create index if not exists studio_tasks_dedupe_idx
    on public.studio_tasks (dedupe_key)
    where dedupe_key is not null and status in ('queued', 'processing', 'done');

create table if not exists public.studio_workers (
    worker_name text primary key,
    last_seen timestamptz not null default now(),
    version text,
    hardware jsonb not null default '{}'::jsonb,
    active_jobs int not null default 0
);

create table if not exists public.studio_anon_links (
    id uuid primary key default gen_random_uuid(),
    anon_owner_id text not null,
    profile_id uuid not null references public.studio_profiles(id) on delete cascade,
    migrated_at timestamptz not null default now()
);

create index if not exists studio_anon_links_profile_idx
    on public.studio_anon_links (profile_id);

-- RLS: el backend de Sengo y el worker usan la service key (bypassa RLS).
alter table public.studio_profiles enable row level security;
alter table public.studio_sessions enable row level security;
alter table public.studio_replays enable row level security;
alter table public.studio_presets enable row level security;
alter table public.studio_skins enable row level security;
alter table public.studio_tasks enable row level security;
alter table public.studio_workers enable row level security;
alter table public.studio_anon_links enable row level security;

-- ---------------------------------------------------------------------------
-- 2. Columnas nuevas en droid_render_jobs (compatibles con jobs de Discord)
-- ---------------------------------------------------------------------------

alter table public.droid_render_jobs
    add column if not exists source text not null default 'discord',
    add column if not exists studio_replay_id uuid,
    add column if not exists studio_owner_id text,
    add column if not exists version int,
    add column if not exists preset_name text,
    add column if not exists video_duration_ms int,
    add column if not exists video_fps real,
    add column if not exists video_width int,
    add column if not exists video_height int,
    add column if not exists total_frames int,
    add column if not exists render_ms int,
    add column if not exists log_tail text,
    add column if not exists engine_version text,
    add column if not exists deleted_at timestamptz,
    add column if not exists render_key text,
    add column if not exists cached boolean not null default false;

create index if not exists droid_render_jobs_render_key_idx
    on public.droid_render_jobs (render_key)
    where status = 'done';

create index if not exists droid_render_jobs_studio_owner_idx
    on public.droid_render_jobs (studio_owner_id, created_at desc)
    where studio_owner_id is not null;

create index if not exists droid_render_jobs_studio_replay_idx
    on public.droid_render_jobs (studio_replay_id)
    where studio_replay_id is not null;
