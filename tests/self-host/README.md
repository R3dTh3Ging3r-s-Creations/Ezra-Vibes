# Test a fresh installation

Use a disposable working directory and a unique Compose project name beginning with `vibes-qa-`. The browser check creates a listener, changes guest admission, and restarts the database and application. Run the check from the directory containing the installation's Compose file and `.env`.

1. Run `bash tests/self-host/make-synthetic-library.sh /path/to/new-fixtures`. This requires FFmpeg with the MP3 and AAC encoders. The generator creates a short tone named **Vibes Fixture Track** and a 24-second audiobook with two named chapters.
2. Follow the self-host setup guide with the generated `music` and `audiobooks` directories, an unused loopback HTTPS port, and this isolated project name. Create a disposable owner and complete the library scan.
3. Store the disposable owner's username and password in a mode-0600 JSON file outside the checkout with string properties `username` and `password`. Set `VIBES_TEST_OWNER_FILE` to its absolute path. The test uses this credential only to sign into the isolated owner account.
4. On the browser test host, install the project's Node/pnpm dependencies and Chromium. Run the following from the disposable installation's directory, using the same Compose project name and origin you supplied during setup.

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install --with-deps chromium
export COMPOSE_PROJECT_NAME=vibes-qa-review
export VIBES_TEST_ORIGIN=https://localhost:8443
export VIBES_TEST_OWNER_FILE=/absolute/path/to/private-owner.json
node tests/self-host/browser.mjs
```

The browser accepts the local test certificate for this run. It signs in as the owner and creates a listener, then uses separate browser profiles to test the listener and guest. It verifies that private account APIs refuse the listener, plays the synthetic MP3 and both M4B chapters, and checks that the saved chapter and position survive stopping and starting PostgreSQL, the runtime and the web service. The run finishes with the guest option off and the disposable listener still available in the test database.

## Verify a separate restore

Before running the primary browser test, set `VIBES_TEST_RECEIPT` to a new filename in a private directory outside the checkout. A successful run writes the synthetic listener credentials, book ID, chapter and saved offset there, with mode 0600. Back up the test installation and follow the restore guide into a separate Compose project and port. Point `VIBES_TEST_ORIGIN` at the isolated restored instance, leave `VIBES_TEST_RECEIPT` pointing to that file, and run `node tests/self-host/restored-listener.mjs`. The check signs in in a new browser, compares saved progress to the original receipt, and plays the restored book from that position. Delete the private receipt when testing is complete.

### Large audiobook folders

Use a fresh disposable `vibes-qa-*` project, an owner and an empty generated audiobook root. Start the database and scanner. As the test operator, run `umask 022` so the scanner can read the generated media, then run `python3 tests/self-host/scan-book-moves.py` with `VIBES_TEST_FIXTURE` set. This test stops the disposable worker, checks that the original two chapters remain visible, resumes a 1,001-file scan, checks two live links to 999 files, removes only the extra test links and repeats the scan. The saved position, bookmark, chapter IDs and review counts must agree on both passes. The test requires FFmpeg and a filesystem with hard links.
