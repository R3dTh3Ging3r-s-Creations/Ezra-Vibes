ALTER TABLE listening_events
  ADD COLUMN music_completed BOOLEAN NOT NULL DEFAULT FALSE,
  ADD CONSTRAINT listening_music_completion_kind CHECK (NOT music_completed OR kind = 'music');
