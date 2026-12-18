# syntax=docker/dockerfile:1
# Pin these tags to digests (node:22-bookworm@sha256:...) once; Dependabot/Renovate then keeps them current.

# ---------- build stage: install production dependencies (better-sqlite3 may compile native code)
FROM node:22-bookworm AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm HUSKY=0 npm ci --omit=dev

# ---------- runtime stage: small image, non-root, nothing writable except /data
FROM node:22-bookworm-slim
ARG GIT_SHA=unknown
ARG VERSION=dev
LABEL org.opencontainers.image.title="restaurant-qr-app" \
      org.opencontainers.image.description="QR table ordering, kitchen/admin portal, GST billing" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.version="${VERSION}"
ENV NODE_ENV=production DATA_DIR=/data PORT=3000 GIT_SHA=${GIT_SHA}
WORKDIR /app
# Apply Debian security updates released after the base image was built, so the image scan stays clean.
# hadolint ignore=DL3005
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/*
COPY --from=builder --chown=root:root /app/node_modules ./node_modules
COPY --chown=root:root package.json ./
COPY --chown=root:root src ./src
COPY --chown=root:root public ./public
COPY --chown=root:root scripts ./scripts
# Application code is root-owned and read-only to the app user; only /data is writable.
RUN mkdir -p /data && chown -R node:node /data
# npm, npx, corepack and yarn are not needed at runtime (the app starts with plain `node`).
# Removing them also removes the libraries bundled inside npm (tar and others) that the image
# scan flagged, and shrinks the attack surface.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
USER node
VOLUME /data
EXPOSE 3000
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.js"]
