# --- Build stage: install + build the whole monorepo -------------------------
FROM node:20-alpine AS build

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

RUN corepack pnpm exec turbo run build --filter=@investai/api...

# --- Runtime stage: production dependencies + compiled output ----------------
FROM node:20-alpine AS runtime

WORKDIR /app

RUN corepack enable

ENV NODE_ENV=production \
    PORT=3000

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

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -q -O- http://127.0.0.1:3000/api/v1/health >/dev/null 2>&1 || exit 1

USER node

CMD ["node", "apps/api/dist/main.js"]
