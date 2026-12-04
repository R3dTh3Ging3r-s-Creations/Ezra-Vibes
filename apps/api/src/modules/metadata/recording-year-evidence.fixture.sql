-- PROPOSED SHARED CONTRACT, DISPOSABLE TESTS ONLY. Not a migration, install
-- script, grant, runtime actor, or declaration that Provider Task 3 is live.
-- Provider Task 3 must adopt/review these fields before activating the reader.
-- No full response, fingerprint, path, credential or personal data is retained.
CREATE TABLE metadata_provider_evidence (
 candidate_id UUID PRIMARY KEY REFERENCES metadata_provider_candidates(id) ON DELETE RESTRICT,
 source_file_id UUID NOT NULL REFERENCES source_files(id) ON DELETE RESTRICT,
 media_item_id UUID NOT NULL REFERENCES media_items(id) ON DELETE RESTRICT,
 content_hash TEXT NOT NULL CHECK(content_hash ~ '^[0-9a-f]{64}$'),
 provider TEXT NOT NULL CHECK(provider IN ('musicbrainz','apple')),
 recording_id UUID,
 recording_identity_confirmed BOOLEAN NOT NULL DEFAULT false,
 recording_year_review_state TEXT NOT NULL DEFAULT 'unknown'
  CHECK(recording_year_review_state IN ('verified','unknown','conflicting','withdrawn')),
 recording_year_revision BIGINT NOT NULL CHECK(recording_year_revision>0),
 -- At most 10 facts: {recordingId,releaseId,releaseYear,datePrecision,
 -- verified,isCompilation}. verified means recording occurrence on this
 -- release was corroborated; datePrecision is year, month or day. Explicit
 -- admin identity/year review is separately required for a trusted result.
 recording_releases JSONB NOT NULL DEFAULT '[]'::jsonb
  CHECK(jsonb_typeof(recording_releases)='array' AND jsonb_array_length(recording_releases)<=10)
);
CREATE INDEX metadata_provider_evidence_track_fixture ON metadata_provider_evidence(media_item_id,candidate_id);
