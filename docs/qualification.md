# Self-host qualification

The self-host candidate was built on native x86-64 Ubuntu 24.04 using Docker Engine 29.1.3 and Docker Compose 2.40.3. The application containers build their own Node/pnpm dependencies. PostgreSQL 17, Node 24 and Caddy 2 come from public base images pinned by digest. The acceptance client was Chromium on Linux. The two fixture files were generated using FFmpeg; no library media, account database or hosted configuration was imported.

| Check | Result |
| --- | --- |
| Fresh source build | The frozen public dependency install, native filesystem helper, API, account gateway, frontend and Caddy configuration built. No private image or host pnpm store was required. |
| Empty database | Applied migrations to empty PostgreSQL, bootstrapped one owner with an operator-chosen password and refused a second owner. The app and scanner use separate database roles. |
| Account isolation | The owner created a named listener through Accounts. A separate browser context signed in as the listener; account-directory reads and account-creation requests returned 403. |
| Guest policy | The owner enabled guest admission and a new browser chose guest. Turning it off revoked guest access, refused a new guest and preserved named access. |
| Library scan | Scanned a generated MP3 and a generated 24-second M4B containing two named chapters. The scanner reported one created item per root with zero rejected. Repeated scans retained the original catalog items. |
| Browser playback and restart | The named listener played the MP3 and both M4B chapters. After stopping and starting the database, runtime and web services, a fresh browser profile signed in and resumed the saved chapter and position. Guest policy persisted. |
| Backup, restore and update | Backed up the earlier schema, upgraded it in place, and restored the same backup to a separately configured Compose project. On both installations a fresh browser signed in as the existing listener, was refused owner access, and resumed the same chapter and offset. |
| Network and HTTPS | Caddy served a loopback HTTPS origin. A client trusting only the exported test root for that request verified readiness. The browser test observed no requests to outside origins. Public DNS, internet ACME issuance, ARM and physical phone playback were outside this qualification. |

To reproduce the media and browser checks, follow [the test guide](../tests/self-host/README.md) in a disposable Compose project. For operator commands see [Install Ezra Vibes](self-host.md).
