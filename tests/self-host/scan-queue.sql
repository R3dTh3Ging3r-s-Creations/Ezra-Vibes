-- Run with psql -v ON_ERROR_STOP=1 against an isolated migrated database
-- with a bootstrapped owner. All changes roll back.
BEGIN;
DO $$
DECLARE
  actor uuid; other_actor uuid := gen_random_uuid(); request uuid := gen_random_uuid();
  ids uuid[]; again uuid[]; replacement uuid[];
BEGIN
  SELECT profile_id INTO STRICT actor FROM vibes_auth.owner_binding;
  ids := vibes_submit_scan(actor,request,'both',ARRAY['songs-a','books-b'],ARRAY['music','audiobooks']);
  IF cardinality(ids)<>2 OR ids[1]=ids[2] THEN RAISE EXCEPTION 'Expected independent root jobs'; END IF;
  again := vibes_submit_scan(actor,gen_random_uuid(),'music',ARRAY['songs-a'],ARRAY['music']);
  IF again[1]<>ids[1] THEN RAISE EXCEPTION 'Overlapping submissions scheduled twice'; END IF;
  UPDATE vibes_library_scans SET status='finished' WHERE id=ids[2];
  again := vibes_submit_scan(actor,request,'both',ARRAY['songs-a','books-b'],ARRAY['music','audiobooks']);
  IF again<>ids THEN RAISE EXCEPTION 'Retried submission lost its receipt'; END IF;
  UPDATE vibes_library_scans SET status='stopped',resumable=true,reason='Unavailable' WHERE id=ids[1];
  IF NOT vibes_resume_scan(actor,ids[1]) OR NOT vibes_resume_scan(actor,ids[1])
    THEN RAISE EXCEPTION 'Idempotent resume failed'; END IF;
  UPDATE vibes_library_scans SET status='stopped',resumable=true WHERE id=ids[1];
  replacement := vibes_submit_scan(actor,gen_random_uuid(),'music',ARRAY['songs-a'],ARRAY['music']);
  IF replacement[1]=ids[1] OR vibes_resume_scan(actor,ids[1]) THEN RAISE EXCEPTION 'Superseded resume'; END IF;
  IF vibes_resume_scan(other_actor,replacement[1]) THEN RAISE EXCEPTION 'Nonowner can resume'; END IF;
  BEGIN
    PERFORM vibes_submit_scan(other_actor,gen_random_uuid(),'music',ARRAY['songs-a'],ARRAY['music']);
    RAISE EXCEPTION 'Nonowner can submit' USING ERRCODE='XX000';
  EXCEPTION WHEN raise_exception THEN NULL;
  END;
END $$;
ROLLBACK;
