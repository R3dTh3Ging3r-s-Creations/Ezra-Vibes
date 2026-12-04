-- Extend the existing issuer/subject-keyed profiles from migration 001.
-- Catalog IDs survive source moves, unavailable roots and future rescans.
CREATE TABLE artists (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) > 0),
  metadata JSONB NOT NULL DEFAULT '{}'
);
CREATE TABLE albums (
  id UUID PRIMARY KEY,
  title TEXT NOT NULL CHECK (length(title) > 0),
  artist_id UUID REFERENCES artists(id) ON DELETE SET NULL,
  metadata JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX albums_artist_idx ON albums(artist_id);
CREATE TABLE media_items (
  id UUID PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('track', 'audiobook')),
  title TEXT NOT NULL CHECK (length(title) > 0),
  metadata JSONB NOT NULL DEFAULT '{}',
  availability TEXT NOT NULL CHECK (availability IN ('ready', 'missing', 'quarantined')),
  album_id UUID REFERENCES albums(id) ON DELETE SET NULL,
  artist_id UUID REFERENCES artists(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX media_items_album_idx ON media_items(album_id);
CREATE INDEX media_items_artist_idx ON media_items(artist_id);
CREATE TABLE source_files (
  id UUID PRIMARY KEY,
  media_item_id UUID NOT NULL REFERENCES media_items(id) ON DELETE RESTRICT,
  root_id TEXT NOT NULL CHECK (length(root_id) > 0),
  relative_path TEXT NOT NULL CHECK (length(relative_path) > 0),
  content_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (root_id, relative_path)
);
CREATE INDEX source_files_item_idx ON source_files(media_item_id);
CREATE INDEX source_files_hash_idx ON source_files(content_hash);
CREATE TABLE user_preferences (
  id UUID PRIMARY KEY,
  owner_profile_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  key TEXT NOT NULL CHECK (length(key) > 0),
  value JSONB NOT NULL,
  UNIQUE (owner_profile_id, key)
);
-- Foundational item-associated state; feature-specific history/playlists/feedback
-- tables belong to their owning feature migrations.
CREATE TABLE user_media_state (
  owner_profile_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  media_item_id UUID NOT NULL REFERENCES media_items(id) ON DELETE RESTRICT,
  state JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (owner_profile_id, media_item_id)
);
CREATE INDEX user_media_state_item_idx ON user_media_state(media_item_id);
-- Administrative facts only; do not put personal listening state in audit data.
-- Actor UUID remains as an audit fact after explicit profile deletion.
CREATE TABLE admin_audit_events (
  id UUID PRIMARY KEY,
  actor_profile_id UUID NOT NULL,
  action TEXT NOT NULL CHECK (length(action) > 0),
  target_type TEXT NOT NULL CHECK (length(target_type) > 0),
  target_id UUID,
  details JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX admin_audit_events_created_idx ON admin_audit_events(created_at);
