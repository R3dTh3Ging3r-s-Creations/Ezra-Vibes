-- Existing accounts can add their email on the Account screen. Login stays keyed
-- by username; two listeners may legitimately share a household mailbox.
ALTER TABLE vibes_auth.accounts ADD COLUMN email text CHECK (
  octet_length(email) <= 254 AND octet_length(split_part(email,'@',1)) <= 64
  AND email COLLATE "C" ~ '^[a-zA-Z0-9!#$%&''*+/=?^_`{|}~-]+([.][a-zA-Z0-9!#$%&''*+/=?^_`{|}~-]+)*@[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?([.][a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'
);
ALTER TABLE vibes_auth.audit DROP CONSTRAINT audit_action_check;
ALTER TABLE vibes_auth.audit ADD CHECK (action IN
  ('bootstrap','recover','create','reset','disable','enable','change-password','change-contact'));

CREATE FUNCTION vibes_auth.edit_account(ctx text, token text, action_name text,
  target_id uuid, expected_revision integer, login_name text, new_verifier text, operation uuid, contact_email text)
RETURNS TABLE(profile_id uuid, revision integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE acting_id uuid; actor_role text; fresh timestamptz; prior vibes_auth.audit%ROWTYPE;
        victim vibes_auth.accounts%ROWTYPE; result_revision integer;
BEGIN
  PERFORM pg_advisory_xact_lock(121005,51);
  PERFORM 1 FROM vibes_auth.contexts WHERE id=ctx FOR UPDATE;
  SELECT p.profile_id,p.role,p.verified_at INTO acting_id,actor_role,fresh FROM vibes_auth.principals p
    WHERE p.context_id=ctx AND p.digest=token AND p.kind='account';
  IF acting_id IS NULL THEN RAISE EXCEPTION 'session' USING ERRCODE='VA401'; END IF;
  IF action_name='change-password' THEN
    IF acting_id<>target_id THEN RAISE EXCEPTION 'forbidden' USING ERRCODE='VA403'; END IF;
  ELSE
    IF actor_role<>'admin' THEN RAISE EXCEPTION 'forbidden' USING ERRCODE='VA403'; END IF;
    IF fresh IS NULL OR fresh < clock_timestamp()-interval '10 minutes' THEN
      RAISE EXCEPTION 'reauth' USING ERRCODE='VA402';
    END IF;
  END IF;
  IF operation IS NULL THEN RAISE EXCEPTION 'operation required' USING ERRCODE='VA422'; END IF;
  SELECT * INTO prior FROM vibes_auth.audit WHERE actor=acting_id AND operation_id=operation;
  IF FOUND THEN
    IF prior.action<>action_name OR prior.target<>target_id THEN RAISE EXCEPTION 'operation conflict' USING ERRCODE='VA409'; END IF;
    RETURN QUERY SELECT prior.target,prior.result_revision; RETURN;
  END IF;
  IF action_name='create' THEN
    IF contact_email IS NULL THEN RAISE EXCEPTION 'email required' USING ERRCODE='VA422'; END IF;
    INSERT INTO public.profiles(id,issuer,subject) VALUES (target_id,'urn:vibes:local',target_id::text);
    INSERT INTO vibes_auth.accounts(profile_id,username,verifier,email) VALUES(target_id,login_name,new_verifier,contact_email);
    result_revision:=1;
  ELSE
    SELECT a.* INTO victim FROM vibes_auth.accounts a WHERE a.profile_id=target_id FOR UPDATE;
    IF NOT FOUND OR victim.revision<>expected_revision THEN RAISE EXCEPTION 'stale' USING ERRCODE='VA409'; END IF;
    IF action_name<>'change-password' AND EXISTS (SELECT 1 FROM public.profiles WHERE id=target_id AND role='admin') THEN
      RAISE EXCEPTION 'protected admin' USING ERRCODE='VA409';
    END IF;
    IF action_name NOT IN ('reset','change-password','enable','disable') THEN RAISE EXCEPTION 'invalid action' USING ERRCODE='VA422'; END IF;
    UPDATE vibes_auth.accounts a SET
      verifier=CASE WHEN action_name IN ('reset','change-password') THEN new_verifier ELSE a.verifier END,
      enabled=CASE WHEN action_name IN ('enable','disable') THEN action_name='enable' ELSE a.enabled END,
      generation=a.generation+1,revision=a.revision+1 WHERE a.profile_id=target_id RETURNING a.revision INTO result_revision;
    DELETE FROM vibes_auth.sessions s WHERE s.profile_id=target_id;
  END IF;
  INSERT INTO vibes_auth.audit(actor,target,action,operation_id,result_revision)
    VALUES(acting_id,target_id,action_name,operation,result_revision);
  RETURN QUERY SELECT target_id,result_revision;
END;
$$;

REVOKE ALL ON FUNCTION vibes_auth.edit_account(text,text,text,uuid,integer,text,text,uuid,text) FROM PUBLIC;

-- Prior runtimes may still service password changes and account disablement.
-- On new account creation the expanded function requires a contact address.
CREATE OR REPLACE FUNCTION vibes_auth.edit_account(ctx text, token text, action_name text,
  target_id uuid, expected_revision integer, login_name text, new_verifier text, operation uuid)
RETURNS TABLE(profile_id uuid, revision integer)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT * FROM vibes_auth.edit_account(ctx,token,action_name,target_id,expected_revision,login_name,new_verifier,operation,NULL)
$$;

CREATE FUNCTION vibes_auth.edit_contact(ctx text, token text, expected_revision integer,
  login_name text, contact_email text, operation uuid)
RETURNS TABLE(username text, email text, revision integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE actor uuid; account vibes_auth.accounts%ROWTYPE; prior vibes_auth.audit%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(121005,51);
  SELECT p.profile_id INTO actor FROM vibes_auth.principals p
    WHERE p.context_id=ctx AND p.digest=token AND p.kind='account';
  IF actor IS NULL THEN RAISE EXCEPTION 'account session required' USING ERRCODE='VA401'; END IF;
  IF operation IS NULL OR expected_revision IS NULL OR login_name IS NULL OR contact_email IS NULL THEN
    RAISE EXCEPTION 'account details required' USING ERRCODE='VA422';
  END IF;
  SELECT a.* INTO STRICT account FROM vibes_auth.accounts a WHERE a.profile_id=actor FOR UPDATE;
  SELECT * INTO prior FROM vibes_auth.audit WHERE audit.actor=account.profile_id AND operation_id=operation;
  IF FOUND THEN
    IF prior.action<>'change-contact' OR prior.result_revision<>account.revision
       OR account.username<>login_name OR account.email IS DISTINCT FROM contact_email THEN
      RAISE EXCEPTION 'operation conflict' USING ERRCODE='VA409';
    END IF;
  ELSE
    IF expected_revision<>account.revision THEN RAISE EXCEPTION 'stale' USING ERRCODE='VA409'; END IF;
    UPDATE vibes_auth.accounts a SET username=login_name,email=contact_email,revision=a.revision+1
      WHERE a.profile_id=actor RETURNING a.* INTO account;
    INSERT INTO vibes_auth.audit(actor,target,action,operation_id,result_revision)
      VALUES(actor,actor,'change-contact',operation,account.revision);
  END IF;
  RETURN QUERY SELECT account.username,account.email,account.revision;
END;
$$;
REVOKE ALL ON FUNCTION vibes_auth.edit_contact(text,text,integer,text,text,uuid) FROM PUBLIC;
