-- A private sourcing request, not a suggestion, entitlement or media record.
CREATE TABLE member_discovery_requests (
  requester_profile_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  id UUID NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('music','audiobook','podcast')),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200 AND title = btrim(title)),
  category TEXT NOT NULL CHECK (length(category) BETWEEN 1 AND 80 AND category = btrim(category)),
  notes TEXT NOT NULL CHECK (length(notes) <= 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (requester_profile_id,id)
);
CREATE INDEX member_discovery_requests_admin_idx ON member_discovery_requests(id,requester_profile_id);
