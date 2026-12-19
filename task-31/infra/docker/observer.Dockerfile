# --- Build stage: compile the observer (small, single workspace package) -----
FROM node:20-alpine AS build

WORKDIR /app

RUN corepack enable

# Manifests first for layer caching.
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY apps/observer/package.json apps/observer/

RUN corepack pnpm install --filter @investai/observer --frozen-lockfile

COPY apps/observer apps/observer

RUN corepack pnpm --filter @investai/observer build

# --- Runtime stage -----------------------------------------------------------
FROM node:20-alpine

WORKDIR /app

# pnpm links packages through node_modules/.pnpm at the workspace root; both
# trees are copied so the relative symlinks keep resolving.
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/apps/observer/node_modules apps/observer/node_modules
COPY --from=build /app/apps/observer/dist apps/observer/dist

ENV NODE_ENV=production

EXPOSE 9101

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O- http://127.0.0.1:9101/healthz >/dev/null 2>&1 || exit 1

USER node

CMD ["node", "apps/observer/dist/main.js"]
