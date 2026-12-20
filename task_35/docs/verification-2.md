# Отчёт о верификации задания 2 (AI-помощник, RAG, PostgreSQL)

Дата: 2026-12-19. Среда разработки: Windows 10, Node 20.20.2, pnpm 10.15.1 (corepack).
Прод: Ubuntu 24.04 VPS (77.95.201.172), Docker + compose, pull-to-deploy по push в master.

## Что реализовано

- **AI-помощник** (`POST /api/v1/agent/chat`) — цикл «модель ⇄ инструменты» с guard-рейлами:
  максимум `AGENT_MAX_ITERATIONS` итераций и `AGENT_TIMEOUT_MS` мс на ход; при исчерпании —
  честный ответ «Не удалось получить окончательный ответ», без выдумок.
- **8 инструментов** (read-only и изменяющие): `get_portfolio`, `get_positions` (с фильтром
  `losers`), `get_price_history`, `get_instrument_info`, `search_knowledge_base`,
  `add_to_watchlist`*, `create_note`*, `create_price_alert`*. Изменяющие (* ) не выполняются
  сразу — создают **PendingAction**.
- **Подтверждение изменяющих действий**: инструмент возвращает `pending_confirmation`
  («НЕ выполнено»), модель в ответе даёт карточку с описанием; клиент выполняет
  `POST /api/v1/agent/actions/:id/confirm` (исполнение) или `POST /api/v1/agent/actions/:id/cancel`.
  Все статусы: `pending → executed | cancelled | expired`; повторный confirm идемпотентен
  (`already_executed`), confirm после cancel/expiry → 409, неизвестный id → 404 `ACTION_NOT_FOUND`.
  TTL по умолчанию 5 минут (`PENDING_ACTION_TTL_MS`).
- **PostgreSQL + pgvector**: таблицы `chat_session`, `chat_message`, `pending_action`,
  `watchlist_item`, `note`, `price_alert`, `knowledge_chunk` (`vector(1536)` + индекс HNSW).
  Миграция `20261219000000_init`. `prisma migrate deploy` в entrypoint-контейнере с retry.
- **RAG**: загрузка `docs/knowledge-base/*.md`, чанкер (~800 символов с перекрытием), эмбеддинги
  `text-embedding-3-small` (1536), косинусный поиск, порог релевантности `KNOWLEDGE_RELEVANCE_THRESHOLD`
  (0.3), top-k `KNOWLEDGE_TOP_K` (5). Ответы на вопросы о стратегии снабжаются ссылками [1][2]…
  на файлы базы знаний (источник указан в промпте как обязательное требование).
- **Единый демо-пользователь**: при старте контейнера создаётся (seed, идемпотентно) и
  используется во всех чатах и списках — одинаково для web и mobile.
- **Web и Mobile**: единый `@investai/api-client` (те же методы для обоих клиентов):
  чат с историей (`sessionId`), карточка подтверждения с кнопками «Подтвердить/Отменить»,
  блок «Что сделал помощник» (tool-вызовы с ✓/✗), списки наблюдения/дневник/уведомления.
  Оба клиента «смотрят» на один и тот же API и одного демо-пользователя — действия
  в вебе видны в мобильном приложении и наоборот.
- **Деградация без БД/AI**: если `DATABASE_URL` не задан — API поднимается, health ok,
  агент и списки отвечают 503 `DB_NOT_CONFIGURED`; если AI-ключа нет — 503 `AGENT_NOT_CONFIGURED`.

## Guard-рейлы безопасности (без усложнений)

- Единственный секрет (`AI_API_KEY`) — только в env api-контейнера; в чат-историю и ответы
  не попадает. В демо-режиме авторизация не требуется (как и в задании 1).
- Изменяющие действия выполняются только по явному подтверждению и логируются в
  `tool_call_log` (имя, аргументы, успех, длительность) — «чёрный ящик» реплицируем.

## Проверено локально (есть доказательства)

| Проверка | Результат |
|---|---|
| `turbo run lint typecheck test build` (все пакеты) | ✅ 23/23 successful |
| Тесты api (vitest) | ✅ 52 passed / 2 skipped: e2e 9 (Nest-контекст, health/portfolio/валидация/503), tools 13, agent.service 10 (pending-подтверждение, идемпотентность, TTL, loop-guard), chunker, RAG/pgvector (gated) |
| pgvector-интеграционный тест | ⏭ пропускается без `TEST_DATABASE_URL` (локальный Docker-демон недоступен); по требованиям «если БД недоступна — тесты пропускаются» |
| Web `vite build` | ✅ 223.6 kB JS (gzip 66 kB) с чатом и списками |
| Mobile `tsc --noEmit` | ✅ чат-компонент компилируется, тот же api-client |

## Проверено на проде (2026-12-19, push → pull-to-deploy)

| Проверка | Результат |
|---|---|
| Деплой нового стека на VPS (сервис `db` + миграция + seed + KB-ingest в entrypoint) | ✅ `docker compose build api` + `up -d` (RAM VPS 894 МБ — сборка выполнялась вручную с `NODE_OPTIONS=--max-old-space-size=512`; попутно исправлен `.dockerignore`, который исключал `docs/knowledge-base` из контекста сборки — `c3f1c3d`) |
| `/api/v1/health` | ✅ `{"status":"ok","dataMode":"live"}`, uptime растёт |
| `GET /watchlist`, `/notes`, `/alerts` | ✅ 200, `{"items":[]}` до действий |
| **Сценарий 1** (убыточные акции) | ✅ `get_positions` → честный ответ «в портфеле нет убыточных акций» (live-портфель весь в плюсе; на mock-портфеле выводит 3 худших) |
| **Сценарий 2** (стратегия через RAG) | ✅ `get_portfolio` + `search_knowledge_base` + `calculate_allocation` → анализ по правилам базы знаний со ссылками [1][2] (OZON 97.9% > 15% и т.д.), ~8 с |
| **Сценарий 4** (watchlist с подтверждением) | ✅ «Добавь Лукойл» → PendingAction `add_to_watchlist` («НЕ выполнено»), confirm → `executed`, `GET /watchlist` → `["LKOH"]` |
| **Сценарий 5** (несуществующий тикер) | ✅ «ABCXYZ» → уточняющий вопрос, PendingAction не создан, выдумок нет |

## Демо-сценарии (ручная проверка на проде)

Базовый URL: `http://77.95.201.172` (через Caddy), префикс API `/api/v1`.

### 1. Убыточные акции + динамика худшей
```
POST /api/v1/agent/chat  {"message":"Покажи 3 самые убыточные акции портфеля"}
→ модель вызывает get_positions(losers=true), затем get_price_history по худшей.
Ожидание: 3 позиции с наихудшим P/L %, по первой — динамика за период с числами.
Блок «Что сделал помощник»: ✓ get_positions, ✓ get_price_history.
```

### 2. Соответствие стратегии (RAG со ссылками)
```
POST /api/v1/agent/chat  {"message":"Соответствует ли мой портфель моей стратегии?"}
→ get_portfolio + search_knowledge_base.
Ожидание: анализ по правилам базы знаний (SBER 31.7% > 15%, «Финансы» 36.3% > 30%,
облигации 9.9% < 25%, кэш 4.6% < 5%) со ссылками [1][2] на файлы из docs/knowledge-base.
```

### 3. Уведомление о цене с уточнением
```
POST /api/v1/agent/chat  {"message":"Создай уведомление о цене Сбербанка"}
Ожидание: модель задаёт уточняющий вопрос (порог и «выше/ниже») — и только после ответа
создаёт PendingAction create_price_alert. Карточка подтверждения, после «Подтвердить» —
алерт виден в блоке «Уведомления о цене» (и в мобильном приложении).
```

### 4. Список наблюдения с подтверждением (web + mobile)
```
POST /api/v1/agent/chat  {"message":"Добавь Лукойл в список наблюдения"}
→ PendingAction add_to_watchlist; «Подтвердить» → getWatchlist содержит LKOH.
Открыть мобильное приложение → тот же LKOH в «Списке наблюдения» (один демо-юзер).
```

### 5. Честный отказ на несуществующий тикер
```
POST /api/v1/agent/chat  {"message":"Добавь ABCXYZ в наблюдение"}
Ожидание: «инструмент ABCXYZ не найден» (resolveInstrument → null), без выдумывания
FIGI и без создания действия.
```

### 6. Идентичность web и mobile
Один и тот же `@investai/api-client`, одни endpoint'ы, один демо-пользователь: заметка,
созданная в вебе, отображается в мобильном «Дневнике» и наоборот.

## Как поднять то же самое локально

```
cp .env.example .env   # заполнить AI_BASE_URL/AI_API_KEY, POSTGRES_PASSWORD
docker compose up -d --build
# entrypoint api-контейнера сам: prisma generate → migrate deploy → verify-db → seed → start
```

Скрипты: `pnpm --filter @investai/api verify-db` (сверка размерности вектора),
`pnpm --filter @investai/api db:seed`, `pnpm --filter @investai/api kb:ingest [--force]`.

## Ограничения

- Автоматическое срабатывание price-алертов не входит в объём задания (только сохранение).
- В демо-режиме нет авторизации; для multi-user нужен реальный auth (вне объёма).
- pgvector-интеграционный тест требует живой БД (`TEST_DATABASE_URL`) — на машине без
  Docker он пропускается; на проде миграция и `verify-db` проходят при старте контейнера.
