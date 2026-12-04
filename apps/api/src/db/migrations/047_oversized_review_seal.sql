-- UNREGISTERED review SQL. Apply only to a disposable qualification DB.
-- No role grants, automatic hooks, route registration or migration placement.
CREATE SCHEMA audiobook_seal;
REVOKE ALL ON SCHEMA audiobook_seal FROM PUBLIC;

CREATE TABLE audiobook_seal.manifest (
 root_id text NOT NULL CHECK (length(root_id) BETWEEN 1 AND 64),
 job_id uuid NOT NULL,
 epoch bigint NOT NULL CHECK (epoch BETWEEN 1 AND 9007199254740991),
 actor_id uuid NOT NULL,
 worker_id uuid NOT NULL,
 review_id uuid NOT NULL,
 revision text NOT NULL CHECK (revision ~ '^[a-f0-9]{64}$'),
 member_count integer NOT NULL CHECK (member_count BETWEEN 1001 AND 50000),
 digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
 PRIMARY KEY (root_id,job_id,epoch,review_id),
 UNIQUE (root_id,job_id,epoch,review_id,revision)
 -- No FK to prunable job/staging/current catalog rows: this is historical proof.
);
CREATE TABLE audiobook_seal.member (
 root_id text NOT NULL,
 job_id uuid NOT NULL,
 epoch bigint NOT NULL,
 review_id uuid NOT NULL,
 revision text NOT NULL,
 source_id uuid NOT NULL,
 media_id uuid NOT NULL,
 content_hash text NOT NULL CHECK (content_hash ~ '^[a-f0-9]{64}$'),
 evidence_hash text NOT NULL CHECK (evidence_hash ~ '^[a-f0-9]{64}$'),
 PRIMARY KEY (root_id,job_id,epoch,review_id,source_id),
 -- Keep source-key and media-key lookups distinct even with cold stats.
 CONSTRAINT member_media_identity_key UNIQUE (media_id,root_id,job_id,epoch,review_id),
 CONSTRAINT member_exact_manifest_fk FOREIGN KEY (root_id,job_id,epoch,review_id,revision)
  REFERENCES audiobook_seal.manifest(root_id,job_id,epoch,review_id,revision) DEFERRABLE INITIALLY DEFERRED
);

CREATE FUNCTION audiobook_seal.deny_change() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 RAISE EXCEPTION 'audiobook review seal is immutable';
END $$;
CREATE TRIGGER no_manifest_changes BEFORE UPDATE OR DELETE OR TRUNCATE ON audiobook_seal.manifest
 FOR EACH STATEMENT EXECUTE FUNCTION audiobook_seal.deny_change();
CREATE TRIGGER no_member_changes BEFORE UPDATE OR DELETE OR TRUNCATE ON audiobook_seal.member
 FOR EACH STATEMENT EXECUTE FUNCTION audiobook_seal.deny_change();
-- Controlled publisher inserts membership first, then inserts the seal to
-- freeze it. This trigger is defense in depth; a reviewed publisher must still
-- serialize inserts under the scanner's existing reconciliation fence.
CREATE FUNCTION audiobook_seal.reject_late_member() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS (SELECT 1 FROM audiobook_seal.manifest m
   WHERE (m.root_id,m.job_id,m.epoch,m.review_id)=(NEW.root_id,NEW.job_id,NEW.epoch,NEW.review_id))
 THEN RAISE EXCEPTION 'audiobook review seal is already complete';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER no_late_members BEFORE INSERT ON audiobook_seal.member
 FOR EACH ROW EXECUTE FUNCTION audiobook_seal.reject_late_member();

CREATE FUNCTION audiobook_seal.require_exact_count() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.member_count <> (SELECT count(*) FROM audiobook_seal.member m
   WHERE (m.root_id,m.job_id,m.epoch,m.review_id)=(NEW.root_id,NEW.job_id,NEW.epoch,NEW.review_id))
 THEN RAISE EXCEPTION 'audiobook review seal count mismatch';
 END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER exact_count AFTER INSERT ON audiobook_seal.manifest
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION audiobook_seal.require_exact_count();

REVOKE ALL ON ALL TABLES IN SCHEMA audiobook_seal FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA audiobook_seal FROM PUBLIC;
-- Owner/SECURITY DEFINER validation and grants remain an explicit review gate.
-- Direct INSERT must not be granted to an app request principal. The publisher
-- must seal count/digest/member rows atomically and refuse post-seal inserts.

-- UNREGISTERED companion to 047-oversized-review-seal.sql.
-- No application grants or runtime caller. Apply only in qualification.
CREATE TABLE audiobook_seal.root_head (
 root_id text PRIMARY KEY CHECK (root_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
 job_id uuid NOT NULL,
 epoch bigint NOT NULL CHECK (epoch BETWEEN 1 AND 9007199254740991)
);
REVOKE ALL ON audiobook_seal.root_head FROM PUBLIC;

-- MediaRepository writes this exact event under reconciliation, even for an
-- unchanged legacy inventory. The audit row and head invalidation commit or
-- roll back together. The reviewed durable publisher may advance a new
-- head later on that same transaction, once all candidate seals are recorded.
-- This privilege may only delete a head, not synthesize or advance one.
CREATE FUNCTION audiobook_seal.clear_after_reconciliation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.target_id IS NULL AND jsonb_typeof(NEW.details->'rootId')='string'
  AND NEW.details->>'rootId' ~ '^[a-z0-9][a-z0-9-]{0,63}$'
 THEN
  DELETE FROM audiobook_seal.root_head WHERE root_id=NEW.details->>'rootId';
 END IF;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION audiobook_seal.clear_after_reconciliation() FROM PUBLIC;
CREATE TRIGGER invalidate_oversized_review_head
 AFTER INSERT ON public.admin_audit_events
 FOR EACH ROW WHEN (NEW.action='library.scan_completed' AND NEW.target_type='library_root')
 EXECUTE FUNCTION audiobook_seal.clear_after_reconciliation();

-- Unregistered companion: immutable exact child membership and receipts.
-- Actual chapter apply and parent closure remain under reviewed service authority.
CREATE TABLE audiobook_seal.child (
 child_id uuid PRIMARY KEY, root_id text NOT NULL, job_id uuid NOT NULL,
 epoch bigint NOT NULL, review_id uuid NOT NULL, revision text NOT NULL,
 member_count integer NOT NULL CHECK(member_count BETWEEN 1 AND 1000),
 digest text NOT NULL CHECK(digest ~ '^[a-f0-9]{64}$'),
 required_book_id uuid,
 UNIQUE (child_id,root_id,job_id,epoch,review_id,revision),
 UNIQUE (root_id,job_id,epoch,review_id,required_book_id),
 FOREIGN KEY (root_id,job_id,epoch,review_id,revision)
  REFERENCES audiobook_seal.manifest(root_id,job_id,epoch,review_id,revision)
);
CREATE INDEX child_operator_page ON audiobook_seal.child(root_id,job_id,epoch,review_id,revision,child_id);
CREATE TABLE audiobook_seal.child_member (
 child_id uuid NOT NULL, root_id text NOT NULL, job_id uuid NOT NULL,
 epoch bigint NOT NULL, review_id uuid NOT NULL, revision text NOT NULL, source_id uuid NOT NULL,
 PRIMARY KEY (child_id,source_id),
 UNIQUE (root_id,job_id,epoch,review_id,source_id),
 CONSTRAINT child_member_exact_child_fk FOREIGN KEY (child_id,root_id,job_id,epoch,review_id,revision)
  REFERENCES audiobook_seal.child(child_id,root_id,job_id,epoch,review_id,revision) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY (root_id,job_id,epoch,review_id,source_id)
  REFERENCES audiobook_seal.member(root_id,job_id,epoch,review_id,source_id)
);
CREATE TABLE audiobook_seal.confirmation (
 child_id uuid NOT NULL REFERENCES audiobook_seal.child(child_id),
 request_id uuid NOT NULL, actor_id uuid NOT NULL, target_book_id uuid NOT NULL,
 selection_count integer NOT NULL CHECK(selection_count BETWEEN 1 AND 25),
 selection_digest text NOT NULL CHECK(selection_digest ~ '^[a-f0-9]{64}$'),
 PRIMARY KEY(child_id,request_id)
);
CREATE TABLE audiobook_seal.confirmed_source (
 child_id uuid NOT NULL, request_id uuid NOT NULL, source_id uuid NOT NULL,
 ordinal integer NOT NULL CHECK(ordinal BETWEEN 1 AND 25),
 PRIMARY KEY(child_id,source_id),
 UNIQUE(child_id,request_id,ordinal),
 FOREIGN KEY(child_id,source_id) REFERENCES audiobook_seal.child_member(child_id,source_id),
 FOREIGN KEY(child_id,request_id) REFERENCES audiobook_seal.confirmation(child_id,request_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE FUNCTION audiobook_seal.check_child_members() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.member_count <> (SELECT count(*) FROM audiobook_seal.child_member WHERE child_id=NEW.child_id)
 THEN RAISE EXCEPTION 'oversized review child count mismatch'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER exact_child_count AFTER INSERT ON audiobook_seal.child
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION audiobook_seal.check_child_members();

CREATE FUNCTION audiobook_seal.no_late_child_member() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM audiobook_seal.child WHERE child_id=NEW.child_id)
 THEN RAISE EXCEPTION 'oversized review child is already sealed'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER no_late_child_member BEFORE INSERT ON audiobook_seal.child_member
 FOR EACH ROW EXECUTE FUNCTION audiobook_seal.no_late_child_member();
CREATE TRIGGER immutable_child BEFORE UPDATE OR DELETE OR TRUNCATE ON audiobook_seal.child
 FOR EACH STATEMENT EXECUTE FUNCTION audiobook_seal.deny_change();
CREATE TRIGGER immutable_child_member BEFORE UPDATE OR DELETE OR TRUNCATE ON audiobook_seal.child_member
 FOR EACH STATEMENT EXECUTE FUNCTION audiobook_seal.deny_change();
CREATE TRIGGER immutable_confirmation BEFORE UPDATE OR DELETE OR TRUNCATE ON audiobook_seal.confirmation
 FOR EACH STATEMENT EXECUTE FUNCTION audiobook_seal.deny_change();
CREATE TRIGGER immutable_confirmed_source BEFORE UPDATE OR DELETE OR TRUNCATE ON audiobook_seal.confirmed_source
 FOR EACH STATEMENT EXECUTE FUNCTION audiobook_seal.deny_change();
CREATE FUNCTION audiobook_seal.check_confirmation_sources() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.selection_count <> (SELECT count(*) FROM audiobook_seal.confirmed_source
    WHERE child_id=NEW.child_id AND request_id=NEW.request_id)
 OR NEW.selection_count IS DISTINCT FROM (SELECT max(ordinal) FROM audiobook_seal.confirmed_source
    WHERE child_id=NEW.child_id AND request_id=NEW.request_id)
 THEN RAISE EXCEPTION 'oversized review confirmation count mismatch'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER exact_confirmation_sources AFTER INSERT ON audiobook_seal.confirmation
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION audiobook_seal.check_confirmation_sources();
CREATE FUNCTION audiobook_seal.no_late_confirmed_source() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM audiobook_seal.confirmation WHERE child_id=NEW.child_id AND request_id=NEW.request_id)
 THEN RAISE EXCEPTION 'oversized review confirmation is already sealed'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER no_late_confirmed_source BEFORE INSERT ON audiobook_seal.confirmed_source
 FOR EACH ROW EXECUTE FUNCTION audiobook_seal.no_late_confirmed_source();
REVOKE ALL ON audiobook_seal.child,audiobook_seal.child_member,audiobook_seal.confirmation,audiobook_seal.confirmed_source FROM PUBLIC;
REVOKE ALL ON FUNCTION audiobook_seal.check_child_members(),audiobook_seal.no_late_child_member(),
 audiobook_seal.check_confirmation_sources(),audiobook_seal.no_late_confirmed_source() FROM PUBLIC;

   ALTER SCHEMA audiobook_seal OWNER TO ezra_audio_grouping_owner;
   ALTER TABLE audiobook_seal.root_head OWNER TO ezra_audio_grouping_owner;
ALTER TABLE audiobook_seal.manifest OWNER TO ezra_audio_grouping_owner;
ALTER TABLE audiobook_seal.member OWNER TO ezra_audio_grouping_owner;
ALTER TABLE audiobook_seal.child OWNER TO ezra_audio_grouping_owner;
ALTER TABLE audiobook_seal.child_member OWNER TO ezra_audio_grouping_owner;
ALTER TABLE audiobook_seal.confirmation OWNER TO ezra_audio_grouping_owner;
ALTER TABLE audiobook_seal.confirmed_source OWNER TO ezra_audio_grouping_owner;
   ALTER FUNCTION audiobook_seal.clear_after_reconciliation() OWNER TO ezra_audio_grouping_invalidator;
   GRANT USAGE ON SCHEMA audiobook_seal TO ezra_audio_grouping_publisher,ezra_audio_grouping_operator,ezra_audio_grouping_invalidator;
   GRANT SELECT (root_id),DELETE ON audiobook_seal.root_head TO ezra_audio_grouping_invalidator;
   GRANT INSERT ON audiobook_seal.root_head TO ezra_audio_grouping_publisher;
   GRANT SELECT,INSERT ON audiobook_seal.manifest,audiobook_seal.member,
      audiobook_seal.child,audiobook_seal.child_member TO ezra_audio_grouping_publisher;
   GRANT SELECT ON audiobook_seal.root_head,audiobook_seal.manifest,audiobook_seal.member,
      audiobook_seal.child,audiobook_seal.child_member,audiobook_seal.confirmation,audiobook_seal.confirmed_source TO ezra_audio_grouping_operator;
   GRANT INSERT ON audiobook_seal.confirmation,audiobook_seal.confirmed_source TO ezra_audio_grouping_operator;
ALTER FUNCTION audiobook_seal.deny_change() OWNER TO ezra_audio_grouping_owner;
ALTER FUNCTION audiobook_seal.reject_late_member() OWNER TO ezra_audio_grouping_owner;
ALTER FUNCTION audiobook_seal.require_exact_count() OWNER TO ezra_audio_grouping_owner;
ALTER FUNCTION audiobook_seal.check_child_members() OWNER TO ezra_audio_grouping_owner;
ALTER FUNCTION audiobook_seal.no_late_child_member() OWNER TO ezra_audio_grouping_owner;
ALTER FUNCTION audiobook_seal.check_confirmation_sources() OWNER TO ezra_audio_grouping_owner;
ALTER FUNCTION audiobook_seal.no_late_confirmed_source() OWNER TO ezra_audio_grouping_owner;
