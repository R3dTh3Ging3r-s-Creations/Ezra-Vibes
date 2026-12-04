ALTER TABLE offline_book_preparation ADD COLUMN requested_by UUID
 REFERENCES profiles(id) ON DELETE SET NULL;
CREATE INDEX offline_book_preparation_requester_idx ON offline_book_preparation(requested_by)
 WHERE state IN ('queued','running');
ALTER TABLE offline_book_prepared_manifests ADD COLUMN created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp();
CREATE INDEX offline_book_prepared_manifests_created_idx ON offline_book_prepared_manifests(created_at);
