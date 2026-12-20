import { Injectable } from "@nestjs/common";
import { readFile } from "node:fs/promises";
import { caches } from "../gateway/caches";
import { BudgetService } from "../gateway/budget.service";
import { GatewayChatClient } from "../gateway/gateway-chat.client";
import { ConfigService } from "../config/config.service";
import { MetricsService } from "../telemetry/metrics.service";
import { PrismaService } from "../prisma/prisma.service";
import { MonitoringService, parseWindow } from "./monitoring.service";

interface BaselineFile {
  summary: {
    totalRequests: number;
    p50LatencyMs: number;
    p95LatencyMs: number;
    avgLatencyMs: number;
    avgCostPerRequestRub: number;
  };
}

/**
 * Task 4 optimization/reliability monitoring endpoints under
 * /internal/monitoring: cache statistics, model routing decisions, budget
 * status, reliability counters and the before/after baseline comparison.
 */
@Injectable()
export class MonitoringOptimizationService {
  constructor(
    private readonly budget: BudgetService,
    private readonly gatewayClient: GatewayChatClient,
    private readonly config: ConfigService,
    private readonly metrics: MetricsService,
    private readonly monitoring: MonitoringService,
    private readonly prisma: PrismaService,
  ) {}

  /** Per-cache stats + coalescing counters (task 4 §4). */
  async cacheStats() {
    const cacheRows = Object.values(caches).map((c) => {
      const s = c.stats();
      const total = s.hits + s.misses;
      return { ...s, hitRate: total > 0 ? Number((s.hits / total).toFixed(3)) : 0 };
    });
    return {
      caches: cacheRows,
      coalesced: await this.metrics.readMetric("ai_coalesced_requests_total"),
      cacheHits: await this.metrics.readMetric("ai_cache_hits_total"),
      cacheMisses: await this.metrics.readMetric("ai_cache_misses_total"),
    };
  }

  /** Routing configuration + observed route distribution (task 4 §5). */
  async routingStats() {
    return {
      routing: {
        standardModel: this.config.env.AI_MODEL,
        economyModel: this.config.env.AI_ECONOMY_MODEL || null,
        fallbackModel: this.config.env.AI_FALLBACK_MODEL || null,
        economyEnabled: this.config.env.AI_ECONOMY_MODEL.length > 0,
      },
      budgetMode: this.budget.cachedMode() ?? "unknown",
      routes: await this.metrics.readMetric("ai_route_requests_total"),
      timeouts: await this.metrics.readMetric("ai_timeouts_total"),
      fallbacks: await this.metrics.readMetric("ai_fallback_total"),
      retries: await this.metrics.readMetric("ai_retries_total"),
    };
  }

  /** Current daily budget status (task 4 §8). */
  async budgetStatus() {
    return this.budget.getStatus(true);
  }

  /** Reliability counters: timeouts, fallbacks, retries, breaker, queue. */
  async reliabilityStats() {
    return {
      breaker: this.gatewayClient.breakerSnapshot(),
      timeouts: await this.metrics.readMetric("ai_timeouts_total"),
      fallbacks: await this.metrics.readMetric("ai_fallback_total"),
      retries: await this.metrics.readMetric("ai_retries_total"),
      userLimitRejections: await this.metrics.readMetric("ai_user_limit_rejections_total"),
      budgetRejections: await this.metrics.readMetric("ai_budget_rejections_total"),
      queue: {
        depth: await this.metrics.readMetric("ai_queue_depth"),
        running: await this.metrics.readMetric("ai_queue_running"),
      },
    };
  }

  /**
   * Task 5: Scenario Lab stats — Prometheus counters + DB state. The
   * scenario_* counters are process-local; AiRequest rows (callType
   * scenario_*) and SavedScenario are durable.
   */
  async scenarioLab() {
    let db: Record<string, unknown> = { available: false };
    try {
      if (this.prisma.databaseConfigured) {
        const [savedTotal, byDataMode, aiRequests] = await Promise.all([
          this.prisma.savedScenario.count(),
          this.prisma.savedScenario.groupBy({ by: ["dataMode"], _count: true }),
          this.prisma.aiRequest.groupBy({
            by: ["callType", "status"],
            where: { callType: { in: ["scenario_interpret", "scenario_explain"] } },
            _count: true,
          }),
        ]);
        db = {
          available: true,
          savedScenarios: savedTotal,
          savedByDataMode: byDataMode.map((g) => ({ dataMode: g.dataMode, count: g._count })),
          aiRequestsByCallTypeAndStatus: aiRequests.map((g) => ({
            callType: g.callType,
            status: g.status,
            count: g._count,
          })),
        };
      }
    } catch {
      db = { available: false };
    }

    return {
      simulations: await this.metrics.readMetric("scenario_simulations_total"),
      simulationDuration: await this.metrics.readMetric("scenario_simulation_duration_seconds"),
      interpretations: await this.metrics.readMetric("scenario_interpretations_total"),
      explanations: await this.metrics.readMetric("scenario_explanations_total"),
      errors: await this.metrics.readMetric("scenario_errors_total"),
      saved: await this.metrics.readMetric("scenario_saved_total"),
      scenarioCache: (() => {
        const s = caches.scenario.stats();
        const total = s.hits + s.misses;
        return { ...s, hitRate: total > 0 ? Number((s.hits / total).toFixed(3)) : 0 };
      })(),
      db,
    };
  }

  /**
   * Task 4 §13: compares the Day-33 baseline report with the current
   * optimized window (latency/cost). Both sides come from the same
   * aggregation logic so the comparison is apples-to-apples.
   */
  async compareBaseline(from?: string, to?: string, hours?: string) {
    let baseline: BaselineFile | null = null;
    let baselineError: string | null = null;
    try {
      baseline = JSON.parse(await readFile(this.config.env.BASELINE_REPORT_FILE, "utf-8")) as BaselineFile;
    } catch (err) {
      baselineError = `baseline file unavailable: ${(err as Error).message.slice(0, 120)}`;
    }

    // from/to take precedence; otherwise the window is the last `hours` (default 24).
    let win;
    if (from || to) {
      win = parseWindow(from, to);
    } else {
      const h = Number(hours);
      const windowMs = (Number.isFinite(h) && h > 0 ? Math.min(h, 168) : 24) * 3600 * 1000;
      win = parseWindow(new Date(Date.now() - windowMs).toISOString(), new Date().toISOString());
    }
    const [currentLatency, currentUsage] = await Promise.all([
      this.monitoring.latency(win),
      // aiCosts (not aiUsage) carries the per-request cost aggregate
      // (avgCostPerRequestRub) that the Day-33 baseline summary uses.
      this.monitoring.aiCosts(win),
    ]);

    // The Day-33 baseline measured /agent/chat (callType "agent"); prefer
    // that row, falling back to the analysis endpoint row when only analysis
    // traffic exists in the window.
    const analysisRow =
      this.pickLatencyRow(currentLatency, "agent") ?? this.pickLatencyRow(currentLatency, "analysis");
    const avgCost = typeof currentUsage["avgCostPerRequestRub"] === "number" ? currentUsage["avgCostPerRequestRub"] : null;
    const current = {
      window: { from, to },
      p50LatencyMs: analysisRow?.p50Ms ?? null,
      p95LatencyMs: analysisRow?.p95Ms ?? null,
      avgCostPerRequestRub: avgCost,
    };

    const delta =
      baseline && current.p50LatencyMs !== null
        ? {
            p50LatencyMsPercent: this.percentDelta(
              current.p50LatencyMs,
              baseline.summary.p50LatencyMs,
            ),
            avgCostPerRequestRubPercent:
              current.avgCostPerRequestRub !== null
                ? this.percentDelta(current.avgCostPerRequestRub, baseline.summary.avgCostPerRequestRub)
                : null,
          }
        : null;

    return { baseline: baseline ? baseline.summary : null, baselineError, current, delta };
  }

  private pickLatencyRow(latency: Record<string, unknown>, callType: string) {
    const rows = (latency["aiRequests"] as Array<{ callType: string; p50Ms: number | null; p95Ms: number | null }>) ?? [];
    return rows.find((r) => r.callType === callType) ?? null;
  }

  private percentDelta(current: number, base: number): number {
    if (!base) return 0;
    return Number((((current - base) / base) * 100).toFixed(1));
  }

  /** Clears one named cache or all of them (ops escape hatch). */
  cacheClear(name?: string) {
    const entries = Object.entries(caches) as Array<[string, { clear(): void }]>;
    if (name) {
      const target = entries.find(([key]) => key === name);
      if (target) {
        target[1].clear();
        return { cleared: [name] };
      }
      return { cleared: [], reason: `unknown cache: ${name}` };
    }
    for (const [, cache] of entries) cache.clear();
    return { cleared: entries.map(([key]) => key) };
  }
}
