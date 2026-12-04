-- Review decisions only. A group intent does not grant playback.
CREATE TABLE audiobook_upload_group_reviews (
 group_id UUID PRIMARY KEY REFERENCES audiobook_upload_groups(id) ON DELETE CASCADE,
 owner_profile_id UUID NOT NULL,
 manifest_sha256 TEXT NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
 decision TEXT NOT NULL CHECK (decision IN ('approved_unpublished','rejected')),
 actor_profile_id UUID NOT NULL,
 decided_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
