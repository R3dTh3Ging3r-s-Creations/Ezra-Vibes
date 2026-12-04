-- App-owned organization only: source files and stable media identities remain
-- in the foundation catalog and are never moved or rewritten by this feature.
CREATE TABLE audiobooks (
  id UUID PRIMARY KEY,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 1024),
  author TEXT,
  series TEXT,
  artwork_reference TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX audiobooks_title_page_idx ON audiobooks(left(lower(title),256) COLLATE "C",id);
CREATE TABLE audiobook_group_aliases (
  root_id TEXT NOT NULL CHECK (length(root_id) BETWEEN 1 AND 128),
  group_key TEXT NOT NULL CHECK (group_key ~ '^[a-f0-9]{64}$'),
  book_id UUID NOT NULL REFERENCES audiobooks(id) ON DELETE RESTRICT,
  PRIMARY KEY (root_id, group_key)
);
CREATE TABLE audiobook_chapters (
  id UUID PRIMARY KEY,
  book_id UUID NOT NULL REFERENCES audiobooks(id) ON DELETE RESTRICT,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 1024),
  sort_order INTEGER NOT NULL CHECK (sort_order >= 0),
  UNIQUE (book_id, id)
);
CREATE INDEX audiobook_chapters_book_idx ON audiobook_chapters(book_id,sort_order,id);
CREATE TABLE audiobook_chapter_sources (
  chapter_id UUID NOT NULL,
  book_id UUID NOT NULL,
  media_item_id UUID NOT NULL REFERENCES media_items(id) ON DELETE RESTRICT,
  segment_kind TEXT NOT NULL DEFAULT 'whole_file' CHECK (segment_kind IN ('whole_file','embedded')),
  sample_rate INTEGER CHECK (sample_rate BETWEEN 1 AND 768000),
  start_sample_offset BIGINT NOT NULL DEFAULT 0 CHECK (start_sample_offset >= 0),
  end_sample_offset BIGINT CHECK (end_sample_offset > start_sample_offset),
  CHECK ((segment_kind='whole_file' AND sample_rate IS NULL AND start_sample_offset=0 AND end_sample_offset IS NULL) OR (segment_kind='embedded' AND sample_rate IS NOT NULL)),
  PRIMARY KEY (chapter_id,media_item_id,start_sample_offset),
  UNIQUE (book_id,media_item_id,start_sample_offset),
  FOREIGN KEY (book_id,chapter_id) REFERENCES audiobook_chapters(book_id,id) ON DELETE RESTRICT
);
CREATE INDEX audiobook_chapter_sources_media_idx ON audiobook_chapter_sources(media_item_id);
CREATE TABLE audiobook_group_reviews (
  id UUID PRIMARY KEY,
  root_id TEXT NOT NULL,
  review_key TEXT NOT NULL CHECK (review_key ~ '^[a-f0-9]{64}$'),
  reason TEXT NOT NULL,
  group_keys JSONB NOT NULL,
  media_item_id UUID REFERENCES media_items(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX audiobook_open_review_idx ON audiobook_group_reviews(root_id,review_key) WHERE resolved_at IS NULL;
-- Review assignments are tied to the exact source and media identities observed
-- by the administrator; replacing bytes at the same path does not transfer one.
CREATE TABLE audiobook_review_assignments (
  review_id UUID NOT NULL REFERENCES audiobook_group_reviews(id) ON DELETE RESTRICT,
  source_id UUID NOT NULL REFERENCES source_files(id) ON DELETE RESTRICT,
  media_item_id UUID NOT NULL REFERENCES media_items(id) ON DELETE RESTRICT,
  book_id UUID NOT NULL REFERENCES audiobooks(id) ON DELETE RESTRICT,
  actor_profile_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (review_id,source_id),
  UNIQUE (review_id,media_item_id)
);
-- Once a decision starts, protect every source the admin saw, including those
-- not yet assigned, from being independently auto-grouped on later scans.
CREATE TABLE audiobook_review_scope_sources (
  review_id UUID NOT NULL REFERENCES audiobook_group_reviews(id) ON DELETE RESTRICT,
  source_id UUID NOT NULL REFERENCES source_files(id) ON DELETE RESTRICT,
  media_item_id UUID NOT NULL REFERENCES media_items(id) ON DELETE RESTRICT,
  PRIMARY KEY (review_id,source_id,media_item_id)
);
CREATE TABLE audiobook_review_resolutions (
  review_id UUID PRIMARY KEY REFERENCES audiobook_group_reviews(id) ON DELETE RESTRICT,
  scope_hash TEXT NOT NULL CHECK (scope_hash ~ '^[a-f0-9]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE audiobook_progress (
  profile_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  book_id UUID NOT NULL REFERENCES audiobooks(id) ON DELETE RESTRICT,
  chapter_id UUID NOT NULL,
  position_ms BIGINT NOT NULL CHECK (position_ms >= 0),
  completed BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (profile_id,book_id),
  FOREIGN KEY (book_id,chapter_id) REFERENCES audiobook_chapters(book_id,id) ON DELETE RESTRICT
);
CREATE TABLE audiobook_bookmarks (
  id UUID PRIMARY KEY,
  profile_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  book_id UUID NOT NULL REFERENCES audiobooks(id) ON DELETE RESTRICT,
  chapter_id UUID NOT NULL,
  position_ms BIGINT NOT NULL CHECK (position_ms >= 0),
  label TEXT NOT NULL DEFAULT '' CHECK (length(label) <= 1024),
  sort_order BIGINT NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (book_id,chapter_id) REFERENCES audiobook_chapters(book_id,id) ON DELETE RESTRICT
);
CREATE INDEX audiobook_bookmarks_profile_book_idx ON audiobook_bookmarks(profile_id,book_id,sort_order,created_at,id);
