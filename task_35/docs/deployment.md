# Развёртывание на VPS

Целевая схема: VPS с Docker → docker compose → Caddy (80/443) → api + web.
Один VPS, один docker-compose-стек. Основной способ развёртывания —
**pull-to-deploy на самом сервере**: systemd-таймер раз в 2 минуты проверяет
GitHub, и если `task-31` в `master` изменился — сам собирает и поднимает стек.
Обычный `git push` в основную ветку доезжает до VPS без ручных действий.
Альтернатива — GitHub Actions по SSH (нужны секреты репозитория).

## 1. Подготовка сервера (один раз)

```bash
ssh root@<VPS_HOST>
git clone https://github.com/dkhashchinin/Daily-AI-Tasks.git /opt/daily-ai-tasks
cd /opt/daily-ai-tasks/task-31
bash scripts/bootstrap-vps.sh          # docker, swap, RU CA, шаблон .env
$EDITOR .env                           # секреты (см. ниже)
echo 'COMPOSE_PROJECT_NAME=investai' >> .env
bash scripts/ensure-certs.sh           # бандл RU CA для NODE_EXTRA_CA_CERTS
docker compose build && docker compose up -d
bash scripts/install-vps-deploy-timer.sh   # автодеплой каждые 2 минуты
```

`bootstrap-vps.sh` ставит Docker + compose-плагин, создаёт swap и открывает
80/443 в ufw. Шаблон `.env` на сервере — `task-31/.env`:

```ini
DOMAIN=                       # пусто → Caddy слушает :80 по IP
ACME_EMAIL=
AI_BASE_URL=https://api.aitunnel.ru/v1
AI_API_KEY=sk-...
AI_MODEL=gpt-5.4-mini
BROKER_MODE=live              # mock | sandbox | live
T_INVEST_TOKEN=t....
COMPOSE_PROJECT_NAME=investai
```

Секреты живут только в `/opt/daily-ai-tasks/task-31/.env` (chmod 600) и в
секретах GitHub — в репозитории их нет.

## 2. Pull-to-deploy (основной способ)

`scripts/vps-pull-deploy.sh` (запускается таймером каждые 2 минуты):

1. `git fetch origin master`;
2. если `task-31/` не менялся — только fast-forward репозитория;
3. если менялся — checkout, `ensure-certs.sh`, `docker compose build`,
   `up -d`, healthcheck-цикл до 150 с;
4. если HEAD совпадает с origin, но стек нездоров — пересобирает и поднимает
   стек заново (самовосстановление после сбоя/ручного `compose down`).

Логи: `journalctl -u investai-deploy.service -f`. Одиночный прогон:

```bash
bash scripts/vps-pull-deploy.sh
```

## 3. Деплой из CI (GitHub Actions) — альтернатива

`.github/workflows/deploy.yml` триггерится на push в `master` (paths
`task-31/**`) и деплоит по SSH (appleboy/ssh-action): `git fetch` на сервере,
`checkout $SHA`, `compose build/up`, healthcheck. Требует секретов репозитория:

- `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY`
  (Settings → Secrets and variables → Actions).

Без настроенных секретов прогон завершится ошибкой аутентификации — в этом
случае работает pull-to-deploy из раздела 2.

## 4. Перезапуск сервера

Все сервисы в compose имеют `restart: unless-stopped`, а Docker включён в
автозагрузку (`systemctl is-enabled docker` → enabled): после перезагрузки VPS
стек поднимается сам (проверено ребут-тестом). Таймер автодеплоя тоже
поднимается (`OnBootSec=90`).

Ручной SSH-вариант с той же логикой: `VPS_HOST=... VPS_USER=... bash scripts/deploy.sh`.

## 5. Что важно знать

- **HTTPS**: при заданном `DOMAIN` Caddy сам получает сертификат Let's Encrypt.
  Порт 80 должен быть доступен извне (ACME HTTP-01 challenge).
- **Обновление**: безопасно повторять `compose build && up -d` — даунтайм равен
  времени рестарта api-контейнера (доли секунды для статики).
- **Логи**: `docker compose logs -f api` (JSON-структура, есть requestId).
- **Бэкапы**: stateless — persisted-объёмов у приложения нет (только volumes
  Caddy для TLS-сертификатов).
- **Rate-limit**: in-memory в api-контейнере; при рестарте счётчики сбрасываются.

## 6. Известные ограничения

- Никаких секретов в репозитории; всё через `.env` на сервере / secrets в CI.
- Смоук-скрипт требует bash (на сервере/CI есть, на Windows-машине разработки — нет).
- AI-провайдер должен быть совместим с OpenAI `/chat/completions`
  (проверен с AI Tunnel, модель gpt-5.4-mini — см. docs/verification.md).
- Pull-to-deploy опрашивает GitHub раз в 2 минуты: задержка деплоя ≤ ~2.5 мин.
- Общий репозиторий публичный: секреты туда не попадают никогда
  (`.env`, `infra/certs/` — в .gitignore).
