CREATE TABLE offline_group_range_request_limits (
  owner_profile_id UUID PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
  window_started TIMESTAMPTZ NOT NULL,
  request_count INTEGER NOT NULL CHECK (request_count BETWEEN 1 AND 120)
);
