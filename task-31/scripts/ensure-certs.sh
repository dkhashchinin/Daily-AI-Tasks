#!/usr/bin/env bash
# Idempotently builds the Russian Trusted CA bundle used by the api container
# (NODE_EXTRA_CA_CERTS) when TLS endpoints (e.g. T-Invest) are signed by the
# Russian national CA, absent from standard CA stores.
# Disable by setting RU_CA_BUNDLE=false in .env.
set -euo pipefail

if [ "${RU_CA_BUNDLE:-}" = "false" ]; then
  echo "RU CA disabled (RU_CA_BUNDLE=false)"
  exit 0
fi

CERT_DIR="$(cd "$(dirname "$0")/.." && pwd)/infra/certs"
CERT_FILE="$CERT_DIR/russian-ca.crt"

if [ -s "$CERT_FILE" ] && [ "$(grep -c 'BEGIN CERTIFICATE' "$CERT_FILE" || true)" -ge 2 ]; then
  echo "RU CA bundle already present: $CERT_FILE"
  exit 0
fi

mkdir -p "$CERT_DIR"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -fsSL -o "$tmp/root.pem" https://gu-st.ru/content/lending/russian_trusted_root_ca_pem.crt
curl -fsSL -o "$tmp/sub.pem" https://gu-st.ru/content/lending/russian_trusted_sub_ca_pem.crt

: > "$CERT_FILE"
for f in "$tmp/root.pem" "$tmp/sub.pem"; do
  cat "$f" >> "$CERT_FILE"
  echo >> "$CERT_FILE"
done
echo "RU CA bundle written: $CERT_FILE ($(grep -c 'BEGIN CERTIFICATE' "$CERT_FILE") certs)"
