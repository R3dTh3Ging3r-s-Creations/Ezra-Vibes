-- Listeners only need the latest scan identity per root for catalog refresh.
CREATE VIEW public.catalog_scan_revisions WITH (security_barrier=true) AS
SELECT id, created_at, details->>'rootId' AS root_id
FROM public.admin_audit_events
WHERE action='library.scan_completed' AND target_type='library_root';
REVOKE ALL ON public.catalog_scan_revisions FROM PUBLIC;
