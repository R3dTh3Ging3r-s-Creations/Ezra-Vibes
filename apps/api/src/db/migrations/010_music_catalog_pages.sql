-- Measured on a disposable 20,000-track catalog: ordered first/subsequent
-- pages avoid a full sort; artist pages stop after the requested rows.
CREATE INDEX music_ready_title_idx ON media_items(left(title,256) COLLATE "C",id)
  WHERE kind='track' AND availability='ready';
CREATE INDEX music_ready_artist_idx ON media_items(artist_id,left(title,256) COLLATE "C",id)
  WHERE kind='track' AND availability='ready';
