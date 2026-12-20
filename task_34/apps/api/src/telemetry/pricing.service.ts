import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { StructuredLogger } from "../common/logger";

export interface ResolvedPricing {
  model: string;
  provider: string;
  priceInputPer1M: number;
  priceOutputPer1M: number;
  priceCachedPer1M: number | null;
  priceEmbeddingPer1M: number | null;
  currency: string;
}

export interface TokenUsage {
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedTokens?: number | null;
}

export interface CostBreakdown {
  costInputRub: number | null;
  costOutputRub: number | null;
  costTotalRub: number | null;
  costStatus: "calculated" | "unknown";
}

const CACHE_TTL_MS = 60_000;

/**
 * Frozen-at-call-time cost accounting. Rules (task 3):
 *  - cost is computed from usage and the tariff effective at the moment of
 *    the call; historical rows are never recalculated when tariffs change;
 *  - a provider-reported actual cost always wins over the tariff math;
 *  - a model without a tariff yields costStatus="unknown" and null costs —
 *    substituting 0 or an invented price is forbidden.
 */
@Injectable()
export class PricingService {
  private cache: { rows: ModelPricingRow[]; loadedAt: number } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: StructuredLogger,
  ) {}

  /**
   * Computes the cost of one call. `providerCostRub` (when the provider
   * reported the actual cost itself) takes priority over the tariff math.
   * `kind` selects the tariff column: chat uses input/output/cached,
   * embedding uses priceEmbeddingPer1M for input tokens.
   */
  async computeCost(
    model: string,
    kind: "chat" | "embedding",
    usage: TokenUsage,
    providerCostRub?: number | null,
  ): Promise<CostBreakdown> {
    if (typeof providerCostRub === "number" && Number.isFinite(providerCostRub) && providerCostRub >= 0) {
      return {
        costInputRub: null,
        costOutputRub: null,
        costTotalRub: round4(providerCostRub),
        costStatus: "calculated",
      };
    }

    const tariff = await this.findTariff(model);
    if (!tariff) {
      return { costInputRub: null, costOutputRub: null, costTotalRub: null, costStatus: "unknown" };
    }

    if (kind === "embedding") {
      const price = tariff.priceEmbeddingPer1M;
      if (price === null || typeof usage.inputTokens !== "number") {
        return { costInputRub: null, costOutputRub: null, costTotalRub: null, costStatus: "unknown" };
      }
      const inputCost = (usage.inputTokens / 1_000_000) * Math.max(price, 0);
      return {
        costInputRub: round4(inputCost),
        costOutputRub: null,
        costTotalRub: round4(inputCost),
        costStatus: "calculated",
      };
    }

    const cached =
      typeof usage.cachedTokens === "number" && usage.cachedTokens > 0 ? usage.cachedTokens : 0;
    const nonCachedInput =
      typeof usage.inputTokens === "number" ? Math.max(usage.inputTokens - cached, 0) : null;

    let inputCost: number | null = null;
    if (nonCachedInput !== null) {
      inputCost = (nonCachedInput / 1_000_000) * Math.max(tariff.priceInputPer1M, 0);
      if (cached > 0 && tariff.priceCachedPer1M !== null) {
        inputCost += (cached / 1_000_000) * Math.max(tariff.priceCachedPer1M, 0);
      }
    }

    const outputCost =
      typeof usage.outputTokens === "number"
        ? (usage.outputTokens / 1_000_000) * Math.max(tariff.priceOutputPer1M, 0)
        : null;

    if (inputCost === null && outputCost === null) {
      // The provider reported no usage at all — nothing to compute from.
      return { costInputRub: null, costOutputRub: null, costTotalRub: null, costStatus: "unknown" };
    }

    const total = (inputCost ?? 0) + (outputCost ?? 0);
    return {
      costInputRub: inputCost === null ? null : round4(inputCost),
      costOutputRub: outputCost === null ? null : round4(outputCost),
      costTotalRub: round4(total),
      costStatus: "calculated",
    };
  }

  /** Latest tariff with effectiveFrom <= now for the model, cached 60s. */
  async findTariff(model: string): Promise<ResolvedPricing | null> {
    const rows = await this.loadTariffs();
    const now = Date.now();
    const hit = rows
      .filter((r) => r.model === model && r.effectiveFrom.getTime() <= now)
      .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime())[0];
    return hit ?? null;
  }

  private async loadTariffs(): Promise<ModelPricingRow[]> {
    if (this.cache && Date.now() - this.cache.loadedAt < CACHE_TTL_MS) {
      return this.cache.rows;
    }
    try {
      const rows = await this.prisma.modelPricing.findMany();
      this.cache = { rows: rows as ModelPricingRow[], loadedAt: Date.now() };
    } catch (err) {
      this.logger.warn(`ModelPricing load failed: ${(err as Error).message}`, "PricingService");
      return this.cache?.rows ?? [];
    }
    return this.cache.rows;
  }

  /** Invalidates the in-memory tariff cache (used by the pricing seed). */
  invalidateCache(): void {
    this.cache = null;
  }
}

interface ModelPricingRow {
  model: string;
  provider: string;
  priceInputPer1M: number;
  priceOutputPer1M: number;
  priceCachedPer1M: number | null;
  priceEmbeddingPer1M: number | null;
  currency: string;
  effectiveFrom: Date;
  source: string;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}
