-- Vibes owns one guest-listening policy per local account database.
CREATE TABLE vibes_auth.guest_access (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT true,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  changed_by uuid REFERENCES vibes_auth.accounts(profile_id),
  changed_at timestamptz
);
INSERT INTO vibes_auth.guest_access(singleton) VALUES (true);

-- Also guard older serving images during an upgrade or rollback. Every guest
-- session writer checks the current policy while holding the transition lock.
CREATE FUNCTION vibes_auth.admit_guest_session() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(121005,51);
  IF (SELECT g.enabled FROM vibes_auth.guest_access g WHERE g.singleton) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'guest access disabled' USING ERRCODE='VG403';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION vibes_auth.admit_guest_session() FROM PUBLIC;
CREATE TRIGGER admit_guest_session BEFORE INSERT OR UPDATE ON vibes_auth.sessions
FOR EACH ROW WHEN (NEW.kind='guest') EXECUTE FUNCTION vibes_auth.admit_guest_session();

CREATE FUNCTION vibes_auth.set_guest_access(ctx text, token text, expected_revision integer, desired boolean)
RETURNS TABLE(enabled boolean,revision integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  actor uuid;
  verified timestamptz;
  policy vibes_auth.guest_access%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(121005,51);
  SELECT p.profile_id,p.verified_at INTO actor,verified
    FROM vibes_auth.principals p WHERE p.context_id=ctx AND p.digest=token AND p.kind='account' AND p.role='admin';
  IF actor IS NULL THEN RAISE EXCEPTION 'owner session required' USING ERRCODE='VA403'; END IF;
  IF verified IS NULL OR verified < clock_timestamp()-interval '10 minutes' THEN
    RAISE EXCEPTION 'reauth' USING ERRCODE='VA402';
  END IF;
  IF desired IS NULL OR expected_revision IS NULL OR expected_revision < 1 THEN
    RAISE EXCEPTION 'invalid policy' USING ERRCODE='VA422';
  END IF;
  SELECT g.* INTO STRICT policy FROM vibes_auth.guest_access g WHERE g.singleton FOR UPDATE;
  IF expected_revision <> policy.revision THEN
    RAISE EXCEPTION 'guest policy changed' USING ERRCODE='VG409';
  END IF;
  IF desired <> policy.enabled THEN
    UPDATE vibes_auth.guest_access g
      SET enabled=desired,revision=g.revision+1,changed_by=actor,changed_at=clock_timestamp()
      WHERE g.singleton RETURNING g.* INTO policy;
    IF NOT desired THEN
      -- Delete the login proof, but retain the browser's guest profile and its
      -- playlists/bookmarks for a later explicit entry. Fence in-flight choices.
      WITH revoked AS (
        DELETE FROM vibes_auth.sessions WHERE kind='guest' RETURNING context_id
      )
      UPDATE vibes_auth.contexts c SET revision=c.revision+1,last_exit=NULL
        FROM revoked r WHERE c.id=r.context_id;
    END IF;
  END IF;
  RETURN QUERY SELECT policy.enabled,policy.revision;
END;
$$;
REVOKE ALL ON FUNCTION vibes_auth.set_guest_access(text,text,integer,boolean) FROM PUBLIC;
