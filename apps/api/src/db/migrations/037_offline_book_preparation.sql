CREATE TABLE offline_book_preparation (
  book_id UUID NOT NULL REFERENCES audiobooks(id) ON DELETE CASCADE,
  revision TEXT NOT NULL CHECK (revision ~ '^[a-f0-9]{64}$'),
  claim_id UUID NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','running','ready','failed')),
  failure_reason TEXT CHECK (failure_reason IN ('source','limit','retry')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (book_id, revision)
);
CREATE INDEX offline_book_preparation_expiry_idx ON offline_book_preparation(updated_at);
CREATE TABLE offline_book_prepared_manifests (
  token_hash TEXT PRIMARY KEY CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  book_id UUID NOT NULL,
  revision TEXT NOT NULL,
  FOREIGN KEY (book_id,revision) REFERENCES offline_book_preparation(book_id,revision) ON DELETE CASCADE
);
