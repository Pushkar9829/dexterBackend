# syntax=docker/dockerfile:1.7
# Dexter ERP backend — multi-stage build (Node 24 Alpine), runs as the non-root `node` user.
#   docker build -t dexter-erp-api .
#   docker run --env-file .env.production -p 4310:4310 dexter-erp-api

# ── 1. dependencies (cached on package-lock.json) ─────────────────────────
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts: skips mongodb-memory-server's binary download (tests only); no runtime dependency needs install scripts
RUN npm ci --ignore-scripts --no-audit --no-fund

# ── 2. compile TypeScript, then drop dev dependencies ─────────────────────
FROM deps AS build
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build && npm prune --omit=dev --ignore-scripts

# ── 3. runtime ────────────────────────────────────────────────────────────
FROM node:24-alpine AS runtime
ENV NODE_ENV=production \
    PORT=4310 \
    API_PREFIX=/api/v1 \
    UPLOAD_DIR=/app/.data/uploads
WORKDIR /app
RUN apk add --no-cache tini \
 && mkdir -p /app/.data/uploads \
 && chown -R node:node /app/.data
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
USER node
# local-disk uploads (STORAGE_PROVIDER=local); use S3 in production
VOLUME ["/app/.data"]
EXPOSE 4310
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4310)+(process.env.API_PREFIX||'/api/v1')+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# tini = PID 1: forwards SIGTERM so the server's graceful shutdown (jobs stop, server close, DB disconnect) runs
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/src/server.js"]
