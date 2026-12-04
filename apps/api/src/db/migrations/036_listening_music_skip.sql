ALTER TABLE listening_events
  ADD COLUMN music_skipped BOOLEAN NOT NULL DEFAULT FALSE,
  ADD CONSTRAINT listening_music_skip_kind CHECK (NOT music_skipped OR kind = 'music'),
  ADD CONSTRAINT listening_music_outcome_exclusive CHECK (NOT (music_completed AND music_skipped));
