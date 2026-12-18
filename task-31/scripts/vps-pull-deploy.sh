#!/usr/bin/env bash
# Pull-to-deploy on the VPS: fetches the shared tasks repo and, when task-31
# changed since the deployed commit, rebuilds and restarts the InvestAI stack.
# Runs from a systemd timer (scripts/install-vps-deploy-timer.sh), so a plain
# `git push` deploys without any manual steps. The repo is public, so no
# GitHub credentials are stored on the server.
set -euo pipefail

REPO_DIR="${REPO_DIR:-/opt/daily-ai-tasks}"
APP_DIR="$REPO_DIR/task-31"
BRANCH=master

exec 9>/run/investai-deploy.lock
flock -n 9 || exit 0

cd "$REPO_DIR"
git fetch origin "$BRANCH" --quiet
new_sha="$(git rev-parse "origin/$BRANCH")"
cur_sha="$(git rev-parse HEAD)"

if [ "$new_sha" = "$cur_sha" ]; then
  if curl -fsS http://127.0.0.1/api/v1/health >/dev/null 2>&1; then
    echo "up-to-date and healthy: $(git rev-parse --short HEAD)"
    exit 0
  fi
  cd "$APP_DIR"
  # Cheap recovery first: containers may just be stopped/restarted, no rebuild.
  docker compose up -d --remove-orphans 2>&1 | tail -n 2
  sleep 20
  if curl -fsS http://127.0.0.1/api/v1/health >/dev/null 2>&1; then
    echo "up-to-date; stack recovered after up: $(git rev-parse --short HEAD)"
    exit 0
  fi
  # Cooldown: never rebuild more often than every 10 minutes.
  stamp=/run/investai-deploy-last-heal
  now="$(date +%s)"
  if [ -f "$stamp" ] && [ $((now - "$(cat "$stamp" 2>/dev/null || echo 0)")) -lt 600 ]; then
    echo "stack still unhealthy but last heal attempt is recent; skipping rebuild"
    exit 1
  fi
  echo "$now" > "$stamp"
  echo "repo is up-to-date but the stack is unhealthy; redeploying $(git rev-parse --short HEAD)..."
  bash scripts/ensure-certs.sh
  docker compose build 2>&1 | tail -n 3
  docker compose up -d --remove-orphans
  for i in $(seq 1 30); do
    if curl -fsS http://127.0.0.1/api/v1/health >/dev/null; then
      echo "heal OK: $(git rev-parse --short HEAD)"
      exit 0
    fi
    sleep 5
  done
  echo "heal failed"
  docker compose logs --tail 40
  exit 1
fi

if ! git diff --name-only "$cur_sha" "$new_sha" | grep -q '^task-31/'; then
  echo "task-31 unchanged; fast-forwarding repo only to $(git rev-parse --short "$new_sha")"
  git checkout -q -B "$BRANCH" "$new_sha"
  exit 0
fi

echo "deploying $(git rev-parse --short "$new_sha") (was $(git rev-parse --short "$cur_sha"))..."
git checkout -q -B "$BRANCH" "$new_sha"
cd "$APP_DIR"

bash scripts/ensure-certs.sh
docker compose build 2>&1 | tail -n 3
docker compose up -d --remove-orphans

for i in $(seq 1 30); do
  if curl -fsS http://127.0.0.1/api/v1/health >/dev/null; then
    echo "deploy OK: $(git rev-parse --short HEAD)"
    exit 0
  fi
  echo "waiting for healthcheck ($i/30)..."
  sleep 5
done

echo "healthcheck failed"
docker compose logs --tail 40
exit 1
