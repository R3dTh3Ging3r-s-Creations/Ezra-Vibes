-- Upload bytes live in a private quarantine directory, never in PostgreSQL.
-- The original filename is a display value only; quarantine_name is an
-- application-generated opaque basename and is never returned by an API.
CREATE TABLE media_uploads (
  id UUID PRIMARY KEY,
  owner_profile_id UUID NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'rejected', 'approved')),
  quarantine_name TEXT NOT NULL UNIQUE CHECK (quarantine_name ~ '^[0-9a-f-]{36}$'),
  original_filename TEXT NOT NULL CHECK (length(original_filename) BETWEEN 1 AND 255),
  extension TEXT NOT NULL CHECK (extension IN ('.mp3', '.m4a', '.m4b', '.aac', '.flac', '.wav', '.ogg', '.oga', '.opus')),
  size_bytes BIGINT NOT NULL CHECK (size_bytes BETWEEN 1 AND 2147483648),
  content_sha256 TEXT NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  backup_confirmed_at TIMESTAMPTZ NOT NULL,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 1024),
  metadata JSONB NOT NULL DEFAULT '{}',
  validation_error TEXT CHECK (validation_error IS NULL OR validation_error IN ('invalid_audio', 'extension_mismatch')),
  reviewed_by_profile_id UUID,
  media_item_id UUID REFERENCES media_items(id) ON DELETE RESTRICT,
  approved_root_id TEXT,
  approved_relative_path TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  published_at TIMESTAMPTZ,
  reviewed_at TIMESTAMPTZ,
  CHECK ((state = 'pending' AND validation_error IS NULL AND reviewed_at IS NULL AND media_item_id IS NULL AND published_at IS NULL AND approved_root_id IS NULL AND approved_relative_path IS NULL)
      OR (state = 'rejected' AND reviewed_at IS NOT NULL AND media_item_id IS NULL AND published_at IS NULL AND approved_root_id IS NULL AND approved_relative_path IS NULL)
      OR (state = 'approved' AND validation_error IS NULL AND reviewed_at IS NOT NULL AND media_item_id IS NOT NULL AND approved_root_id IS NOT NULL AND approved_relative_path IS NOT NULL))
);
CREATE INDEX media_uploads_queue_idx ON media_uploads (state, created_at DESC);
CREATE INDEX media_uploads_owner_idx ON media_uploads (owner_profile_id, created_at DESC);
