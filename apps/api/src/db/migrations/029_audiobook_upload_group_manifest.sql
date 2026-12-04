-- Private ordered manifest only. No row, including a sealed one, grants playback.
CREATE TABLE audiobook_upload_groups (
 id UUID PRIMARY KEY,
 owner_profile_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
 declared_parts INTEGER NOT NULL CHECK (declared_parts BETWEEN 2 AND 8),
 manifest_sha256 TEXT CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
 sealed_at TIMESTAMPTZ,
 CHECK ((manifest_sha256 IS NULL) = (sealed_at IS NULL))
);
CREATE TABLE audiobook_upload_group_parts (
 group_id UUID NOT NULL REFERENCES audiobook_upload_groups(id) ON DELETE CASCADE,
 ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 1 AND 8),
 -- Deliberately not a foreign key: existing rejection must be able to remove
 -- staging. A missing session invalidates the private manifest on recheck.
 session_id UUID NOT NULL UNIQUE,
 content_sha256 TEXT NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
 PRIMARY KEY (group_id,ordinal)
);
