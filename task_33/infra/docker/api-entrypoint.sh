#!/bin/sh
# API container startup (task 2): ensure DB is migrated and seeded before the
# NestJS server starts. Runs as the non-root "node" user (see api.Dockerfile).
set -e

cd /app/apps/api

echo "entrypoint: generating prisma client"
./node_modules/.bin/prisma generate

echo "entrypoint: applying migrations"
attempt=1
while ! ./node_modules/.bin/prisma migrate deploy; do
  if [ "$attempt" -ge 10 ]; then
    echo "entrypoint: database is unreachable after $attempt attempts, giving up" >&2
    exit 1
  fi
  echo "entrypoint: migrate deploy failed (attempt $attempt), retrying in 3s..."
  attempt=$((attempt + 1))
  sleep 3
done

echo "entrypoint: verifying database"
node dist/scripts/verify-db.js

echo "entrypoint: seeding demo data and knowledge base"
node dist/scripts/seed.js || echo "entrypoint: seed reported problems, continuing"

# Model pricing for the AI cost telemetry. A missing file is fine (costs are
# then reported as "unknown"); a broken file must not block the API start.
if [ -n "${AI_PRICING_FILE:-}" ]; then
  echo "entrypoint: seeding model pricing from ${AI_PRICING_FILE}"
  node dist/scripts/pricing-seed.js || echo "entrypoint: pricing seed reported problems, continuing"
fi

echo "entrypoint: starting api"
exec node dist/main.js
