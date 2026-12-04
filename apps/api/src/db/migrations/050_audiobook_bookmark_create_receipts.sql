-- Durable replay identity for explicitly keyed bookmark creates. No TTL or
-- automatic eviction: deleting a bookmark must not permit its create replay.
-- Only profile deletion erases this identity history. The application serializes
-- new receipt admission on the profile and caps it at 100,000 receipts/profile.
CREATE TABLE audiobook_bookmark_create_receipts (
  profile_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  create_id UUID NOT NULL,
  book_id UUID NOT NULL,
  bookmark_id UUID NOT NULL,
  payload_sha256 TEXT NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (profile_id, create_id)
);
-- Deliberately no bookmark/book foreign key: deletion preserves the receipt and
-- a later replay is refused instead of resurrecting a removed bookmark.
REVOKE ALL ON audiobook_bookmark_create_receipts FROM PUBLIC;
