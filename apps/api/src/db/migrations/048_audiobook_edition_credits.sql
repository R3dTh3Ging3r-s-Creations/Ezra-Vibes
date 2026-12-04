-- Unregistered draft; apply only in disposable qualification or a separately approved release.
CREATE TABLE public.audiobook_edition_credits (
 book_id uuid PRIMARY KEY REFERENCES public.audiobooks(id) ON DELETE RESTRICT,
 target_epoch bigint NOT NULL CHECK(target_epoch >= 0),
 edition_digest text NOT NULL CHECK(edition_digest ~ '^[0-9a-f]{64}$'),
 revision uuid NOT NULL,
 actor_profile_id uuid NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 narrator text CHECK(length(narrator) BETWEEN 1 AND 256 AND narrator=btrim(narrator)),
 publisher text CHECK(length(publisher) BETWEEN 1 AND 256 AND publisher=btrim(publisher)),
 series text CHECK(length(series) BETWEEN 1 AND 256 AND series=btrim(series)),
 series_position text CHECK(series_position IS NULL OR (series IS NOT NULL AND series_position ~ '^(0|[1-9][0-9]{0,3})([.][0-9]{0,2}[1-9])?$' AND series_position<>'0'))
);
REVOKE ALL ON public.audiobook_edition_credits FROM PUBLIC;
-- An opt-in API's transport/admin gate is external to the table. An explicitly
-- approved runtime role must already be able to maintain artwork target epochs
-- (catalog writes use these triggers); first-time enrollment also requires
-- SHARE NOWAIT on all six watched relations. No roles/grants are made here.
