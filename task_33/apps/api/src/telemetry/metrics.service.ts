import { Injectable } from "@nestjs/common";
import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from "prom-client";

export type CallType = "agent" | "analysis" | "embedding" | "observer";
export type CallStatus = "success" | "error";

type ModelLabels = "model" | "callType" | "status";
type TokenLabels = "model" | "callType" | "direction";
type CostLabels = "model" | "callType";
type ErrorLabels = "model" | "callType" | "errorType";
type ToolLabels = "tool" | "status";

/**
 * In-process Prometheus metrics for the AI surface. Only low-cardinality
 * labels (model, callType, tool, status, endpoint template) — never
 * requestId/userId, so the TSDB stays small on the 2 GB VPS.
 */
@Injectable()
export class MetricsService {
  /** Per-instance registry: avoids double registration across test app instances. */
  readonly registry = new Registry();

  readonly httpRequestsTotal: Counter<"endpoint" | "method" | "status">;
  readonly httpRequestDuration: Histogram<"endpoint" | "method">;

  readonly aiModelCallsTotal: Counter<ModelLabels>;
  readonly aiTokensTotal: Counter<TokenLabels>;
  readonly aiCostRubTotal: Counter<CostLabels>;
  readonly aiLatencySeconds: Histogram<CostLabels>;
  readonly aiErrorsTotal: Counter<ErrorLabels>;

  readonly agentToolCallsTotal: Counter<ToolLabels>;
  readonly agentToolDurationSeconds: Histogram<"tool">;
  readonly agentIterationsTotal: Counter<string>;
  readonly agentRequestsTotal: Counter<"status">;

  readonly ragSearchesTotal: Counter<"status">;
  readonly ragSearchDurationSeconds: Histogram<string>;

  /** 1 when the last SELECT 1 probe succeeded (feeds the PostgresDown alert). */
  readonly dbUp: Gauge<"service">;

  constructor() {
    collectDefaultMetrics({ register: this.registry, prefix: "investai_process_" });

    this.httpRequestsTotal = new Counter({
      name: "http_requests_total",
      help: "Total HTTP requests by endpoint template and status code.",
      labelNames: ["endpoint", "method", "status"],
      registers: [this.registry],
    });
    this.httpRequestDuration = new Histogram({
      name: "http_request_duration_seconds",
      help: "HTTP request latency in seconds by endpoint template.",
      labelNames: ["endpoint", "method"],
      // Wide low-cardinality buckets: an AI call can legitimately take 60s.
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
      registers: [this.registry],
    });

    this.aiModelCallsTotal = new Counter({
      name: "ai_model_calls_total",
      help: "Generative model and embedding calls by model, type and status.",
      labelNames: ["model", "callType", "status"],
      registers: [this.registry],
    });
    this.aiTokensTotal = new Counter({
      name: "ai_tokens_total",
      help: "Tokens consumed, direction input|output|cached.",
      labelNames: ["model", "callType", "direction"],
      registers: [this.registry],
    });
    this.aiCostRubTotal = new Counter({
      name: "ai_cost_rub_total",
      help: "Accumulated AI spend in RUB; only successful priced calls.",
      labelNames: ["model", "callType"],
      registers: [this.registry],
    });
    this.aiLatencySeconds = new Histogram({
      name: "ai_latency_seconds",
      help: "Model call latency in seconds.",
      labelNames: ["model", "callType"],
      buckets: [0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
      registers: [this.registry],
    });
    this.aiErrorsTotal = new Counter({
      name: "ai_errors_total",
      help: "Failed model/tool calls by coarse error type.",
      labelNames: ["model", "callType", "errorType"],
      registers: [this.registry],
    });

    this.agentToolCallsTotal = new Counter({
      name: "agent_tool_calls_total",
      help: "Agent tool invocations by tool name and status.",
      labelNames: ["tool", "status"],
      registers: [this.registry],
    });
    this.agentToolDurationSeconds = new Histogram({
      name: "agent_tool_duration_seconds",
      help: "Agent tool execution time in seconds by tool name.",
      labelNames: ["tool"],
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      registers: [this.registry],
    });
    this.agentIterationsTotal = new Counter({
      name: "agent_iterations_total",
      help: "Total agent loop iterations (model turns with tool plans).",
      registers: [this.registry],
    });
    this.agentRequestsTotal = new Counter({
      name: "agent_requests_total",
      help: "Completed agent chat turns by status.",
      labelNames: ["status"],
      registers: [this.registry],
    });

    this.ragSearchesTotal = new Counter({
      name: "rag_searches_total",
      help: "Vector searches by status.",
      labelNames: ["status"],
      registers: [this.registry],
    });
    this.ragSearchDurationSeconds = new Histogram({
      name: "rag_search_duration_seconds",
      help: "Vector search duration (embedding + SQL) in seconds.",
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
      registers: [this.registry],
    });

    this.dbUp = new Gauge({
      name: "investai_db_up",
      help: "PostgreSQL reachability probe from the API process (1 = up).",
      labelNames: ["service"],
      registers: [this.registry],
    });
    this.dbUp.labels("postgres").set(0);
  }

  /** Best-effort DB probe result setter. */
  setDbUp(up: boolean): void {
    this.safe(() => {
      this.dbUp.labels("postgres").set(up ? 1 : 0);
    });
  }

  async serveMetrics(): Promise<string> {
    return this.registry.metrics();
  }

  /** Safe wrapper: metrics must never break the request path. */
  private safe(fn: () => void): void {
    try {
      fn();
    } catch {
      // Metrics are best-effort; failures are silently ignored.
    }
  }

  observeModelCall(input: {
    model: string;
    callType: CallType;
    status: CallStatus;
    latencyMs: number;
    inputTokens?: number | null;
    outputTokens?: number | null;
    cachedTokens?: number | null;
    costTotalRub?: number | null;
    errorType?: string | null;
    agentIterations?: number | null;
  }): void {
    this.safe(() => {
      this.aiModelCallsTotal
        .labels(input.model, input.callType, input.status)
        .inc();
      this.aiLatencySeconds
        .labels(input.model, input.callType)
        .observe(input.latencyMs / 1000);
      if (input.status === "error" && input.errorType) {
        this.aiErrorsTotal.labels(input.model, input.callType, input.errorType).inc();
      }
      if (input.status === "success") {
        if (typeof input.inputTokens === "number") {
          this.aiTokensTotal.labels(input.model, input.callType, "input").inc(input.inputTokens);
        }
        if (typeof input.outputTokens === "number") {
          this.aiTokensTotal.labels(input.model, input.callType, "output").inc(input.outputTokens);
        }
        if (typeof input.cachedTokens === "number" && input.cachedTokens > 0) {
          this.aiTokensTotal.labels(input.model, input.callType, "cached").inc(input.cachedTokens);
        }
        if (typeof input.costTotalRub === "number") {
          this.aiCostRubTotal.labels(input.model, input.callType).inc(input.costTotalRub);
        }
      }
    });
  }

  observeAgentRequest(status: CallStatus, iterations: number): void {
    this.safe(() => {
      this.agentRequestsTotal.labels(status).inc();
      this.agentIterationsTotal.inc(iterations);
    });
  }

  observeToolCall(tool: string, status: CallStatus, durationMs: number): void {
    this.safe(() => {
      this.agentToolCallsTotal.labels(tool, status).inc();
      this.agentToolDurationSeconds.labels(tool).observe(durationMs / 1000);
    });
  }

  observeRagSearch(status: CallStatus, durationMs: number): void {
    this.safe(() => {
      this.ragSearchesTotal.labels(status).inc();
      this.ragSearchDurationSeconds.observe(durationMs / 1000);
    });
  }
}
