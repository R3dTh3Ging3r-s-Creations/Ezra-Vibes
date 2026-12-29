# Earlier scanner qualification

These are historical results from development of the checkpoint scanner. For tests repeated on the 0.9.0 release candidate see [release qualification](qualification.md). The filesystem and database scale exercises measure different workloads.

All media in this qualification was generated. Tests used isolated PostgreSQL 17 databases and read-only synthetic library mounts on x86-64 Linux. No production data or public endpoints were used.

| Scenario | Observation |
| --- | --- |
| Previous scanner, one MP3 plus 75,000 markers in 75 folders | Stopped with “Scan entry limit reached.” |
| New scanner with 65 supported paths and 75,000 unsupported files | Worker killed after a committed parser checkpoint. The catalog still had zero music sources. Replacement completed the same job with 75,065 files checked and 65 source paths added. |
| Duplicate and overlapping requests | Retrying the same request ID, including after completion, returned the same job. Overlapping active requests for the same root shared a job. Separate roots received separate jobs. |
| Subsequent runs | Unchanged music returned 0 added, 0 updated, 65 skipped. Adding one path and editing a different file returned 1 added, 1 updated, 64 skipped. |
| Unavailable folder | Moving an indexed directory out of the root stopped publication and preserved all 66 present paths. Restoring the folder and resuming succeeded. |
| Playback state and book grouping | The playlist retained its playable media ID. The same book ID, chapter ID and 3,210 ms position survived. Two separately generated and tagged audio files grouped into one book with two chapters. |
| Changed bytes after interruption | Changed a WAV in a checkpointed folder without altering the directory timestamp. Resume published the new content hash. A retry with the completed job ID returned its receipt even with the root offline. |
| Admin over HTTPS | Chromium owner submitted Music, received 202, refreshed, and saw the recorded result (75,066 checked, 66 skipped). Anonymous GET and POST returned 401. A signed-in listener got 403 for both. |
| Native union | The source reader checked four read-only synthetic bind mounts, combining two music branches and two audiobook branches. All four mounts shared one backing test device. |

## Million-entry filesystem run

The real worker scanned **1,075,066 regular files**, plus their directories. The fixture included 1,000 newly generated WAVs, 66 already indexed music paths and 1,074,000 unsupported files. The per-root entry budget was explicitly set to 1,500,000 for this test.

| Pass | Time from queue submission to terminal status | Added | Updated | Skipped audio paths | Highest sampled worker cgroup memory |
| --- | ---: | ---: | ---: | ---: | ---: |
| New subtree after recreating worker | 57.68 s | 1,000 | 0 | 66 | 178,454,528 bytes |
| Unchanged | 36.65 s | 0 | 0 | 1,066 | 176,381,952 bytes |

Times include polling latency. Memory measurements sampled the worker cgroup and exclude PostgreSQL. The directory entries and reads were real. The short synthetic WAVs do not establish the time required to hash and parse one million full-length recordings. We also did not run end-to-end grouping for one million multipart books, measure maximum WAL usage, or test independent physical disks. Plan a representative media and storage rehearsal before increasing limits for that scale.

## Database cardinality

On PostgreSQL 17, a temporary table with the source table's columns and indexes accepted **1,000,000 music paths** in 35.1 seconds, then **2,000,000 audiobook paths** (two parts per synthetic book) in 96.6 seconds. Table and indexes occupied **1,646,518,272 bytes**. The indexed lookup for a selected audiobook part took 0.036 ms on this run. This measures database indexing only. It excludes audio parsing, other catalog tables, book grouping, checkpoint storage, WAL and backups.

## Reproduction

Use a newly configured local installation, an empty migrated database and a disposable owner in a Compose project named `vibes-qa-*`. Generate music and audiobooks with `tests/self-host/make-synthetic-library.sh` and configure their folders before migration. Export the project name in `COMPOSE_PROJECT_NAME` and the fixture parent in `VIBES_TEST_FIXTURE`. Run the recovery test first with the worker initially stopped.

```sh
python3 tests/self-host/scan-recovery.py
python3 tests/self-host/scan-multipart.py
python3 tests/self-host/scan-budget.py
docker compose exec -T db psql -X -v ON_ERROR_STOP=1 -U postgres -d vibes < tests/self-host/scan-queue.sql
docker compose exec -T db psql -X -v ON_ERROR_STOP=1 -U postgres -d vibes < tests/self-host/scan-scale.sql
```

To repeat the filesystem run after the recovery fixture, run `python3 tests/self-host/make-scale-tree.py "$VIBES_TEST_FIXTURE/music/large-fixture"`, set `VIBES_SCAN_MAX_ENTRIES=1500000` for Compose, recreate the worker, and submit two consecutive Music requests. Allow at least 1.1 million free inodes.

The checked-in browser fixtures cover duplicate clicks, a lost acceptance response, status refresh, and both stopped-job recovery paths. The live browser test uses the isolated HTTPS app. The SQL scale fixture rolls back, but requires several GB of free database storage.
