-- One parser checkpoint per logical path. A fresh walk stamps its own attempt,
-- so rows saved before a crash cannot accidentally enter a later publication.
CREATE TABLE portable_scan_files (
  root_id text NOT NULL,
  relative_path text NOT NULL,
  fingerprint text NOT NULL,
  observation jsonb NOT NULL,
  payload_bytes integer NOT NULL CHECK(payload_bytes>0),
  attempt uuid NOT NULL,
  published boolean NOT NULL DEFAULT false,
  PRIMARY KEY(root_id,relative_path)
);
CREATE INDEX portable_scan_parent ON portable_scan_files(root_id,(regexp_replace(relative_path,'(^|/)[^/]+$','')),relative_path);
CREATE INDEX portable_scan_delta ON portable_scan_files(root_id,attempt,relative_path) WHERE NOT published;
CREATE TABLE portable_scan_directories (
  root_id text NOT NULL,
  branch text NOT NULL,
  path text NOT NULL,
  identity jsonb NOT NULL,
  attempt uuid NOT NULL,
  published boolean NOT NULL DEFAULT false,
  leaf_job uuid,
  leaf_scope text,
  leaf_work jsonb,
  PRIMARY KEY(root_id,branch,path)
);
CREATE INDEX portable_scan_directory_path ON portable_scan_directories(root_id,attempt,path);
CREATE TABLE portable_scan_receipts (
  job_id uuid NOT NULL,
  root_id text NOT NULL,
  report jsonb NOT NULL,
  PRIMARY KEY(job_id,root_id)
);
