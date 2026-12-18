# Отчёт о верификации (что проверено, а что нет)

Дата: 2026-12-18. Среда разработки: Windows 10, Node 20.20.2, pnpm 10.15.1
(corepack), Docker Desktop 20.10.22 (compose v2.15.1).
Прод: Ubuntu 24.04 VPS (77.95.201.172), Docker 29.10.2 + compose v5.8.1.

## Проверено локально (есть доказательства)

| Проверка | Результат |
|---|---|
| `pnpm lint` (все 9 задач turbo) | ✅ 9 successful |
| `pnpm typecheck` | ✅ 9 successful |
| `pnpm test` | ✅ 9 successful: finance 15, api-client 16 (вкл. 6 архитектурных), api 24 |
| `pnpm build` | ✅ все пакеты, web 212.5 kB JS / 13.3 kB CSS |
| Web в браузере (Playwright MCP) | ✅ портфель рендерится: 644 247,25 ₽, +76 407,25 ₽ (+13,46%), 10 позиций; кнопка анализа без AI-ключа → понятная ошибка + «Повторить попытку» |
| API runtime (node dist/main.js) | ✅ health 200, portfolio 200, AI без ключей → 503 `AI_NOT_CONFIGURED` (с requestId), невалидный вопрос → 400 `VALIDATION_ERROR` с details.issues |
| Docker: api-образ | ✅ собирается, контейнер healthy (HEALTHCHECK по /api/v1/health) |
| Docker: web-образ | ✅ собирается, контейнер healthy (nginx + SPA-fallback) |
| Docker: caddy-образ | ✅ маршрутизация /api/* → api, остальное → web |
| Стек целиком через Caddy | ✅ health `ok/mock`, portfolio 10 позиций, web 200 с «InvestAI» |
| `eas.json`/`app.json` валидация | ✅ `check-config.mjs` (запускается как `pnpm --filter @investai/mobile test`) |
| Mobile typecheck (tsc strict) | ✅ без ошибок |

## Проверено на прод-сервере (2026-12-18)

| Проверка | Результат |
|---|---|
| Bootstrap VPS (Docker 29.10.2 + compose v5.8.1, swap 2G, Russian Trusted CA) | ✅ |
| `docker compose build` на сервере (api/web/caddy) | ✅ все три образа |
| Стек: api healthy, web healthy, caddy на :80 | ✅ |
| `/api/v1/health` через Caddy | ✅ `{"status":"ok","dataMode":"live"}` |
| **Реальные данные Т-Инвестиций (BROKER_MODE=live)** | ✅ счёт «Брокерский счёт 3»: OZON 12 шт (97.92%), TPAY ETF 8 шт, RUB000UTSTOM; итого ~39 300 ₽, вложено 18 718,06 ₽, P/L +110% |
| Веб-интерфейс на http://77.95.201.172 (браузер) | ✅ live-портфель, распределения, таблица позиций, бейдж «Режим данных: live» |
| AI-роут на проде (**реальная модель**) | ✅ `POST /api/v1/ai/portfolio-analysis` через провайдер AI Tunnel (`https://api.aitunnel.ru/v1`, модель `gpt-5.4-mini`): ~5 с, ~2600 токенов, JSON-режим `response_format: json_object` |
| AI-анализ в веб-интерфейсе (браузер, прод) | ✅ кнопка «Проанализировать портфель» → обзор, сильные стороны, риски, концентрация, «на что обратить внимание», ограничения; суммы в рублях корректны |

Особенность среды: и локальная машина, и VPS работают через сеть, где TLS-цепочка
T-Invest подписана российским национальным ЦС (Russian Trusted Root/Sub CA),
отсутствующим в стандартных CA-бандлах Node. Решение: бандл скачивается
скриптом bootstrap в `infra/certs/russian-ca.crt` и подключается в api-контейнер
через `NODE_EXTRA_CA_CERTS`. Для v2 токена (read-only) это read-only доступ —
безопасно для прода.

Нюанс payload для AI: в модель уходят суммы в целых рублях (не в копейках) —
иначе модель читает `amountMinor` как рубли и завышает суммы в 100 раз
(проверено на реальном вызове и исправлено).

## Проверено частично / есть ограничения

- **TInvest-провайдер** — верифицирован на живом API (см. прод-секции выше).
- **`scripts/smoke.sh`** — не запускался на Windows-машине (нет bash/WSL);
  на прод-сервере выполнялись эквивалентные проверки через curl (health/portfolio/web/AI/валидация).
- **GitHub Actions workflows** — синтаксис подготовлен, но репозиторий не привязан
  к удалённому GitHub с раннерами; прогон CI возможен после push.
- **EAS-сборка APK** — не выполнялась: нужен `EXPO_TOKEN`. Готовы `eas.json`
  (профиль preview → APK) и workflow `mobile-android.yml`.

## Найденные и исправленные в процессе проблемы

1. `fetch` в ApiClient вызывался как `this.fetchImpl(...)` → «Illegal invocation»
   в браузере; фикс: `.bind(globalThis)`.
2. CJS-only общий пакет ломал Rollup-сборку web → dual-build CJS+ESM с exports-map.
3. NestJS-провайдеры: лишние параметры конструктора + symbol-токены требовали
   явного `@Inject()`; POST по умолчанию 201 → `@HttpCode(200)`.
4. Docker runtime-слой: без `.npmrc` pnpm использовал изолированный линкер,
   а `express` был только транзитивной зависимостью → добавлен прямой deps
   в `@investai/api`; turbo-фильтры `--filter=@investai/api...` вместо полного build.
5. Caddyfile: пустой `ACME_EMAIL`/`DOMAIN` ломали парсинг → `{$DOMAIN}` с
   дефолтом `:80` в compose.
6. App.tsx/mobile: сначала писались под выдуманную схему контрактов — переписаны
   строго по `packages/contracts` (typecheck строгий).

## Команды для воспроизведения

```bash
corepack enable && pnpm install
pnpm lint && pnpm typecheck && pnpm test && pnpm build
docker compose up -d --build
curl http://localhost/api/v1/health
docker compose down
```
