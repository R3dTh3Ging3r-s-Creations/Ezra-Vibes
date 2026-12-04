ALTER TABLE playlists ADD COLUMN station_provenance JSONB;

CREATE TABLE station_sessions (
  id UUID PRIMARY KEY,
  owner_profile_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  seed_key TEXT NOT NULL,
  seed JSONB NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  current_position INTEGER NOT NULL DEFAULT 0 CHECK (current_position >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX station_sessions_active_owner_idx ON station_sessions(owner_profile_id) WHERE active;
CREATE TABLE station_queue (
  session_id UUID NOT NULL REFERENCES station_sessions(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0),
  media_item_id UUID NOT NULL REFERENCES media_items(id) ON DELETE RESTRICT,
  title TEXT NOT NULL,
  artist TEXT,
  album TEXT,
  duration DOUBLE PRECISION,
  PRIMARY KEY (session_id, position)
);
CREATE TABLE station_feedback (
  owner_profile_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  seed_key TEXT NOT NULL,
  media_item_id UUID NOT NULL REFERENCES media_items(id) ON DELETE RESTRICT,
  vote TEXT NOT NULL CHECK (vote IN ('up','down')),
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (owner_profile_id, seed_key, media_item_id)
);
