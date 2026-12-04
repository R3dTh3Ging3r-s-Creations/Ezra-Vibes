-- One bounded diagnostic summary per retained scan job. An explicit resume
-- starts a fresh epoch; discard and profile cleanup cascade from the job.
CREATE TABLE library_scan_issue_summaries (
  job_id UUID PRIMARY KEY REFERENCES library_scan_jobs(id) ON DELETE CASCADE,
  epoch BIGINT NOT NULL CHECK (epoch BETWEEN 1 AND 9007199254740991),
  total INTEGER NOT NULL CHECK (total BETWEEN 0 AND 1000000),
  samples JSONB NOT NULL CHECK (
    CASE WHEN jsonb_typeof(samples) = 'array' THEN
      jsonb_array_length(samples) BETWEEN 0 AND 25
      AND jsonb_array_length(samples) <= total
      AND octet_length(samples::TEXT) <= 160000
    ELSE false END
  )
);
