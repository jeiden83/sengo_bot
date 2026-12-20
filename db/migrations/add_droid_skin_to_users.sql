-- Migración para añadir la columna droid_skin_slug a la tabla users
-- Permite guardar la skin predeterminada de osu!droid para renders en Sengo

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS droid_skin_slug text DEFAULT NULL;
