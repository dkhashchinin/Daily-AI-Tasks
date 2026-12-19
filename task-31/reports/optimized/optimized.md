# After-optimization: 10 сценариев x 2 запуска (source=optimized)

Сгенерировано: 2026-12-19T23:18:58.530Z · API: http://api:3000/api/v1

Запросов: 20, ошибок: 0, cache-хитов: 0, degraded: 0
Латентность: p50 2558 мс · p95 5135 мс · avg 2903 мс
Средняя стоимость запроса: 0.2174 ₽
Экстраполяция на 100 запросов: 21.74 ₽

| Сценарий | Ошибки | cache | cold, мс | warm, мс | avg, мс | p95, мс | Стоимость, ₽ |
|---|---|---|---|---|---|---|---|
| portfolio-overview | 0/2 | 0/2 | 7998 | 5135 | 6567 | 7998 | 0.3808 |
| portfolio-value | 0/2 | 0/2 | 36 | 28 | 32 | 36 | — |
| forecast | 0/2 | 0/2 | 3442 | 3167 | 3305 | 3442 | 0.2549 |
| diversification | 0/2 | 0/2 | 2484 | 2558 | 2521 | 2558 | 0.1592 |
| kb-dividend | 0/2 | 0/2 | 3716 | 3199 | 3458 | 3716 | 0.2248 |
| kb-risk | 0/2 | 0/2 | 4111 | 4567 | 4339 | 4567 | 0.2309 |
| tool-price-history | 0/2 | 0/2 | 2298 | 2413 | 2356 | 2413 | 0.1352 |
| portfolio-holdings | 0/2 | 0/2 | 2331 | 2252 | 2292 | 2331 | 0.1557 |
| kb-rag | 0/2 | 0/2 | 1851 | 40 | 946 | 1851 | 0.1138 |
| advice-bonds | 0/2 | 0/2 | 3765 | 2675 | 3220 | 3765 | 0.2496 |

## Снимок шлюза после прогона

```json
{
  "cacheStats": {
    "caches": [
      {
        "name": "analysis",
        "size": 0,
        "hits": 0,
        "misses": 0,
        "evictions": 0,
        "hitRate": 0
      },
      {
        "name": "agent",
        "size": 1,
        "hits": 1,
        "misses": 17,
        "evictions": 0,
        "hitRate": 0.056
      },
      {
        "name": "rag",
        "size": 2,
        "hits": 2,
        "misses": 2,
        "evictions": 0,
        "hitRate": 0.5
      },
      {
        "name": "embeddings",
        "size": 2,
        "hits": 0,
        "misses": 2,
        "evictions": 0,
        "hitRate": 0
      },
      {
        "name": "portfolio",
        "size": 1,
        "hits": 12,
        "misses": 2,
        "evictions": 0,
        "hitRate": 0.857
      },
      {
        "name": "quote",
        "size": 0,
        "hits": 0,
        "misses": 0,
        "evictions": 0,
        "hitRate": 0
      }
    ],
    "coalesced": [],
    "cacheHits": [
      {
        "labels": {
          "kind": "rag"
        },
        "value": 2
      },
      {
        "labels": {
          "kind": "agent"
        },
        "value": 1
      }
    ],
    "cacheMisses": [
      {
        "labels": {
          "kind": "agent"
        },
        "value": 17
      },
      {
        "labels": {
          "kind": "rag"
        },
        "value": 2
      },
      {
        "labels": {
          "kind": "embeddings"
        },
        "value": 2
      }
    ]
  },
  "routingStats": {
    "routing": {
      "standardModel": "gpt-5.4-mini",
      "economyModel": "deepseek-v4-flash",
      "fallbackModel": "gpt-4.1-mini",
      "economyEnabled": true
    },
    "budgetMode": "unknown",
    "routes": [
      {
        "labels": {
          "route": "direct"
        },
        "value": 2
      }
    ],
    "timeouts": [],
    "fallbacks": [],
    "retries": []
  },
  "budgetStatus": {
    "enabled": true,
    "day": "2026-12-20",
    "timezone": "Europe/Moscow",
    "budgetRub": 100,
    "spentRub": 7.4766,
    "reservedRub": 0,
    "remainingRub": 92.5234,
    "usedPercent": 7.5,
    "mode": "NORMAL",
    "unknownCostCalls": 0
  },
  "reliabilityStats": {
    "breaker": [
      {
        "name": "gpt-4.1-mini",
        "state": "closed",
        "consecutiveFailures": 0,
        "failureThreshold": 4,
        "openMs": 60000,
        "stateChanges": 0,
        "lastTransitionAt": null
      }
    ],
    "timeouts": [],
    "fallbacks": [],
    "retries": [],
    "userLimitRejections": [],
    "budgetRejections": [],
    "queue": {
      "depth": [
        {
          "labels": {
            "queue": "ai-calls"
          },
          "value": 0
        }
      ],
      "running": [
        {
          "labels": {
            "queue": "ai-calls"
          },
          "value": 1
        }
      ]
    }
  }
}
```

> Сравнение с baseline Дня 33: `GET /internal/monitoring/compare-baseline`.