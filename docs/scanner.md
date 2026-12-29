# Scanning a library

Sign in as the owner and open **Account → Admin → Library**. Choose **Music**, **Audiobooks**, or **Both**, then **Scan Library**. Each selected root gets a job. The browser can close after acceptance. Reopening Library shows its persisted status. Both roots run sequentially, so one can finish while the other is queued or stopped.

**Files checked** includes unsupported files. **Added**, **updated** and **skipped** refer to supported source paths. Identical recordings at multiple paths can count as multiple sources of one catalog item. Counts can be unavailable early in a scan. The first run after upgrading builds the fingerprint index for existing media. Later scans check unchanged files without hashing and parsing their audio again.

## Budgets

Set these variables in the installation’s Compose `.env`, then run `docker compose up -d scan-worker` to apply changes. The defaults are per configured root. Count every directory entry, including directories and unsupported files, when sizing the entry budget.

| Setting | Default | Maximum | Purpose |
| --- | ---: | ---: | --- |
| `VIBES_SCAN_MAX_ENTRIES` | 250,000 | 16,000,000 | Bounds the physical directory entries processed by one root scan |
| `VIBES_SCAN_MAX_INVENTORY_MIB` | 4,096 | 131,072 | Bounds staged observation payloads for the scan |

Use plain integer values without separators. For a 69,000-entry root, the default allows about 3.6 times its current size. For a much larger collection, measure the largest root first, choose a budget with headroom, then rehearse with a copy. These settings do not reserve database storage. Allow additional room for indexes, temporary grouping tables, database WAL and backups.

## Recovery and publication

The first request after upgrading starts a new scan. A stopped job from the previous scanner uses a different checkpoint format. Status and checkpoints for the new worker live in PostgreSQL. A restarted worker takes ownership of interrupted work. A stopped job provides a reason in Admin. Restore missing disks or directory permissions, or adjust the stated budget, before resuming. Run `docker compose logs --tail=100 scan-worker` for the job ID. Keep the same database, configured root IDs and mount paths.

The scanner verifies the tree before publishing new and changed items in a transaction. A retry reuses verified work and can repeat filesystem checks. Catalog publication is atomic per root and needs an uninterrupted database transaction. The first full music run and its unchanged rescan are documented in the [isolated qualification results](scanner-qualification.md). Large first-time scans can hold the shared media-publication lock for an extended period. Schedule them away from uploads and back up first.

Scans preserve entries for missing files. A previously observed folder that disappears stops publication for that root. Restore the folder and resume. This conservative policy leaves deliberately removed paths in the catalog too. Moving a file may leave both paths. Permanent library cleanup requires a separate operation.

There is one narrow exception for an open, unassigned large audiobook folder. If an owner splits the folder into smaller volumes on the same mount, two verified leaf directories can prove that an unassigned file moved. The scanner requires exactly two catalog paths for the same recording, only one of them still observed, and matching scope, device, inode, size, modification time and content hash. A second live link, a different copy or a changed mount keeps the review open. Existing chapters and manual assignments stay protected.

For a confirmed move the old source becomes inactive, with an audit event linking both source IDs. The scanner rechecks the destination group in the same database transaction. This operation does not change files on disk. A missing directory still stops publication. An audiobook grouping component exceeding 2,000 files or 8 MiB of source metadata stops the job for review.

## Updating and rolling back

Before updating, let active jobs finish or stop the worker, record the previous image versions, and back up the database. Build the new images, run the normal operator migrations, then start the app and worker. Check the owner’s Library tab before submitting a scan. To withdraw the feature, stop the worker, restore the previous web and runtime images, and retain the database and checkpoint tables. Rolling the application back does not undo catalog additions. To undo a completed publication, restore a verified pre-scan backup into a separate database and reconcile any listening or account changes made since the backup before switching databases.
