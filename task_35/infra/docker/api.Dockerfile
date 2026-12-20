# --- Build stage: install + build the whole monorepo -------------------------
FROM node:20-alpine AS build

# openssl/libc6-compat are required by Prisma on Alpine.
RUN apk add --no-cache openssl libc6-compat

WORKDIR /app

# pnpm 10.15.1 is pinned via packageManager; corepack provides it.
RUN corepack enable

# Copy manifests first for better layer caching.
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/finance/package.json packages/finance/
COPY packages/api-client/package.json packages/api-client/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/mobile/package.json apps/mobile/

RUN corepack pnpm install --frozen-lockfile

# Copy the sources that the API build actually needs.
COPY tsconfig.base.json turbo.json ./
COPY packages ./packages
COPY apps/api ./apps/api

# @prisma/client ships stub types until the client is generated from the schema.
RUN corepack pnpm --filter @investai/api exec prisma generate

# Cap the Node heap during compilation: this VPS is small, an unlimited heap
# drives the box into swap thrashing and the build never finishes.
ARG NODE_OPTIONS=--max-old-space-size=1024
ENV NODE_OPTIONS=${NODE_OPTIONS}
RUN corepack pnpm exec turbo run build --filter=@investai/api...

# --- Runtime stage: production dependencies + compiled output ----------------
FROM node:20-alpine AS runtime

# Prisma (migrate/generate) and pgvector client need openssl on Alpine.
RUN apk add --no-cache openssl libc6-compat

WORKDIR /app

RUN corepack enable

ENV NODE_ENV=production \
    PORT=3000 \
    KB_DOCS_DIR=docs/knowledge-base

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/finance/package.json packages/finance/
COPY packages/api-client/package.json packages/api-client/
COPY apps/api/package.json apps/api/

RUN corepack pnpm install --prod --frozen-lockfile

# Compiled output of the API and its workspace dependencies.
COPY --from=build /app/packages/contracts/dist packages/contracts/dist
COPY --from=build /app/packages/finance/dist packages/finance/dist
COPY --from=build /app/apps/api/dist apps/api/dist

# Prisma schema (migrations + client generation at container start).
COPY --from=build /app/apps/api/prisma apps/api/prisma

# Knowledge-base documents (seeded into pgvector on startup).
COPY docs/knowledge-base apps/api/docs/knowledge-base

COPY infra/docker/api-entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh && chown -R node:node /app

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD wget -q -O- http://127.0.0.1:3000/api/v1/health >/dev/null 2>&1 || exit 1

USER node

ENTRYPOINT ["/entrypoint.sh"]
