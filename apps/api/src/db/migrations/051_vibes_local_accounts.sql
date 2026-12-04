-- Vibes owns credentials separately from the media role and existing listening data.
CREATE SCHEMA vibes_auth;
REVOKE ALL ON SCHEMA vibes_auth FROM PUBLIC;

CREATE TABLE vibes_auth.accounts (
  profile_id uuid PRIMARY KEY REFERENCES public.profiles(id),
  username text NOT NULL CHECK (username ~ '^[a-zA-Z0-9._-]{3,40}$'),
  username_key text GENERATED ALWAYS AS (lower(username COLLATE "C")) STORED UNIQUE,
  verifier text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  generation integer NOT NULL DEFAULT 1 CHECK (generation > 0),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE vibes_auth.owner_binding (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  profile_id uuid UNIQUE NOT NULL REFERENCES vibes_auth.accounts
);
CREATE TABLE vibes_auth.contexts (
  id text PRIMARY KEY CHECK (id ~ '^[a-f0-9]{64}$'),
  revision integer NOT NULL DEFAULT 0,
  last_exit text CHECK (last_exit IN ('logout','forget-guest')),
  valid_until timestamptz NOT NULL DEFAULT now() + interval '30 minutes'
);
CREATE INDEX vibes_context_expiry ON vibes_auth.contexts(valid_until);
CREATE TABLE vibes_auth.sessions (
  digest text PRIMARY KEY CHECK (digest ~ '^[a-f0-9]{64}$'),
  context_id text NOT NULL UNIQUE REFERENCES vibes_auth.contexts ON DELETE CASCADE,
  profile_id uuid NOT NULL REFERENCES public.profiles(id),
  kind text NOT NULL CHECK (kind IN ('guest','account')),
  generation integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  verified_at timestamptz,
  CHECK ((kind='account')=(generation IS NOT NULL)),
  CHECK (expires_at > created_at)
);
CREATE INDEX vibes_session_profile ON vibes_auth.sessions(profile_id);
CREATE INDEX vibes_session_expiry ON vibes_auth.sessions(expires_at);
CREATE TABLE vibes_auth.audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor uuid NOT NULL REFERENCES public.profiles(id),
  target uuid NOT NULL REFERENCES public.profiles(id),
  action text NOT NULL CHECK (action IN ('bootstrap','recover','create','reset','disable','enable','change-password')),
  operation_id uuid,
  result_revision integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(actor, operation_id)
);
CREATE TABLE vibes_auth.throttles (
  bucket text PRIMARY KEY,
  hits integer NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX vibes_throttle_expiry ON vibes_auth.throttles(expires_at);

CREATE VIEW vibes_auth.principals AS
SELECT s.digest,s.context_id,c.revision AS context_revision,s.expires_at,s.verified_at,
       s.kind,s.profile_id,p.issuer,p.subject,CASE WHEN p.role='admin' AND o.profile_id IS NOT NULL THEN 'admin' ELSE 'member' END AS role,a.username,s.generation
FROM vibes_auth.sessions s
JOIN vibes_auth.contexts c ON c.id=s.context_id
JOIN public.profiles p ON p.id=s.profile_id
LEFT JOIN vibes_auth.owner_binding o ON o.profile_id=p.id
LEFT JOIN vibes_auth.accounts a ON a.profile_id=p.id
WHERE s.expires_at > clock_timestamp() AND c.valid_until > clock_timestamp()
  AND ((s.kind='account' AND a.enabled AND a.generation=s.generation)
    OR (s.kind='guest' AND a.profile_id IS NULL AND p.role='member'
        AND p.issuer='urn:ezra-vibes:guest' AND p.subject=p.id::text));

CREATE FUNCTION vibes_auth.make_guest(candidate uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  INSERT INTO public.profiles(id,issuer,subject) VALUES
    (candidate,'urn:ezra-vibes:guest',candidate::text)
$$;

-- A single serialized mutation verifies the acting session again after password hashing.
CREATE FUNCTION vibes_auth.edit_account(ctx text, token text, action_name text,
  target_id uuid, expected_revision integer, login_name text, new_verifier text, operation uuid)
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
    INSERT INTO public.profiles(id,issuer,subject) VALUES (target_id,'urn:vibes:local',target_id::text);
    INSERT INTO vibes_auth.accounts(profile_id,username,verifier) VALUES(target_id,login_name,new_verifier);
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
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA vibes_auth FROM PUBLIC;
