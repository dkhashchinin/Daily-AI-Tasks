# Observer: AI-агент наблюдения (задание 3)

`apps/observer` — отдельный Node-сервис, который смотрит за InvestAI и
разговаривает в Telegram. Работает в Docker-сети `monitoring` и не имеет
публичного порта (только `:9101` внутри сети для `/metrics`, `/healthz` и
вебхука Alertmanager).

## Что умеет

1. **Периодические сводки** — каждые `OBSERVER_INTERVAL_MINUTES` (по умолчанию
   30) шлёт в Telegram краткую сводку здоровья (Prometheus-запросы).
2. **Пересылка алертов** — Alertmanager шлёт вебхуки на `POST /alerts`
   (`{"alerts":[...]}`), Observer дедуплицирует по fingerprint и пересылает
   текст алерта; записывает инциденты в таблицу `MonitoringIncident` и
   отправляет resolved-уведомления.
3. **Бюджет-чекер** — каждые 5 минут спрашивает Internal Monitoring API о
   тратах за 24 часа; при `AI_BUDGET_WARNING_PERCENT` (80%) — предупреждение,
   при 100% — критическое сообщение; один раз на уровень в сутки, с записью
   инцидента.
4. **Telegram-бот (polling)** — команды и свободные вопросы
   (только для `TELEGRAM_ALLOWED_USER_IDS`).
5. **Расписания** — дневной отчёт в `OBSERVER_DAILY_REPORT_TIME` (09:00) и
   недельный в `OBSERVER_WEEKLY_REPORT_DAY` 09:15 по `OBSERVER_TIMEZONE`.

## Команды бота

| Команда | Что отвечает |
|---|---|
| `/start`, `/help` | инструкция |
| `/status` | состояние API, сервера, долю ошибок |
| `/report` | полный дневной отчёт (24ч + 7д) |
| `/today` | сводка за 24 часа |
| `/week` | сводка за 7 дней с сравнением |
| `/cost` | затраты на AI |
| `/budget` | состояние бюджета |
| `/errors` | ошибки AI по типам |
| `/slow` | латентности (avg/p50/p95) |
| `/expensive` | топ-10 дорогих запросов |
| `/tools` | статистика инструментов агента |
| `/server` | CPU/RAM/диск/load |

Свободный текст (не команда) уходит в **агентный цикл**: модель
(`AI_OBSERVER_MODEL`, OpenAI-совместимый tool calling) может вызвать до 10
инструментов и отвечает по-русски с конкретными цифрами.

## Инструменты агента (только чтение)

Все инструменты — тонкие обёртки над Internal Monitoring API
(`GET /internal/monitoring/*` с заголовком `X-Monitoring-Secret`):

`api_health`, `ai_usage`, `ai_costs`, `latency_stats`, `error_stats`,
`tool_stats`, `top_requests`, `request_trace`, `compare_metrics`,
`server_metrics`.

Запрещено (и отсутствует в коде): изменение конфигурации, перезапуск
контейнеров, shell, запись в продуктовые таблицы. Observer пишет ровно в одну
таблицу — `MonitoringIncident` — через raw SQL.

## Выбор модели Observer

См. `docs/model-selection.md` — модель задаётся только через
`AI_OBSERVER_MODEL`, поведение при недоступности AI: команда «свободный
вопрос» отвечает ошибкой, команды и алерты продолжают работать.

## Переменные окружения

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `OBSERVER_PROM_URL` | `http://prometheus:9090` | Prometheus для сводок |
| `TELEGRAM_BOT_TOKEN` (или `OBSERVER_TELEGRAM_BOT_TOKEN`) | — | токен бота |
| `TELEGRAM_REPORT_CHAT_ID` (или `OBSERVER_TELEGRAM_CHAT_ID`) | — | чат для сводок/алертов |
| `TELEGRAM_ALLOWED_USER_IDS` | — | id пользователей бота (обязательно для polling) |
| `OBSERVER_INTERVAL_MINUTES` | `30` | периодичность сводок |
| `AI_DAILY_BUDGET_RUB` (или `OBSERVER_DAILY_BUDGET_RUB`) | `0` | дневной бюджет; 0 = выключено |
| `AI_BUDGET_WARNING_PERCENT` | `80` | уровень предупреждения |
| `OBSERVER_DAILY_REPORT_TIME` | `09:00` | время дневного отчёта |
| `OBSERVER_WEEKLY_REPORT_DAY` | `mon` | день недельного отчёта |
| `OBSERVER_TIMEZONE` | `Europe/Moscow` | часовой пояс расписаний |
| `AI_OBSERVER_MODEL` | — | модель агента (пусто = свободные вопросы выключены) |
| `OBSERVER_AGENT_MAX_ITERATIONS` | `6` | итераций агентного цикла |
| `MONITORING_API_URL` | `http://api:3000` | адрес API |
| `MONITORING_API_SECRET` | — | секрет Internal Monitoring API |
| `DATABASE_URL` | — | DSN для записи `MonitoringIncident` |
| `OBSERVER_WEBHOOK_TOKEN` | — | Bearer-токен вебхука Alertmanager |
| `OBSERVER_PORT` | `9101` | внутренний HTTP-порт |
| `OBSERVER_LOG_LEVEL` | `info` | уровень логов |

Метрики Observer (`/metrics`, Prometheus job `observer`):
`observer_summaries_sent_total{status}`, `observer_telegram_messages_total{status}`,
`observer_alert_events_total{status}`.

## Ограничения Telegram на хостинге

Хостинг VPS блокирует Telegram DC1 (`149.154.166.x`); в `docker-compose.yml`
для observer закреплён рабочий DC2 через `extra_hosts:
api.telegram.org:149.154.167.220`.
