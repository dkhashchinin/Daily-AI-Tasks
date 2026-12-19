# Reliability run (task 4, section 13)

Сгенерировано: 2026-12-19T23:36:28.220Z · API: http://api:3000/api/v1

| Фаза | Размер | 200 | 429 | 5xx | Ключевой вывод |
|---|---|---|---|---|---|
| burst | 10 | 0 | 8 | 2 | coalescing + limits under parallel load |
| sustained | 20 | 0 | 0 | 20 | 429 → восстановление не зафиксировано |
| outage | 3 | — | — | — | graceful: да |
| queue | 12 | 0 | — | 2 | rejected: 10, max latency: 50 мс |

## Снимок шлюза после прогона

```json
{
  "reliabilityStats": {
    "breaker": [],
    "timeouts": [],
    "fallbacks": [],
    "retries": [],
    "userLimitRejections": [
      {
        "labels": {
          "scope": "concurrent"
        },
        "value": 54
      }
    ],
    "budgetRejections": [],
    "queue": {
      "depth": [],
      "running": []
    }
  },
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
        "size": 0,
        "hits": 0,
        "misses": 31,
        "evictions": 0,
        "hitRate": 0
      },
      {
        "name": "rag",
        "size": 0,
        "hits": 0,
        "misses": 0,
        "evictions": 0,
        "hitRate": 0
      },
      {
        "name": "embeddings",
        "size": 0,
        "hits": 0,
        "misses": 0,
        "evictions": 0,
        "hitRate": 0
      },
      {
        "name": "portfolio",
        "size": 1,
        "hits": 48,
        "misses": 2,
        "evictions": 0,
        "hitRate": 0.96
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
    "cacheHits": [],
    "cacheMisses": [
      {
        "labels": {
          "kind": "agent"
        },
        "value": 31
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
    "budgetMode": "NORMAL",
    "routes": [
      {
        "labels": {
          "route": "direct"
        },
        "value": 50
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
  }
}
```