-- Review-only evidence. No candidate changes library metadata on insertion or decision.
CREATE TABLE metadata_provider_candidates (
 id UUID PRIMARY KEY,
 media_item_id UUID NOT NULL REFERENCES media_items(id) ON DELETE RESTRICT,
 content_hash TEXT NOT NULL CHECK (content_hash ~ '^[a-f0-9]{64}$'),
 provider TEXT NOT NULL CHECK (provider IN ('musicbrainz','apple')),
 recording_id UUID,
 release_id UUID,
 apple_track_id TEXT,
 title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 256),
 artist TEXT NOT NULL CHECK (length(artist) BETWEEN 1 AND 512),
 album TEXT CHECK (album IS NULL OR length(album) BETWEEN 1 AND 256),
 duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms BETWEEN 1 AND 86400000),
 status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected')),
 revision INTEGER NOT NULL DEFAULT 1 CHECK (revision BETWEEN 1 AND 2147483647),
 decided_by UUID,
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 decided_at TIMESTAMPTZ,
 CHECK ((provider='musicbrainz' AND recording_id IS NOT NULL AND apple_track_id IS NULL) OR
        (provider='apple' AND recording_id IS NULL AND release_id IS NULL AND apple_track_id IS NOT NULL AND apple_track_id ~ '^[1-9][0-9]{0,15}$')),
 CHECK ((status='pending' AND decided_at IS NULL AND decided_by IS NULL) OR
        (status IN ('accepted','rejected') AND decided_at IS NOT NULL AND decided_by IS NOT NULL))
);
CREATE UNIQUE INDEX metadata_candidate_identity_idx ON metadata_provider_candidates
 (media_item_id,content_hash,provider,COALESCE(recording_id::text,''),COALESCE(release_id::text,''),COALESCE(apple_track_id,''));
CREATE INDEX metadata_candidate_page_idx ON metadata_provider_candidates(status,id);
CREATE INDEX metadata_candidate_media_idx ON metadata_provider_candidates(media_item_id);

-- Preserve provider provenance even if a reviewed candidate is later removed.
-- Existing manual corrections continue to have no provider source.
ALTER TABLE manual_metadata_overrides ADD COLUMN provider_candidate_id UUID;
ALTER TABLE manual_metadata_overrides ADD CONSTRAINT metadata_provider_title_only
 CHECK (provider_candidate_id IS NULL OR (kind='music_track' AND field='title'));
