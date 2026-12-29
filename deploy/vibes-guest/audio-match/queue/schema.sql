PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS control (
 id INTEGER PRIMARY KEY CHECK(id=1), paused INTEGER NOT NULL DEFAULT 0,
 blocked_until INTEGER NOT NULL DEFAULT 0, reason TEXT, heartbeat INTEGER,
 revision INTEGER NOT NULL DEFAULT 1, catalog TEXT
);
INSERT OR IGNORE INTO control(id) VALUES (1);
CREATE TABLE IF NOT EXISTS jobs (
 hash TEXT PRIMARY KEY CHECK(length(hash)=64), media_id TEXT NOT NULL,
 path TEXT NOT NULL, title TEXT NOT NULL, artist TEXT, album TEXT, year INTEGER, duration REAL,
 active INTEGER NOT NULL DEFAULT 1, fingerprint TEXT, seconds REAL,
 state TEXT NOT NULL CHECK(state IN ('fingerprint','queued','running','review','unmatched','error','approved','skipped','automatic')),
 attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0, lease TEXT, reason TEXT,
 candidates TEXT NOT NULL DEFAULT '[]', decision TEXT, version INTEGER NOT NULL DEFAULT 1,
 updated INTEGER NOT NULL DEFAULT (unixepoch()), created INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS job_state ON jobs(active,state,due);
CREATE INDEX IF NOT EXISTS job_id ON jobs(media_id);
CREATE TABLE IF NOT EXISTS history (
 hash TEXT NOT NULL, version INTEGER NOT NULL, action TEXT NOT NULL,
 decision TEXT, actor TEXT NOT NULL, created INTEGER NOT NULL DEFAULT (unixepoch()),
 PRIMARY KEY (hash,version)
);
CREATE TABLE IF NOT EXISTS offline_worker (id INTEGER PRIMARY KEY CHECK(id=1), heartbeat INTEGER);
INSERT OR IGNORE INTO offline_worker(id) VALUES (1);
CREATE TABLE IF NOT EXISTS genre_cache (
 id TEXT PRIMARY KEY, genres TEXT, basis TEXT, due INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS genre_worker (
 id INTEGER PRIMARY KEY CHECK(id=1), heartbeat INTEGER, blocked_until INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO genre_worker(id) VALUES(1);
