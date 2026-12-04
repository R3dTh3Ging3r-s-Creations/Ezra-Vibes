-- Preserve moderation records and approved household media after profile deletion.
ALTER TABLE media_uploads ALTER COLUMN owner_profile_id DROP NOT NULL;
-- Migration 004 had no FK; anonymize any legacy orphan attribution first.
UPDATE media_uploads SET owner_profile_id = NULL
WHERE owner_profile_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM profiles WHERE profiles.id = media_uploads.owner_profile_id);
ALTER TABLE media_uploads ADD CONSTRAINT media_uploads_owner_profile_fk
  FOREIGN KEY (owner_profile_id) REFERENCES profiles(id) ON DELETE SET NULL;
-- reviewed_by_profile_id and admin_audit_events.actor_profile_id remain historical facts.
