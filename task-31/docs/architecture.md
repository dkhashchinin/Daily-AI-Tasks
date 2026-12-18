# Архитектура InvestAI

## Общая схема

```
Браузер (React+Vite)          Мобильное приложение (Expo/RN)
        │  @investai/api-client          │  @investai/api-client
        └───────────┬─────────────────────┘
                    ▼  HTTP (только /api/v1/*)
              Caddy (80/443, TLS)
        ┌─────────────┴─────────────┐
        ▼                           ▼
   nginx (web:8080)          NestJS API (api:3000)
   статика SPA               ├── CoreModule (ConfigService, StructuredLogger)
                             ├── PortfolioModule (BROKER_MODE: mock | tinvest)
                             │     └── PORTFOLIO_PROVIDER (символ-токен)
                             │     └── PriceHistoryService (детерминированная история)
                             ├── AgentModule — чат-помощник
                             │     ├── AgentLlmProvider (tool calling, JSON-режим)
                             │     ├── ToolsRegistry (8 инструментов, Zod-схемы)
                             │     └── PendingAction: pending → executed|cancelled|expired
                             ├── RagModule — RAG на PostgreSQL + pgvector
                             │     ├── EmbeddingsProvider (text-embedding-3-small)
                             │     ├── Chunker (~800 симв., перекрытие) → knowledge_chunk
                             │     └── Косинусный поиск (HNSW) + порог релевантности
                             ├── UserListsModule — watchlist / notes / price alerts
                             ├── PrismaModule — ленивое подключение (без БД API живёт)
                             └── AiModule
                                   ├── PORTFOLIO_PROVIDER → finance-расчёты
                                   ├── OpenAiCompatibleProvider → /chat/completions
                                   └── AnalysisService → Zod-валидация ответа модели
```

## Помощник (AgentModule)

Цикл на один ход чата: модель ⇄ инструменты, максимум `AGENT_MAX_ITERATIONS` итераций и
`AGENT_TIMEOUT_MS` мс; каждый вызов инструмента логируется в `tool_call_log`. Изменяющие
инструменты (`add_to_watchlist`, `create_note`, `create_price_alert`) никогда не исполняются
сами: они создают строку `pending_action` и возвращают модели маркер
`pending_confirmation … НЕ выполнено`. Исполнение — только через
`POST /agent/actions/:id/confirm` из UI (карточка подтверждения), отмена — `…/cancel`.
Статусы: `pending → executed | cancelled | expired` (TTL `PENDING_ACTION_TTL_MS`).
Инструменты принимают Zod-схемы; для модели схемы конвертируются в JSON Schema
(`zod-to-json-schema`). Неизвестный инструмент/тикер — честный отказ без выдумок.

## RAG (RagModule)

`docs/knowledge-base/*.md` → чанки ~800 символов с перекрытием → эмбеддинги
(`text-embedding-3-small`, 1536) → `knowledge_chunk.embedding vector(1536)` + HNSW-индекс.
Поиск — косинусная близость, порог `KNOWLEDGE_RELEVANCE_THRESHOLD`, top-k `KNOWLEDGE_TOP_K`.
Промпт обязывает модель ссылаться на источники в формате [1][2]. При старте контейнера:
`prisma migrate deploy` (retry) → `verify-db` (сверка размерности вектора) → `seed`
(демо-пользователь) → старт сервера. Без `DATABASE_URL` API стартует, чат/списки
отдают `503 DB_NOT_CONFIGURED`.

## Ключевые решения

### 1. Деньги — только целые минорные единицы

`Money = { amountMinor: number, currency: string }` (копейки для RUB).
Вещественные суммы не используются нигде: округление — `roundHalfAwayFromZero`
в `@investai/finance`, проценты — до 2 знаков. Это исключает классические ошибки
плавающей точки при агрегации портфеля.

### 2. Контракты — единый источник правды

`packages/contracts` описывает все схемы запросов/ответов (Zod). Эти же схемы
используются: на сервере — для валидации входа и ответа модели, в `api-client` —
для валидации ответов сервера. Расхождение клиента и сервера невозможно без
падающих тестов.

### 3. Модель не считает деньги

`AnalysisService` собирает payload из `@investai/finance` (стоимости, доли,
концентрации) и передаёт модели строго типизированные показатели. Ответ модели
валидаторся `PortfolioAnalysisSchema` (6 блоков: overview, strengths, risks,
concentration, attention, limitations). Невалидный ответ → `AI_INVALID_RESPONSE`
→ HTTP 502. Промпт запрещает модели давать рекомендации «покупать/продавать».

### 4. Порты и адаптеры (брокерские данные)

`PORTFOLIO_PROVIDER` — символ-токен; конкретная реализация выбирается фабрикой
в `PortfolioModule` по `BROKER_MODE`:

- `MockPortfolioProvider` — встроенный демо-портфель (10 позиций, без сети);
- `TInvestPortfolioProvider` — read-only REST-зеркало T-Invest OpenAPI
  (`GetAccounts`, `GetPortfolio`, `GetInstrumentBy`). Токен хранится только
  в env сервера. Провайдер реализован по официальной документации, но без
  боевого токена не проверялся — см. docs/verification.md.

### 5. Единый формат ошибок

`GlobalExceptionFilter` маппит всё в `ApiErrorResponse`:
`{ error: { code, message, details? }, requestId, timestamp }`.
Коды AI-ошибок → HTTP-статусы: `AI_NOT_CONFIGURED`→503, `AI_TIMEOUT`→504,
`AI_UNAVAILABLE`→503, `AI_INVALID_RESPONSE`→502, `RATE_LIMITED`→429,
`VALIDATION_ERROR`→400. Каждый ответ содержит `requestId` (AsyncLocalStorage),
в JSON-логах сервера та же корреляция.

### 6. Один HTTP-клиент для web и mobile

`packages/api-client` — единственное место, где клиентский код делает fetch:
таймауты (AbortController), Zod-валидация ответов, типизированные ошибки
(`ApiError` с kind: network/timeout/http/parse). Архитектурный тест
(`packages/api-client/test/architecture.test.ts`) падает, если web/mobile
объявляют собственные fetch-клиенты или дублируют финансовые расчёты.

### 7. Сборка пакетов в двух форматах

Общие пакеты собираются в CJS и ESM (`tsconfig.cjs.json` + `tsconfig.esm.json`,
exports-map с условием `react-native` → CJS для Metro). Это потребовалось,
потому что CJS-only пакет ломал Rollup-сборку web.

## Безопасность

- Секреты (AI-ключ, токен брокера) живут только в env сервера; в браузер и
  мобильное приложение они не попадают.
- AI-роут защищён rate-limit'ом (in-memory sliding window на IP; для
  горизонтального масштабирования предполагается Redis — вне рамок MVP).
- `express.set("trust proxy", 1)` в production — корректный IP за Caddy.
- Валидация всех входов Zod-пайпом; тело JSON ограничено 64 KB.
- Логирование — структурное, без секретов и без содержимого пользовательских запросов.

## Что сознательно не вошло в MVP

- Персистентность (пользователи, история анализов) — данные берутся у брокера/мока.
- Redis-backed rate-limit и очередь запросов к модели.
- TInvest streaming/gRPC-версия API и обновление цен в реальном времени.
