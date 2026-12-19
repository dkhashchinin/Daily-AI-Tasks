#!/usr/bin/env bash
# Deploy InvestAI to the VPS from a developer machine.
# Usage: VPS_HOST=203.0.113.10 VPS_USER=deploy bash scripts/deploy.sh
set -euo pipefail

VPS_HOST="${VPS_HOST:-${1:-}}"
VPS_USER="${VPS_USER:-${2:-}}"
REMOTE_DIR="${REMOTE_DIR:-/opt/investai}"

if [ -z "$VPS_HOST" ] || [ -z "$VPS_USER" ]; then
  echo "Usage: VPS_HOST=<host> VPS_USER=<user> bash scripts/deploy.sh" >&2
  exit 1
fi

SHA="$(git rev-parse HEAD)"
echo "==> Deploying commit $SHA to $VPS_USER@$VPS_HOST"

ssh "$VPS_USER@$VPS_HOST" "set -euo pipefail
  cd $REMOTE_DIR
  git fetch --all
  git checkout --force $SHA
  docker compose build
  # --profile monitoring starts the task-3 monitoring stack (Prometheus,
  # Grafana, Alertmanager, Node Exporter, Observer) alongside the base stack.
  docker compose --profile monitoring up -d --remove-orphans
"

echo "==> Waiting for healthcheck"
for i in $(seq 1 30); do
  if ssh "$VPS_USER@$VPS_HOST" "curl -fsS http://127.0.0.1/api/v1/health" > /dev/null 2>&1; then
    echo "==> Deploy OK: https://$VPS_HOST/api/v1/health is healthy"
    exit 0
  fi
  echo "waiting ($i/30)..."
  sleep 5
done

echo "!! Healthcheck failed after 150s" >&2
ssh "$VPS_USER@$VPS_HOST" "cd $REMOTE_DIR && docker compose logs --tail 50" >&2
exit 1
