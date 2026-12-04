-- Reserved and verified normalized artwork objects are private. A candidate
-- row has no implicit preview or approval permission when this table is empty.
CREATE TABLE artwork_candidate_artifacts (
  candidate_id UUID PRIMARY KEY REFERENCES artwork_review_candidates(id) ON DELETE RESTRICT,
  candidate_revision INTEGER NOT NULL CHECK (candidate_revision > 0),
  source_checksum TEXT NOT NULL CHECK (source_checksum ~ '^[a-f0-9]{64}$'),
  target_fingerprint TEXT NOT NULL CHECK (target_fingerprint ~ '^[a-f0-9]{64}$'),
  storage_key UUID NOT NULL UNIQUE,
  checksum TEXT NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
  byte_length INTEGER NOT NULL CHECK (byte_length BETWEEN 1 AND 2097152),
  width INTEGER NOT NULL CHECK (width BETWEEN 1 AND 2048),
  height INTEGER NOT NULL CHECK (height BETWEEN 1 AND 2048),
  state TEXT NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','ready')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  verified_at TIMESTAMPTZ,
  CHECK ((state='ready') = (verified_at IS NOT NULL))
);
