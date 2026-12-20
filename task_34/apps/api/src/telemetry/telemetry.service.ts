import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { StructuredLogger } from "../common/logger";
import { getRequestSource, getRequestId } from "../common/request-context";
import { MetricsService, type CallType } from "./metrics.service";
import { PricingService } from "./pricing.service";

export type TelemetryStatus = "success" | "error";

export interface ModelCallInput {
  aiRequestId?: string | null;
  provider: string;
  model: string;
  callType: CallType;
  /** Overrides the request-context source (observer runs, scripts, tests). */
  source?: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedTokens?: number | null;
  /** Provider-reported actual cost in RUB; wins over the tariff math. */
  providerCostRub?: number | null;
  latencyMs: number;
  status: TelemetryStatus;
  errorType?: string | null;
  errorMessage?: string | null;
  attempt?: number;
  agentIteration?: number | null;
}

export interface RagSearchInput {
  aiRequestId?: string | null;
  durationMs: number;
  embeddingLatencyMs: number;
  chunksReturned: number;
  contextChars: number;
  status: TelemetryStatus;
}

/**
 * AI telemetry writer. Every write is wrapped: a telemetry failure is logged
 * and swallowed so the user-facing request never breaks (task 3 requirement).
 * Rows contain metadata only — never prompts, responses or portfolio data.
 */
@Injectable()
export class TelemetryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
    private readonly metrics: MetricsService,
    private readonly logger: StructuredLogger,
  ) {}

  /** Source for records created outside an HTTP request context. */
  static readonly SCRIPT_SOURCE = "baseline";

  /** Creates the aggregate AiRequest row; returns null when disabled. */
  async startAiRequest(callType: CallType, sourceOverride?: string): Promise<string | null> {
    const source = sourceOverride ?? getRequestSource();
    try {
      if (!this.prisma.databaseConfigured) return null;
      // httpRequestId links the trace endpoint to the id the client saw.
      const row = await this.prisma.aiRequest.create({
        data: { source, callType, status: "running", httpRequestId: getRequestId() ?? null },
      });
      return row.id;
    } catch (err) {
      this.logger.warn(`AiRequest create failed: ${(err as Error).message}`, "TelemetryService");
      return null;
    }
  }

  /** Finalizes the aggregate with totals. Never throws. */
  async finishAiRequest(input: {
    aiRequestId: string | null;
    status: TelemetryStatus;
    totalLatencyMs?: number;
    totalCostRub?: number | null;
    modelCallCount?: number;
    toolCallCount?: number;
    errorType?: string | null;
  }): Promise<void> {
    if (!input.aiRequestId) return;
    try {
      // When the caller does not know the total, derive it from the frozen
      // per-call costs written by recordModelCall (nulls ignored by SQL SUM).
      let totalCostRub = input.totalCostRub;
      if (totalCostRub === undefined) {
        const agg = await this.prisma.aiModelCall.aggregate({
          where: { aiRequestId: input.aiRequestId },
          _sum: { costTotalRub: true },
        });
        totalCostRub = agg._sum.costTotalRub ?? null;
      }
      await this.prisma.aiRequest.update({
        where: { id: input.aiRequestId },
        data: {
          status: input.status,
          ...(input.totalLatencyMs !== undefined ? { totalLatencyMs: input.totalLatencyMs } : {}),
          ...(totalCostRub !== undefined ? { totalCostRub } : {}),
          ...(input.modelCallCount !== undefined ? { modelCallCount: input.modelCallCount } : {}),
          ...(input.toolCallCount !== undefined ? { toolCallCount: input.toolCallCount } : {}),
          ...(input.errorType ? { errorType: input.errorType } : {}),
        },
      });
    } catch (err) {
      this.logger.warn(`AiRequest finish failed: ${(err as Error).message}`, "TelemetryService");
    }
  }

  /**
   * Records one generative call (model or embeddings), computes its frozen
   * cost and updates Prometheus counters. Never throws.
   */
  async recordModelCall(input: ModelCallInput): Promise<CostOfCall | null> {
    try {
      // Cost is only meaningful for successful calls (failed calls have no usage).
      const cost =
        input.status === "success"
          ? await this.pricing.computeCost(
              input.model,
              input.callType === "embedding" ? "embedding" : "chat",
              {
                inputTokens: input.inputTokens ?? null,
                outputTokens: input.outputTokens ?? null,
                cachedTokens: input.cachedTokens ?? null,
              },
              input.providerCostRub ?? null,
            )
          : { costInputRub: null, costOutputRub: null, costTotalRub: null, costStatus: "unknown" as const };

      if (this.prisma.databaseConfigured) {
        await this.prisma.aiModelCall.create({
          data: {
            aiRequestId: input.aiRequestId ?? null,
            provider: input.provider,
            model: input.model,
            callType: input.callType,
            source: input.source ?? getRequestSource(),
            inputTokens: input.inputTokens ?? null,
            outputTokens: input.outputTokens ?? null,
            cachedTokens: input.cachedTokens ?? null,
            costInputRub: cost.costInputRub,
            costOutputRub: cost.costOutputRub,
            costTotalRub: cost.costTotalRub,
            costStatus: cost.costStatus,
            latencyMs: Math.round(input.latencyMs),
            status: input.status,
            errorType: input.errorType ?? null,
            errorMessage: input.errorMessage ?? null,
            attempt: input.attempt ?? 1,
            agentIteration: input.agentIteration ?? null,
          },
        });
      }

      this.metrics.observeModelCall({
        model: input.model,
        callType: input.callType,
        status: input.status,
        latencyMs: input.latencyMs,
        inputTokens: input.inputTokens ?? null,
        outputTokens: input.outputTokens ?? null,
        cachedTokens: input.cachedTokens ?? null,
        costTotalRub: input.status === "success" ? cost.costTotalRub : null,
        errorType: input.errorType ?? null,
      });
      return { cost };
    } catch (err) {
      this.logger.error(
        `AiModelCall write failed: ${(err as Error).message}`,
        undefined,
        "TelemetryService",
      );
      return null;
    }
  }

  /** Records one vector search. Never throws. */
  async recordRagSearch(input: RagSearchInput): Promise<void> {
    try {
      if (this.prisma.databaseConfigured) {
        await this.prisma.ragSearchLog.create({
          data: {
            aiRequestId: input.aiRequestId ?? null,
            durationMs: Math.round(input.durationMs),
            embeddingLatencyMs: Math.round(input.embeddingLatencyMs),
            chunksReturned: input.chunksReturned,
            contextChars: input.contextChars,
            status: input.status,
          },
        });
      }
      this.metrics.observeRagSearch(input.status, input.durationMs);
    } catch (err) {
      this.logger.warn(`RagSearchLog write failed: ${(err as Error).message}`, "TelemetryService");
    }
  }

  /** Tool-call metrics (the DB row itself is ToolCallLog, written by AgentService). */
  observeToolCall(tool: string, status: TelemetryStatus, durationMs: number): void {
    this.metrics.observeToolCall(tool, status, durationMs);
  }

  observeAgentRequest(status: TelemetryStatus, iterations: number): void {
    this.metrics.observeAgentRequest(status, iterations);
  }

  /** Task 4: gateway cache hit/miss counter for a payload kind. */
  observeCache(kind: string, hit: boolean): void {
    this.metrics.observeCache(kind, hit);
  }

  /** Task 4: singleflight joins counter for a payload kind. */
  observeCoalesced(kind: string): void {
    this.metrics.observeCoalesced(kind);
  }

  /** Task 4: route counter (direct | cache | economy | standard | fallback). */
  observeRoute(route: string): void {
    this.metrics.observeRoute(route);
  }

  /** Task 4: exposes the metrics registry snapshot helpers for monitoring. */
  get metricsService(): MetricsService {
    return this.metrics;
  }
}

export interface CostOfCall {
  cost: {
    costInputRub: number | null;
    costOutputRub: number | null;
    costTotalRub: number | null;
    costStatus: "calculated" | "unknown";
  };
}
