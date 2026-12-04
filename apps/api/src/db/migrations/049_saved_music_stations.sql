-- Private reusable station cards. Additive; disabling API registration retains rows.
CREATE TABLE public.saved_music_stations (
  id uuid PRIMARY KEY,
  owner_profile_id uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  seed_key text NOT NULL CHECK (length(seed_key) BETWEEN 1 AND 80),
  seed jsonb NOT NULL CHECK (jsonb_typeof(seed) = 'object' AND octet_length(seed::text) <= 256),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  origin text NOT NULL CHECK (origin IN ('created', 'favorite')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_profile_id, seed_key)
);
CREATE INDEX saved_music_stations_owner_order_idx ON public.saved_music_stations (owner_profile_id, created_at, id);
