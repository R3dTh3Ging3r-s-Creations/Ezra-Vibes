-- Shared, domain-specific administrator corrections. Audio originals are never
-- modified, and the same media item can appear in several distinct works.
CREATE TABLE manual_metadata_overrides (
  kind TEXT NOT NULL CHECK (kind IN ('music_track','book','chapter')),
  media_item_id UUID REFERENCES media_items(id) ON DELETE RESTRICT,
  book_id UUID REFERENCES audiobooks(id) ON DELETE RESTRICT,
  chapter_id UUID,
  field TEXT NOT NULL,
  value TEXT NOT NULL CHECK (length(value) <= 1024 AND (field<>'title' OR length(btrim(value))>0)),
  actor_profile_id UUID NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (book_id,chapter_id) REFERENCES audiobook_chapters(book_id,id) ON DELETE RESTRICT,
  CHECK ((kind='music_track' AND media_item_id IS NOT NULL AND book_id IS NULL AND chapter_id IS NULL AND field='title') OR
         (kind='book' AND media_item_id IS NULL AND book_id IS NOT NULL AND chapter_id IS NULL AND field IN ('title','author')) OR
         (kind='chapter' AND media_item_id IS NULL AND book_id IS NOT NULL AND chapter_id IS NOT NULL AND field='title'))
);
CREATE UNIQUE INDEX manual_music_field_unique ON manual_metadata_overrides(media_item_id,field) WHERE kind='music_track';
CREATE UNIQUE INDEX manual_book_field_unique ON manual_metadata_overrides(book_id,field) WHERE kind='book';
CREATE UNIQUE INDEX manual_chapter_field_unique ON manual_metadata_overrides(book_id,chapter_id,field) WHERE kind='chapter';

-- Denormalized, indexed display title keeps normal keyset browsing efficient.
-- The original title remains independently available for clear/revert.
ALTER TABLE media_items ADD COLUMN effective_music_title TEXT;
UPDATE media_items SET effective_music_title=title;
ALTER TABLE media_items ALTER COLUMN effective_music_title SET NOT NULL;
CREATE FUNCTION sync_effective_music_title() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE manual_value TEXT;
BEGIN
  IF TG_OP='INSERT' THEN NEW.effective_music_title:=NEW.title;
  ELSE
    SELECT value INTO manual_value FROM manual_metadata_overrides
      WHERE kind='music_track' AND media_item_id=NEW.id AND field='title';
    IF FOUND THEN NEW.effective_music_title:=manual_value; ELSE NEW.effective_music_title:=NEW.title; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER media_effective_music_title BEFORE INSERT OR UPDATE OF title ON media_items
  FOR EACH ROW EXECUTE FUNCTION sync_effective_music_title();
CREATE INDEX music_ready_effective_title_idx ON media_items(left(effective_music_title,256) COLLATE "C",id)
  WHERE kind='track' AND availability='ready';
CREATE INDEX music_ready_artist_effective_title_idx ON media_items(artist_id,left(effective_music_title,256) COLLATE "C",id)
  WHERE kind='track' AND availability='ready';

ALTER TABLE audiobooks ADD COLUMN effective_title TEXT, ADD COLUMN effective_author TEXT;
UPDATE audiobooks SET effective_title=title,effective_author=author;
ALTER TABLE audiobooks ALTER COLUMN effective_title SET NOT NULL;
CREATE FUNCTION sync_effective_book_metadata() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE manual_title TEXT; manual_author TEXT;
BEGIN
  IF TG_OP='INSERT' THEN NEW.effective_title:=NEW.title;NEW.effective_author:=NEW.author;
  ELSE
    SELECT value INTO manual_title FROM manual_metadata_overrides WHERE kind='book' AND book_id=NEW.id AND field='title';
    NEW.effective_title:=COALESCE(manual_title,NEW.title);
    SELECT value INTO manual_author FROM manual_metadata_overrides WHERE kind='book' AND book_id=NEW.id AND field='author';
    NEW.effective_author:=COALESCE(manual_author,NEW.author);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER book_effective_metadata BEFORE INSERT OR UPDATE OF title,author ON audiobooks
  FOR EACH ROW EXECUTE FUNCTION sync_effective_book_metadata();
CREATE INDEX audiobooks_effective_title_page_idx ON audiobooks(left(lower(effective_title),256) COLLATE "C",id);

ALTER TABLE audiobook_chapters ADD COLUMN effective_title TEXT;
UPDATE audiobook_chapters SET effective_title=title;
ALTER TABLE audiobook_chapters ALTER COLUMN effective_title SET NOT NULL;
CREATE FUNCTION sync_effective_chapter_title() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE manual_title TEXT;
BEGIN
  IF TG_OP='INSERT' THEN NEW.effective_title:=NEW.title;
  ELSE
    SELECT value INTO manual_title FROM manual_metadata_overrides WHERE kind='chapter' AND book_id=NEW.book_id AND chapter_id=NEW.id AND field='title';
    NEW.effective_title:=COALESCE(manual_title,NEW.title);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chapter_effective_title BEFORE INSERT OR UPDATE OF title ON audiobook_chapters
  FOR EACH ROW EXECUTE FUNCTION sync_effective_chapter_title();

-- Latest verified tags for each physical occurrence. Content identity and
-- source kind are stored independently from the globally deduplicated item.
CREATE TABLE source_metadata_snapshots (
  source_file_id UUID PRIMARY KEY REFERENCES source_files(id) ON DELETE CASCADE,
  content_hash TEXT NOT NULL CHECK (content_hash ~ '^[a-f0-9]{64}$'),
  kind TEXT NOT NULL CHECK (kind IN ('track','audiobook')),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 1024),
  metadata JSONB NOT NULL CHECK (octet_length(metadata::text) <= 2097152),
  metadata_truncated BOOLEAN NOT NULL DEFAULT FALSE,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
