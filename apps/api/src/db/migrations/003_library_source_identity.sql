-- Stable content identity survives replacement of the last physical source.
ALTER TABLE media_items ADD COLUMN content_sha256 TEXT UNIQUE
  CHECK (content_sha256 IS NULL OR content_sha256 ~ '^[a-f0-9]{64}$');
ALTER TABLE source_files ADD COLUMN present BOOLEAN NOT NULL DEFAULT true;
CREATE INDEX source_files_present_item_idx ON source_files(media_item_id) WHERE present;
