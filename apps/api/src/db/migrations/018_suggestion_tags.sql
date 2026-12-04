-- Curated tags can be matched against the listener's own recent music genres.
ALTER TABLE suggestions ADD COLUMN tags TEXT[] NOT NULL DEFAULT ARRAY[]::text[]
  CHECK (cardinality(tags) <= 16);
