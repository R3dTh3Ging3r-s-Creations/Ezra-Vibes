-- Candidate broker provisioning ONLY. Never include in household migrations.
-- Run in a separate protected database as its provisioning administrator.
-- Bind individual login principals to worker/admin roles outside this script.
-- Household API/media principals receive neither membership nor database CONNECT.
BEGIN;
DO $$ BEGIN
 IF to_regclass('public.media_items') IS NOT NULL OR to_regclass('public.profiles') IS NOT NULL THEN RAISE EXCEPTION 'Dedicated broker database required'; END IF;
 EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC',current_database());
END $$;
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='ezra_provider_broker_owner') THEN CREATE ROLE ezra_provider_broker_owner NOLOGIN; END IF;
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='ezra_provider_worker') THEN CREATE ROLE ezra_provider_worker NOLOGIN; END IF;
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='ezra_provider_admin') THEN CREATE ROLE ezra_provider_admin NOLOGIN; END IF;
END $$;
DO $$ BEGIN
 EXECUTE format('GRANT CONNECT ON DATABASE %I TO ezra_provider_worker,ezra_provider_admin,ezra_provider_broker_owner',current_database());
END $$;
CREATE SCHEMA provider_broker AUTHORIZATION ezra_provider_broker_owner;
REVOKE ALL ON SCHEMA provider_broker FROM PUBLIC;
SET LOCAL ROLE ezra_provider_broker_owner;
ALTER DEFAULT PRIVILEGES IN SCHEMA provider_broker REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
CREATE TABLE provider_broker.scopes(
 provider text NOT NULL CHECK(provider IN ('musicbrainz','acoustid')),
 scope_key text NOT NULL CHECK(scope_key ~ '^[a-f0-9]{64}$'),
 next_ms bigint NOT NULL DEFAULT 0, suspended boolean NOT NULL DEFAULT false,
 owner uuid, lease_until_ms bigint NOT NULL DEFAULT 0,
 PRIMARY KEY(provider,scope_key)
);
CREATE TABLE provider_broker.requests(
 provider text NOT NULL,scope_key text NOT NULL,
 digest text NOT NULL CHECK(digest ~ '^[a-f0-9]{64}$'),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 3),
 state text NOT NULL DEFAULT 'ready' CHECK(state IN ('ready','active','ok','empty','exhausted','manual','credentials')),
 next_ms bigint NOT NULL DEFAULT 0,retain_until_ms bigint NOT NULL DEFAULT 0,owner uuid,
 PRIMARY KEY(provider,scope_key,digest),FOREIGN KEY(provider,scope_key) REFERENCES provider_broker.scopes
);
CREATE FUNCTION provider_broker.now_ms() RETURNS bigint LANGUAGE sql VOLATILE
 SET search_path=pg_catalog AS $$ SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint $$;
CREATE FUNCTION provider_broker.acquire(p_provider text,p_scope text,p_digest text,p_owner uuid)
 RETURNS TABLE(decision text,wait_ms bigint,lease_ms bigint) LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,provider_broker AS $$
DECLARE s provider_broker.scopes; r provider_broker.requests; n bigint;
BEGIN
 IF p_owner IS NULL OR p_provider NOT IN ('musicbrainz','acoustid') OR p_scope !~ '^[a-f0-9]{64}$' OR p_digest !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'Invalid broker request'; END IF;
 INSERT INTO provider_broker.scopes(provider,scope_key) VALUES(p_provider,p_scope) ON CONFLICT DO NOTHING;
 SELECT * INTO s FROM provider_broker.scopes WHERE provider=p_provider AND scope_key=p_scope FOR UPDATE;
 n:=provider_broker.now_ms();
 IF s.suspended THEN RETURN QUERY SELECT 'credentials',0::bigint,0::bigint;RETURN;END IF;
 INSERT INTO provider_broker.requests(provider,scope_key,digest) VALUES(p_provider,p_scope,p_digest) ON CONFLICT DO NOTHING;
 SELECT * INTO r FROM provider_broker.requests WHERE provider=p_provider AND scope_key=p_scope AND digest=p_digest;
 IF r.state IN ('ok','empty') AND r.retain_until_ms>n THEN RETURN QUERY SELECT 'duplicate',0::bigint,0::bigint;RETURN;END IF;
 IF r.state IN ('ok','empty') THEN r.attempts:=0;r.next_ms:=0;END IF;
 IF r.attempts>=3 OR r.state IN ('manual','credentials') THEN RETURN QUERY SELECT 'exhausted',0::bigint,0::bigint;RETURN;END IF;
 IF greatest(s.next_ms,s.lease_until_ms,r.next_ms)>n THEN RETURN QUERY SELECT 'wait',greatest(s.next_ms,s.lease_until_ms,r.next_ms)-n,0::bigint;RETURN;END IF;
 UPDATE provider_broker.scopes SET owner=p_owner,lease_until_ms=n+15000,next_ms=n+1000 WHERE provider=p_provider AND scope_key=p_scope;
 UPDATE provider_broker.requests SET owner=p_owner,attempts=r.attempts+1,state='active',next_ms=0,retain_until_ms=0 WHERE provider=p_provider AND scope_key=p_scope AND digest=p_digest;
 RETURN QUERY SELECT 'admitted',0::bigint,15000::bigint;
END $$;
-- Recheck server ownership after DNS, without extending the original lease.
CREATE FUNCTION provider_broker.remaining(p_provider text,p_scope text,p_digest text,p_owner uuid)
 RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,provider_broker AS $$
 SELECT coalesce((SELECT greatest(s.lease_until_ms-provider_broker.now_ms(),0)
 FROM provider_broker.scopes s JOIN provider_broker.requests r USING(provider,scope_key)
 WHERE s.provider=p_provider AND s.scope_key=p_scope AND r.digest=p_digest
 AND s.owner=p_owner AND r.owner=p_owner AND r.state='active' AND NOT s.suspended),0)::bigint
$$;
CREATE FUNCTION provider_broker.finish(p_provider text,p_scope text,p_digest text,p_owner uuid,p_outcome text,p_retry_ms bigint,p_explicit boolean)
 RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,provider_broker AS $$
DECLARE s provider_broker.scopes;r provider_broker.requests;n bigint;defer_ms bigint:=0;new_state text;
BEGIN
 IF p_outcome NOT IN ('ok','empty','retryable','credentials') OR p_retry_ms<0 OR p_retry_ms>3600000 OR p_explicit IS NULL THEN RAISE EXCEPTION 'Invalid broker outcome';END IF;
 SELECT * INTO s FROM provider_broker.scopes WHERE provider=p_provider AND scope_key=p_scope FOR UPDATE;
 n:=provider_broker.now_ms();
 IF NOT FOUND OR s.owner IS DISTINCT FROM p_owner OR s.lease_until_ms<=n THEN RETURN false;END IF;
 SELECT * INTO r FROM provider_broker.requests WHERE provider=p_provider AND scope_key=p_scope AND digest=p_digest;
 IF NOT FOUND OR r.owner IS DISTINCT FROM p_owner OR r.state<>'active' THEN RETURN false;END IF;
 new_state:=p_outcome;
 IF p_outcome='retryable' THEN
  defer_ms:=greatest(coalesce(p_retry_ms,0),CASE WHEN r.attempts=1 THEN 1000 ELSE 2000 END+floor(random()*251)::bigint);
  new_state:=CASE WHEN p_explicit THEN 'manual' WHEN r.attempts>=3 THEN 'exhausted' ELSE 'ready' END;
 END IF;
 UPDATE provider_broker.scopes SET owner=NULL,lease_until_ms=0,next_ms=greatest(next_ms,n+1000,n+defer_ms),
  suspended=suspended OR p_outcome='credentials' OR p_explicit WHERE provider=p_provider AND scope_key=p_scope;
 UPDATE provider_broker.requests SET owner=NULL,state=new_state,next_ms=n+defer_ms,
  retain_until_ms=CASE WHEN p_outcome IN ('ok','empty') THEN n+86400000 ELSE 0 END WHERE provider=p_provider AND scope_key=p_scope AND digest=p_digest;
 RETURN true;
END $$;
-- Explicit operator reconnect, never granted to an ordinary worker.
CREATE FUNCTION provider_broker.reconnect(p_provider text,p_scope text) RETURNS void
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,provider_broker AS $$
DECLARE s provider_broker.scopes;n bigint;
BEGIN
 SELECT * INTO s FROM provider_broker.scopes WHERE provider=p_provider AND scope_key=p_scope FOR UPDATE;
 n:=provider_broker.now_ms();IF NOT FOUND THEN RETURN;END IF;
 IF s.lease_until_ms>n THEN RAISE EXCEPTION 'Broker lease active';END IF;
 UPDATE provider_broker.scopes SET suspended=false,owner=NULL,lease_until_ms=0 WHERE provider=p_provider AND scope_key=p_scope;
 UPDATE provider_broker.requests SET attempts=0,state='ready',owner=NULL WHERE provider=p_provider AND scope_key=p_scope AND state IN ('credentials','manual','exhausted');
END $$;
-- Operator-controlled retention purge; keep retry/active state until explicit
-- retry/reconnect. Its bounded digests cannot silently regain attempts on restart.
CREATE FUNCTION provider_broker.purge_completed() RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,provider_broker AS $$
DECLARE count_removed bigint;
BEGIN
 DELETE FROM provider_broker.requests WHERE state IN ('ok','empty') AND retain_until_ms<=provider_broker.now_ms();
 GET DIAGNOSTICS count_removed=ROW_COUNT;RETURN count_removed;
END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA provider_broker FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA provider_broker FROM PUBLIC;
GRANT USAGE ON SCHEMA provider_broker TO ezra_provider_worker,ezra_provider_admin;
GRANT EXECUTE ON FUNCTION provider_broker.acquire(text,text,text,uuid),provider_broker.remaining(text,text,text,uuid),provider_broker.finish(text,text,text,uuid,text,bigint,boolean) TO ezra_provider_worker;
GRANT EXECUTE ON FUNCTION provider_broker.reconnect(text,text),provider_broker.purge_completed() TO ezra_provider_admin;
COMMIT;
