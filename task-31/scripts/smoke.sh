#!/usr/bin/env bash
# Smoke tests against a running InvestAI stack (default: http://localhost).
# Usage: BASE_URL=http://localhost bash scripts/smoke.sh
set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost}"
FAILED=0

check() {
  local name="$1" url="$2" expect="$3"
  local status
  status="$(curl -s -o /dev/null -w '%{http_code}' "$url")" || status="000"
  if [ "$status" = "$expect" ]; then
    echo "PASS  $name ($url -> $status)"
  else
    echo "FAIL  $name ($url -> $status, expected $expect)"
    FAILED=1
  fi
}

json_field() {
  curl -fsS "$1" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const j=JSON.parse(d);const v=$2;console.log(v)})" 2>/dev/null || echo "PARSE_ERROR"
}

check "api health" "$BASE_URL/api/v1/health" "200"
check "portfolio" "$BASE_URL/api/v1/portfolio" "200"
check "web app" "$BASE_URL/" "200"

POSITIONS="$(json_field "$BASE_URL/api/v1/portfolio" "j.summary.positionsCount")"
if [ "$POSITIONS" -gt 0 ] 2>/dev/null; then
  echo "PASS  portfolio has $POSITIONS positions"
else
  echo "FAIL  portfolio has no positions ($POSITIONS)"
  FAILED=1
fi

ANALYSIS_STATUS="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE_URL/api/v1/ai/portfolio-analysis" -H 'Content-Type: application/json' -d '{}')"
case "$ANALYSIS_STATUS" in
  200)
    echo "PASS  ai analysis returns 200"
    ;;
  503|504)
    echo "WARN  ai analysis returns $ANALYSIS_STATUS (AI provider not configured - expected without credentials)"
    ;;
  *)
    echo "FAIL  ai analysis unexpected status $ANALYSIS_STATUS"
    FAILED=1
    ;;
esac

AGENT_STATUS="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE_URL/api/v1/agent/chat" -H 'Content-Type: application/json' -d '{"message":"тест"}')"
case "$AGENT_STATUS" in
  200)
    echo "PASS  agent chat returns 200"
    ;;
  503|504)
    echo "WARN  agent chat returns $AGENT_STATUS (AI/DB not configured - expected without credentials)"
    ;;
  *)
    echo "FAIL  agent chat unexpected status $AGENT_STATUS"
    FAILED=1
    ;;
esac

for endpoint in watchlist notes alerts; do
  LISTS_STATUS="$(curl -s -o /dev/null -w '%{http_code}' "$BASE_URL/api/v1/$endpoint")"
  case "$LISTS_STATUS" in
    200)
      echo "PASS  $endpoint returns 200"
      ;;
    503)
      echo "WARN  $endpoint returns 503 (DB not configured)"
      ;;
    *)
      echo "FAIL  $endpoint unexpected status $LISTS_STATUS"
      FAILED=1
      ;;
  esac
done

if [ "$FAILED" -ne 0 ]; then
  echo "Smoke tests FAILED"
  exit 1
fi
echo "All smoke tests passed"
