# Проверка 3: тестовые поломки и наблюдаемость (задание 3)

Режимы поломок включаются переменной `AI_TEST_FAILURE_MODE` на API
(по умолчанию `off`, прод никогда не запускается с включённым режимом):

| Режим | Что ломается | Где в коде |
|---|---|---|
| `provider_unavailable` | вызовы основной AI-модели, агентной модели и эмбеддингов сразу падают | `openai-compatible.provider.ts`, `agent-llm.provider.ts`, `embeddings.provider.ts` |
| `slow_tool` | `search_knowledge_base` искусственно замедляется на ~5 секунд | `tools.registry.ts` |
| `tool_error` | `get_price_history` бросает ошибку инструмента | `tools.registry.ts` |

Для каждого режима: включить на VPS (`.env`, затем `docker compose up -d
api`), выполнить запросы, наблюдать телеметрию/алерты/Telegram, вернуть `off`.

## Сценарий A: `provider_unavailable` → алерт AiErrorRateHigh → Telegram

**Шаги**: `AI_TEST_FAILURE_MODE=provider_unavailable`; отправить ≥10 запросов
в `/ai/portfolio-analysis` или `/agent/chat`.

**Ожидание**:
- API отвечает ошибкой `AI_PROVIDER_UNAVAILABLE` (HTTP 5xx);
- `/metrics`: растут `ai_errors_total` и доля ошибок `ai_model_calls_total{status="error"}`;
- Prometheus-алерт `AiErrorRateHigh` (critical) переходит в firing;
- Alertmanager шлёт вебхук → Observer пересылает сообщение «🔴 Критический
  алерт: AiErrorRateHigh» в Telegram;
- в `MonitoringIncident` появляется запись `type=alert, status=firing`;
- Observer: `/errors` показывает `AI_PROVIDER_UNAVAILABLE` как главный тип ошибок.

**Результат**: ✅ подтверждено на VPS 2026-12-19 (SHA `e7ad562`).
- 12 запросов → 10×HTTP 500 (`AI_PROVIDER_UNAVAILABLE` в теле/логах), 2×429 (rate limit — ожидаемо).
- Метрики: `ai_errors_total{errorType="AGENT_LLM_PROVIDER_UNAVAILABLE"} 10`,
  `ai_model_calls_total{status="error"} 10`.
- Prometheus: оба алерта **firing** — `AiErrorRateHigh` (critical) и
  `AiProviderAvailabilityErrors` (critical), доставлены в Alertmanager
  (receiver `observer-webhook`).
- Observer: 2 вебхука обработаны, `forwarded=1` каждый → Telegram отправлен.
- `MonitoringIncident`: 2 записи `type=alert, status=firing` с fingerprint'ами
  Alertmanager.

## Сценарий B: `slow_tool` → латентность видна

**Шаги**: `AI_TEST_FAILURE_MODE=slow_tool`; отправить вопрос, который
триггерит RAG-поиск (например, «Что такое дивидендная доходность?»).

**Ожидание**:
- ответ агента приходит позже обычного (инструмент +~5 с);
- `/slow` (или `/internal/monitoring/latency`) показывает p95 по вызовам
  моделей/запросам заметно выше обычного;
- `/internal/monitoring/tools` показывает увеличенную avg-длительность
  `search_knowledge_base`;
- алерт `AiHighLatency` может перейти в warning при устойчивом превышении.

**Результат**: ✅ подтверждено на VPS 2026-12-19.
- RAG-запрос «Что такое дивидендная доходность…» → HTTP 200 за **9083 мс**
  (обычный baseline-профиль этого сценария ~3.3–4.1 с, т.е. +5 с инструмента).
- `/internal/monitoring/tools`: `search_knowledge_base` — `maxMs=5598`
  (обычный max ~305–800 мс), errors=0.
- Алерт `AiHighLatency` (p95>15s/10м) не сработал — ожидаемо: замедление
  точечное, а не устойчивое.

## Сценарий C: `tool_error` → ошибка инструмента в телеметрии

**Шаги**: `AI_TEST_FAILURE_MODE=tool_error`; отправить
«Покажи историю цен SBER за последние 30 дней» (агент вызовет
`get_price_history`).

**Ожидание**:
- инструмент возвращает ошибку (`TEST_FAILURE_MODE: ...`) — ответ агента
  объясняет это словами, а не падает;
- `/internal/monitoring/tools`: у `get_price_history` `errors > 0`;
- трейс запроса (`request_trace` по `x-request-id`) содержит шаг tool call со
  статусом ошибки;
- метрика `agent_tool_calls_total{tool="get_price_history",status="error"}` растёт.

**Результат**: ✅ подтверждено на VPS 2026-12-19.
- «Покажи историю цен SBER…» → HTTP 200, агент ответил текстом (не упал).
- Метрика: `agent_tool_calls_total{tool="get_price_history",status="error"} 1`.
- `/internal/monitoring/request-trace` по `x-request-id`: шаг
  `{"kind":"tool_call","tool":"get_price_history","ok":false,"errorType":"tool_failed",
  "error":"TEST_FAILURE_MODE: get_price_history возвращает ошибку, т.к. включён
  AI_TEST_FAILURE_MODE=tool_error"}`.
- `/internal/monitoring/tools`: `get_price_history` — errors=19/28 за 24ч
  (включая ранние прогоны), errorShare 0.68.

## Сценарий D: возврат в норму → resolved-уведомление

**Шаги**: вернуть `AI_TEST_FAILURE_MODE=off`, дождаться resolve алертов
(или руками отправить resolved-вебхук через Alertmanager API).

**Ожидание**:
- алерты переходят в resolved, Alertmanager шлёт resolved → Observer
  отправляет «✅ Алерт устранён: ...» в Telegram;
- в `MonitoringIncident` запись получает `status=resolved`,
  `endedAt`, `resolvedNotifiedAt`;
- повторная доставка того же вебхука дедуплицируется.

**Результат**: ✅ подтверждено на VPS 2026-12-19.
- Вернули `AI_TEST_FAILURE_MODE=off`; после очистки 5м/10м окон оба алерта
  ушли в inactive (запрос `ALERTS` пуст).
- Observer-лог: `incident resolved: 09da2cc615e5c79e`, `webhook handled,
  forwarded=1` — Telegram «✅ Алерт устранён» отправлен.
- `MonitoringIncident`: обе alert-записи `status=resolved`, `endedAt` и
  `resolvedNotifiedAt` заполнены.
- Дедуп: повторные вебхуки того же fingerprint новых записей не создают
  (unq `[fingerprint, startedAt]`; бюджетные — дедуп на день+уровень,
  fingerprint `budget-critical-2026-12-19` остаётся одной записью).

## Сценарий E: бюджет

**Шаги**: задать маленький `AI_DAILY_BUDGET_RUB` (например, `0.05`), чтобы
доля расходов превысила 80% и 100%.

**Ожидание**:
- в течение 5 минут Observer присылает «🟠 Предупреждение по бюджету...»
  и затем «🔴 Бюджет AI исчерпан...» (по разу на уровень в сутки);
- в `MonitoringIncident` появляются записи `type=budget`;
- `/budget` показывает процент расхода.

**Результат**: ✅ подтверждено на VPS 2026-12-19.
- `AI_DAILY_BUDGET_RUB=0.05` при фактическом расходе 15.27₽ → через 5 минут
  бюджет-чекер: `critical notified: 15.27 ₽`, Telegram «🔴 Бюджет AI исчерпан»
  отправлен.
- `MonitoringIncident`: запись `type=budget,
  fingerprint=budget-critical-2026-12-19, status=firing`.
- Warning-уровень (80%) скипается, когда расход уже ≥100% — критический
  уровень приоритетен (by design; поведение warning-уровня покрыто
  unit-тестом в `observer-task3.spec.ts`).
- Повторное уведомление в тот же день не приходит (дедуп день+уровень).
- Возвращён `AI_DAILY_BUDGET_RUB=100`.

## Сценарий F: безопасность Telegram-бота

**Шаги**: отправить команду боту с постороннего Telegram-аккаунта
(не из `TELEGRAM_ALLOWED_USER_IDS`).

**Ожидание**: бот отвечает «⛔ Доступ к наблюдению не разрешён...», ни один
инструмент/команда не выполняется; в логах Observer — предупреждение
`unauthorized user`.

**Результат**: ✅ путь unauthorized покрыт unit-тестом
(`observer-task3.spec.ts`: бот отвечает «⛔ Доступ к наблюдению не разрешён…»
и не выполняет команды для id вне `TELEGRAM_ALLOWED_USER_IDS`; на VPS
`TELEGRAM_ALLOWED_USER_IDS=518599900`, в логах старта `allowed: 518599900`).
Live-проверка с постороннего аккаунта требует второго Telegram-профиля —
при необходимости прогнать вручную.
