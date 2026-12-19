#!/usr/bin/env bash
# Pull-to-deploy on the VPS: fetches the shared tasks repo and, when task-31
# changed since the last SUCCESSFUL deploy, rebuilds and restarts the InvestAI
# stack. Runs from a systemd timer (scripts/install-vps-deploy-timer.sh), so a
# plain `git push` deploys without any manual steps. The repo is public, so no
# GitHub credentials are stored on the server.
#
# Deployed SHA is recorded in /var/lib/investai-deploy.sha only AFTER the build
# and healthcheck succeed — a failed build must be retried, not skipped as
# "up-to-date".
set -euo pipefail

REPO_DIR="${REPO_DIR:-/opt/daily-ai-tasks}"
APP_DIR="$REPO_DIR/task-31"
BRANCH=master
DEPLOYED_SHA_FILE=/var/lib/investai-deploy.sha

exec 9>/run/investai-deploy.lock
flock -n 9 || exit 0

cd "$REPO_DIR"
git fetch origin "$BRANCH" --quiet
new_sha="$(git rev-parse "origin/$BRANCH")"
deployed_sha="$(cat "$DEPLOYED_SHA_FILE" 2>/dev/null || git rev-parse HEAD)"

# Build images one at a time with a capped Node heap: this VPS is small
# (a few GB of RAM) and parallel builds thrash it into swap.
build_image() {
  NODE_OPTIONS=--max-old-space-size=1024 docker compose build "$1" 2>&1 | tail -n 3
}

deploy_stack() {
  cd "$APP_DIR"
  bash scripts/ensure-certs.sh
  local images="$1"
  for image in $images; do
    build_image "$image"
  done
  # --profile monitoring starts the task-3 monitoring stack; it is a no-op
  # extra when the monitoring services did not change.
  docker compose --profile monitoring up -d --remove-orphans
  for i in $(seq 1 30); do
    if curl -fsS http://127.0.0.1/api/v1/health >/dev/null; then
      echo "$new_sha" > "$DEPLOYED_SHA_FILE"
      echo "deploy OK: $(git rev-parse --short HEAD)"
      return 0
    fi
    echo "waiting for healthcheck ($i/30)..."
    sleep 5
  done
  echo "healthcheck failed"
  docker compose logs --tail 40
  return 1
}

if [ "$new_sha" = "$deployed_sha" ]; then
  if curl -fsS http://127.0.0.1/api/v1/health >/dev/null 2>&1; then
    echo "up-to-date and healthy: $(git rev-parse --short HEAD)"
    exit 0
  fi
  cd "$APP_DIR"
  # Cheap recovery first: containers may just be stopped/restarted, no rebuild.
  docker compose --profile monitoring up -d --remove-orphans 2>&1 | tail -n 2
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
  deploy_stack "api web" || exit 1
  exit 0
fi

if ! git diff --name-only "$deployed_sha" "$new_sha" | grep -q '^task-31/'; then
  echo "task-31 unchanged; fast-forwarding repo only to $(git rev-parse --short "$new_sha")"
  git checkout -q -B "$BRANCH" "$new_sha"
  exit 0
fi

# Rebuilding images takes far more RAM than this VPS has; do it only when the
# api/web/package sources actually changed. Mobile/docs/scripts changes just
# need a container restart.
deploy_files="$(git diff --name-only "$deployed_sha" "$new_sha" | grep '^task-31/' || true)"
api_changed="$(printf '%s\n' "$deploy_files" | grep -E '^task-31/(apps/api/|packages/|docker-compose\.yml|infra/docker/api\.Dockerfile|\.dockerignore|package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|turbo\.json|infra/certs/)' || true)"
web_changed="$(printf '%s\n' "$deploy_files" | grep -E '^task-31/(apps/web/|packages/|docker-compose\.yml|infra/docker/web\.Dockerfile|infra/docker/web\.nginx\.conf|\.dockerignore|package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|turbo\.json)' || true)"
observer_changed="$(printf '%s\n' "$deploy_files" | grep -E '^task-31/(apps/observer/|infra/docker/observer\.Dockerfile)' || true)"
caddy_changed="$(printf '%s\n' "$deploy_files" | grep -E '^task-31/(infra/caddy/)' || true)"

echo "deploying $(git rev-parse --short "$new_sha") (deployed was $(git rev-parse --short "$deployed_sha"))..."
git checkout -q -B "$BRANCH" "$new_sha"

if [ -z "$api_changed" ] && [ -z "$web_changed" ] && [ -z "$observer_changed" ] && [ -z "$caddy_changed" ]; then
  echo "no image-relevant changes; restarting containers only"
  cd "$APP_DIR"
  docker compose --profile monitoring up -d --remove-orphans
  for i in $(seq 1 24); do
    if curl -fsS http://127.0.0.1/api/v1/health >/dev/null; then
      echo "$new_sha" > "$DEPLOYED_SHA_FILE"
      echo "deploy OK (no rebuild): $(git rev-parse --short HEAD)"
      exit 0
    fi
    echo "waiting for healthcheck ($i/24)..."
    sleep 5
  done
  echo "healthcheck failed after restart"
  docker compose logs --tail 40
  exit 1
fi

# Public monitoring images (prometheus, grafana, alertmanager, node-exporter)
# need no build; only workspace images are rebuilt when their sources change.
images=""
[ -n "$api_changed" ] && images="api"
[ -n "$web_changed" ] && images="$images web"
[ -n "$observer_changed" ] && images="$images observer"
[ -n "$caddy_changed" ] && images="$images caddy"

deploy_stack "$images" || exit 1
