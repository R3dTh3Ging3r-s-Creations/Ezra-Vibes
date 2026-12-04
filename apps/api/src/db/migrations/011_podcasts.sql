CREATE TABLE podcast_shows(id UUID PRIMARY KEY,title TEXT NOT NULL,description TEXT NOT NULL,current_feed_url TEXT NOT NULL,enabled BOOLEAN NOT NULL DEFAULT TRUE);
CREATE TABLE podcast_feed_aliases(url TEXT PRIMARY KEY,show_id UUID NOT NULL REFERENCES podcast_shows(id));
CREATE TABLE podcast_episodes(id UUID PRIMARY KEY,show_id UUID NOT NULL REFERENCES podcast_shows(id),title TEXT NOT NULL,description TEXT NOT NULL,published_at TEXT,duration_seconds DOUBLE PRECISION CHECK(duration_seconds>0 AND duration_seconds<604800),enclosure_url TEXT);
CREATE TABLE podcast_episode_aliases(show_id UUID NOT NULL REFERENCES podcast_shows(id),guid TEXT NOT NULL,episode_id UUID NOT NULL REFERENCES podcast_episodes(id),PRIMARY KEY(show_id,guid));
CREATE TABLE podcast_follows(profile_id UUID REFERENCES profiles(id) ON DELETE CASCADE,show_id UUID REFERENCES podcast_shows(id),PRIMARY KEY(profile_id,show_id));
CREATE TABLE podcast_progress(profile_id UUID REFERENCES profiles(id) ON DELETE CASCADE,episode_id UUID REFERENCES podcast_episodes(id),seconds DOUBLE PRECISION NOT NULL CHECK(seconds>=0 AND seconds<'Infinity'::float8),played BOOLEAN NOT NULL,PRIMARY KEY(profile_id,episode_id));
CREATE TABLE podcast_identity_reviews(id UUID PRIMARY KEY,show_id UUID REFERENCES podcast_shows(id),reason TEXT NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP);

ALTER TABLE podcast_shows ADD COLUMN categories TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE podcast_progress ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE podcast_shows ADD COLUMN artwork_url TEXT;
ALTER TABLE podcast_shows ADD COLUMN removed BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE podcast_episodes ADD COLUMN artwork_url TEXT;
CREATE TABLE podcast_enclosure_aliases(show_id UUID NOT NULL REFERENCES podcast_shows(id),episode_id UUID NOT NULL REFERENCES podcast_episodes(id),url TEXT NOT NULL,PRIMARY KEY(episode_id,url));
ALTER TABLE podcast_identity_reviews ADD COLUMN incoming JSONB;
ALTER TABLE podcast_identity_reviews ADD COLUMN candidates JSONB NOT NULL DEFAULT '[]';
ALTER TABLE podcast_identity_reviews ADD COLUMN resolved_episode_id UUID REFERENCES podcast_episodes(id);
ALTER TABLE podcast_identity_reviews ADD COLUMN resolved_at TIMESTAMPTZ;
ALTER TABLE podcast_identity_reviews ADD COLUMN import_context JSONB;
