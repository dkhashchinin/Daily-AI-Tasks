#!/usr/bin/env bash
# Installs a systemd timer that runs scripts/vps-pull-deploy.sh every 2
# minutes, so pushes to the master branch land on the VPS automatically.
# Run once on the VPS with the repo cloned at /opt/daily-ai-tasks.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "run as root (sudo)"; exit 1
fi

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
UNIT=/etc/systemd/system/investai-deploy.service
TIMER=/etc/systemd/system/investai-deploy.timer

cat > "$UNIT" <<EOF
[Unit]
Description=InvestAI pull-to-deploy from GitHub (task-31)

[Service]
Type=oneshot
ExecStart=$APP_DIR/scripts/vps-pull-deploy.sh
EOF

cat > "$TIMER" <<EOF
[Unit]
Description=Run InvestAI pull-deploy every 2 minutes

[Timer]
OnBootSec=90
OnUnitActiveSec=120
AccuracySec=15

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now investai-deploy.timer
echo "Timer installed and active: $(systemctl is-active investai-deploy.timer)"
echo "Check logs with: journalctl -u investai-deploy.service -f"
