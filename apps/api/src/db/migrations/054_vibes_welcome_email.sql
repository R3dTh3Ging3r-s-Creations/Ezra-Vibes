ALTER TABLE vibes_auth.audit DROP CONSTRAINT audit_action_check;
ALTER TABLE vibes_auth.audit ADD CHECK (action IN
  ('bootstrap','recover','create','reset','disable','enable','change-password','change-contact','welcome-requested','send-welcome'));

-- Reserve the exact recipient and account revision after the runtime has verified
-- the supplied password. Network I/O happens after this transaction commits.
CREATE FUNCTION vibes_auth.prepare_welcome(ctx text, session_token text, target_id uuid,
  expected_revision integer, operation uuid)
RETURNS TABLE(username text, email text, sent boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE actor_id uuid; fresh timestamptz; account vibes_auth.accounts%ROWTYPE; prior vibes_auth.audit%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(121005,51);
  SELECT p.profile_id,p.verified_at INTO actor_id,fresh FROM vibes_auth.principals p
    WHERE p.context_id=ctx AND p.digest=session_token AND p.kind='account' AND p.role='admin';
  IF actor_id IS NULL THEN RAISE EXCEPTION 'owner required' USING ERRCODE='VA403'; END IF;
  IF fresh IS NULL OR fresh < clock_timestamp()-interval '10 minutes' THEN
    RAISE EXCEPTION 'reauth' USING ERRCODE='VA402';
  END IF;
  IF operation IS NULL OR expected_revision IS NULL THEN RAISE EXCEPTION 'invalid request' USING ERRCODE='VA422'; END IF;
  SELECT a.* INTO account FROM vibes_auth.accounts a JOIN public.profiles p ON p.id=a.profile_id
    WHERE a.profile_id=target_id AND p.role='member' AND a.enabled AND a.email IS NOT NULL FOR UPDATE OF a;
  IF NOT FOUND OR account.revision<>expected_revision THEN RAISE EXCEPTION 'account changed' USING ERRCODE='VA409'; END IF;
  SELECT * INTO prior FROM vibes_auth.audit a WHERE a.actor=actor_id AND a.operation_id=operation;
  IF FOUND THEN
    IF prior.action NOT IN ('welcome-requested','send-welcome') OR prior.target<>target_id OR prior.result_revision<>expected_revision
      OR (prior.action='welcome-requested' AND prior.created_at < clock_timestamp()-interval '23 hours') THEN
      RAISE EXCEPTION 'operation conflict' USING ERRCODE='VA409';
    END IF;
  ELSE
    INSERT INTO vibes_auth.audit(actor,target,action,operation_id,result_revision)
      VALUES(actor_id,target_id,'welcome-requested',operation,account.revision);
  END IF;
  RETURN QUERY SELECT account.username,account.email,COALESCE(prior.action='send-welcome',false);
END;
$$;

-- A reservation is also its delivery receipt. No email address, password, or
-- message content is retained in the receipt.
CREATE FUNCTION vibes_auth.finish_welcome(actor_id uuid, operation uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  UPDATE vibes_auth.audit SET action='send-welcome'
    WHERE actor=actor_id AND operation_id=operation AND action='welcome-requested'
$$;

REVOKE ALL ON FUNCTION vibes_auth.prepare_welcome(text,text,uuid,integer,uuid),
  vibes_auth.finish_welcome(uuid,uuid) FROM PUBLIC;
