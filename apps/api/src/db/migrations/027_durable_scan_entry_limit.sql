-- Distinguish the traversal limit from staging capacity and unreadable sources.
ALTER TABLE library_scan_jobs
  DROP CONSTRAINT library_scan_jobs_failure_code_check,
  ADD CONSTRAINT library_scan_jobs_failure_code_check
    CHECK (failure_code IS NULL OR failure_code IN ('capacity','worker_lost','cancelled','source_error','entry_limit'));
