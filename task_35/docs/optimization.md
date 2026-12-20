# Оптимизация ИИ-контура (задание 4)

Дата: 2026-12-20. База сравнения: `reports/day-33-source/baseline.json`
(замеры Дня 33: p50 3298 мс, p95 6009 мс, средняя стоимость 0,2313 ₽/запрос).

## Что оптимизировано

### 1. Кэширование ответов (TTL + LRU, bounded)

`apps/api/src/gateway/llm-cache.ts` — единый `LruTtlCache` с потолком записей
`AI_CACHE_MAX_ENTRIES` (default 200, worst case — единицы МБ на 2 ГБ VPS).

| Кэш | Ключ | TTL по умолчанию | Где используется |
|---|---|---|---|
| `agent` | модель + сообщение + системный промпт | 10 мин | цикл агента (первый ход) |
| `analysis` | модель + вопрос + данные портфеля | 15 мин | `POST /ai/portfolio-analysis` |
| `portfolio` | режим данных | 1 мин | `PortfolioService` |
| `rag` | модель + запрос + topK | 30 мин | поиск по базе знаний |
| `embeddings` | модель + текст | 7 дней | `embedOne` (детерминировано по тексту) |
| `quote` | тикер | 1 мин | котировки |

- Свежий ответ помечается `cached: false` (поле отсутствует), ответ из кэша —
  `cached: true, cachedAt` — UI web/mobile показывает бейдж «из кэша».
- `?refresh=true` (или `refresh=1`) на `POST /ai/portfolio-analysis` вычисляет
  ответ заново, игнорируя кэш.
- Инвалидация: `POST /internal/monitoring/cache-clear` (с `x-monitoring-secret`)
  очищает выбранные или все кэши.

### 2. Singleflight (coalescing)

`apps/api/src/gateway/coalescer.ts`: одинаковые одновременные запросы
(анализ, агент, портфель) делят одно выполнение — N пользователей, задавших
один вопрос в одну секунду, платят за один вызов модели. Метрика:
`ai_coalesced_requests_total{kind}`.

### 3. Прямые ответы и маршрутизация

Простые фактические вопросы («сколько стоит портфель», «что в избранном»)
отвечаются детерминированно из данных бэкенда — 0 вызовов модели, 0 ₽.
Детали: `docs/model-routing.md`.

### 4. RAG: меньше, но релевантнее

- `dynamicTopK` — размер выборки зависит от длины вопроса (короткий
  фактический вопрос → 1–2 чанка, развёрнутый → до 5): меньше токенов.
- `dedupeHits` — на документ берётся лучший чанк, соседние чанки одного
  документа схлопываются: меньше дублей в промпте.
- Поиск кэшируется; embedding повторного текста берётся из кэша.

### 5. Бюджет дня (ledger с резервированием)

`apps/api/src/gateway/budget.service.ts`: перед каждым платным вызовом
резервируется верхняя оценка стоимости (условный `UPDATE` по строке дня —
атомарно, параллельные запросы не могут превысить лимит), после вызова
резерв оседает в фактические траты. Таймаут/неизвестный тариф консервативно
оставляют резерв потраченным. Режимы: NORMAL → WARNING → ECONOMY (эконом
модель) → RESTRICTED (платные вызовы отклоняются с 429 и человеческим
сообщением). При недоступности БД бюджет деградирует fail-open
(телеметрия не блокирует продукт).

### 6. Надёжность: очередь, таймауты, ретраи, breaker, фолбэк

`GatewayChatClient` — единственная точка исходящих вызовов:

1. **Ограниченная очередь** (`ai-queue.ts`): максимум `AI_MAX_CONCURRENT_CALLS`
   параллельных вызовов, до `AI_MAX_QUEUE_SIZE` ожидающих, ожидание дольше
   `AI_QUEUE_WAIT_TIMEOUT_MS` → 503 с кодом `AI_QUEUE_TIMEOUT`; переполнение →
   `AI_QUEUE_OVERFLOW`.
2. **Таймауты по типу вызова**: `AI_SIMPLE_TIMEOUT_MS` (короткие),
   `AI_COMPLEX_TIMEOUT_MS` (анализ/агент), `AI_EMBEDDINGS_TIMEOUT_MS`.
3. **Ретраи** только для преходящих сбоев (429/5xx, сеть, таймаут), экспоненциальная
   задержка с full jitter, уважение `Retry-After`; 4xx не ретраятся.
4. **Circuit breaker на модель**: N подряд неудач → OPEN (запросы отклоняются
   сразу с `AI_BREAKER_OPEN`), через `AI_BREAKER_OPEN_MS` — HALF_OPEN с одним
   пробным вызовом; успех закрывает цепь, неудача переоткрывает.
5. **Фолбэк-модель**: при провале основной модели (после ретраев) вызов
   повторяется на `AI_FALLBACK_MODEL`.

### 7. Graceful degradation на клиенте

- 429 по лимитам/бюджету → человекочитаемое сообщение и `retry-after`;
- недоступность ИИ (таймаут/breaker/провайдер) → бэкенд отдаёт автоотчёт
  (автоматический анализ портфеля без модели, с предупреждением), веб/мобайл
  показывают его как обычный ответ с пометкой «ИИ недоступен, показан автоотчёт»;
- stale-кэш: при сбое генерации свежего ответа отдаётся устаревшая копия,
  если она есть.

### 8. Observer без влияния на продукт

Все инструменты Observer'а — read-only (метрики, статистика шлюза, бюджет,
надёжность, сравнение с baseline); параллельные вопросы ограничены семафором
(`AI_OBSERVER_MAX_CONCURRENT`, default 1); расходы Observer'а записываются в
тот же дневной бюджет.

## Замеры и сравнение с baseline

### Скрипты (запускать на VPS)

```bash
# 1. After-замеры: те же 10 сценариев x 2 запуска, что в Дне 33
OPTIMIZED_API_URL=http://localhost:3000/api/v1 \
OPTIMIZED_INTERNAL_URL=http://localhost:3000 \
MONITORING_API_SECRET=... \
node scripts/run-optimized.mjs
# -> reports/optimized/{optimized.json,optimized.csv,optimized.md}

# 2. Сравнение с baseline Дня 33 (эндпоинт читает reports/day-33-source/baseline.json)
curl -s -H "x-monitoring-secret: $MONITORING_API_SECRET" \
  http://localhost:3000/internal/monitoring/compare-baseline | jq

# 3. Надёжность: burst, устойчивость к 429, outage, очередь
RELIABILITY_API_URL=http://localhost:3000/api/v1 \
RELIABILITY_INTERNAL_URL=http://localhost:3000 \
MONITORING_API_SECRET=... \
node scripts/run-reliability.mjs
# -> reports/reliability/{reliability.json,reliability.md}
#    Фаза outage требует перезапуска API с AI_TEST_FAILURE_MODE=provider_unavailable
#    (после прогона переменную убрать и перезапустить).
```

Все платные прогоны выполняются только с `ALLOW_PAID_EVALUATION=true` и
`EVALUATION_MAX_COST_RUB=20` (потолок расходов на измерения).

### Эндпоинты внутренней телеметрии (`/internal/monitoring/*`, секрет `x-monitoring-secret`)

| Эндпоинт | Что отдаёт |
|---|---|
| `GET cache-stats` | хиты/промахи/evictions по каждому кэшу |
| `GET routing-stats` | распределение маршрутов direct/economy/standard/... |
| `GET budget-status` | бюджет дня: потрачено/резерв/остаток/режим |
| `GET reliability-stats` | ретраи/таймауты/фолбэки/состояния breaker'ов |
| `GET compare-baseline` | after vs baseline Дня 33 (латентность и стоимость, дельта в %) |
| `POST cache-clear` | инвалидация кэшей (`{"kinds":["analysis"]}` или все) |

### Графана

Панель **«InvestAI AI Optimization (Task 4)»** (`infra/grafana/dashboards/ai-optimization.json`):
маршруты, hit rate кэшей, singleflight, p50/p95, очередь, ретраи/таймауты/
фолбэки, отказы лимитов и бюджета, ledger бюджета, состояния breaker'ов.

## Результаты

Прогон на VPS 2026-12-19 23:16 UTC (deploy 351ce49, 10 сценариев x 2 запуска,
0 ошибок; source=optimized). Сравнение с baseline Дня 33 —
`compare-baseline?from=2026-12-19T23:16:19Z` + `reports/optimized/optimized.md`:

| Метрика | Baseline (День 33) | After (День 34) | Дельта |
|---|---|---|---|
| p50 латентность, мс | 3298 | 2591 | **−21.4%** |
| p95 латентность, мс | 6009 | 5250 | **−12.6%** |
| Средняя стоимость запроса, ₽ | 0.2313 | 0.2174 | **−6.0%** |
| Стоимость 100 запросов, ₽ | 23.13 | 21.74 | **−6.0%** |
| Доля ответов без вызова модели (direct+cache), % | 0 | 15% (2 direct + 1 cache из 20) | — |

Точечные улучшения (см. `reports/optimized/optimized.md`):

- `portfolio-value` (прямой ответ без модели): 2329 мс → **32 мс** (−98.6%), 0 ₽;
- `kb-rag` повторный запрос (rag-кэш): 2514 мс → **40 мс** (−98.4%), embedding
  из кэша; hit rate кэша portfolio-данных за прогон — 0.857;
- heavy-сценарии (`portfolio-overview`) без изменения класса — экономия на
  повторных обращениях к данным портфеля внутри цикла агента.

Надёжность (`reports/reliability/`, `reports/reliability-outage/`):

- burst (10 параллельных одинаковых): 2×200 + 8×429 по per-user concurrent
  лимиту, 0 5xx; sustained (20 подряд без пауз): 429 по минутному окну, 0 5xx;
  очередь (12 параллельных разных): лишние отброшены, максимальная латентность
  30 мс, 0 5xx;
- outage (`AI_TEST_FAILURE_MODE=provider_unavailable`): LLM-зависимые запросы
  возвращают структурированную ошибку (500 `INTERNAL_ERROR` на deploy 351ce49;
  после фикса маппинга `AGENT_LLM_PROVIDER_UNAVAILABLE` — 503 `AGENT_UNAVAILABLE`),
  ни одного фейкового 200 с «выдуманным» ответом; прямой роут продолжает
  отвечать 200 без модели; `graceful: true`.

Ресурсы VPS (2 ГБ RAM): api-контейнер 35 MiB, память хоста до/после прогонов
837 MiB → 853 MiB used, диск 78%. Расход бюджета дня на все измерительные
прогоны — 7.48 ₽ из 100 ₽ (режим NORMAL в течение всего теста).

Прогоны и итоговые числа — выполнены на VPS (реальный `AI_API_KEY`, БД с
индексами pgvector); локально скрипты нельзя выполнить честно.
