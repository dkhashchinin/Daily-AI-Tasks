import { Body, Controller, Get, Post, Query, UseGuards } from "@nestjs/common";
import { MonitoringGuard } from "./monitoring.guard";
import {
  MonitoringService,
  parseWindow,
} from "./monitoring.service";
import { MonitoringOptimizationService } from "./monitoring-optimization.service";

function safeNumber(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function safeSort(value: unknown): "cost" | "duration" {
  return value === "duration" ? "duration" : "cost";
}

/**
 * Internal Monitoring API (task 3, section 4). Mounted WITHOUT the /api/v1
 * prefix at /internal/monitoring/*; Caddy never proxies /internal/*, so the
 * routes are reachable only inside the docker network. Every endpoint is
 * protected by MonitoringGuard.
 */
@Controller("internal/monitoring")
@UseGuards(MonitoringGuard)
export class MonitoringController {
  constructor(
    private readonly monitoring: MonitoringService,
    private readonly optimization: MonitoringOptimizationService,
  ) {}

  @Get("health")
  health(): Promise<Record<string, unknown>> {
    return this.monitoring.health();
  }

  @Get("ai-usage")
  aiUsage(@Query("from") from?: string, @Query("to") to?: string, @Query("source") source?: string) {
    return this.monitoring.aiUsage(parseWindow(from, to), source || undefined);
  }

  @Get("ai-costs")
  aiCosts(@Query("from") from?: string, @Query("to") to?: string, @Query("source") source?: string) {
    return this.monitoring.aiCosts(parseWindow(from, to), source || undefined);
  }

  @Get("latency")
  latency(@Query("from") from?: string, @Query("to") to?: string, @Query("source") source?: string) {
    return this.monitoring.latency(parseWindow(from, to), source || undefined);
  }

  @Get("errors")
  errors(@Query("from") from?: string, @Query("to") to?: string, @Query("source") source?: string) {
    return this.monitoring.errors(parseWindow(from, to), source || undefined);
  }

  @Get("tools")
  tools(@Query("from") from?: string, @Query("to") to?: string) {
    return this.monitoring.tools(parseWindow(from, to));
  }

  @Get("top-requests")
  topRequests(
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("sort") sort?: string,
    @Query("limit") limit?: string,
    @Query("source") source?: string,
  ) {
    return this.monitoring.topRequests(
      parseWindow(from, to),
      safeSort(sort),
      safeNumber(limit, 10),
      source || undefined,
    );
  }

  @Get("request-trace")
  requestTrace(@Query("requestId") requestId?: string) {
    return this.monitoring.requestTrace(requestId ?? "");
  }

  @Get("server")
  server() {
    return this.monitoring.server();
  }

  @Get("compare")
  compare(
    @Query("metric") metric?: string,
    @Query("currentFrom") currentFrom?: string,
    @Query("currentTo") currentTo?: string,
    @Query("previousFrom") previousFrom?: string,
    @Query("previousTo") previousTo?: string,
  ) {
    return this.monitoring.compare({
      metric: metric ?? "",
      currentFrom: currentFrom ?? "",
      currentTo: currentTo ?? "",
      previousFrom: previousFrom ?? "",
      previousTo: previousTo ?? "",
    });
  }

  // --- Task 4: optimization & reliability endpoints ---------------------------

  @Get("cache-stats")
  cacheStats() {
    return this.optimization.cacheStats();
  }

  @Get("routing-stats")
  routingStats() {
    return this.optimization.routingStats();
  }

  @Get("budget-status")
  budgetStatus() {
    return this.optimization.budgetStatus();
  }

  /** Task 5: Scenario Lab stats (counters + DB aggregates). */
  @Get("scenario-lab")
  scenarioLab() {
    return this.optimization.scenarioLab();
  }

  @Get("reliability-stats")
  reliabilityStats() {
    return this.optimization.reliabilityStats();
  }

  @Get("compare-baseline")
  compareBaseline(
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("hours") hours?: string,
  ) {
    return this.optimization.compareBaseline(from, to, hours);
  }

  @Post("cache-clear")
  cacheClear(@Body() body?: { cache?: string }) {
    return this.optimization.cacheClear(body?.cache);
  }
}
