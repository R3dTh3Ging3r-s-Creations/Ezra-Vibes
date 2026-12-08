# Install Ezra Vibes

Ezra Vibes plays your files in a browser. Two read-only mounts hold your music and audiobooks. Accounts, listening history and bookmarks live in PostgreSQL. Caddy serves the app over HTTPS. Build and run the commands below from the same clone.

## Supported host

Ezra Vibes targets native **x86-64 Linux** with rootful Docker Engine, Docker Compose v2, Git, Python 3 and util-linux (`findmnt`). Qualification used Ubuntu 24.04, Docker 29.1 and Compose 2.40. Use distinct, non-overlapping media directories on local filesystems with a UUID and device number visible to `findmnt`. The application and scanner run as UID 10001 and must be able to read the files and traverse the directories. ARM, network mounts, rootless Docker and Docker Desktop are unqualified.

Building needs access to Docker Hub, Debian package mirrors and the public npm registry. Node, pnpm, Caddy and PostgreSQL run in containers. Allow space for the images, PostgreSQL and backups, and memory for the build and simultaneous playback. The playback cache allows up to 2 GiB per file and 4 GiB total. An MP3 and an AAC/M4B with embedded chapters are good first files. Other formats depend on browser codec support.

## Quick start

Clone the release and substitute the absolute paths to your media folders. Supply your own owner username, email and password.

```sh
git clone https://github.com/R3dTh3Ging3r-s-Creations/Ezra-Vibes.git ezra-vibes
cd ezra-vibes
sudo ./configure --origin https://localhost:8443 \
  --music /absolute/path/to/Music --audiobooks /absolute/path/to/Audiobooks
docker compose --profile tools build --pull
docker compose up -d --wait db
docker compose run --rm operator migrate
docker compose run --rm operator owner my-owner me@example.org
docker compose run --rm scanner
docker compose up -d --wait runtime web
docker compose cp web:/data/caddy/pki/authorities/local/root.crt ./vibes-local-ca.crt
curl --cacert ./vibes-local-ca.crt https://localhost:8443/health/ready
```

The owner command asks for a 15–128 character password in a private terminal. Bootstrap binds a single owner. Configure generates unique database credentials and the guest signing key under `.vibes/`. Rerunning configure preserves existing keys. Keep the checkout directory name or set the same `COMPOSE_PROJECT_NAME` each time so Compose uses the same volumes.

Trust the exported **public root certificate** in your browser or OS, then visit **https://localhost:8443**. For a headless host, forward its loopback port with `ssh -L 8443:127.0.0.1:8443 user@your-server` and open that URL on your own computer. Copy the public root certificate through the trusted SSH connection. Check its fingerprint with `openssl x509 -in vibes-local-ca.crt -noout -fingerprint -sha256`. Caddy's private keys stay on the server.

## Accounts and libraries

Sign in, then go to **Account → Admin → Accounts → Add account**. Supply the listener's username, email and starting password. Share the details privately. Listeners can change their username, email and password under **Account**. Under **Manage**, disable a listener to preserve their history or permanently delete their account and personal listening data. To recover the bound owner's password on the server, run `docker compose run --rm operator recover my-owner`.

Guest access starts enabled on an empty installation. **Admin → Accounts → Guest access** controls whether visitors may choose **Continue as guest**. Turning it off ends guest access. Named logins remain available. No mail provider, Cloudflare account or Labs identity is required.

Open **Music** for tracks and stations, or **Audiobooks** for the library and chapter player. After adding or editing files, open **Admin → Library → Scan Library**, choose Music, Audiobooks or Both, and submit. You can close the page and return to check progress. A terminal alternative is `docker compose run --rm scanner`. See [scanner settings, recovery and limits](scanner.md). Media remains in its original folders. Use stable relative paths when moving an installation.

## Public HTTPS

1. Point a DNS name you control to the server's public IP. The supplied public binding is IPv4. Add an AAAA record only with a separately tested IPv6 frontend that forwards both ports. Reserve and forward TCP ports 80 and 443 to this host. PostgreSQL and the runtime need no published ports.
2. Set the final origin and bind address. Include the public overlay in all later Compose invocations for this installation.

   ```sh
   sudo ./configure --origin https://music.example.org --bind 0.0.0.0 \
     --music /absolute/path/to/Music --audiobooks /absolute/path/to/Audiobooks
   export COMPOSE_FILE=compose.yaml:compose.remote.yaml
   docker compose up -d --wait runtime web
   curl -fsS https://music.example.org/health/ready
   ```

3. Open the public HTTPS URL and sign in. Caddy requests and renews the certificate. Preserve its data volume. Sign-in rate limits use the IP address of the connection to Caddy. If you add a reverse proxy in front of Caddy, its clients share that proxy’s per-address limit. Cookies are specific to the origin, so changing the hostname requires signing in there.

## Backup and restore

`./tools/backup /absolute/path/to/new-backup-directory` produces a consistent PostgreSQL dump, the guest signing key and checksums. Use private, preferably encrypted off-host storage. Back up the media folders separately. Retain the release version, origin and folder settings. Back up the Caddy data volume securely if the restored server must retain its local certificate trust.

For recovery, make a fresh installation of the same release and place the media at the expected relative paths. Run configure and build the images. Before creating a user or scanning, leave web, runtime and scan-worker stopped and run:

```sh
sudo ./tools/restore /absolute/path/to/backup-directory
docker compose up -d --wait runtime web
```

If you set a project name, pass it through sudo, e.g. `sudo env COMPOSE_PROJECT_NAME=vibes-recovery ./tools/restore /path/to/backup`. Restore creates the destination roles, restores the dump including permissions, installs the saved guest signing key and reapplies grants. The pristine destination database is retained as `vibes_before_restore`. Verify named login, guest policy, playback and a saved chapter before routing users to it. A backup taken before an account deletion contains the earlier account state.

## Updates

Back up first and record your current version. Check out the reviewed new release, read its release notes and build while the current app serves. Perform the migration in a maintenance window:

```sh
docker compose --profile tools build --pull
docker compose stop web runtime scan-worker
docker compose run --rm operator migrate
docker compose up -d --wait runtime web
docker compose ps
```

Check readiness, login, guest policy and both players. If the update fails, inspect `docker compose logs --tail=100 db runtime web`. Recover to a fresh installation of the previous source with its matching backup before switching users back. Removing Compose volumes erases database and certificate state.

## Troubleshooting

- **Folder rejected.** Check `findmnt -T /path/to/folder -o TARGET,UUID,MAJ:MIN` and UID 10001's read/traverse permissions. After intentionally replacing a disk, rerun configure, recreate the runtime and rescan.
- **Browser cannot sign in.** Match the configured HTTPS hostname and port exactly, and verify certificate trust.
- **Missing title or chapter.** Read the scan counts, check file tags, and try the [synthetic test library](../tests/self-host/README.md). Embedded chapter markers are required to split an M4B into named chapters.
