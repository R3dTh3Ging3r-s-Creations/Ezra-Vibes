-- The queue holds one logical scan per root. A client request can select several
-- roots and retries (including late replies after completion) return the same jobs.
CREATE TABLE vibes_library_scans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL REFERENCES profiles(id),
  root_id text NOT NULL CHECK (root_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  kind text NOT NULL CHECK (kind IN ('music','audiobooks')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','scanning','finished','stopped')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  run_id uuid,
  checked bigint CHECK (checked >= 0),
  added bigint CHECK (added >= 0),
  updated bigint CHECK (updated >= 0),
  skipped bigint CHECK (skipped >= 0),
  reason text,
  resumable boolean NOT NULL DEFAULT false,
  CHECK ((status='scanning') = (run_id IS NOT NULL))
);
CREATE UNIQUE INDEX vibes_library_scans_active ON vibes_library_scans(root_id)
  WHERE status IN ('queued','scanning');
CREATE INDEX vibes_library_scans_recent ON vibes_library_scans(created_at DESC,id);
CREATE TABLE vibes_scan_requests (
  request_id uuid PRIMARY KEY,
  actor_id uuid NOT NULL REFERENCES profiles(id),
  selection text NOT NULL,
  jobs uuid[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION vibes_submit_scan(actor uuid, request uuid, selection text, roots text[], kinds text[])
RETURNS uuid[] LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE prior public.vibes_scan_requests; jobs uuid[] := '{}'; job uuid; i integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vibes_auth.owner_binding WHERE profile_id=actor)
    OR selection NOT IN ('music','audiobooks','both') OR cardinality(roots) NOT BETWEEN 1 AND 64
    OR cardinality(roots) <> cardinality(kinds) THEN RAISE EXCEPTION 'Invalid scan request'; END IF;
  PERFORM pg_advisory_xact_lock(121005,570);
  SELECT * INTO prior FROM public.vibes_scan_requests WHERE request_id=request;
  IF FOUND THEN
    IF prior.actor_id <> actor OR prior.selection <> selection THEN RAISE EXCEPTION 'Conflicting scan request' USING ERRCODE='22023'; END IF;
    RETURN prior.jobs;
  END IF;
  FOR i IN 1..cardinality(roots) LOOP
    SELECT id INTO job FROM public.vibes_library_scans
      WHERE root_id=roots[i] AND status IN ('queued','scanning') FOR UPDATE;
    IF NOT FOUND THEN
      INSERT INTO public.vibes_library_scans(actor_id,root_id,kind) VALUES(actor,roots[i],kinds[i]) RETURNING id INTO job;
    END IF;
    jobs := array_append(jobs,job);
  END LOOP;
  INSERT INTO public.vibes_scan_requests(request_id,actor_id,selection,jobs) VALUES(request,actor,selection,jobs);
  RETURN jobs;
END $$;
CREATE FUNCTION vibes_resume_scan(actor uuid, job uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE target public.vibes_library_scans;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vibes_auth.owner_binding WHERE profile_id=actor) THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(121005,570);
  SELECT * INTO target FROM public.vibes_library_scans WHERE id=job AND actor_id=actor FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF target.status IN ('queued','scanning','finished') THEN RETURN true; END IF;
  IF NOT target.resumable OR EXISTS (SELECT 1 FROM public.vibes_library_scans WHERE root_id=target.root_id AND id<>job AND created_at>=target.created_at)
    THEN RETURN false; END IF;
  UPDATE public.vibes_library_scans SET status='queued',updated_at=now(),reason=NULL,resumable=false WHERE id=job;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION vibes_submit_scan(uuid,uuid,text,text[],text[]), vibes_resume_scan(uuid,uuid) FROM PUBLIC;
