-- Rename intent survives a killed operator. Missing legacy identity never
-- authorizes adopting a destination. The scanner gate remains in place.
ALTER TABLE audiobook_upload_group_reservations
 ADD COLUMN directory_device TEXT CHECK (directory_device ~ '^[0-9]{1,20}$'),
 ADD COLUMN directory_inode TEXT CHECK (directory_inode ~ '^[1-9][0-9]{0,19}$'),
 ADD CHECK ((directory_device IS NULL) = (directory_inode IS NULL));
