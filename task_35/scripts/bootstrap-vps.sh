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

echo "==> Adding swap (docker builds need more than small VPS instances have)"
if [ ! -f /swapfile ]; then
  sudo fallocate -l 2G /swapfile || sudo dd if=/dev/zero of=/swapfile bs=1M count=2048
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null
  sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab > /dev/null
fi

# Task 3: with a monitoring stack on board, prefer not to swap often.
# Idempotent: only rewrites the setting when it differs from the target.
if [ "$(cat /proc/sys/vm/swappiness)" != "10" ]; then
  sudo sysctl -w vm.swappiness=10
  if grep -q '^vm.swappiness' /etc/sysctl.conf 2>/dev/null; then
    sudo sed -i 's/^vm.swappiness.*/vm.swappiness=10/' /etc/sysctl.conf
  else
    echo 'vm.swappiness=10' | sudo tee -a /etc/sysctl.conf > /dev/null
  fi
fi

echo "==> Trusting the Russian national CA (T-Invest API uses it)"
if [ ! -f infra/certs/russian-ca.crt ]; then
  sudo mkdir -p infra/certs
  curl -fsSLk https://gu-st.ru/content/lending/russian_trusted_root_ca_pem.crt -o /tmp/ru-root.crt
  curl -fsSLk https://gu-st.ru/content/lending/russian_trusted_sub_ca_pem.crt -o /tmp/ru-sub.crt
  cat /tmp/ru-root.crt /tmp/ru-sub.crt > infra/certs/russian-ca.crt
  rm -f /tmp/ru-root.crt /tmp/ru-sub.crt
fi
sudo cp infra/certs/russian-ca.crt /usr/local/share/ca-certificates/russian-ca.crt
sudo update-ca-certificates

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
# Broker data source: mock | sandbox | live
BROKER_MODE=mock
T_INVEST_TOKEN=
T_INVEST_API_BASE_URL=https://invest-public-api.tinkoff.ru/rest/
AI_RATE_LIMIT_MAX=10
AI_RATE_LIMIT_WINDOW_MS=60000
# --- Task 3 monitoring ---
# Grafana: served at /grafana/ behind Caddy basic auth. Set a REAL password
# and generate the bcrypt hash (see .env.example) before the first deploy!
GRAFANA_ADMIN_USER=admin
GRAFANA_ADMIN_PASSWORD=
GRAFANA_BASIC_AUTH=
GRAFANA_ROOT_URL=http://localhost/grafana/
# InvestAI Observer (Telegram summaries + Alertmanager forwarding).
OBSERVER_TELEGRAM_BOT_TOKEN=
OBSERVER_TELEGRAM_CHAT_ID=
OBSERVER_INTERVAL_MINUTES=30
OBSERVER_DAILY_BUDGET_RUB=0
OBSERVER_WEBHOOK_TOKEN=
OBSERVER_LOG_LEVEL=info
# AI model pricing for cost telemetry (file is mounted into the api container).
AI_PRICING_FILE=/app/infra/pricing.example.json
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
