# Мониторинг InvestAI (задание 3)

Стек мониторинга и AI-наблюдатель (InvestAI Observer) для VPS 2 CPU / 2 GB RAM / 15 GB NVMe.
Тяжёлые системы (Langfuse, cAdvisor, Sentry) намеренно не используются — только
Prometheus + Grafana + Alertmanager + Node Exporter + Observer.

## Архитектура

```
┌────────────┐  scrape 30s   ┌──────────────┐  rules   ┌──────────────┐  webhook  ┌──────────┐
│ api        │◄──────────────│ Prometheus   │─────────►│ Alertmanager │──────────►│ Observer │
│ (metrics)  │               │ 7d / 2GB     │          │              │           │  :9101   │──► Telegram
└────────────┘               └──────▲───────┘          └──────────────┘           └────▲─────┘
┌────────────┐  scrape 30s          │                                                  │
│ node-      │◄─────────────────────┘             ┌──────────────┐  queries  ┌───────────┘
│ exporter   │                                    │ Observer     │◄──────────┘
└────────────┘   ┌──────────────┐  /grafana/*     │ summary loop │
                 │ Grafana      │◄─── Caddy ──────│ (30 мин)     │
                 │ 3 дашборда   │  basic auth     └──────────────┘
                 └──────▲───────┘
                        │ SQL (метаданные телеметрии)
                 ┌──────┴───────┐
                 │ PostgreSQL   │  ai_request / ai_model_call / tool_call_log / rag_search_log
                 └──────────────┘
```

- **Prometheus** (образ `prom/prometheus:v2.53.5`) — сбор метрик с интервалом 30 с,
  retention: 7 дней **и** не более 2 GB TSDB (`--storage.tsdb.retention.time=7d`,
  `--storage.tsdb.retention.size=2GB`). Лимит памяти контейнера: 512 MB.
  Порт наружу не публикуется.
- **Node Exporter** (`v1.8.2`) — метрики хоста (RAM, диск, CPU). Лимит: 64 MB,
  наружу не публикуется.
- **Alertmanager** (`v0.27.0`) — группировка алертов и доставка в Observer по
  webhook. Лимит: 128 MB, наружу не публикуется.
- **Grafana** (`11.3.2`) — дашборды, доступ **только** через Caddy на `/grafana/`
  с basic-auth (bcrypt-хэш задаётся в `.env`, см. ниже). Лимит: 320 MB.
  Ровно три дашборда из задания, провижинятся автоматически:
  1. **InvestAI Overview** — up-статусы, HTTP rps/5xx, p95-латентность, RAM/диск VPS, активные алерты;
  2. **InvestAI AI Economics** — расход ₽/день по моделям, токены (вход/выход/кэш) за 24ч, расход за 30 дней, таблица последних ИИ-вызовов из PostgreSQL;
  3. **InvestAI Agent & Tools** — обращения к агенту, итерации цикла, вызовы инструментов по именам/статусам, p95 инструментов, RAG-поиски, латентность моделей.
- **Observer** (`apps/observer`, лимит 256 MB) — лёгкий Node-сервис без фреймворка:
  - каждые `OBSERVER_INTERVAL_MINUTES` (по умолчанию 30) запрашивает Prometheus
    (`/api/v1/query`) и отправляет компактную сводку в Telegram (API-трафик,
    RAM/диск, вызовы моделей/токены/расход за 24ч и 30д, предупреждение при
    достижении 80%/100% дневного лимита `OBSERVER_DAILY_BUDGET_RUB`);
  - принимает webhook Alertmanager на `POST /alerts` (опциональный
    `Authorization: Bearer OBSERVER_WEBHOOK_TOKEN`), дедуплицирует по
    fingerprint и пересылает в Telegram, включая `resolved`;
  - отдаёт собственные метрики на `:9101/metrics` (job `observer` в Prometheus)
    и health-check `:9101/healthz`.

Postgres-экспортер-контейнер не заведён (экономия RAM): таблицы телеметрии
смотрятся дашбордом AI Economics через встроенный Grafana PostgreSQL datasource.

## Метрики API

Эндпоинт: `GET /api/v1/metrics` (Prometheus exposition, формат text/plain).
Низкокардинальные лейблы: модель, тип вызова, имя инструмента, статус, шаблон
роута. Никогда: requestId, userId, содержимое запросов.

| Метрика | Тип | Смысл |
|---|---|---|
| `http_requests_total{endpoint,method,status}` | counter | HTTP-запросы по шаблону роута |
| `http_request_duration_seconds{endpoint,method}` | histogram | латентность HTTP |
| `ai_model_calls_total{model,callType,status}` | counter | вызовы моделей/эмбеддингов |
| `ai_tokens_total{model,callType,direction}` | counter | токены: input/output/cached |
| `ai_cost_rub_total{model,callType}` | counter | расход в ₽ (только успешные оценённые вызовы) |
| `ai_latency_seconds{model,callType}` | histogram | латентность вызовов моделей |
| `ai_errors_total{model,callType,errorType}` | counter | ошибки ИИ по грубым типам |
| `agent_tool_calls_total{tool,status}` | counter | вызовы инструментов агента |
| `agent_tool_duration_seconds{tool}` | histogram | длительность инструментов |
| `agent_iterations_total` | counter | итерации цикла агента |
| `agent_requests_total{status}` | counter | завершённые обращения к агенту |
| `rag_searches_total{status}` / `rag_search_duration_seconds` | counter/histogram | RAG-поиски |
| `investai_process_*` | default | process-метрики Node (prom-client default, префикс) |

## Телеметрия в PostgreSQL

Таблицы (миграция `20261219010000_ai_telemetry`):

- `ai_request` — агрегат одного ИИ-запроса (source, callType, статус, суммарные латентность/стоимость, счётчики вызовов);
- `ai_model_call` — каждый вызов модели/эмбеддинга: модель, токены, стоимость, латентность, attempt, agentIteration;
- `tool_call_log` — расширен полями `ai_request_id`, `status`, `error_type` (структура заданий 1–2 сохранена);
- `rag_search_log` — векторные поиски: длительность, латентность эмбеддинга, число чанков, объём контекста;
- `model_pricing` — тарифы (₽ за 1M токенов, даты вступления в силу, источник).

**Приватность:** в телеметрии только метаданные (id, модели, токены, стоимость,
латентности, статусы, имена инструментов, source, requestId). Промпты, ответы,
содержимое портфеля и пользовательские данные не логируются и не хранятся.

## Стоимость ИИ (PricingService)

- тарифы загружаются из `model_pricing` (свежая строка с `effective_from <= now`,
  кэш 60 с); файл с ценами задаётся `AI_PRICING_FILE` и засеивается при старте
  API (`infra/docker/api-entrypoint.sh`), шаблон — `infra/pricing.example.json`;
- если провайдер вернул фактическую стоимость — используется она;
- если тарифа нет — `cost_status="unknown"`, стоимость `NULL`. Подставлять ноль
  или выдуманную цену запрещено политикой задания;
- стоимость фиксируется на момент вызова; задним числом не пересчитывается.

Заполнение реальных тарифов: отредактируйте JSON по образцу
`infra/pricing.example.json` (ключи `model`, `provider`, `priceInputPer1M`,
`priceOutputPer1M`, `priceCachedPer1M`, `priceEmbeddingPer1M`, `effectiveFrom`,
`source`) и перезапустите контейнер API (сид идемпотентен, upsert по паре
`model + effectiveFrom`).

## Алерты

Правила: `infra/prometheus/alerts.yml`. Доставка: Alertmanager → Observer → Telegram.

| Алерт | Условие | For | Severity |
|---|---|---|---|
| `ApiDown` | `up{job="investai-api"} == 0` | 2m | critical |
| `ApiHighErrorRate` | доля 5xx > 5% за 5m | 5m | critical |
| `ApiHighLatency` | p95 > 5s | 10m | warning |
| `PrometheusTargetDown` | `up == 0` (любая цель) | 5m | warning |
| `AiErrorRateHigh` | `increase(ai_errors_total[30m]) > 10` | — | warning |
| `AgentToolErrors` | `increase(agent_tool_calls_total{status="error"}[30m]) > 5` | — | warning |
| `HostMemoryPressure` | RAM > 85% | 10m | critical |
| `HostDiskPressure` | диск `/` > 90% | 15m | critical |

Группировка Alertmanager: `group_by [alertname, instance]`, `group_wait 30s`,
`group_interval 5m`, `repeat_interval 4h` (1h для critical), `send_resolved: true`.

## Запуск

Мониторинг живёт в docker compose **profile `monitoring`** — базовый стек
(db/api/web/caddy) запускается и без него:

```bash
# всё, включая мониторинг
docker compose --profile monitoring up -d --remove-orphans
# состояние
docker compose --profile monitoring ps
```

Деплой (`scripts/deploy.sh`, GitHub Actions `.github/workflows/deploy.yml`,
пулл-деплой `scripts/vps-pull-deploy.sh`) уже использует `--profile monitoring`.

Подготовка VPS: `scripts/bootstrap-vps.sh` создаёт swap 2 GB и выставляет
`vm.swappiness=10` (идемпотентно, persisted в `/etc/sysctl.conf`).

### Переменные окружения (`.env`)

| Переменная | Назначение |
|---|---|
| `GRAFANA_ADMIN_USER` / `GRAFANA_ADMIN_PASSWORD` | админ Grafana |
| `GRAFANA_BASIC_AUTH` | basic-auth Caddy для `/grafana/*`, формат `user bcrypt-хэш`. Хэш: `npx -y -p bcryptjs node -e "console.log(require('bcryptjs').hashSync('ПАРОЛЬ',10))"` |
| `GRAFANA_ROOT_URL` | публичный URL Grafana для редиректов (например `https://ваш-домен/grafana/`) |
| `OBSERVER_TELEGRAM_BOT_TOKEN` / `OBSERVER_TELEGRAM_CHAT_ID` | куда слать сводки и алерты |
| `OBSERVER_INTERVAL_MINUTES` | период сводок (по умолчанию 30) |
| `OBSERVER_DAILY_BUDGET_RUB` | дневной лимит расхода ИИ в ₽ для предупреждения (0 = выключено) |
| `OBSERVER_WEBHOOK_TOKEN` | shared secret для webhook Alertmanager |
| `OBSERVER_LOG_LEVEL` | debug/info/warn/error |
| `AI_PRICING_FILE` | файл тарифов для сида цен |

Дефолтные `GRAFANA_ADMIN_PASSWORD=admin` и пароль из дефолтного
`GRAFANA_BASIC_AUTH` — только для первого запуска; перед боевым деплоем задайте
свои значения в `.env` на VPS.

## Лимиты ресурсов и ротация логов

| Сервис | mem_limit |
|---|---|
| prometheus | 512m |
| grafana | 320m |
| alertmanager | 128m |
| node-exporter | 64m |
| observer | 256m |

Все контейнеры пишут логи через `json-file` с ротацией `max-size 10m`,
`max-file 3` (якорь `x-logging` в `docker-compose.yml`), чтобы журнал Docker не
съел NVMe-диск.

PostgreSQL: `shared_buffers=128MB`, `max_connections=20` (+`effective_cache_size=384MB`).

## Базлайн и потребление ресурсов (фактический замер на VPS)

Замер выполнен на VPS 2 vCPU / 2 GB RAM (`free -m`, `df -h /`,
`docker stats --no-stream`): базлайн — 2026-12-19 15:19 UTC (профиль мониторинга
ещё не поднят), «после» — 2026-12-19 15:48 UTC (весь стек мониторинга работает,
скрейпы идут, ошибок нет, ни один контейнер не был OOM-убит).

| Показатель | Базлайн (до мониторинга) | После включения мониторинга |
|---|---|---|
| RAM used, MB | 696 | 816 (+120 на весь стек мониторинга) |
| RAM available, MB | 1221 | 1101 |
| Swap used, MB | 11 | 9 |
| Диск корневого раздела | 86% (2.0G свободно) | 77% (3.2G свободно) |

Контейнеры мониторинга (`docker stats`, лимит / факт):

| Сервис | mem_limit | Факт |
|---|---|---|
| grafana | 320 MB | 175 MB (55%) — самый прожорливый, следить при росте |
| prometheus | 512 MB | 87 MB (17%); TSDB на момент замера 140 KB |
| alertmanager | 128 MB | 27 MB (21%) |
| node-exporter | 64 MB | 13 MB (20%) |
| observer | 256 MB | 16 MB (6%) |

Критерий задания «свободно не менее 15% RAM» выполняется с запасом:
available ≈ 57% от 1918 MB после включения мониторинга. Дополнительный запас —
снижение `OBSERVER_INTERVAL_MINUTES`/retention Prometheus, если TSDB вырастет
к лимиту 7 дней.

## Проверка работоспособности после деплоя

```bash
# метрики API
curl -s http://127.0.0.1/api/v1/metrics | head -5
# Prometheus цели
docker compose --profile monitoring exec prometheus wget -qO- 'http://localhost:9090/api/v1/targets' | head -c 500
# Observer
docker compose --profile monitoring exec observer wget -qO- http://127.0.0.1:9101/healthz
# Grafana через Caddy (логин/пароль из GRAFANA_BASIC_AUTH)
curl -sI http://127.0.0.1/grafana/api/health -u admin:admin
# сводка в Telegram приходит через OBSERVER_INTERVAL_MINUTES после старта Observer
docker compose --profile monitoring logs observer --tail 20
```
