# Install Ezra Vibes 0.9.0

Ezra Vibes plays your files in a browser. Two read-only mounts hold your music and audiobooks. Accounts, listening history and bookmarks live in PostgreSQL. Caddy serves the app over HTTPS. Use the same checkout and Compose project for every command. For an existing installation, go to [Upgrade from v0.1.2](#upgrade-from-v012).

## Supported host

Ezra Vibes targets native **x86-64 Linux** with rootful Docker Engine, Docker Compose v2, Git, curl, Python 3 and util-linux (`findmnt`). Qualification used Ubuntu 24.04, Docker 29.1 and Compose 2.40. Use distinct, non-overlapping media directories on local filesystems with a UUID and device number visible to `findmnt`. The application and scanner run as UID 10001 and must be able to read the files and traverse the directories. ARM, network mounts, rootless Docker and Docker Desktop are unqualified.

Building needs access to Docker Hub, Debian package mirrors and the public npm registry. Node, pnpm, Caddy and PostgreSQL run in containers. Allow space for the images, PostgreSQL and backups, and memory for the build and simultaneous playback. The playback cache allows up to 2 GiB per file and 4 GiB total. An MP3 and an AAC/M4B with embedded chapters are good first files. Other formats depend on browser codec support.

## Quick start

Clone the release and substitute the absolute paths to your media folders. Supply your own owner username, email and password. Start with one song and one book. Use one folder per book with numbered files in chapter order, or a single M4B with embedded chapters. You can also [generate a test pair](../tests/self-host/README.md).

**Guest listening starts enabled.** This quick start binds only to loopback. Decide who may listen before making the server reachable elsewhere.

```sh
git clone --branch v0.9.0 https://github.com/R3dTh3Ging3r-s-Creations/Ezra-Vibes.git ezra-vibes
cd ezra-vibes
sudo ./configure --origin https://localhost:8443 \
  --music /absolute/path/to/Music --audiobooks /absolute/path/to/Audiobooks
docker compose --profile tools build
docker compose up -d --wait db
docker compose run --rm operator migrate
docker compose run --rm operator owner my-owner me@example.org
docker compose run --rm scanner
docker compose up -d --wait runtime web
docker compose cp web:/data/caddy/pki/authorities/local/root.crt ./vibes-local-ca.crt
curl --retry 6 --retry-all-errors -fsS --cacert ./vibes-local-ca.crt https://localhost:8443/health/ready
```

Look for a ready response with the database available. The owner command asks for a 15–128 character password in a private terminal. For unattended setup, replace that command with `docker compose run --rm -T operator owner my-owner me@example.org --password-stdin < /secure/owner-password` using a private one-line file. Bootstrap binds a single owner. Configure generates unique database credentials and the guest signing key under `.vibes/`. Rerunning configure preserves existing keys and rewrites `.env`, so record any custom scan budgets first. Never commit `.env`, `.vibes/` or backups. Keep the checkout directory name or set the same `COMPOSE_PROJECT_NAME` each time so Compose uses the same volumes.

Trust the exported **public root certificate** in your browser or OS, then visit **https://localhost:8443**. For a headless host, forward its loopback port with `ssh -L 8443:127.0.0.1:8443 user@your-server` and open that URL on your own computer. Copy the public root certificate through the trusted SSH connection. Check its fingerprint with `openssl x509 -in vibes-local-ca.crt -noout -fingerprint -sha256`. Caddy's private keys stay on the server.

## Accounts and libraries

1. Sign in as the owner. Open **Account → Admin → Accounts**. For private listening, turn off **Guest access**, confirm and open a private browser window to verify that sign-in is required. Turning it off revokes current guest access and keeps named logins available. Guest playlists and bookmarks are tied to a browser and can be seen by others using guest mode there.
2. Use **Add account** for each listener. Enter a username, email and starting password. Share the password privately. [Optional welcome mail](optional-services.md#welcome-email) includes the username and sign-in link only. Listeners can edit their details and password under **Account**. Changing the password signs them out on all devices.
3. In a separate browser, sign in as a listener. Open **Music → Songs**, play a track and check that time advances. Try **Stations → Genre** with tagged music. In **Audiobooks**, open a book, select a chapter, press Play, then pause. Reopen it in another signed-in browser and verify the saved position.
4. After adding files to your folders, use **Admin → Library scans**. Select **Music**, **Audiobooks** or **Both** and choose **Scan Library**. Return later to see the result. The terminal alternative is `docker compose run --rm scanner`. See [scan budgets, missing folders and recovery](scanner.md).
5. Open **Admin → Song identification** for songs that still need genre information after local matching. Allow about a minute after a scan. Choose **Enter artist and title**, enter the correction and genres, then **Save correction**. [Fingerprint lookup](optional-services.md#song-identification) is optional. The original file tags stay intact.
6. Use **Audiobook review** for credits, narration, edition, series and book number. Use **Audiobook grouping review** for files that need a grouping decision. Keep paths stable. Review decisions are tied to the book and its audio sources, so check them again if the source set changes.

Under **Accounts → Manage**, disable a listener to retain their history. Permanent deletion removes personal listening data from the running installation. Existing backups can still contain that account. To reset the owner's password from the server, run `docker compose run --rm operator recover my-owner` with the current owner's username.

## Public HTTPS

1. Choose who can listen while the app is still reachable only on loopback. Guest access is on by default. For named accounts only, sign in as the owner, turn off **Guest access** under **Admin → Accounts**, and confirm in a private browser window that **Continue as guest** is no longer available. Leave guest access on only if you intend to offer public guest listening.
2. After you have checked your guest setting, point a DNS name you control to the server's public IP. The supplied public binding is IPv4. Add an AAAA record only with a separately tested IPv6 frontend that forwards both ports. Reserve and forward TCP ports 80 and 443 to this host. PostgreSQL and the runtime need no published ports.
3. Set the final origin and bind address. Use the same checkout and Compose project as the local installation so the database, accounts and guest setting carry over. Include the public overlay in all later Compose invocations for this installation.

   ```sh
   sudo ./configure --origin https://music.example.org --bind 0.0.0.0 \
     --music /absolute/path/to/Music --audiobooks /absolute/path/to/Audiobooks
   export COMPOSE_FILE=compose.yaml:compose.remote.yaml
   docker compose up -d --wait runtime web
   curl -fsS https://music.example.org/health/ready
   ```

4. Open the public HTTPS URL in a private browser window and confirm the guest option matches your choice. Then verify a named account can sign in. If guest access is unexpectedly available, remove public access and correct the setting before reopening it. Caddy requests and renews the certificate. Preserve its data volume. Cookies are specific to the origin, so changing the hostname requires signing in there.

Sign-in limits use the address connecting to Caddy. Clients behind an additional reverse proxy share its per-address limit. In a new shell, export the same `COMPOSE_FILE` again. Keep the database and runtime ports private.

## Backup and restore

After the first successful start, let scans finish and pause writes so the PostgreSQL dump and both SQLite snapshots represent the same quiet period. Keep the database running. If you enabled optional workers, [stop them too](optional-services.md#maintenance). Use a **new** directory outside the checkout.

```sh
docker compose stop web runtime scan-worker
./tools/backup /absolute/path/to/new-backup
(cd /absolute/path/to/new-backup && sha256sum -c SHA256SUMS)
docker compose up -d --wait runtime web
```

Restart any optional workers with the same overlays. The backup includes PostgreSQL, the guest signing key, song decisions and identification queue (`state.db`), book reviews (`book-reviews.sqlite`) and checksums. Protect backups like account credentials and keep an encrypted copy off the server. Back up the media folders, optional service keys and configuration separately. Record the release, original folder layout, origin, Compose settings and project name. Preserve the Caddy data volume securely if you need to retain local certificate trust.

For recovery, use a **separate empty checkout and Compose project of the same version**. Restore media at the same relative paths. Use a spare loopback port. Run just the clone, configure and build steps from Quick start. Leave the app and workers stopped. Do not bootstrap an owner or scan first.

```sh
sudo ./tools/restore /absolute/path/to/new-backup
docker compose up -d --wait runtime web
```

With a custom project name, use `sudo env COMPOSE_PROJECT_NAME=vibes-recovery ./tools/restore /absolute/path/to/new-backup` and export the same name for every Compose command. The tool verifies checksums, creates roles, restores PostgreSQL into a separate database, checks and restores both review stores, installs the signing key and reapplies grants. The initial empty database remains as `vibes_before_restore`. If the attempt fails, keep the source backup intact and retry with a fresh destination.

Export and trust the new local certificate as above. Check readiness, an existing listener login, guest policy, a saved chapter, playback and review decisions. Reconfigure optional services and public HTTPS only after these checks succeed.

## Upgrade from v0.1.2

Schedule downtime. Finish any running scan. Record your origin, bind address, media paths and Compose settings. Preserve the original `.vibes/`, project name, checkout and volumes. Use the **v0.1.2 tools** for the first backup. Keep the matching v0.1.2 source for recovery.

```sh
docker compose stop web runtime
./tools/backup /absolute/path/to/before-090
(cd /absolute/path/to/before-090 && sha256sum -c SHA256SUMS)
git fetch origin tag v0.9.0
git switch --detach v0.9.0

# Substitute your existing settings, including --bind if used.
sudo ./configure --origin https://localhost:8443 \
  --music /absolute/path/to/Music --audiobooks /absolute/path/to/Audiobooks
docker compose --profile tools build
docker compose up -d --wait db
docker compose run --rm operator migrate
docker compose run --rm scanner
docker compose up -d --wait runtime web
docker compose ps
```

Rerun configure even if paths are unchanged. It adds the credential for audiobook grouping. The original 56 migration files are unchanged. Migrations 57 and 58 add durable scan requests and checkpoints. The first scan builds the new index. Use your **existing** accounts. Verify readiness, guest policy, a playlist or history entry, and a saved book position. Make a new 0.9.0 backup.

If the upgrade fails, keep all original volumes, inspect `docker compose logs --tail=100 db scan-worker runtime web`, and restore the old backup to a separate v0.1.2 installation with the old tools. Account for any new writes before switching back. Removing volumes with `docker compose down -v` destroys stored data.

## Troubleshooting

- **Folder rejected.** Check `findmnt -T /path/to/folder -o TARGET,UUID,MAJ:MIN` and UID 10001's read/traverse permissions. After intentionally replacing a disk, rerun configure, recreate the runtime and rescan.
- **Browser cannot sign in.** Match the configured HTTPS hostname and port exactly, and verify certificate trust.
- **Missing title or chapter.** Read the scan counts, check file tags, and try the [synthetic test library](../tests/self-host/README.md). Embedded chapter markers are required to split an M4B into named chapters.
