-- Private reservation/receipt foundation only; no row grants media playback.
-- Physical files and approval are intentionally not wired by this migration.
CREATE TABLE resumable_upload_budget (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  reserved_bytes BIGINT NOT NULL DEFAULT 0 CHECK (reserved_bytes BETWEEN 0 AND 8589934592),
  sessions INTEGER NOT NULL DEFAULT 0 CHECK (sessions BETWEEN 0 AND 100)
);
INSERT INTO resumable_upload_budget(singleton) VALUES(true);

CREATE TABLE resumable_upload_owner_budget (
  owner_profile_id UUID PRIMARY KEY,
  reserved_bytes BIGINT NOT NULL DEFAULT 0 CHECK (reserved_bytes BETWEEN 0 AND 4294967296),
  sessions INTEGER NOT NULL DEFAULT 0 CHECK (sessions BETWEEN 0 AND 8)
);

CREATE TABLE resumable_upload_sessions (
  id UUID PRIMARY KEY,
  owner_profile_id UUID NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('track','audiobook')),
  filename TEXT NOT NULL CHECK (length(filename) BETWEEN 1 AND 255),
  extension TEXT NOT NULL CHECK (extension IN ('.mp3','.m4a','.m4b','.aac','.flac','.wav','.ogg','.oga','.opus')),
  size_bytes BIGINT NOT NULL CHECK (size_bytes BETWEEN 1 AND 2147483648),
  content_sha256 TEXT NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  chunk_size INTEGER NOT NULL CHECK (chunk_size BETWEEN 1 AND 4194304),
  chunk_count INTEGER NOT NULL CHECK (chunk_count BETWEEN 1 AND 10000),
  received_bytes BIGINT NOT NULL DEFAULT 0 CHECK (received_bytes BETWEEN 0 AND size_bytes),
  received_chunks INTEGER NOT NULL DEFAULT 0 CHECK (received_chunks BETWEEN 0 AND chunk_count),
  assembly_reserved BOOLEAN NOT NULL DEFAULT false,
  status TEXT NOT NULL DEFAULT 'receiving' CHECK (status='receiving'),
  backup_confirmed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX resumable_upload_owner_idx ON resumable_upload_sessions(owner_profile_id,created_at,id);
CREATE INDEX resumable_upload_expiry_idx ON resumable_upload_sessions(expires_at);

CREATE TABLE resumable_upload_chunks (
  session_id UUID NOT NULL REFERENCES resumable_upload_sessions(id) ON DELETE RESTRICT,
  chunk_index INTEGER NOT NULL CHECK (chunk_index BETWEEN 0 AND 9999),
  size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 1 AND 4194304),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (session_id,chunk_index)
);

-- A receipt that waits behind a slow transaction cannot commit after expiry.
CREATE FUNCTION check_resumable_upload_chunk_expiry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM resumable_upload_sessions s WHERE s.id=NEW.session_id AND s.status='receiving' AND s.expires_at>clock_timestamp()) THEN
    RAISE EXCEPTION 'Upload session expired';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER resumable_upload_chunk_expiry
  AFTER INSERT OR UPDATE ON resumable_upload_chunks DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_resumable_upload_chunk_expiry();
