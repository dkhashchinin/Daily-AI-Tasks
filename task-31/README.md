# InvestAI — персональный AI-аналитик инвестиционного портфеля

Демонстрационный fullstack-проект: пользователь видит свой инвестиционный портфель
и получает структурированный разбор от языковой модели (через OpenAI-совместимый API).
Все денежные расчёты выполняются на сервере детерминированным кодом (`@investai/finance`);
модель получает только готовые показатели и возвращает текстовые блоки строго заданной схемы.

> **Дисклеймер.** Проект демонстрационный, анализ носит информационный характер и не является
> индивидуальной инвестиционной рекомендацией.

## Состав монорепозитория

| Путь | Назначение |
|---|---|
| `apps/api` | NestJS REST API: health, портфель (mock/Т-Инвестиции), AI-анализ |
| `apps/web` | React + Vite + Tailwind веб-приложение (тёмная финтех-тема, русский UI) |
| `apps/mobile` | React Native + Expo SDK 54 приложение (Android APK через EAS) |
| `packages/contracts` | Zod-схемы всех контрактов API + типы, единый источник правды |
| `packages/finance` | Чистые финансовые расчёты (целые минорные единицы, без IO) |
| `packages/api-client` | Единый HTTP-клиент для web и mobile (таймауты, Zod-валидация ответов) |
| `infra/` | Dockerfile'ы, nginx-конфиг, Caddyfile |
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
- `AI_RATE_LIMIT_MAX`, `AI_RATE_LIMIT_WINDOW_MS` — скользящее окно рейт-лимита на IP для AI-роута.
- `DOMAIN` — доменное имя для Caddy (автоматический HTTPS); пусто = HTTP на :80.
- `VITE_API_BASE_URL` — базовый URL API для веб-сборки (пусто = same origin).
- `EXPO_PUBLIC_API_URL` — базовый URL API для мобильной сборки.

## Скрипты

```bash
pnpm lint         # ESLint во всех пакетах
pnpm typecheck    # tsc --noEmit во всех пакетах
pnpm test         # vitest: контракты? нет — finance, api-client, api (35+ тестов)
pnpm build        # сборка всех workspace-пакетов
bash scripts/smoke.sh   # смоук-проверки работающего стека (Linux/CI)
```

## Дальнейшие шаги

- Развёртывание на VPS: [docs/deployment.md](docs/deployment.md)
- Сборка мобильного APK: [docs/mobile-build.md](docs/mobile-build.md)
- Архитектура: [docs/architecture.md](docs/architecture.md)
- Отчёт о верификации: [docs/verification.md](docs/verification.md)
