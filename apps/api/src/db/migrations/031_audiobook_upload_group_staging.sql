-- Persistent scanner gate, not a catalog grant. Preserve reservations even if
-- a member is removed; an unresolved physical path must not become visible.
CREATE TABLE audiobook_upload_group_reservations (
 group_id UUID PRIMARY KEY,
 root_id TEXT NOT NULL UNIQUE CHECK (root_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
 manifest_sha256 TEXT NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
 root_generation TEXT NOT NULL CHECK (root_generation ~ '^v2:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}:[1-9][0-9]{0,19}$'),
 quarantine_generation TEXT NOT NULL CHECK (quarantine_generation ~ '^v2:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}:[1-9][0-9]{0,19}$'),
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
