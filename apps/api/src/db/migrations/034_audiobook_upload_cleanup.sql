-- Only new, fully attested publications can reclaim staged group bytes.
-- Existing receipts are intentionally not backfilled from mutable sessions.
ALTER TABLE audiobook_upload_group_catalog
 ADD COLUMN owner_profile_id UUID,
 ADD COLUMN approved_by UUID,
 ADD COLUMN directory_device TEXT CHECK (directory_device ~ '^[0-9]{1,20}$'),
 ADD COLUMN directory_inode TEXT CHECK (directory_inode ~ '^[1-9][0-9]{0,19}$'),
 ADD COLUMN staging_cleaned_at TIMESTAMPTZ,
 ADD CHECK (num_nonnulls(owner_profile_id,approved_by,directory_device,directory_inode) IN (0,4)),
 ADD CHECK (staging_cleaned_at IS NULL OR owner_profile_id IS NOT NULL);
ALTER TABLE audiobook_upload_catalog_sources
 ADD COLUMN staging_session_id UUID UNIQUE,
 ADD COLUMN staging_size BIGINT CHECK (staging_size BETWEEN 1 AND 2147483648),
 ADD COLUMN staging_chunks INTEGER CHECK (staging_chunks BETWEEN 1 AND 10000),
 ADD CHECK (num_nonnulls(staging_session_id,staging_size,staging_chunks) IN (0,3));
