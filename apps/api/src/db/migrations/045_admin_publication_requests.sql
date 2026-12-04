-- Intent and operator receipts only. Does not grant or start publication.
CREATE TABLE admin_publication_requests (
 id UUID PRIMARY KEY,
 requester_id UUID NOT NULL REFERENCES profiles(id) ON DELETE RESTRICT,
 kind TEXT NOT NULL CHECK (kind IN ('track','audiobook')),
 review_id UUID NOT NULL,
 fingerprint TEXT NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
 state TEXT NOT NULL DEFAULT 'requested' CHECK (state IN ('requested','admitted','completed','denied')),
 requested_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 attempt_id UUID UNIQUE,
 admitted_at TIMESTAMPTZ,
 finished_at TIMESTAMPTZ,
 catalog_id UUID,
 CHECK (
  (state='requested' AND attempt_id IS NULL AND admitted_at IS NULL AND finished_at IS NULL AND catalog_id IS NULL)
  OR (state='admitted' AND attempt_id IS NOT NULL AND admitted_at IS NOT NULL AND finished_at IS NULL AND catalog_id IS NULL)
  OR (state='completed' AND attempt_id IS NOT NULL AND admitted_at IS NOT NULL AND finished_at IS NOT NULL AND catalog_id IS NOT NULL)
  OR (state='denied' AND attempt_id IS NULL AND admitted_at IS NULL AND finished_at IS NOT NULL AND catalog_id IS NULL)
 )
);
CREATE UNIQUE INDEX one_open_admin_publication_request ON admin_publication_requests(kind,review_id)
 WHERE state IN ('requested','admitted');
