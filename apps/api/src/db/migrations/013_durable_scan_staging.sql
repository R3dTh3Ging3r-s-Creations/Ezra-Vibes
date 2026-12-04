-- Internal staging only: no row in these tables is a playable catalog source.
-- Jobs are private to the initiating admin and a configured library root.
CREATE TABLE library_scan_jobs (
  id UUID PRIMARY KEY,
  root_id TEXT NOT NULL CHECK (root_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  actor_profile_id UUID NOT NULL,
  configuration_digest TEXT NOT NULL CHECK (configuration_digest ~ '^[a-f0-9]{64}$'),
  worker_id UUID,
  epoch BIGINT NOT NULL CHECK (epoch BETWEEN 1 AND 9007199254740991),
  status TEXT NOT NULL CHECK (status IN ('running','interrupted','completed')),
  failure_code TEXT CHECK (failure_code IS NULL OR failure_code IN ('capacity','worker_lost','cancelled','source_error')),
  inventory_sealed BOOLEAN NOT NULL DEFAULT false,
  lease_expires_at TIMESTAMPTZ,
  staged_rows INTEGER NOT NULL DEFAULT 0 CHECK (staged_rows BETWEEN 0 AND 100000),
  staged_bytes BIGINT NOT NULL DEFAULT 0 CHECK (staged_bytes BETWEEN 0 AND 134217728),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK ((status='running' AND worker_id IS NOT NULL AND lease_expires_at IS NOT NULL)
      OR (status='interrupted' AND worker_id IS NULL AND lease_expires_at IS NULL AND NOT inventory_sealed)
      OR (status='completed' AND worker_id IS NOT NULL AND lease_expires_at IS NOT NULL AND inventory_sealed)),
  CHECK (status='interrupted' OR failure_code IS NULL)
);
CREATE UNIQUE INDEX library_scan_one_open_root_idx ON library_scan_jobs(root_id) WHERE status IN ('running','interrupted');
CREATE INDEX library_scan_actor_idx ON library_scan_jobs(actor_profile_id,created_at,id);

-- The row is locked through commit. Check DB time again in the commit phase,
-- so work cannot publish after its lease expires while a transaction is open.
CREATE FUNCTION check_library_scan_completion_lease() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.lease_expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'Scan completion lease expired';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER library_scan_completion_lease
  AFTER INSERT OR UPDATE ON library_scan_jobs DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.status='completed') EXECUTE FUNCTION check_library_scan_completion_lease();

CREATE TABLE library_scan_observations (
  job_id UUID NOT NULL REFERENCES library_scan_jobs(id) ON DELETE CASCADE,
  epoch BIGINT NOT NULL CHECK (epoch BETWEEN 1 AND 9007199254740991),
  relative_path TEXT COLLATE "C" NOT NULL CHECK (length(relative_path) BETWEEN 1 AND 4000),
  content_hash TEXT NOT NULL CHECK (content_hash ~ '^[a-f0-9]{64}$'),
  kind TEXT NOT NULL CHECK (kind IN ('track','audiobook')),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 1024),
  metadata JSONB NOT NULL,
  parser_version TEXT NOT NULL CHECK (length(parser_version) BETWEEN 1 AND 128),
  identity JSONB NOT NULL CHECK (jsonb_typeof(identity)='object'),
  payload_bytes INTEGER NOT NULL CHECK (payload_bytes BETWEEN 1 AND 5242880),
  PRIMARY KEY (job_id,epoch,relative_path)
);

-- Logical byte and row quotas include all jobs/epochs, not only active ones.
-- Storage also includes bounded row/index overhead and PostgreSQL WAL/bloat.
CREATE TABLE library_scan_staging_budget (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  jobs INTEGER NOT NULL DEFAULT 0 CHECK (jobs BETWEEN 0 AND 100),
  rows INTEGER NOT NULL DEFAULT 0 CHECK (rows BETWEEN 0 AND 100000),
  payload_bytes BIGINT NOT NULL DEFAULT 0 CHECK (payload_bytes BETWEEN 0 AND 268435456)
);
INSERT INTO library_scan_staging_budget(singleton) VALUES(true);

-- Profile deletion already holds the profile row. All staging cleanup locks
-- budget before jobs, matching staging writers. Historical audit rows remain.
CREATE FUNCTION cleanup_deleted_profile_scan_staging() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE removed_jobs INTEGER; removed_rows INTEGER; removed_bytes BIGINT;
BEGIN
  PERFORM singleton FROM library_scan_staging_budget WHERE singleton=true FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Scan staging budget unavailable'; END IF;
  WITH removed AS (
    DELETE FROM library_scan_jobs WHERE actor_profile_id=OLD.id RETURNING staged_rows,staged_bytes
  ) SELECT count(*)::integer,COALESCE(sum(staged_rows),0)::integer,COALESCE(sum(staged_bytes),0)::bigint
    INTO removed_jobs,removed_rows,removed_bytes FROM removed;
  UPDATE library_scan_staging_budget SET jobs=jobs-removed_jobs,rows=rows-removed_rows,payload_bytes=payload_bytes-removed_bytes WHERE singleton=true;
  RETURN OLD;
END $$;
CREATE TRIGGER cleanup_deleted_profile_scan_staging
  BEFORE DELETE ON profiles FOR EACH ROW EXECUTE FUNCTION cleanup_deleted_profile_scan_staging();
