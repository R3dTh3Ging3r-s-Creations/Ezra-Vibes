-- Account activity retains the opaque actor/target UUID and operation receipt.
-- Names, email addresses and password verifiers live only in the account row.
ALTER TABLE vibes_auth.audit
  DROP CONSTRAINT audit_actor_fkey,
  DROP CONSTRAINT audit_target_fkey,
  DROP CONSTRAINT audit_action_check,
  ADD CHECK (action IN ('bootstrap','recover','create','reset','disable','enable','change-password',
    'change-contact','welcome-requested','send-welcome','delete'));
CREATE UNIQUE INDEX vibes_one_profile_deletion ON vibes_auth.audit(target) WHERE action='delete';

-- The original create endpoint accepts an operation's client-generated profile
-- ID. An old device cannot reincarnate it and inherit earlier activity.
CREATE FUNCTION vibes_auth.reject_retired_profile_id() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF EXISTS (SELECT FROM vibes_auth.audit WHERE target=NEW.id AND action='delete') THEN
    RAISE EXCEPTION 'retired profile' USING ERRCODE='VA409';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION vibes_auth.reject_retired_profile_id() FROM PUBLIC;
CREATE TRIGGER vibes_reject_retired_profile AFTER INSERT OR UPDATE OF id ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION vibes_auth.reject_retired_profile_id();

-- The existing profile and mood deletion triggers reference application tables
-- by unqualified names. Resolve them in their installed schema, including when
-- invoked by the minimal-path definer below; pg_temp never shadows the tables.
ALTER FUNCTION public.cleanup_deleted_profile_scan_staging() SET search_path=pg_catalog,public,pg_temp;
ALTER FUNCTION public.refresh_consensus_after_mood_correction_delete() SET search_path=pg_catalog,public,pg_temp;
ALTER FUNCTION public.refresh_track_mood_consensus(uuid) SET search_path=pg_catalog,public,pg_temp;

CREATE FUNCTION vibes_auth.delete_account(ctx text, token text, target_id uuid, expected_revision integer,
  confirmed_username text, operation uuid) RETURNS TABLE(profile_id uuid, revision integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE actor_id uuid; fresh timestamptz; prior vibes_auth.audit%ROWTYPE; victim vibes_auth.accounts%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(121005,51);
  PERFORM 1 FROM vibes_auth.contexts WHERE id=ctx FOR UPDATE;
  SELECT p.profile_id,p.verified_at INTO actor_id,fresh FROM vibes_auth.principals p
    WHERE p.context_id=ctx AND p.digest=token AND p.kind='account' AND p.role='admin';
  IF actor_id IS NULL THEN RAISE EXCEPTION 'owner required' USING ERRCODE='VA403'; END IF;
  IF fresh IS NULL OR fresh < clock_timestamp()-interval '10 minutes' THEN
    RAISE EXCEPTION 'reauth' USING ERRCODE='VA402';
  END IF;
  IF target_id IS NULL OR operation IS NULL OR expected_revision IS NULL OR expected_revision<1 OR confirmed_username IS NULL THEN
    RAISE EXCEPTION 'incomplete confirmation' USING ERRCODE='VA422';
  END IF;
  SELECT a.* INTO prior FROM vibes_auth.audit a WHERE a.actor=actor_id AND a.operation_id=operation;
  IF FOUND THEN
    IF prior.action<>'delete' OR prior.target<>target_id OR prior.result_revision-1<>expected_revision THEN
      RAISE EXCEPTION 'operation conflict' USING ERRCODE='VA409';
    END IF;
    RETURN QUERY SELECT target_id,prior.result_revision; RETURN;
  END IF;

  PERFORM 1 FROM public.profiles p WHERE p.id=target_id AND p.role='member' AND p.issuer='urn:vibes:local'
    AND p.subject=target_id::text AND NOT EXISTS (SELECT FROM vibes_auth.owner_binding b WHERE b.profile_id=p.id)
    FOR UPDATE OF p;
  IF NOT FOUND THEN RAISE EXCEPTION 'not a local listener' USING ERRCODE='VA403'; END IF;
  SELECT a.* INTO victim FROM vibes_auth.accounts a WHERE a.profile_id=target_id FOR UPDATE;
  IF NOT FOUND OR victim.revision<>expected_revision OR victim.username<>confirmed_username THEN
    RAISE EXCEPTION 'review the current account' USING ERRCODE='VA409';
  END IF;

  DELETE FROM vibes_auth.sessions s WHERE s.profile_id=target_id;
  DELETE FROM vibes_auth.accounts a WHERE a.profile_id=target_id;
  INSERT INTO vibes_auth.audit(actor,target,action,operation_id,result_revision)
    VALUES(actor_id,target_id,'delete',operation,victim.revision+1);

  -- The catalog schema owns cascading personal playback state, bookmark
  -- receipts, playlist entries, and anonymizing retained shared uploads.
  DELETE FROM public.profiles WHERE id=target_id;
  RETURN QUERY SELECT target_id,victim.revision+1;
END;
$$;
REVOKE ALL ON FUNCTION vibes_auth.delete_account(text,text,uuid,integer,text,uuid) FROM PUBLIC;
