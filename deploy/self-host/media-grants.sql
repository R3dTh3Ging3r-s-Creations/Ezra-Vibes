REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CONNECT, TEMPORARY ON DATABASE vibes FROM PUBLIC;
GRANT CONNECT ON DATABASE vibes TO vibes_media, vibes_scan, vibes_web_auth;
GRANT TEMPORARY ON DATABASE vibes TO vibes_scan, vibes_media;
GRANT USAGE ON SCHEMA public TO vibes_media, vibes_scan;
REVOKE SELECT ON public.admin_audit_events FROM vibes_media;

-- The player reads the catalog and writes listener-owned state. It cannot
-- alter sign-in credentials, scan results, or profile permissions.
GRANT SELECT ON artists, albums, media_items, source_files, source_metadata_snapshots, audiobooks,
  audiobook_chapters, audiobook_chapter_sources, audiobook_group_aliases, audiobook_edition_credits,
  artwork_target_epochs, manual_metadata_overrides, track_mood_consensus TO vibes_media;
GRANT SELECT(id,role) ON profiles TO vibes_media;
-- PostgreSQL requires one updatable column for SELECT FOR UPDATE row locks.
GRANT UPDATE(created_at) ON profiles TO vibes_media;
GRANT UPDATE(id) ON media_items TO vibes_media;
GRANT SELECT, INSERT, UPDATE, DELETE ON playlists,playlist_items, user_media_state,user_preferences,
  listening_events,listening_settings,station_feedback,station_sessions,station_queue,saved_music_stations,
  track_mood_corrections,track_mood_consensus,audiobook_progress,audiobook_bookmarks,
  audiobook_bookmark_create_receipts TO vibes_media;

-- The offline scanner gets catalog writes for reconciliation, no personal
-- listening state or auth schema access. Scan/reread happens under one lock.
GRANT SELECT(id,role) ON profiles TO vibes_scan;
GRANT SELECT ON manual_metadata_overrides,audiobook_review_assignments,audiobook_review_scope_sources,
  audiobook_review_resolutions,audiobook_upload_catalog_sources,audiobook_upload_group_catalog,
  resumable_upload_publication_reservations,audiobook_upload_group_reservations TO vibes_scan;
GRANT SELECT, INSERT, UPDATE ON artists,albums,media_items,source_files,source_metadata_snapshots,
  audiobooks,audiobook_group_aliases,audiobook_chapters,audiobook_chapter_sources,audiobook_group_reviews TO vibes_scan;
GRANT INSERT ON admin_audit_events TO vibes_scan;
GRANT SELECT, INSERT, DELETE ON artwork_target_epoch_pending TO vibes_scan;
GRANT SELECT, INSERT, UPDATE ON artwork_target_epochs TO vibes_scan;
GRANT SELECT ON public.catalog_scan_revisions TO vibes_media;

GRANT SELECT ON vibes_library_scans TO vibes_web_auth, vibes_scan;
GRANT EXECUTE ON FUNCTION vibes_submit_scan(uuid,uuid,text,text[],text[]), vibes_resume_scan(uuid,uuid) TO vibes_web_auth;
GRANT UPDATE(status, updated_at, run_id, checked, added, updated, skipped, reason, resumable)
  ON vibes_library_scans TO vibes_scan;
GRANT SELECT, INSERT, UPDATE, DELETE ON portable_scan_files, portable_scan_directories, portable_scan_receipts TO vibes_scan;
GRANT EXECUTE ON FUNCTION vibes_submit_scan(uuid,uuid,text,text[],text[]) TO vibes_scan;

-- Owner-only grouping uses a dedicated connection restricted to catalog work.
GRANT CONNECT ON DATABASE vibes TO vibes_grouping;
GRANT USAGE ON SCHEMA public TO vibes_grouping;
GRANT SELECT ON public.audiobook_group_reviews, public.audiobook_review_assignments,
  public.audiobook_review_scope_sources, public.audiobook_group_aliases, public.audiobooks,
  public.audiobook_chapter_sources, public.audiobook_chapters TO vibes_grouping;
GRANT SELECT (id,root_id,relative_path,media_item_id,present,content_hash) ON public.source_files TO vibes_grouping;
GRANT SELECT (id,title,metadata,availability,kind,content_sha256) ON public.media_items TO vibes_grouping;
-- The catalog schema maintains artwork identity through statement and commit triggers.
GRANT SELECT,INSERT,DELETE ON artwork_target_epoch_pending TO vibes_grouping;
GRANT SELECT,INSERT,UPDATE(epoch,facts_digest) ON artwork_target_epochs TO vibes_grouping;
GRANT UPDATE (created_at) ON audiobooks,source_files,media_items TO vibes_grouping;
GRANT UPDATE (resolved_at) ON audiobook_group_reviews TO vibes_grouping;
GRANT INSERT (id,title,author) ON audiobooks TO vibes_grouping;
GRANT INSERT ON audiobook_group_aliases,audiobook_chapters,audiobook_chapter_sources,
  audiobook_review_assignments,audiobook_review_scope_sources,audiobook_review_resolutions,admin_audit_events TO vibes_grouping;
