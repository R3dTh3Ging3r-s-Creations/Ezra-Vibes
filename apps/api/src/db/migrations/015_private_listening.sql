-- Personal playback observations only; original media and titles remain in the catalog.
CREATE TABLE listening_settings (
  owner_profile_id UUID PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT true,
  generation BIGINT NOT NULL DEFAULT 1 CHECK (generation BETWEEN 1 AND 9007199254740991),
  rate_window_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  rate_count INTEGER NOT NULL DEFAULT 0 CHECK (rate_count BETWEEN 0 AND 120)
);
CREATE TABLE listening_events (
  owner_profile_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  event_id UUID NOT NULL,
  media_item_id UUID NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  generation BIGINT NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
  listened_ms INTEGER NOT NULL CHECK (listened_ms BETWEEN 10000 AND 3600000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (owner_profile_id, event_id)
);
CREATE INDEX listening_history_owner_order_idx ON listening_events(owner_profile_id,created_at DESC,event_id DESC);
CREATE INDEX listening_history_retention_idx ON listening_events(created_at);
