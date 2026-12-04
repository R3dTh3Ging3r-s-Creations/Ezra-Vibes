-- Internal-only pending queue. No route, approval or publication is enabled.
ALTER TABLE resumable_upload_sessions DROP CONSTRAINT resumable_upload_sessions_status_check;
ALTER TABLE resumable_upload_sessions ADD CONSTRAINT resumable_upload_sessions_status_check CHECK (status IN ('receiving','pending_review','approved_unpublished'));

CREATE TABLE resumable_upload_reviews (
 session_id UUID PRIMARY KEY REFERENCES resumable_upload_sessions(id) ON DELETE CASCADE,
 owner_profile_id UUID NOT NULL,
 kind TEXT NOT NULL CHECK (kind IN ('track','audiobook')),
 title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 1024),
 metadata JSONB NOT NULL CHECK (jsonb_typeof(metadata)='object' AND octet_length(metadata::text)<=2097152),
 status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved_unpublished')),
 approved_by UUID,
 approved_at TIMESTAMPTZ,
 CHECK ((status='pending' AND approved_by IS NULL AND approved_at IS NULL) OR (status='approved_unpublished' AND approved_by IS NOT NULL AND approved_at IS NOT NULL)),
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

-- An expensive validator cannot make an expired upload pending at commit.
CREATE FUNCTION check_resumable_upload_review_expiry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.status='receiving' AND NEW.status='pending_review' AND NOT EXISTS (
  SELECT 1 FROM resumable_upload_sessions WHERE id=NEW.id AND status='pending_review' AND expires_at>clock_timestamp()
 ) THEN RAISE EXCEPTION 'Upload session expired'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER resumable_upload_review_expiry AFTER UPDATE ON resumable_upload_sessions
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_resumable_upload_review_expiry();
