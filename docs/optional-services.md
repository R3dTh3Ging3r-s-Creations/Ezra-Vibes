# Optional services

Start with a working [local installation](self-host.md). Both integrations are off by default. Each example assumes the base loopback installation. Keep the same checkout and Compose project. For public HTTPS, include `compose.remote.yaml` immediately after `compose.yaml`. Include every overlay you use in the same `COMPOSE_FILE` on **every** invocation, including future shells.

## Song identification

The base app uses your file tags and local catalog evidence. **Admin → Song identification** lists recordings that still lack usable genre information. An owner can enter a correction without any external service. Vibes uses these decisions for station matching without writing tags to your media. A tagged song may never appear in the queue. The identification catalog supports up to 100,000 eligible music items, independently of the [scanner budgets](scanner.md).

For automatic lookup, the fingerprint worker reads the music mount without network access. The lookup worker sends a fingerprint and duration to AcoustID with your credentials. MusicBrainz can receive a public recording ID to look up genres for an accepted match. These requests can reveal which recordings you have. The networked workers have no audio mounts. They share the review queue, so treat that volume and its backups as private.

1. Obtain an AcoustID application key for your installation. In a private terminal, create `$HOME/.vibes-identify` with mode 0700. Save the key alone in a regular file called `application` there, owned by your login with mode 0600. Keep it outside the checkout.
2. Link your own account with Python 3.11 or later. Open the displayed approval URL privately. If interrupted, repeat with `--check`. Wait for approval before installing the keys.

   ```sh
   private="$HOME/.vibes-identify"
   python3 -B deploy/vibes-guest/audio-match/link_user.py \
     --application "$private/application" --destination "$private/user"
   ```

3. Install the two private files for the lookup process and start the workers.

   ```sh
   sudo install -o 10001 -g 10001 -m 0600 "$private/application" .vibes/acoustid-app
   sudo install -o 10001 -g 10001 -m 0600 "$private/user" .vibes/acoustid-user
   export COMPOSE_FILE=compose.yaml:compose.identify.yaml
   docker compose up -d --build --wait
   docker compose ps
   ```

4. Check **Song identification** after the next catalog sync. Short, repetitive or ambiguous audio may need manual review. Files under ten seconds cannot be fingerprinted here. Inspect candidates before saving an uncertain match. If the service pauses for credentials, check your link and keys, recreate the lookup container if you replaced a key, then resume in Admin. Respect rate limits and allow retries to finish.

## Welcome email

The owner can send an account's username and sign-in link through Resend. Share the starting password separately. Use an origin the recipient can reach. The provider receives the sender, recipient, username and login URL. The service requires a verified sender address and a sending-only API key. Store the key in a private file outside the checkout.

```sh
sudo install -o root -g 10001 -m 0440 /secure/resend-key .vibes/resend-key
export VIBES_MAIL_FROM='vibes@example.org'
export COMPOSE_FILE=compose.yaml:compose.welcome.yaml
docker compose up -d --build --wait
```

Replace the example address with your verified sender. To enable both features, use `COMPOSE_FILE=compose.yaml:compose.identify.yaml:compose.welcome.yaml` with the sender exported. Select **Send a welcome email** in **Admin → Accounts → Add account**, or use **Manage** for an existing listener. Check the address first. If delivery is uncertain, check the provider before retrying.

## Maintenance

With the active overlays still selected, stop `fingerprint lookup genres` before taking a backup if identification is enabled. Stop `welcome-relay` too if mail is enabled. Then follow the [backup steps](self-host.md#backup-and-restore). Use `docker compose up -d --wait` with all the same overlays to restart.

To opt out, use `docker compose stop` followed by `docker compose rm -f` with just the affected service names. Remove that overlay from `COMPOSE_FILE` and run `docker compose up -d --wait runtime web`. Keep the reviews volume. Retire any unneeded keys with the provider and remove the corresponding local copies.

The release checks used isolated substitutes for the providers. Live account linking, match coverage, quotas and email delivery depend on your provider accounts.
