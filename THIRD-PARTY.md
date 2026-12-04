# Third-party components

The web build generates `THIRD-PARTY-NOTICES.md` from the packages included in its JavaScript bundle. Read it at `/THIRD-PARTY-NOTICES.md` on your installation. Source dependencies and integrity hashes are recorded in `pnpm-lock.yaml`; installed server dependencies retain their package notices under `/opt/ezra-vibes/audio/apps/api/node_modules` in the runtime image.

The Dockerfile and Compose file identify the public Node/Debian, Caddy and PostgreSQL/Alpine base images by digest. Those components retain their own licenses. The browser-test fixture generator produces tones locally with the operator's FFmpeg installation. The source package includes no music, audiobooks, photos or cover art.

No project license has been selected or applied to this review candidate.
