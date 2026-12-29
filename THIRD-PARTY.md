# Third-party components

The web build generates `THIRD-PARTY-NOTICES.md` from the packages included in its JavaScript bundle. Read it at `/THIRD-PARTY-NOTICES.md` on your installation. Source dependencies and integrity hashes are recorded in `pnpm-lock.yaml`. Installed server dependencies retain their package notices under `/opt/ezra-vibes/audio/apps/api/node_modules` in the runtime image.

The Dockerfile and Compose file identify the public Node/Debian, Caddy and PostgreSQL/Alpine base images by digest. Those components retain their own licenses. The browser-test fixture generator produces tones locally with the operator's FFmpeg installation. The optional identification image uses Python and Debian’s libchromaprint-tools. Package copyright files are under `/usr/share/doc` in that image. The repository includes the Vibes icons, listening-room illustration and browser screenshots of a fictional library. No audio collection is bundled.

The Ezra Vibes source is distributed under the [MIT License](LICENSE).
