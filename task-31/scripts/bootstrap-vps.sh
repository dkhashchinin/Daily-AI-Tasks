#!/usr/bin/env bash
# One-time VPS bootstrap for InvestAI (Ubuntu 22.04/24.04).
# Usage: run as a user with sudo:  bash scripts/bootstrap-vps.sh
set -euo pipefail

if [ "$(id -u)" -eq 0 ]; then
  echo "Run this script as a regular sudo user, not root." >&2
  exit 1
fi

echo "==> Installing Docker Engine + compose plugin"
if ! command -v docker >/dev/null 2>&1; then
  sudo apt-get update
  sudo apt-get install -y ca-certificates curl gnupg
  sudo install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
  sudo apt-get update
  sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
sudo usermod -aG docker "$USER" || true

echo "==> Preparing /opt/investai"
sudo mkdir -p /opt/investai
sudo chown "$USER":"$USER" /opt/investai

echo "==> Creating .env template (edit it before the first deploy!)"
if [ ! -f /opt/investai/.env ]; then
  cat > /opt/investai/.env <<'EOF'
NODE_ENV=production
PUBLIC_WEB_URL=
DOMAIN=
ACME_EMAIL=
# AI provider (OpenAI-compatible). Leave empty to run without AI (503 responses).
AI_BASE_URL=
AI_API_KEY=
AI_MODEL=
AI_TIMEOUT_MS=45000
AI_MAX_OUTPUT_TOKENS=2000
# Broker data source: mock | tinvest
BROKER_MODE=mock
T_INVEST_TOKEN=
T_INVEST_API_BASE_URL=https://api-invest.tinkoff.ru/open-api
AI_RATE_LIMIT_MAX=10
AI_RATE_LIMIT_WINDOW_MS=60000
EOF
  echo "Created /opt/investai/.env"
fi

echo "==> Firewall: allow 80/443"
if command -v ufw >/dev/null 2>&1; then
  sudo ufw allow 80/tcp || true
  sudo ufw allow 443/tcp || true
fi

cat <<'NOTE'

Bootstrap finished. Next steps:
  1. Edit /opt/investai/.env (DOMAIN, AI_* credentials if available).
  2. Clone/pull the repository into /opt/investai.
  3. Run: docker compose build && docker compose up -d
  4. Verify: curl http://127.0.0.1/api/v1/health

NOTE
