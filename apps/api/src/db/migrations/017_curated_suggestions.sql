-- Outside works are sourcing records only. No row contains a media/stream key.
CREATE TABLE suggestions (
  id UUID PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('music','audiobook','podcast')),
  category TEXT NOT NULL CHECK (length(category) BETWEEN 1 AND 80),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  source TEXT NOT NULL CHECK (length(source) BETWEEN 1 AND 200),
  external_url TEXT CHECK (external_url IS NULL OR length(external_url) <= 2048),
  rationale TEXT NOT NULL CHECK (length(rationale) <= 1000),
  archived BOOLEAN NOT NULL DEFAULT false,
  revision BIGINT NOT NULL DEFAULT 1 CHECK (revision BETWEEN 1 AND 9007199254740991),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX suggestions_kind_browse_idx ON suggestions(kind,id) WHERE NOT archived;
CREATE TABLE suggestion_interest (
  suggestion_id UUID NOT NULL REFERENCES suggestions(id) ON DELETE CASCADE,
  owner_profile_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (suggestion_id,owner_profile_id)
);
CREATE INDEX suggestion_interest_owner_idx ON suggestion_interest(owner_profile_id,suggestion_id);
