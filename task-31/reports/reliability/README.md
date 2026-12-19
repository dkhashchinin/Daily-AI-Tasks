# Reliability results (task 4)

Заполняется скриптом `node scripts/run-reliability.mjs` **на VPS** против
развёрнутого стека.

Ожидаемые файлы после прогона:

- `reliability.json` — фазы burst / sustained / outage / queue + снимок шлюза;
- `reliability.md` — таблица фаз и выводы.

Фаза `outage` требует перезапуска API с `AI_TEST_FAILURE_MODE=provider_unavailable`
(см. `docs/optimization.md`); после прогона переменную нужно убрать.

Локально прогон не выполнялся (нет реального провайдера и БД).
