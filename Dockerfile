# syntax=docker/dockerfile:1
# Pin these tags to digests (node:22-bookworm@sha256:...) once; Dependabot/Renovate then keeps them current.
ARG NODE_BUILD_IMAGE=node:22-bookworm
ARG NODE_RUN_IMAGE=node:22-bookworm-slim

# ---------- build stage: install production dependencies (better-sqlite3 may compile native code)
FROM ${NODE_BUILD_IMAGE} AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm HUSKY=0 npm ci --omit=dev

# ---------- runtime stage: small image, non-root, nothing writable except /data
FROM ${NODE_RUN_IMAGE}
ARG GIT_SHA=unknown
ARG VERSION=dev
LABEL org.opencontainers.image.title="restaurant-qr-app" \
      org.opencontainers.image.description="QR table ordering, kitchen/admin portal, GST billing" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.version="${VERSION}"
ENV NODE_ENV=production DATA_DIR=/data PORT=3000 GIT_SHA=${GIT_SHA}
WORKDIR /app
COPY --from=builder --chown=root:root /app/node_modules ./node_modules
COPY --chown=root:root package.json ./
COPY --chown=root:root src ./src
COPY --chown=root:root public ./public
COPY --chown=root:root scripts ./scripts
# Application code is root-owned and read-only to the app user; only /data is writable.
RUN mkdir -p /data && chown -R node:node /data
USER node
VOLUME /data
EXPOSE 3000
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.js"]
