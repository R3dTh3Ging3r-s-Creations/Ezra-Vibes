-- Existing music observations remain unchanged and keep the same privacy,
-- generation, idempotency, retention, and per-profile quotas as audiobook plays.
ALTER TABLE listening_events ALTER COLUMN media_item_id DROP NOT NULL;
ALTER TABLE listening_events ADD COLUMN kind TEXT NOT NULL DEFAULT 'music';
ALTER TABLE listening_events ADD COLUMN book_id UUID REFERENCES audiobooks(id) ON DELETE CASCADE;
ALTER TABLE listening_events ADD COLUMN chapter_id UUID;
ALTER TABLE listening_events ADD CONSTRAINT listening_audiobook_chapter_fk
 FOREIGN KEY (book_id,chapter_id) REFERENCES audiobook_chapters(book_id,id) ON DELETE CASCADE;
ALTER TABLE listening_events ADD CONSTRAINT listening_domain_check CHECK (
 (kind='music' AND media_item_id IS NOT NULL AND book_id IS NULL AND chapter_id IS NULL) OR
 (kind='audiobook' AND media_item_id IS NULL AND book_id IS NOT NULL AND chapter_id IS NOT NULL)
);
CREATE INDEX listening_audiobook_owner_recent_idx ON listening_events(owner_profile_id,created_at DESC,book_id) WHERE kind='audiobook';
