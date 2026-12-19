# InvestAI — персональный AI-аналитик инвестиционного портфеля

Демонстрационный fullstack-проект: пользователь видит свой инвестиционный портфель,
получает структурированный разбор от языковой модели (через OpenAI-совместимый API)
и общается с AI-помощником (чат с инструментами, подтверждением изменяющих действий
и RAG-поиском по базе знаний на PostgreSQL + pgvector).
Все денежные расчёты выполняются на сервере детерминированным кодом (`@investai/finance`);
модель получает только готовые показатели и возвращает текстовые блоки строго заданной схемы.

> **Дисклеймер.** Проект демонстрационный, анализ носит информационный характер и не является
> индивидуальной инвестиционной рекомендацией.

## Состав монорепозитория

| Путь | Назначение |
|---|---|
| `apps/api` | NestJS REST API: health, портфель (mock/Т-Инвестиции), AI-анализ, AI-помощник (чат + 8 инструментов + подтверждение действий), списки пользователя, RAG на pgvector |
| `apps/web` | React + Vite + Tailwind веб-приложение (тёмная финтех-тема, русский UI, чат с помощником) |
| `apps/mobile` | React Native + Expo SDK 54 приложение (Android APK через EAS, тот же чат через единый api-client) |
| `packages/contracts` | Zod-схемы всех контрактов API + типы, единый источник правды |
| `packages/finance` | Чистые финансовые расчёты (целые минорные единицы, без IO) |
| `packages/api-client` | Единый HTTP-клиент для web и mobile (таймауты, Zod-валидация ответов) |
| `apps/api/prisma` | Prisma-схема и миграция (PostgreSQL + pgvector: чаты, pending-действия, списки, база знаний) |
| `docs/knowledge-base` | База знаний (.md), загружаемая в pgvector при старте (`kb:ingest`) |
| `infra/` | Dockerfile'ы (api с pgvector-entrypoint), nginx-конфиг, Caddyfile |
| `scripts/` | bootstrap-vps, deploy, smoke |
| `.github/workflows/` | CI, deploy на VPS, сборка Android APK |

## Требования

- Node.js 20, pnpm 10.15.1 (включается через `corepack enable`)
- Docker Desktop / Docker Engine с compose-плагином (для контейнерного запуска)
- Для реального AI-анализа: доступ к любому OpenAI-совместимому API (base URL + ключ + имя модели)

## Быстрый старт (без Docker)

```bash
corepack enable
pnpm install
pnpm build

# API (порт 3000)
pnpm --filter @investai/api start:dev

# Web (порт 5173, проксирует /api на 3000)
pnpm --filter @investai/web dev
```

Откройте http://localhost:5173. Без настроенного AI-провайдера кнопка анализа
покажет понятную ошибку (`503 AI_NOT_CONFIGURED`) — это ожидаемое поведение.

## Быстрый старт (Docker Compose)

```bash
cp .env.example .env       # заполните DOMAIN / AI_* при необходимости
docker compose up -d --build
curl http://localhost/api/v1/health
```

Caddy принимает 80/443: `/api/*` → NestJS, остальное → nginx со статикой веб-приложения.

## Переменные окружения

Все переменные описаны в `.env.example`. Ключевые:

- `BROKER_MODE` — `mock` (демо-портфель) или `tinvest` (T-Invest API, нужен `T_INVEST_TOKEN`).
  Токен брокера используется только на сервере и никогда не попадает в браузер/приложение.
- `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL` — OpenAI-совместимый провайдер.
- `AI_AGENT_MODEL` — модель помощника (должна поддерживать OpenAI-style tool calling),
  `AI_EMBEDDINGS_MODEL` + `EMBEDDING_DIMENSIONS` — эмбеддинги для RAG (по умолчанию
  `text-embedding-3-small`, 1536; размерность должна совпадать с колонкой pgvector).
- `DATABASE_URL` / `POSTGRES_PASSWORD` — PostgreSQL 16 + pgvector (сервис `db` в compose,
  наружу не опубликован). Без БД API работает, но чат/списки отвечают `503 DB_NOT_CONFIGURED`.
- `AGENT_MAX_ITERATIONS`, `AGENT_TIMEOUT_MS`, `PENDING_ACTION_TTL_MS` — guard-рейлы помощника.
- `KNOWLEDGE_RELEVANCE_THRESHOLD`, `KNOWLEDGE_TOP_K` — параметры RAG-поиска.
- `AI_RATE_LIMIT_MAX`, `AI_RATE_LIMIT_WINDOW_MS` — скользящее окно рейт-лимита на IP для AI-роутов.
- `DOMAIN` — доменное имя для Caddy (автоматический HTTPS); пусто = HTTP на :80.
- `VITE_API_BASE_URL` — базовый URL API для веб-сборки (пусто = same origin).
- `EXPO_PUBLIC_API_URL` — базовый URL API для мобильной сборки.

## Скрипты

```bash
pnpm lint         # ESLint во всех пакетах
pnpm typecheck    # tsc --noEmit во всех пакетах
pnpm test         # vitest: finance, api-client, api (85 тестов; pgvector-тест — gated по TEST_DATABASE_URL)
pnpm build        # сборка всех workspace-пакетов
bash scripts/smoke.sh   # смоук-проверки работающего стека (Linux/CI)
BASELINE_API_URL=... MONITORING_API_SECRET=... node scripts/run-baseline.mjs  # baseline 10x2 (задание 3)
```

Служебные скрипты api (исполняются автоматически в entrypoint-контейнере):

```bash
pnpm --filter @investai/api verify-db       # сверка размерности vector(N) с EMBEDDING_DIMENSIONS
pnpm --filter @investai/api db:seed         # идемпотентный демо-пользователь
pnpm --filter @investai/api kb:ingest       # загрузка docs/knowledge-base в pgvector (--force — перезаливка)
```

## Дальнейшие шаги

- Развёртывание на VPS: [docs/deployment.md](docs/deployment.md)
- Сборка мобильного APK: [docs/mobile-build.md](docs/mobile-build.md)
- Архитектура: [docs/architecture.md](docs/architecture.md)
- Отчёты о верификации: [docs/verification.md](docs/verification.md) (задание 1),
  [docs/verification-2.md](docs/verification-2.md) (задание 2: помощник, RAG, списки),
  [docs/verification-3.md](docs/verification-3.md) (задание 3: поломки и наблюдаемость)
- Мониторинг: [docs/monitoring.md](docs/monitoring.md) (стек Prometheus/Grafana, замеры VPS)
- Observer: [docs/observer.md](docs/observer.md) (AI-агент наблюдения, Telegram-бот)
- Baseline: [docs/baseline.md](docs/baseline.md) (10 сценариев × 2, отчёты)
