-- Unwired device enrollment primitive. Profile deletion invalidates future
-- renewals by cascading devices; already-issued offline leases expire locally.
CREATE TABLE offline_devices (
 id UUID PRIMARY KEY,
 owner_profile_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
 public_key BYTEA NOT NULL CHECK (octet_length(public_key)=91),
 key_fingerprint TEXT NOT NULL CHECK (key_fingerprint ~ '^[a-f0-9]{64}$'),
 status TEXT NOT NULL CHECK (status IN ('pending','active','revoked')),
 last_lease_expires_at_ms BIGINT NOT NULL DEFAULT 0 CHECK (last_lease_expires_at_ms>=0),
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 revoked_at TIMESTAMPTZ,
 CHECK ((status='revoked')=(revoked_at IS NOT NULL))
);
CREATE INDEX offline_devices_owner_idx ON offline_devices(owner_profile_id,id);
CREATE TABLE offline_device_challenges (
 device_id UUID PRIMARY KEY REFERENCES offline_devices(id) ON DELETE CASCADE,
 action TEXT NOT NULL CHECK (action IN ('enroll','renew','manifest','range')),
 selection_id UUID,
 manifest_hash TEXT CHECK (manifest_hash IS NULL OR manifest_hash ~ '^[a-f0-9]{64}$'),
 chunk_index INTEGER CHECK (chunk_index IS NULL OR chunk_index BETWEEN 0 AND 127),
 nonce BYTEA NOT NULL CHECK (octet_length(nonce)=32),
 expires_at_ms BIGINT NOT NULL CHECK (expires_at_ms>0),
 CHECK ((action IN ('manifest','range'))=(selection_id IS NOT NULL)),
 CHECK ((action='range' AND manifest_hash IS NOT NULL AND chunk_index IS NOT NULL) OR (action<>'range' AND manifest_hash IS NULL AND chunk_index IS NULL))
);
CREATE TABLE offline_device_request_limits (
 owner_profile_id UUID PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
 window_started TIMESTAMPTZ NOT NULL,
 request_count INTEGER NOT NULL CHECK (request_count BETWEEN 1 AND 30)
);
