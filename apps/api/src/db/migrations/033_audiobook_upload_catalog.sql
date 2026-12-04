-- Internal publication receipt, independent of expiring upload sessions.
CREATE TABLE audiobook_upload_group_catalog (
 group_id UUID PRIMARY KEY,
 book_id UUID NOT NULL UNIQUE REFERENCES audiobooks(id) ON DELETE RESTRICT,
 root_id TEXT NOT NULL CHECK (root_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
 manifest_sha256 TEXT NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
 root_generation TEXT NOT NULL,
 quarantine_generation TEXT NOT NULL,
 part_count SMALLINT NOT NULL CHECK (part_count BETWEEN 2 AND 8),
 committed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 UNIQUE (group_id,book_id),
 UNIQUE (group_id,root_id)
);
CREATE INDEX audiobook_upload_group_catalog_root_idx ON audiobook_upload_group_catalog(root_id);
CREATE TABLE audiobook_upload_catalog_sources (
 group_id UUID NOT NULL,
 book_id UUID NOT NULL,
 root_id TEXT NOT NULL,
 ordinal SMALLINT NOT NULL CHECK (ordinal BETWEEN 1 AND 8),
 relative_path TEXT NOT NULL,
 content_sha256 TEXT NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
 chapter_id UUID NOT NULL UNIQUE,
 media_item_id UUID NOT NULL UNIQUE REFERENCES media_items(id) ON DELETE RESTRICT,
 PRIMARY KEY (group_id,ordinal),
 UNIQUE (root_id,relative_path),
 CHECK (relative_path LIKE 'book-' || group_id::text || '/%'),
 FOREIGN KEY (group_id,root_id) REFERENCES audiobook_upload_group_catalog(group_id,root_id) ON DELETE RESTRICT,
 FOREIGN KEY (group_id,book_id) REFERENCES audiobook_upload_group_catalog(group_id,book_id) ON DELETE RESTRICT,
 FOREIGN KEY (book_id,chapter_id) REFERENCES audiobook_chapters(book_id,id) ON DELETE RESTRICT
);
