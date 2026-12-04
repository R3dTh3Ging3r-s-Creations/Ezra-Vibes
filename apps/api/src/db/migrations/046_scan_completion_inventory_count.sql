-- Persist the proven count before removing private staged observations.
-- Old completed rows stay readable and are backfilled per job under lock.
ALTER TABLE library_scan_jobs
  ADD COLUMN completed_verified_files integer,
  ADD CONSTRAINT library_scan_completed_verified_files
    CHECK (completed_verified_files IS NULL OR
      (status = 'completed' AND completed_verified_files BETWEEN 0 AND 100000));

-- A terminal inventory cleanup may run after the worker lease expires. Limit
-- the exception to decreasing physical counters or setting the one-time count.
-- The original deferred lease check still applies to completion itself.
CREATE OR REPLACE FUNCTION check_library_scan_completion_lease() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = 'completed' THEN
    IF NEW.completed_verified_files IS NOT NULL
      AND (OLD.completed_verified_files IS NULL OR NEW.completed_verified_files = OLD.completed_verified_files)
      AND NEW.staged_rows <= OLD.staged_rows AND NEW.staged_bytes <= OLD.staged_bytes
      AND ROW(NEW.id,NEW.root_id,NEW.actor_profile_id,NEW.configuration_digest,NEW.worker_id,
              NEW.epoch,NEW.status,NEW.failure_code,NEW.inventory_sealed,NEW.lease_expires_at,NEW.created_at,NEW.updated_at)
       IS NOT DISTINCT FROM
          ROW(OLD.id,OLD.root_id,OLD.actor_profile_id,OLD.configuration_digest,OLD.worker_id,
              OLD.epoch,OLD.status,OLD.failure_code,OLD.inventory_sealed,OLD.lease_expires_at,OLD.created_at,OLD.updated_at)
    THEN
      RETURN NULL;
    END IF;
    RAISE EXCEPTION 'Completed scan evidence is immutable';
  END IF;
  IF NEW.lease_expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'Scan completion lease expired';
  END IF;
  RETURN NULL;
END $$;
