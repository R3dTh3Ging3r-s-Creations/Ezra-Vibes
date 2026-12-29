# syntax=docker/dockerfile:1
FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c AS deps
WORKDIR /build
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json ./apps/api/
COPY apps/web/package.json ./apps/web/
RUN pnpm install --frozen-lockfile --filter @household-media/api --filter @household-media/web --filter .

FROM deps AS compile
COPY apps/api/ apps/api/
COPY apps/web/ apps/web/
COPY tsconfig.json ./
COPY deploy/vibes-guest/protect-assets.mjs deploy/vibes-guest/Caddyfile deploy/vibes-guest/
RUN pnpm --filter @household-media/api build && cd apps/web && VITE_VIBES_ACCOUNTS=true pnpm exec vite build --mode guest
RUN node deploy/vibes-guest/protect-assets.mjs apps/web/dist deploy/vibes-guest/Caddyfile
RUN pnpm --filter @household-media/api --config.package-import-method=copy deploy --prod --legacy /bundle

FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c AS native
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev linux-libc-dev && rm -rf /var/lib/apt/lists/*
COPY apps/api/native/mount-generation.c /tmp/mount-generation.c
RUN cc -std=c11 -O2 -Wall -Wextra -Werror -static /tmp/mount-generation.c -o /mount-generation

FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends util-linux ca-certificates && rm -rf /var/lib/apt/lists/* && mkdir -p /etc/ezra-vibes /opt/ezra-vibes
COPY --from=native --chmod=0555 /mount-generation /usr/local/libexec/ezra-mount-generation
COPY --from=compile /build/apps/api/dist /opt/ezra-vibes/audio/apps/api/dist/
COPY --from=compile /bundle/node_modules /opt/ezra-vibes/audio/apps/api/node_modules/
COPY apps/api/package.json /opt/ezra-vibes/audio/apps/api/
COPY pnpm-lock.yaml /opt/ezra-vibes/audio/
COPY packages/ezra-vibes-runtime/ /opt/ezra-vibes/runtime/
COPY deploy/vibes-guest/ /opt/ezra-vibes/guest/
COPY deploy/self-host/ /opt/ezra-vibes/self-host/
# pnpm's workspace-hoist entries point to build-only workspaces outside the bundle.
RUN rm -f /opt/ezra-vibes/audio/apps/api/node_modules/.pnpm/node_modules/@household-media/api /opt/ezra-vibes/audio/apps/api/node_modules/.pnpm/node_modules/@household-media/web && chmod -R a-w /opt/ezra-vibes/audio && node /opt/ezra-vibes/self-host/audio-manifest.mjs && node --input-type=module -e "import {loadAudioArtifact} from '/opt/ezra-vibes/runtime/artifact.mjs'; import {readFile} from 'node:fs/promises'; await loadAudioArtifact(JSON.parse(await readFile('/etc/ezra-vibes/audio-artifact.json')))"
RUN install -d -m 0700 -o 10001 -g 10001 /queue
USER 10001:10001
CMD ["node","/opt/ezra-vibes/guest/server.mjs"]

FROM caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0 AS web
COPY --from=compile /build/deploy/vibes-guest/Caddyfile /etc/caddy/Caddyfile
COPY --from=compile /build/apps/web/dist /public
