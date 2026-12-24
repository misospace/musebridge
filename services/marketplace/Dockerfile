FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS base
WORKDIR /app

FROM base AS dependencies
COPY package.json package-lock.json ./
COPY services/marketplace/package.json ./services/marketplace/package.json
RUN npm ci --ignore-scripts

FROM dependencies AS build
COPY services/marketplace/tsconfig.json ./services/marketplace/tsconfig.json
COPY services/marketplace/src ./services/marketplace/src
RUN npm run build

FROM base AS production-dependencies
COPY package.json package-lock.json ./
COPY services/marketplace/package.json ./services/marketplace/package.json
RUN npm ci --omit=dev --ignore-scripts

FROM base AS runtime
# The image records the revision it was built from and the repository that revision resolves
# against, so its metadata can name the exact commit archive of its source. Neither has a
# default: without a repository the image could only offer upstream's source.
ARG SOURCE_REVISION=""
ARG SOURCE_REPOSITORY_URL=""
RUN if [ -z "$SOURCE_REVISION" ] || [ -z "$SOURCE_REPOSITORY_URL" ]; then \
      echo "the build must set SOURCE_REVISION and SOURCE_REPOSITORY_URL" >&2; \
      exit 1; \
    fi
LABEL org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.source="${SOURCE_REPOSITORY_URL}/archive/${SOURCE_REVISION}.tar.gz" \
      org.opencontainers.image.revision="${SOURCE_REVISION}" \
      org.opencontainers.image.description="AGPL-3.0-only. Repository: ${SOURCE_REPOSITORY_URL}. Complete corresponding source of this exact image: ${SOURCE_REPOSITORY_URL}/archive/${SOURCE_REVISION}.tar.gz"
COPY LICENSE NOTICE /usr/share/doc/musebridge/
# The third-party notices and the inventories they are checked against travel with the image.
COPY services/marketplace/THIRD-PARTY-NOTICES.md /usr/share/doc/musebridge/
COPY services/marketplace/distribution /usr/share/doc/musebridge/distribution
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    SOURCE_REVISION=${SOURCE_REVISION} \
    SOURCE_REPOSITORY_URL=${SOURCE_REPOSITORY_URL} \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    BROWSER_PROFILE_DIR=/home/node/.marketplace/browser-profile
COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
RUN rm -f node_modules/marketplace-mcp
# Pin the Debian repositories to one snapshot import, so package versions move only when
# DEBIAN_SNAPSHOT moves rather than whenever the archive does.
ARG DEBIAN_SNAPSHOT=20261222
RUN printf '%s\n' \
      "deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}/ bookworm main" \
      "deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}/ bookworm-updates main" \
      "deb [check-valid-until=no] https://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT}/ bookworm-security main" \
      > /etc/apt/sources.list
# These packages support the temporary interactive re-auth console.
RUN apt-get update \
    && apt-get install -y --no-install-recommends xvfb x11vnc novnc websockify \
    && rm -rf /var/lib/apt/lists/*
# Follow Playwright's documented build-your-own-image approach; match the browser to the pinned npm package.
# LGPL-2.1 section 4 requires the corresponding source of the FFmpeg bundle, and Playwright publishes no
# build recipe for that build, so the image does not ship the binary.
RUN ./node_modules/.bin/playwright install --with-deps chromium \
    && rm -rf /ms-playwright/ffmpeg-* \
    && chown -R node:node /ms-playwright \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build --chown=node:node /app/services/marketplace/dist ./dist
COPY --chown=node:node services/marketplace/package.json ./package.json
COPY --chown=node:node services/marketplace/scripts/generate-os-package-inventory.mjs services/marketplace/scripts/marketplace-search-smoke.mjs services/marketplace/scripts/shopping-search-smoke.mjs services/marketplace/scripts/source-archive.mjs services/marketplace/scripts/verify-image-distribution.mjs services/marketplace/scripts/verify-source-archive.mjs ./scripts/
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "dist/index.js"]
