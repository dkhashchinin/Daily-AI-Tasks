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

**Результат**: (заполняется после прогона на VPS)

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

**Результат**: (заполняется после прогона на VPS)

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

**Результат**: (заполняется после прогона на VPS)

## Сценарий D: возврат в норму → resolved-уведомление

**Шаги**: вернуть `AI_TEST_FAILURE_MODE=off`, дождаться resolve алертов
(или руками отправить resolved-вебхук через Alertmanager API).

**Ожидание**:
- алерты переходят в resolved, Alertmanager шлёт resolved → Observer
  отправляет «✅ Алерт устранён: ...» в Telegram;
- в `MonitoringIncident` запись получает `status=resolved`,
  `endedAt`, `resolvedNotifiedAt`;
- повторная доставка того же вебхука дедуплицируется.

**Результат**: (заполняется после прогона на VPS)

## Сценарий E: бюджет

**Шаги**: задать маленький `AI_DAILY_BUDGET_RUB` (например, `0.05`), чтобы
доля расходов превысила 80% и 100%.

**Ожидание**:
- в течение 5 минут Observer присылает «🟠 Предупреждение по бюджету...»
  и затем «🔴 Бюджет AI исчерпан...» (по разу на уровень в сутки);
- в `MonitoringIncident` появляются записи `type=budget`;
- `/budget` показывает процент расхода.

**Результат**: (заполняется после прогона на VPS)

## Сценарий F: безопасность Telegram-бота

**Шаги**: отправить команду боту с постороннего Telegram-аккаунта
(не из `TELEGRAM_ALLOWED_USER_IDS`).

**Ожидание**: бот отвечает «⛔ Доступ к наблюдению не разрешён...», ни один
инструмент/команда не выполняется; в логах Observer — предупреждение
`unauthorized user`.

**Результат**: (заполняется после прогона на VPS)
