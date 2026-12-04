-- Preserve non-reused epochs for targets ever referenced by a candidate.
-- A never-enrolled target cannot have an old candidate artifact to revive.
LOCK TABLE media_items,source_files,audiobooks,audiobook_chapters,
  audiobook_chapter_sources,audiobook_group_aliases,artwork_review_candidates IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE artwork_target_epochs (
  kind TEXT NOT NULL CHECK (kind IN ('track','audiobook')),
  item_id UUID NOT NULL,
  epoch BIGINT NOT NULL CHECK (epoch >= 0),
  facts_digest TEXT NOT NULL CHECK (facts_digest ~ '^[a-f0-9]{64}$'),
  PRIMARY KEY (kind,item_id)
);
CREATE INDEX audiobook_group_aliases_book_idx ON audiobook_group_aliases(book_id);

CREATE TABLE artwork_target_epoch_pending (
  kind TEXT NOT NULL CHECK (kind IN ('track','audiobook')),
  item_id UUID NOT NULL,
  PRIMARY KEY (kind,item_id)
);

CREATE FUNCTION artwork_catalog_target_digest(p_kind TEXT,p_id UUID) RETURNS TEXT
LANGUAGE sql STABLE AS $$
 SELECT encode(sha256(convert_to((CASE WHEN p_kind='track' THEN jsonb_build_array(
  (SELECT jsonb_build_array(m.kind,m.content_sha256,m.availability) FROM media_items m WHERE m.id=p_id),
  (SELECT jsonb_agg(jsonb_build_array(s.id,s.root_id,s.relative_path,s.content_hash,s.present) ORDER BY s.id)
   FROM source_files s WHERE s.media_item_id=p_id)
 ) ELSE jsonb_build_array(
  EXISTS(SELECT 1 FROM audiobooks b WHERE b.id=p_id),
  (SELECT jsonb_agg(jsonb_build_array(g.root_id,g.group_key) ORDER BY g.root_id,g.group_key)
   FROM audiobook_group_aliases g WHERE g.book_id=p_id),
  (SELECT jsonb_agg(jsonb_build_array(ch.id,ch.sort_order) ORDER BY ch.id)
   FROM audiobook_chapters ch WHERE ch.book_id=p_id),
  (SELECT jsonb_agg(jsonb_build_array(cs.chapter_id,cs.media_item_id,cs.segment_kind,cs.sample_rate,
      cs.start_sample_offset,cs.end_sample_offset,m.kind,m.content_sha256,m.availability)
    ORDER BY cs.chapter_id,cs.media_item_id,cs.start_sample_offset)
   FROM audiobook_chapter_sources cs JOIN media_items m ON m.id=cs.media_item_id WHERE cs.book_id=p_id),
  (SELECT jsonb_agg(jsonb_build_array(s.id,s.media_item_id,s.root_id,s.relative_path,s.content_hash,s.present) ORDER BY s.id)
   FROM source_files s WHERE EXISTS (SELECT 1 FROM audiobook_chapter_sources cs WHERE cs.book_id=p_id AND cs.media_item_id=s.media_item_id))
 ) END)::text,'UTF8')),'hex');
$$;

INSERT INTO artwork_target_epochs(kind,item_id,epoch,facts_digest)
 SELECT item_kind,item_id,0,artwork_catalog_target_digest(item_kind,item_id)
 FROM (SELECT DISTINCT item_kind,item_id FROM artwork_review_candidates) enrolled;

-- Enroll before exposing the first candidate. No prior committed catalog
-- mutation can be missed between enrollment and its baseline: SHARE prevents
-- writes and NOWAIT makes a busy scan a retry rather than blocking catalog
-- locks in a partially acquired ordering.
CREATE FUNCTION enroll_artwork_target_epoch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM artwork_target_epochs WHERE kind=NEW.item_kind AND item_id=NEW.item_id) THEN
    LOCK TABLE media_items,source_files,audiobooks,audiobook_chapters,
      audiobook_chapter_sources,audiobook_group_aliases IN SHARE MODE NOWAIT;
    INSERT INTO artwork_target_epochs(kind,item_id,epoch,facts_digest)
    VALUES(NEW.item_kind,NEW.item_id,0,artwork_catalog_target_digest(NEW.item_kind,NEW.item_id))
    ON CONFLICT (kind,item_id) DO NOTHING;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER artwork_target_epoch_enroll BEFORE INSERT OR UPDATE OF item_kind,item_id
 ON artwork_review_candidates FOR EACH ROW EXECUTE FUNCTION enroll_artwork_target_epoch();

-- Legacy scans stage absence and re-add the same observations within one
-- transaction. Serialize each touched target on its pending row and compute
-- final facts at commit, not on transient intermediate statements.
CREATE FUNCTION finish_artwork_target_epoch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Process the transaction-local queue in one statement on the first event.
  -- Pending rows from concurrent transactions are not visible. Subsequent
  -- deferred events are cheap no-ops, and unique pending keys serialize a
  -- target through the end of the write transaction.
  IF NOT EXISTS (SELECT 1 FROM artwork_target_epoch_pending WHERE kind=NEW.kind AND item_id=NEW.item_id) THEN RETURN NULL; END IF;
  WITH pending AS (
    DELETE FROM artwork_target_epoch_pending RETURNING kind,item_id
  )
  INSERT INTO artwork_target_epochs(kind,item_id,epoch,facts_digest)
  SELECT kind,item_id,1,artwork_catalog_target_digest(kind,item_id) FROM pending ORDER BY kind,item_id
  ON CONFLICT (kind,item_id) DO UPDATE SET epoch=artwork_target_epochs.epoch+1,
    facts_digest=EXCLUDED.facts_digest
  WHERE artwork_target_epochs.facts_digest<>EXCLUDED.facts_digest;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER artwork_target_epoch_finalize
AFTER INSERT ON artwork_target_epoch_pending DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION finish_artwork_target_epoch();

-- Compare only source and grouping facts in each SQL statement. Transition
-- tables avoid row-by-row writes to the epoch table during a large rescan.
CREATE FUNCTION bump_artwork_target_epochs() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE projection TEXT; delta TEXT; v_old_media UUID; v_new_media UUID;
BEGIN
  -- UPSERT fires statement-level INSERT and UPDATE triggers even if only
  -- one arm observed rows. Avoid planning an empty generic delta per source.
  IF TG_OP='INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM epoch_new) THEN RETURN NULL; END IF;
  ELSIF TG_OP='DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM epoch_old) THEN RETURN NULL; END IF;
  ELSIF NOT EXISTS (SELECT 1 FROM epoch_new) THEN
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME='media_items' AND TG_OP='UPDATE' THEN
    IF NOT EXISTS (
      SELECT 1 FROM epoch_old o FULL JOIN epoch_new n USING(id)
      WHERE ROW(o.id,o.kind,o.content_sha256,o.availability)
        IS DISTINCT FROM ROW(n.id,n.kind,n.content_sha256,n.availability)
    ) THEN RETURN NULL; END IF;
  END IF;
  IF TG_TABLE_NAME='source_files' AND TG_OP='UPDATE' THEN
    -- Use a distinct indexed plan for the common one-row UPSERT. Reusing
    -- the bulk statement's plan would scan the chapter relation per source.
    IF (SELECT count(*) FROM (SELECT 1 FROM epoch_new LIMIT 2) n) = 1 AND
       (SELECT count(*) FROM (SELECT 1 FROM epoch_old LIMIT 2) o) = 1 THEN
      SELECT o.media_item_id,n.media_item_id INTO v_old_media,v_new_media
      FROM epoch_old o CROSS JOIN epoch_new n
      WHERE ROW(o.id,o.media_item_id,o.root_id,o.relative_path,o.content_hash,o.present)
        IS DISTINCT FROM ROW(n.id,n.media_item_id,n.root_id,n.relative_path,n.content_hash,n.present);
      IF v_old_media IS NULL AND v_new_media IS NULL THEN RETURN NULL; END IF;
      INSERT INTO artwork_target_epoch_pending(kind,item_id)
      SELECT e.kind,e.item_id FROM artwork_target_epochs e
      JOIN (
        SELECT 'track'::text AS kind,id AS item_id FROM media_items
        WHERE id IN (v_old_media,v_new_media) AND kind='track'
        UNION
        SELECT 'audiobook',book_id FROM audiobook_chapter_sources
        WHERE media_item_id IN (v_old_media,v_new_media)
      ) t USING(kind,item_id)
      ORDER BY e.kind,e.item_id ON CONFLICT (kind,item_id) DO NOTHING;
      RETURN NULL;
    END IF;
    -- Sparse bulk path: join native source facts to enrolled targets before
    -- computing the set delta. Do not materialize a second full catalog or
    -- acquire pending row locks for an untracked track.
    WITH watched AS MATERIALIZED (
      SELECT e.kind,e.item_id,e.item_id AS media_id FROM artwork_target_epochs e WHERE e.kind='track'
      UNION
      SELECT e.kind,e.item_id,cs.media_item_id FROM artwork_target_epochs e
      JOIN audiobook_chapter_sources cs ON cs.book_id=e.item_id WHERE e.kind='audiobook'
    ), old_facts AS (
      SELECT w.kind,w.item_id,s.id,s.media_item_id,s.root_id,s.relative_path,s.content_hash,s.present
      FROM epoch_old s JOIN watched w ON w.media_id=s.media_item_id
    ), new_facts AS (
      SELECT w.kind,w.item_id,s.id,s.media_item_id,s.root_id,s.relative_path,s.content_hash,s.present
      FROM epoch_new s JOIN watched w ON w.media_id=s.media_item_id
    ), delta AS (
      (SELECT * FROM old_facts EXCEPT SELECT * FROM new_facts)
      UNION ALL (SELECT * FROM new_facts EXCEPT SELECT * FROM old_facts)
    )
    INSERT INTO artwork_target_epoch_pending(kind,item_id)
    SELECT DISTINCT kind,item_id FROM delta ORDER BY kind,item_id
    ON CONFLICT (kind,item_id) DO NOTHING;
    RETURN NULL;
  END IF;
  projection := CASE TG_TABLE_NAME
    WHEN 'source_files' THEN
      'SELECT ''media''::text AS subject, media_item_id AS item_id, jsonb_build_array(id,root_id,relative_path,content_hash,present) AS facts FROM %I'
    WHEN 'media_items' THEN
      'SELECT CASE WHEN kind=''track'' THEN ''track'' ELSE ''media'' END AS subject, id AS item_id, jsonb_build_array(kind,content_sha256,availability) AS facts FROM %I'
    WHEN 'audiobooks' THEN
      'SELECT ''audiobook''::text AS subject, id AS item_id, NULL::jsonb AS facts FROM %I'
    WHEN 'audiobook_chapters' THEN
      'SELECT ''audiobook''::text AS subject, book_id AS item_id, jsonb_build_array(id,sort_order) AS facts FROM %I'
    WHEN 'audiobook_chapter_sources' THEN
      'SELECT ''audiobook''::text AS subject, book_id AS item_id, jsonb_build_array(chapter_id,media_item_id,segment_kind,sample_rate,start_sample_offset,end_sample_offset) AS facts FROM %I'
    WHEN 'audiobook_group_aliases' THEN
      'SELECT ''audiobook''::text AS subject, book_id AS item_id, jsonb_build_array(root_id,group_key) AS facts FROM %I'
  END;
  IF projection IS NULL THEN RAISE EXCEPTION 'Unsupported artwork epoch relation'; END IF;
  IF TG_OP='INSERT' THEN
    delta := format(projection,'epoch_new');
  ELSIF TG_OP='DELETE' THEN
    delta := format(projection,'epoch_old');
  ELSE
    delta := format('WITH old_facts AS (%s), new_facts AS (%s)
      (SELECT * FROM old_facts EXCEPT SELECT * FROM new_facts)
      UNION ALL (SELECT * FROM new_facts EXCEPT SELECT * FROM old_facts)',
      format(projection,'epoch_old'),format(projection,'epoch_new'));
  END IF;
  EXECUTE format('WITH delta AS (%s), changed AS (
     SELECT DISTINCT subject,item_id FROM delta
   ), targets AS (
     SELECT subject AS kind,item_id FROM changed WHERE subject IN (''track'',''audiobook'')
     UNION
     SELECT ''track'',c.item_id FROM changed c JOIN media_items m ON m.id=c.item_id
      WHERE c.subject=''media'' AND m.kind=''track''
     UNION
     SELECT ''audiobook'',cs.book_id FROM changed c JOIN audiobook_chapter_sources cs ON cs.media_item_id=c.item_id
      WHERE c.subject IN (''track'',''media'')
   )
   INSERT INTO artwork_target_epoch_pending(kind,item_id)
   SELECT e.kind,e.item_id FROM targets t JOIN artwork_target_epochs e USING(kind,item_id) ORDER BY e.kind,e.item_id
   ON CONFLICT (kind,item_id) DO NOTHING',delta);
  RETURN NULL;
END $$;

DO $$
DECLARE relation TEXT;
BEGIN
  FOREACH relation IN ARRAY ARRAY['source_files','media_items','audiobooks','audiobook_chapters',
    'audiobook_chapter_sources','audiobook_group_aliases'] LOOP
    EXECUTE format('CREATE TRIGGER artwork_epoch_insert AFTER INSERT ON %I REFERENCING NEW TABLE AS epoch_new
      FOR EACH STATEMENT EXECUTE FUNCTION bump_artwork_target_epochs()',relation);
    EXECUTE format('CREATE TRIGGER artwork_epoch_update AFTER UPDATE ON %I REFERENCING OLD TABLE AS epoch_old NEW TABLE AS epoch_new
      FOR EACH STATEMENT EXECUTE FUNCTION bump_artwork_target_epochs()',relation);
    EXECUTE format('CREATE TRIGGER artwork_epoch_delete AFTER DELETE ON %I REFERENCING OLD TABLE AS epoch_old
      FOR EACH STATEMENT EXECUTE FUNCTION bump_artwork_target_epochs()',relation);
  END LOOP;
END $$;
