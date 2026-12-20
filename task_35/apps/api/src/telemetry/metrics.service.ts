import { Injectable } from "@nestjs/common";
import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from "prom-client";

export type CallType = "agent" | "analysis" | "embedding" | "observer" | "scenario_interpret" | "scenario_explain";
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

  // --- Task 5: Scenario Lab -------------------------------------------------
  readonly scenarioSimulationsTotal: Counter<"status" | "dataMode" | "targetType">;
  readonly scenarioSimulationDuration: Histogram<"dataMode">;
  readonly scenarioInterpretationsTotal: Counter<"status" | "source">;
  readonly scenarioExplanationsTotal: Counter<"status" | "source">;
  readonly scenarioErrorsTotal: Counter<"source">;
  readonly scenarioSavedTotal: Counter<"status">;

  /** 1 when the last SELECT 1 probe succeeded (feeds the PostgresDown alert). */
  readonly dbUp: Gauge<"service">;

  // --- Task 4: gateway metrics (cache, routes, reliability, budget) --------
  readonly aiCacheHitsTotal: Counter<"kind">;
  readonly aiCacheMissesTotal: Counter<"kind">;
  readonly aiCoalescedRequestsTotal: Counter<"kind">;
  readonly aiRouteRequestsTotal: Counter<"route">;
  readonly aiRetriesTotal: Counter<"model" | "callType">;
  readonly aiTimeoutsTotal: Counter<"model" | "callType">;
  readonly aiFallbackTotal: Counter<"model" | "callType">;
  readonly aiUserLimitRejectionsTotal: Counter<"scope">;
  readonly aiBudgetRejectionsTotal: Counter<"reason">;
  readonly aiQueueWaitSeconds: Histogram<"queue">;
  readonly aiCircuitBreakerState: Gauge<"model">;
  readonly aiQueueDepth: Gauge<"queue">;
  readonly aiQueueRunning: Gauge<"queue">;
  readonly aiBudgetRub: Gauge<"kind">;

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

    this.scenarioSimulationsTotal = new Counter({
      name: "scenario_simulations_total",
      help: "Deterministic scenario simulations by status, dataMode and dominant target type.",
      labelNames: ["status", "dataMode", "targetType"],
      registers: [this.registry],
    });
    this.scenarioSimulationDuration = new Histogram({
      name: "scenario_simulation_duration_seconds",
      help: "Scenario simulation (backend compute, no AI) duration in seconds.",
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
      registers: [this.registry],
    });
    this.scenarioInterpretationsTotal = new Counter({
      name: "scenario_interpretations_total",
      help: "AI scenario text interpretations by outcome (ready, needs_clarification, error, cached) and source.",
      labelNames: ["status", "source"],
      registers: [this.registry],
    });
    this.scenarioExplanationsTotal = new Counter({
      name: "scenario_explanations_total",
      help: "AI scenario explanations by outcome (success, fallback, cached) and source.",
      labelNames: ["status", "source"],
      registers: [this.registry],
    });
    this.scenarioErrorsTotal = new Counter({
      name: "scenario_errors_total",
      help: "Scenario Lab request errors by coarse kind and client source.",
      labelNames: ["source"],
      registers: [this.registry],
    });
    this.scenarioSavedTotal = new Counter({
      name: "scenario_saved_total",
      help: "Saved scenario mutations by status (created, deleted, not_found).",
      labelNames: ["status"],
      registers: [this.registry],
    });

    this.dbUp = new Gauge({
      name: "investai_db_up",
      help: "PostgreSQL reachability probe from the API process (1 = up).",
      labelNames: ["service"],
      registers: [this.registry],
    });
    this.dbUp.labels("postgres").set(0);

    this.aiCacheHitsTotal = new Counter({
      name: "ai_cache_hits_total",
      help: "Gateway cache hits by payload kind (analysis, agent, rag, embeddings, portfolio, quote).",
      labelNames: ["kind"],
      registers: [this.registry],
    });
    this.aiCacheMissesTotal = new Counter({
      name: "ai_cache_misses_total",
      help: "Gateway cache misses by payload kind.",
      labelNames: ["kind"],
      registers: [this.registry],
    });
    this.aiCoalescedRequestsTotal = new Counter({
      name: "ai_coalesced_requests_total",
      help: "Requests that joined an identical in-flight execution instead of starting their own.",
      labelNames: ["kind"],
      registers: [this.registry],
    });
    this.aiRouteRequestsTotal = new Counter({
      name: "ai_route_requests_total",
      help: "AI chat requests by resolved route (direct, cache, economy, standard, fallback).",
      labelNames: ["route"],
      registers: [this.registry],
    });
    this.aiRetriesTotal = new Counter({
      name: "ai_retries_total",
      help: "Model call retry attempts after a retryable failure.",
      labelNames: ["model", "callType"],
      registers: [this.registry],
    });
    this.aiTimeoutsTotal = new Counter({
      name: "ai_timeouts_total",
      help: "Model calls aborted by the gateway timeout.",
      labelNames: ["model", "callType"],
      registers: [this.registry],
    });
    this.aiFallbackTotal = new Counter({
      name: "ai_fallback_total",
      help: "Calls completed on a fallback model after the primary failed.",
      labelNames: ["model", "callType"],
      registers: [this.registry],
    });
    this.aiUserLimitRejectionsTotal = new Counter({
      name: "ai_user_limit_rejections_total",
      help: "Requests rejected by per-user limits, by scope (minute, hour, day, concurrent).",
      labelNames: ["scope"],
      registers: [this.registry],
    });
    this.aiBudgetRejectionsTotal = new Counter({
      name: "ai_budget_rejections_total",
      help: "Paid calls rejected by the daily budget guard, by reason.",
      labelNames: ["reason"],
      registers: [this.registry],
    });
    this.aiQueueWaitSeconds = new Histogram({
      name: "ai_queue_wait_seconds",
      help: "Time a call spent waiting for a gateway queue slot.",
      labelNames: ["queue"],
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20],
      registers: [this.registry],
    });
    this.aiCircuitBreakerState = new Gauge({
      name: "ai_circuit_breaker_state",
      help: "Circuit breaker state per model: 0 closed, 1 half_open, 2 open.",
      labelNames: ["model"],
      registers: [this.registry],
    });
    this.aiQueueDepth = new Gauge({
      name: "ai_queue_depth",
      help: "Current gateway queue depth.",
      labelNames: ["queue"],
      registers: [this.registry],
    });
    this.aiQueueRunning = new Gauge({
      name: "ai_queue_running",
      help: "Currently executing gateway calls.",
      labelNames: ["queue"],
      registers: [this.registry],
    });
    this.aiBudgetRub = new Gauge({
      name: "ai_budget_rub",
      help: "Daily budget ledger in RUB by kind (spent, reserved, remaining).",
      labelNames: ["kind"],
      registers: [this.registry],
    });
  }

  /**
   * Task 4: reads a counter/gauge from this instance's registry for the
   * internal monitoring endpoints. Returns metric rows (label pairs + value),
   * or an empty array when the metric does not exist yet.
   */
  async readMetric(name: string): Promise<Array<{ labels: Record<string, string>; value: number }>> {
    try {
      const metric = this.registry.getSingleMetric(name);
      if (!metric) return [];
      const values = await metric.get();
      return (values.values ?? []).map((v) => ({
        labels: Object.fromEntries(Object.entries(v.labels ?? {}).map(([k, val]) => [k, String(val)])),
        value: v.value,
      }));
    } catch {
      return [];
    }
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

  // --- Task 4 helpers ------------------------------------------------------

  observeCache(kind: string, hit: boolean): void {
    this.safe(() => {
      if (hit) this.aiCacheHitsTotal.labels(kind).inc();
      else this.aiCacheMissesTotal.labels(kind).inc();
    });
  }

  observeCoalesced(kind: string): void {
    this.safe(() => this.aiCoalescedRequestsTotal.labels(kind).inc());
  }

  observeRoute(route: string): void {
    this.safe(() => this.aiRouteRequestsTotal.labels(route).inc());
  }

  observeRetry(model: string, callType: string): void {
    this.safe(() => this.aiRetriesTotal.labels(model, callType).inc());
  }

  observeTimeout(model: string, callType: string): void {
    this.safe(() => this.aiTimeoutsTotal.labels(model, callType).inc());
  }

  observeFallback(primaryModel: string, callType: string): void {
    this.safe(() => this.aiFallbackTotal.labels(primaryModel, callType).inc());
  }

  observeUserLimitRejection(scope: string): void {
    this.safe(() => this.aiUserLimitRejectionsTotal.labels(scope).inc());
  }

  observeBudgetRejection(reason: string): void {
    this.safe(() => this.aiBudgetRejectionsTotal.labels(reason).inc());
  }

  observeQueueWait(queue: string, waitMs: number): void {
    this.safe(() => this.aiQueueWaitSeconds.labels(queue).observe(waitMs / 1000));
  }

  setBreakerState(model: string, state: "closed" | "open" | "half_open"): void {
    this.safe(() => {
      const value = state === "closed" ? 0 : state === "half_open" ? 1 : 2;
      this.aiCircuitBreakerState.labels(model).set(value);
    });
  }

  setQueueGauges(queue: string, running: number, depth: number): void {
    this.safe(() => {
      this.aiQueueRunning.labels(queue).set(running);
      this.aiQueueDepth.labels(queue).set(depth);
    });
  }

  setBudgetGauges(spentRub: number, reservedRub: number, remainingRub: number, mode: string): void {
    this.safe(() => {
      this.aiBudgetRub.labels("spent").set(spentRub);
      this.aiBudgetRub.labels("reserved").set(reservedRub);
      this.aiBudgetRub.labels("remaining").set(remainingRub);
      this.aiBudgetRub.labels("mode_points").set(
        mode === "RESTRICTED" ? 3 : mode === "ECONOMY" ? 2 : mode === "WARNING" ? 1 : 0,
      );
    });
  }

  // --- Task 5: Scenario Lab helpers ----------------------------------------

  observeSimulation(status: "success" | "error", dataMode: string, targetType: string, durationMs: number): void {
    this.safe(() => {
      this.scenarioSimulationsTotal.labels(status, dataMode, targetType).inc();
      if (status === "success") {
        this.scenarioSimulationDuration.labels(dataMode).observe(durationMs / 1000);
      }
    });
  }

  observeInterpretation(status: string, source: string): void {
    this.safe(() => this.scenarioInterpretationsTotal.labels(status, source).inc());
  }

  observeExplanation(status: string, source: string): void {
    this.safe(() => this.scenarioExplanationsTotal.labels(status, source).inc());
  }

  observeScenarioError(source: string): void {
    this.safe(() => this.scenarioErrorsTotal.labels(source).inc());
  }

  observeScenarioSaved(status: "created" | "deleted" | "not_found"): void {
    this.safe(() => this.scenarioSavedTotal.labels(status).inc());
  }
}
