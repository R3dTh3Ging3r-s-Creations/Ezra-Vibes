-- NULL pairs preserve legacy records without granting new proof.
ALTER TABLE resumable_upload_publication_reservations
 ADD COLUMN root_generation TEXT,
 ADD COLUMN quarantine_generation TEXT,
 ADD CONSTRAINT resumable_upload_reservation_generation_check CHECK (
  (root_generation IS NULL AND quarantine_generation IS NULL) OR (
   root_generation IS NOT NULL AND quarantine_generation IS NOT NULL
   AND root_generation ~ '^v2:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}:[1-9][0-9]{0,19}$'
   AND quarantine_generation ~ '^v2:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}:[1-9][0-9]{0,19}$'
  )
 );
ALTER TABLE resumable_upload_publications
 ADD COLUMN root_generation TEXT,
 ADD COLUMN quarantine_generation TEXT,
 ADD CONSTRAINT resumable_upload_journal_generation_check CHECK (
  (root_generation IS NULL AND quarantine_generation IS NULL) OR (
   root_generation IS NOT NULL AND quarantine_generation IS NOT NULL
   AND root_generation ~ '^v2:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}:[1-9][0-9]{0,19}$'
   AND quarantine_generation ~ '^v2:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}:[1-9][0-9]{0,19}$'
  )
 );
