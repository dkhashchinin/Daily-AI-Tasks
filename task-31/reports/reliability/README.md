# Reliability results (task 4)

Выполнено на VPS 2026-12-19 против deploy 351ce49:

- `reliability.json` / `reliability.md` — нормальный режим: burst (10
  параллельных одинаковых) → 2×200 + 8×429 по per-user concurrent лимиту;
  sustained (20 подряд без пауз) → 429 по минутному окну; queue (12
  параллельных разных) → лишние отброшены (max латентность 30 мс). Ни одного
  5xx — лимиты и очередь отрабатывают штатно.
- `../reliability-outage/` — режим `AI_TEST_FAILURE_MODE=provider_unavailable`
  (на время прогона минутный/часовой лимиты пользователя временно подняты,
  чтобы outage-фаза дошла до провайдера): LLM-зависимые запросы возвращают
  структурированную ошибку (500 на этом deploy; после фикса маппинга
  `AGENT_LLM_PROVIDER_UNAVAILABLE` — 503 `AGENT_UNAVAILABLE`), фаза outage
  `graceful: true`, ни одного фейкового 200; direct-роут продолжает отвечать
  200 без модели. Состояния breaker'ов в e2e-прогоне не задействованы: тестовый
  режим перехватывает вызов до шлюза — механика breaker/retry/fallback покрыта
  юнит-тестами `apps/api/test/gateway-breaker.spec.ts`.

После outage-прогона переменная `AI_TEST_FAILURE_MODE` убрана, API
перезапущен, health проверен.
