# Отчёт о верификации (что проверено, а что нет)

Дата: 2026-12-17. Среда разработки: Windows 10, Node 20.20.2, pnpm 10.15.1
(corepack), Docker Desktop 20.10.22 (compose v2.15.1).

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

## Проверено частично / есть ограничения

- **Реальный вызов AI-модели** — не проверен: в среде нет `AI_BASE_URL`/`AI_API_KEY`/`AI_MODEL`.
  Проверено: клиент провайдера формирует корректный запрос (юнит-тесты: URL, заголовки,
  JSON-парсинг, ретрай без response_format на 400), промпт и Zod-схема ответа.
  Осталось: боевой запрос к настоящей модели.
- **TInvest-провайдер** — реализован по официальной документации (REST-зеркало),
  юнит-тесты на маппинг; без боевого `T_INVEST_TOKEN` живой вызов не выполнялся.
- **`scripts/smoke.sh`** — не запускался на этой машине (нет bash/WSL);
  эквивалентные проверки выполнены вручную через curl/Invoke-RestMethod.
  Скрипт предназначен для VPS/CI.
- **GitHub Actions workflows** — синтаксис подготовлен, но в этой среде репозиторий
  не привязан к удалённому GitHub с раннерами; прогон CI возможен после push.
- **EAS-сборка APK** — не выполнялась: нужен `EXPO_TOKEN`. Готовы `eas.json`
  (профиль preview → APK) и workflow `mobile-android.yml`.
- **Деплой на VPS** — не выполнялся: не выданы `VPS_HOST`/`VPS_USER`/SSH-ключ.
  Весь путь задокументирован (docs/deployment.md) и автоматизирован.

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
