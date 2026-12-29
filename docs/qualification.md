# Ezra Vibes 0.9.0 qualification

We built the self-hosted source on native x86-64 Ubuntu 24.04 with rootful Docker Engine 29.1.3 and Compose 2.40.3. The application images use Node 24, PostgreSQL 17 and Caddy 2. Every installation had its own Compose project, local HTTPS port, database and keys. We used generated tones, noise, fictional metadata and disposable accounts.

| Check | What we observed |
| --- | --- |
| Fresh install | Ran `configure`, built from the checkout with frozen dependencies, migrated empty PostgreSQL, created the owner, scanned both roots and started the services. A client using the exported local CA verified HTTPS readiness. |
| Accounts | The owner added a listener. Listener account reads and account creation returned 403. A password change using values filled directly into form controls invalidated another session. The new password worked in a fresh browser. |
| Guests | Simulated connection loss before entry and after admission. Guests recovered, then lost access when the owner disabled guests. A new visitor needed a login. The existing listener stayed signed in. |
| Playback | Chromium decoded MP3 and FLAC and advanced through both chapters of a 24-second AAC/M4B. A new browser resumed at the saved chapter and offset after stopping and starting all four base services and interrupting a book request. The base browser test saw no HTTP requests to other origins. |
| Discovery | On a second fixture with 48 songs and ten four-chapter books, saved and played an 80s pop station, checked the phone-width layout, played a multi-file book and reloaded a saved bookmark. The manifest and icons loaded. |
| Scanner | Tested overlapping and repeated requests in PostgreSQL. An HTTPS owner scan returned 202 and displayed completed counts after reload. Signed-out and listener scan requests returned 401 and 403 respectively. A separate 1,001-file audiobook exercise covered interruption, duplicate live paths, verified moves, another scan and preservation of bookmark and position. |
| Review | Saved a song correction and genre, edited a book series and checked the listener shelf. Loaded a local cover file and verified an owner-supplied replacement through a listener account. |
| Separate restore | Checked the backup manifest, then restored into a new project with new database credentials. The same listener profile, guest policy, book, chapter, position, song correction and book series survived. Playback continued. Created a playlist, added a track and reopened it from Home. |
| Upgrade | Started with public v0.1.2, a listener, a listening event and saved progress. After configuration, migration and rescan, all 56 prior ledger entries including checksums and timestamps matched. Two entries were added. Account records, listening history, guest setting, media IDs and progress matched. The old listener could sign in and resume. |
| Optional services | The offline fingerprint worker processed 45 seconds of generated audio. Isolated HTTPS substitutes checked the lookup request and returned a recording and genre that reached the owner API. A local mail substitute accepted the welcome request without a password. Packaged tests covered ambiguous versions, service errors, rate limits, credentials and expired leases. |
| Automated suites | 28 Node checks and 17 Python tests passed. See the [test guide](../tests/self-host/README.md) for commands. |

One early run timed out waiting for the account link after restart. A traced repeat and two unchanged browser runs passed without a code change. The cause of that timeout was not established.

## Boundaries

- Chromium was the playback client. A narrow viewport checks layout only. Physical mobile devices, WebKit, ARM, Docker Desktop, rootless Docker, network mounts, public DNS and internet certificate issuance were outside this run.
- No live provider credentials, account linking or delivery were tested. A synthetic lookup checks the request and decision path. It cannot measure recognition accuracy against a real music collection.
- Browser codec support and the playback cache limit which originals play. This release makes no general transcoding or offline playback claim.
- The [earlier scanner measurements](scanner-qualification.md) include unsupported files and separate database exercises. They do not establish end-to-end parsing of a million songs. Publication is one transaction per root. The [identification catalog](optional-services.md#song-identification) has its own limit.
- The upgrade was a single, small, in-place smoke test. Rehearse [backup and recovery](self-host.md#backup-and-restore) before changing an important installation.
