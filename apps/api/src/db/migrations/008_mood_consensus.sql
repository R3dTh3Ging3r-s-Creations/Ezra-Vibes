CREATE TABLE track_mood_corrections (
  owner_profile_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  media_item_id UUID NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  mood_key TEXT NOT NULL CHECK (mood_key IN ('calm','energetic','focused','melancholy','romantic','upbeat','unclassified')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (owner_profile_id, media_item_id)
);
CREATE INDEX track_mood_corrections_media_idx ON track_mood_corrections(media_item_id);

CREATE TABLE track_mood_consensus (
  media_item_id UUID PRIMARY KEY REFERENCES media_items(id) ON DELETE CASCADE,
  mood_key TEXT NOT NULL CHECK (mood_key IN ('calm','energetic','focused','melancholy','romantic','upbeat','unclassified')),
  votes INTEGER NOT NULL CHECK (votes >= 2),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
