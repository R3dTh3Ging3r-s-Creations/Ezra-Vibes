-- Catalog keys normalize case and spacing while retaining display names and IDs.
ALTER TABLE artists ADD COLUMN normalized_name TEXT GENERATED ALWAYS AS (lower(regexp_replace(btrim(name), '\s+', ' ', 'g'))) STORED;
ALTER TABLE artists ADD CONSTRAINT artists_normalized_name_key UNIQUE (normalized_name);
ALTER TABLE albums ADD COLUMN normalized_name TEXT GENERATED ALWAYS AS (lower(regexp_replace(btrim(title), '\s+', ' ', 'g'))) STORED;
ALTER TABLE albums ADD CONSTRAINT albums_artist_normalized_name_key UNIQUE NULLS NOT DISTINCT (artist_id, normalized_name);
CREATE TABLE playlists (
  id UUID PRIMARY KEY,
  owner_profile_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX playlists_owner_idx ON playlists(owner_profile_id);
CREATE TABLE playlist_items (
  id UUID PRIMARY KEY,
  playlist_id UUID NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  media_item_id UUID NOT NULL REFERENCES media_items(id) ON DELETE RESTRICT,
  position INTEGER NOT NULL CHECK (position >= 0),
  UNIQUE (playlist_id, position) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX playlist_items_media_idx ON playlist_items(media_item_id);
