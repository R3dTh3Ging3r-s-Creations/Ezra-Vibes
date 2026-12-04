-- Legacy observations remain unordered. A streamed traversal records its
-- independent sequence for this job and epoch without rewriting prior rows.
ALTER TABLE library_scan_observations
  ADD COLUMN traversal_ordinal integer CHECK (traversal_ordinal > 0);
CREATE UNIQUE INDEX library_scan_observations_traversal_order
  ON library_scan_observations (job_id, epoch, traversal_ordinal)
  WHERE traversal_ordinal IS NOT NULL;
