CREATE FUNCTION refresh_track_mood_consensus(target_media_item_id UUID)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  leader_mood TEXT;
  leader_votes INTEGER;
  runner_up_votes INTEGER;
BEGIN
  -- Correction writes and profile deletion both lock profile before media.
  -- A missing media row means its FK cascade is removing its consensus too.
  PERFORM id FROM media_items WHERE id=target_media_item_id FOR UPDATE;
  IF NOT FOUND THEN
    DELETE FROM track_mood_consensus WHERE media_item_id=target_media_item_id;
    RETURN;
  END IF;

  WITH counts AS (
    SELECT mood_key, COUNT(*)::integer AS votes
    FROM track_mood_corrections
    WHERE media_item_id=target_media_item_id
    GROUP BY mood_key
  ), ranked AS (
    SELECT mood_key, votes, LEAD(votes) OVER (ORDER BY votes DESC, mood_key) AS runner_up
    FROM counts
  )
  SELECT mood_key, votes, runner_up
    INTO leader_mood, leader_votes, runner_up_votes
    FROM ranked
    ORDER BY votes DESC, mood_key
    LIMIT 1;

  IF leader_mood IS NOT NULL AND leader_votes >= 2 AND leader_votes > COALESCE(runner_up_votes, 0) THEN
    INSERT INTO track_mood_consensus(media_item_id, mood_key, votes)
    VALUES (target_media_item_id, leader_mood, leader_votes)
    ON CONFLICT (media_item_id) DO UPDATE
      SET mood_key=EXCLUDED.mood_key, votes=EXCLUDED.votes, updated_at=CURRENT_TIMESTAMP;
  ELSE
    DELETE FROM track_mood_consensus WHERE media_item_id=target_media_item_id;
  END IF;
END;
$$;

CREATE FUNCTION refresh_consensus_after_mood_correction_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM refresh_track_mood_consensus(OLD.media_item_id);
  RETURN OLD;
END;
$$;

CREATE TRIGGER track_mood_correction_delete_refresh
AFTER DELETE ON track_mood_corrections
FOR EACH ROW EXECUTE FUNCTION refresh_consensus_after_mood_correction_delete();
