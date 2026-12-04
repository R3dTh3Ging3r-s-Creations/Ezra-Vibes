-- Private publication journal; no HTTP endpoint or runtime worker is enabled.
ALTER TABLE resumable_upload_sessions DROP CONSTRAINT resumable_upload_sessions_status_check;
ALTER TABLE resumable_upload_sessions ADD CONSTRAINT resumable_upload_sessions_status_check
 CHECK (status IN ('receiving','pending_review','approved_unpublished','published_cleanup_pending'));
ALTER TABLE resumable_upload_reviews DROP CONSTRAINT resumable_upload_reviews_status_check;
ALTER TABLE resumable_upload_reviews ADD CONSTRAINT resumable_upload_reviews_status_check
 CHECK (status IN ('pending','approved_unpublished','published'));
ALTER TABLE resumable_upload_reviews DROP CONSTRAINT resumable_upload_reviews_check;
ALTER TABLE resumable_upload_reviews ADD CONSTRAINT resumable_upload_reviews_approval_check CHECK (
 (status='pending' AND approved_by IS NULL AND approved_at IS NULL) OR
 (status IN ('approved_unpublished','published') AND approved_by IS NOT NULL AND approved_at IS NOT NULL)
);
CREATE TABLE resumable_upload_publications (
 session_id UUID PRIMARY KEY,
 owner_profile_id UUID NOT NULL,
 media_item_id UUID NOT NULL REFERENCES media_items(id) ON DELETE RESTRICT,
 kind TEXT NOT NULL CHECK (kind IN ('track','audiobook')),
 content_sha256 TEXT NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
 root_id TEXT NOT NULL CHECK (root_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
 relative_path TEXT NOT NULL CHECK (length(relative_path) BETWEEN 1 AND 255),
 approved_by UUID NOT NULL,
 published_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(root_id,relative_path)
);

-- A committed exclusion precedes any publication file in the scanner's root.
-- No production scanner is wired to this prototype reservation yet.
CREATE TABLE resumable_upload_publication_reservations (
 session_id UUID PRIMARY KEY REFERENCES resumable_upload_sessions(id) ON DELETE RESTRICT,
 root_id TEXT NOT NULL CHECK (root_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
 root_identity TEXT NOT NULL CHECK (length(root_identity) BETWEEN 1 AND 256),
 relative_path TEXT NOT NULL CHECK (length(relative_path) BETWEEN 1 AND 255),
 content_sha256 TEXT NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(root_id,relative_path)
);
