# --- Build stage: static build of the web app --------------------------------
FROM node:20-alpine AS build

WORKDIR /app

RUN corepack enable

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/api-client/package.json packages/api-client/
COPY apps/web/package.json apps/web/

RUN corepack pnpm install --frozen-lockfile

COPY tsconfig.base.json turbo.json ./
COPY packages ./packages
COPY apps/web ./apps/web

# Cap the Node heap during compilation: this VPS is small, an unlimited heap
# drives the box into swap thrashing and the build never finishes.
ARG NODE_OPTIONS=--max-old-space-size=1024
ENV NODE_OPTIONS=${NODE_OPTIONS}
RUN corepack pnpm exec turbo run build --filter=@investai/web...

# --- Runtime stage: nginx serving the static bundle --------------------------
FROM nginx:1.27-alpine AS runtime

RUN rm /etc/nginx/conf.d/default.conf
COPY infra/docker/web.nginx.conf /etc/nginx/conf.d/app.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -q -O- http://127.0.0.1:8080/ >/dev/null 2>&1 || exit 1

CMD ["nginx", "-g", "daemon off;"]
