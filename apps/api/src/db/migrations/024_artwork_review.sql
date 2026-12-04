-- Review records only: no image bytes or published artwork references.
CREATE TABLE artwork_review_candidates (
 id UUID PRIMARY KEY,
 item_kind TEXT NOT NULL CHECK(item_kind IN ('track','audiobook')),
 item_id UUID NOT NULL,
 source_type TEXT NOT NULL CHECK(source_type IN ('lookup','generated')),
 provider TEXT NOT NULL CHECK(length(provider) BETWEEN 1 AND 128),
 source_reference TEXT NOT NULL CHECK(length(source_reference) BETWEEN 1 AND 512),
 attribution TEXT NOT NULL CHECK(length(attribution) BETWEEN 1 AND 512),
 checksum TEXT NOT NULL CHECK(checksum ~ '^[a-f0-9]{64}$'),
 width INTEGER NOT NULL CHECK(width BETWEEN 1 AND 2048),
 height INTEGER NOT NULL CHECK(height BETWEEN 1 AND 2048),
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
 revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
 decided_by UUID REFERENCES profiles(id) ON DELETE SET NULL,
 decided_at TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX artwork_review_item_idx ON artwork_review_candidates(item_kind,item_id);
