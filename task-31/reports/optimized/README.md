# After-optimization results (task 4)

Заполняется скриптом `node scripts/run-optimized.mjs` **на VPS** против
развёрнутого стека (нужны реальный `AI_API_KEY`, Postgres + pgvector,
`ALLOW_PAID_EVALUATION=true`, `EVALUATION_MAX_COST_RUB=20`).

Ожидаемые файлы после прогона:

- `optimized.json` — полный прогон (10 сценариев x 2 запуска + снимок шлюза);
- `optimized.csv` — построчные метрики;
- `optimized.md` — человекочитаемая сводка.

Сравнение с baseline Дня 33 (`reports/day-33-source/baseline.json`):
`GET /internal/monitoring/compare-baseline` (см. `docs/optimization.md`).

Локально прогон не выполнялся: без ключа провайдера и базы метрики были бы
нечестными (ошибки, а не оптимизации).
