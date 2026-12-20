# Reliability run (task 4, section 13)

Сгенерировано: 2026-12-19T23:30:08.126Z · API: http://api:3000/api/v1

| Фаза | Размер | 200 | 429 | 5xx | Ключевой вывод |
|---|---|---|---|---|---|
| burst | 10 | 2 | 8 | 0 | coalescing + limits under parallel load |
| sustained | 20 | 0 | 20 | 0 | 429 → восстановление не зафиксировано |
| outage | 3 | — | — | — | graceful: да |
| queue | 12 | 0 | — | 0 | rejected: 12, max latency: 30 мс |

## Снимок шлюза после прогона

```json
{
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
    "userLimitRejections": [
      {
        "labels": {
          "scope": "concurrent"
        },
        "value": 8
      },
      {
        "labels": {
          "scope": "minute"
        },
        "value": 35
      }
    ],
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
        "misses": 4,
        "evictions": 0,
        "hitRate": 0.75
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
    "budgetMode": "NORMAL",
    "routes": [
      {
        "labels": {
          "route": "direct"
        },
        "value": 4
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