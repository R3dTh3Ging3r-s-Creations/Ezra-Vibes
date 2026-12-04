-- Optional non-authoritative cache. Runtime use is default-off.
CREATE TABLE metadata_parse_cache_budget (
 singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK(singleton),
 active_policy TEXT CHECK(active_policy IS NULL OR active_policy ~ '^[a-zA-Z0-9._-]{1,128}$'),
 entries INTEGER NOT NULL DEFAULT 0 CHECK(entries BETWEEN 0 AND 50000),
 bytes BIGINT NOT NULL DEFAULT 0 CHECK(bytes BETWEEN 0 AND 67108864)
);
INSERT INTO metadata_parse_cache_budget(singleton) VALUES(true);
CREATE TABLE metadata_parse_cache (
 content_hash TEXT NOT NULL CHECK(content_hash ~ '^[a-f0-9]{64}$'),
 kind TEXT NOT NULL CHECK(kind IN ('track','audiobook')),
 parser_policy TEXT NOT NULL CHECK(parser_policy ~ '^[a-zA-Z0-9._-]{1,128}$'),
 payload TEXT NOT NULL CHECK(octet_length(payload)<=262144),
 payload_bytes INTEGER GENERATED ALWAYS AS (octet_length(payload)+octet_length(parser_policy)+128) STORED,
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(content_hash,kind,parser_policy)
);
