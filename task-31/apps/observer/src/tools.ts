import type { InternalApiClient } from "./internal-api";

/**
 * Observer tools (task 3, section 5). Each tool exposes one Internal
 * Monitoring API read-only endpoint to the agent loop. No shell, no config
 * changes, no writes — the spec forbids them.
 */
export interface ToolSpec {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, { type: string; description: string }>;
      required?: string[];
    };
  };
}

export interface ToolDefinition {
  spec: ToolSpec;
  run(args: Record<string, string>): Promise<unknown>;
}

function buildTools(api: InternalApiClient): ToolDefinition[] {
  const hoursParam = {
    hours: {
      type: "string",
      description: "Window length in hours (1-168), default 24.",
    },
  };

  return [
    {
      spec: {
        type: "function",
        function: {
          name: "api_health",
          description:
            "Состояние API и зависимостей: статус, конфигурация AI/брокера/БД, последние ошибки.",
          parameters: { type: "object", properties: {} },
        },
      },
      run: () => api.get("health"),
    },
    {
      spec: {
        type: "function",
        function: {
          name: "ai_usage",
          description:
            "Использование AI-моделей за окно: вызовы, токены (input/output/cached), разбивка по моделям и типам вызовов.",
          parameters: { type: "object", properties: hoursParam },
        },
      },
      run: (args) => api.get("ai-usage", { hours: args.hours ?? "24" }),
    },
    {
      spec: {
        type: "function",
        function: {
          name: "ai_costs",
          description:
            "Затраты на AI за окно: суммарная стоимость в рублях, доля неизвестной цены, средняя стоимость запроса, топ-дорогой запрос, разбивка по дням.",
          parameters: { type: "object", properties: hoursParam },
        },
      },
      run: (args) => api.get("ai-costs", { hours: args.hours ?? "24" }),
    },
    {
      spec: {
        type: "function",
        function: {
          name: "latency_stats",
          description:
            "Латентности AI за окно: avg/p50/p95/p99 по типам вызовов и по агрегированным запросам.",
          parameters: { type: "object", properties: hoursParam },
        },
      },
      run: (args) => api.get("latency", { hours: args.hours ?? "24" }),
    },
    {
      spec: {
        type: "function",
        function: {
          name: "error_stats",
          description:
            "Ошибки AI за окно: доля ошибок, группировка по типу ошибки и типу вызова.",
          parameters: { type: "object", properties: hoursParam },
        },
      },
      run: (args) => api.get("errors", { hours: args.hours ?? "24" }),
    },
    {
      spec: {
        type: "function",
        function: {
          name: "tool_stats",
          description:
            "Статистика инструментов агента за окно: вызовы, ошибки, латентность по инструментам; статусы подтверждений действий.",
          parameters: { type: "object", properties: hoursParam },
        },
      },
      run: (args) => api.get("tools", { hours: args.hours ?? "24" }),
    },
    {
      spec: {
        type: "function",
        function: {
          name: "top_requests",
          description:
            "Топ AI-запросов за окно по затратам или латентности. metric: cost|latency, limit 1-50 (по умолчанию 10).",
          parameters: {
            type: "object",
            properties: {
              ...hoursParam,
              metric: { type: "string", description: "cost или latency, по умолчанию cost." },
              limit: { type: "string", description: "Сколько строк вернуть (1-50)." },
            },
          },
        },
      },
      run: (args) =>
        api.get("top-requests", {
          hours: args.hours ?? "24",
          metric: args.metric === "latency" ? "latency" : "cost",
          limit: args.limit ?? "10",
        }),
    },
    {
      spec: {
        type: "function",
        function: {
          name: "request_trace",
          description:
            "Полный трейс одного AI-запроса по его requestId (в т.ч. x-request-id из ответа API): модели, инструменты, RAG-поиски, ошибки.",
          parameters: {
            type: "object",
            properties: {
              requestId: { type: "string", description: "ID запроса (uuid или x-request-id)." },
            },
            required: ["requestId"],
          },
        },
      },
      run: (args) => api.get("request-trace", { requestId: args.requestId ?? "" }),
    },
    {
      spec: {
        type: "function",
        function: {
          name: "compare_metrics",
          description:
            "Сравнить метрику с предыдущим периодом той же длины. metric: cost|latency|errors|requests. Возвращает current/previous/changePercent.",
          parameters: {
            type: "object",
            properties: {
              metric: { type: "string", description: "cost, latency, errors или requests." },
              hours: { type: "string", description: "Длина каждого периода в часах (1-168), по умолчанию 24." },
            },
            required: ["metric"],
          },
        },
      },
      run: (args) => api.get("compare", { metric: args.metric ?? "cost", hours: args.hours ?? "24" }),
    },
    {
      spec: {
        type: "function",
        function: {
          name: "server_metrics",
          description:
            "Нагрузка сервера из Prometheus: загрузка CPU, память (использовано/доступно), свободное место на диске, load average.",
          parameters: { type: "object", properties: {} },
        },
      },
      run: () => api.get("server"),
    },

    // --- Task 4: gateway optimization & reliability endpoints (read-only) ---

    {
      spec: {
        type: "function",
        function: {
          name: "cache_stats",
          description:
            "Статистика кэшей AI-gateway (task 4): размер, попадания/промахи, hit-rate, вытеснения по каждому кэшу; счётчики singleflight-объединений.",
          parameters: { type: "object", properties: {} },
        },
      },
      run: () => api.get("cache-stats"),
    },
    {
      spec: {
        type: "function",
        function: {
          name: "routing_stats",
          description:
            "Маршрутизация моделей (task 4): стандартная/экономная/fallback модели, текущий режим бюджета и распределение запросов по маршрутам.",
          parameters: { type: "object", properties: {} },
        },
      },
      run: () => api.get("routing-stats"),
    },
    {
      spec: {
        type: "function",
        function: {
          name: "budget_status",
          description:
            "Состояние дневного AI-бюджета (task 4): лимит, потрачено, зарезервировано, остаток, процент использования, режим (NORMAL/WARNING/ECONOMY/RESTRICTED).",
          parameters: { type: "object", properties: {} },
        },
      },
      run: () => api.get("budget-status"),
    },
    {
      spec: {
        type: "function",
        function: {
          name: "reliability_stats",
          description:
            "Надёжность AI-gateway (task 4): состояние circuit breaker по моделям, таймауты, fallback-переключения, ретраи, отказы лимитов и бюджета, глубина очереди.",
          parameters: { type: "object", properties: {} },
        },
      },
      run: () => api.get("reliability-stats"),
    },
    {
      spec: {
        type: "function",
        function: {
          name: "compare_baseline",
          description:
            "Сравнение оптимизаций (task 4): текущие p50/p95 латентности и средняя стоимость запроса против базового отчёта Дня 33 (reports/day-33-source/baseline.json).",
          parameters: {
            type: "object",
            properties: {
              hours: { type: "string", description: "Окно текущих метрик в часах (1-168), по умолчанию 24." },
            },
          },
        },
      },
      run: (args) => api.get("compare-baseline", { hours: args.hours ?? "24" }),
    },

    // --- Task 5: Scenario Lab ---------------------------------------------

    {
      spec: {
        type: "function",
        function: {
          name: "get_scenario_lab_stats",
          description:
            "Статистика Лаборатории сценариев (task 5): симуляции/интерпретации/объяснения (Prometheus), ошибки, сохранённые сценарии (БД), состояние кэша сценариев.",
          parameters: { type: "object", properties: {} },
        },
      },
      run: () => api.get("scenario-lab"),
    },
  ];
}

export class ToolRegistry {
  private readonly byName = new Map<string, ToolDefinition>();

  constructor(api: InternalApiClient) {
    for (const tool of buildTools(api)) {
      this.byName.set(tool.spec.function.name, tool);
    }
  }

  get specs(): ToolSpec[] {
    return [...this.byName.values()].map((t) => t.spec);
  }

  async run(name: string, args: Record<string, unknown>): Promise<{ result?: unknown; error?: string }> {
    const tool = this.byName.get(name);
    if (!tool) return { error: `unknown tool: ${name}` };
    const stringArgs: Record<string, string> = {};
    for (const [k, v] of Object.entries(args)) {
      if (typeof v === "string") stringArgs[k] = v;
      else if (typeof v === "number" || typeof v === "boolean") stringArgs[k] = String(v);
    }
    try {
      return { result: await tool.run(stringArgs) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
}
