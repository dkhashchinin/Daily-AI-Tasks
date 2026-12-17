# Развёртывание на VPS

Целевая схема: VPS с Docker → docker compose → Caddy (80/443) → api + web.
Один VPS, один docker-compose-стек, деплой по SSH из GitHub Actions или вручную.

## 1. Подготовка сервера (один раз)

```bash
ssh deploy@<VPS_HOST>
git clone <repo-url> /opt/investai   # или rsync каталог task-31
cd /opt/investai
bash scripts/bootstrap-vps.sh
```

`bootstrap-vps.sh` ставит Docker + compose-плагин, создаёт `/opt/investai/.env`
по шаблону и открывает 80/443 в ufw. После этого отредактируйте `.env`:

```ini
DOMAIN=investai.example.com     # без https:// — Caddy сам получит сертификат
ACME_EMAIL=you@example.com
AI_BASE_URL=https://api.openai.com/v1
AI_API_KEY=sk-...
AI_MODEL=gpt-4o-mini
BROKER_MODE=mock                # или tinvest + T_INVEST_TOKEN
```

Перелогиньтесь (чтобы docker попал в группу) и проверьте: `docker compose version`.

## 2. Запуск

```bash
cd /opt/investai
docker compose build
docker compose up -d
curl http://127.0.0.1/api/v1/health   # {"status":"ok",...}
bash scripts/smoke.sh                 # со стороны сервера/локально
```

## 3. Деплой из CI (GitHub Actions)

Workflow `.github/workflows/deploy.yml` запускается вручную
(workflow_dispatch, подтвердите вводом `DEPLOY`) и требует секретов репозитория:

| Секрет | Значение |
|---|---|
| `VPS_HOST` | IP/адрес сервера |
| `VPS_USER` | SSH-пользователь с правами на docker |
| `VPS_SSH_KEY` | приватный SSH-ключ |

Workflow делает: `git fetch` → `checkout <SHA>` → `docker compose build` →
`up -d` → цикл healthcheck до 150 сек; при неудаче печатает логи.

Ручной вариант с той же логикой: `VPS_HOST=... VPS_USER=... bash scripts/deploy.sh`.

## 4. Что важно знать

- **HTTPS**: при заданном `DOMAIN` Caddy сам получает сертификат Let's Encrypt.
  Порт 80 должен быть доступен извне (ACME HTTP-01 challenge).
- **Обновление**: безопасно повторять `compose build && up -d` — даунтайм равен
  времени рестарта api-контейнера (доли секунды для статики).
- **Логи**: `docker compose logs -f api` (JSON-структура, есть requestId).
- **Бэкапы**: stateless — persisted-объёмов у приложения нет (только volumes
  Caddy для TLS-сертификатов).
- **Rate-limit**: in-memory в api-контейнере; при рестарте счётчики сбрасываются.

## 5. Известные ограничения

- Никаких секретов в репозитории; всё через `.env` на сервере / secrets в CI.
- Смоук-скрипт требует bash (на сервере/CI есть, на Windows-машине разработки — нет).
- AI-провайдер должен быть совместим с OpenAI `/chat/completions`
  (проверено с mock-заглушкой; боевой вызов — см. docs/verification.md).
