import { describe, expect, it, vi, beforeEach } from "vitest";
import { PricingService } from "../src/telemetry/pricing.service";
import { StructuredLogger } from "../src/common/logger";

function makePricing(rows: unknown[]): PricingService {
  const prisma = {
    modelPricing: {
      findMany: vi.fn(async () => rows),
    },
  };
  return new PricingService(prisma as never, new StructuredLogger());
}

const TARIFF = {
  model: "test-model",
  provider: "test",
  priceInputPer1M: 10,
  priceOutputPer1M: 40,
  priceCachedPer1M: 2,
  priceEmbeddingPer1M: 1,
  currency: "RUB",
  // Most recent tariff; older rows must not win over it.
  effectiveFrom: new Date(Date.now() - 3_600_000),
  source: "test",
};

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("PricingService.computeCost", () => {
  it("prefers the provider-reported actual cost over tariff math", async () => {
    const pricing = makePricing([]);
    const cost = await pricing.computeCost(
      "test-model",
      "chat",
      { inputTokens: 1000, outputTokens: 500 },
      0.5,
    );
    expect(cost.costTotalRub).toBe(0.5);
    expect(cost.costStatus).toBe("calculated");
    expect(cost.costInputRub).toBeNull();
    expect(cost.costOutputRub).toBeNull();
  });

  it("computes chat cost from the tariff: input, output and cached tokens", async () => {
    const pricing = makePricing([TARIFF]);
    const cost = await pricing.computeCost(
      "test-model",
      "chat",
      { inputTokens: 1_000_000, outputTokens: 500_000, cachedTokens: 200_000 },
      null,
    );
    // Non-cached input: (1_000_000 - 200_000)/1e6 * 10 = 8
    // Cached: 200_000/1e6 * 2 = 0.4; Output: 500_000/1e6 * 40 = 20
    expect(cost.costInputRub).toBeCloseTo(8.4, 4);
    expect(cost.costOutputRub).toBeCloseTo(20, 4);
    expect(cost.costTotalRub).toBeCloseTo(28.4, 4);
    expect(cost.costStatus).toBe("calculated");
  });

  it("returns unknown (never a made-up price) for a model without a tariff", async () => {
    const pricing = makePricing([TARIFF]);
    const cost = await pricing.computeCost("other-model", "chat", { inputTokens: 100 }, null);
    expect(cost.costStatus).toBe("unknown");
    expect(cost.costTotalRub).toBeNull();
  });

  it("computes embedding cost from the embedding tariff column", async () => {
    const pricing = makePricing([TARIFF]);
    const cost = await pricing.computeCost("test-model", "embedding", { inputTokens: 2_000_000 }, null);
    expect(cost.costInputRub).toBeCloseTo(2, 4);
    expect(cost.costTotalRub).toBeCloseTo(2, 4);
    expect(cost.costOutputRub).toBeNull();
  });

  it("returns unknown when the provider reports no usage at all", async () => {
    const pricing = makePricing([TARIFF]);
    const cost = await pricing.computeCost("test-model", "chat", {}, null);
    expect(cost.costStatus).toBe("unknown");
    expect(cost.costTotalRub).toBeNull();
  });

  it("picks the latest effective tariff and survives a DB outage via cache", async () => {
    const cheapOld = { ...TARIFF, priceInputPer1M: 1, effectiveFrom: new Date(Date.now() - 86_400_000) };
    let failNext = false;
    const prisma = {
      modelPricing: {
        findMany: vi.fn(async () => {
          if (failNext) throw new Error("db down");
          return [cheapOld, TARIFF];
        }),
      },
    };
    const pricing = new PricingService(prisma as never, new StructuredLogger());
    const cost = await pricing.computeCost("test-model", "chat", { inputTokens: 1_000_000 }, null);
    expect(cost.costInputRub).toBeCloseTo(10, 4);

    // Simulate the DB going down: the 60s cache keeps serving the same rows.
    failNext = true;
    const hit = await pricing.findTariff("test-model");
    expect(hit?.priceInputPer1M).toBe(10);
  });
});
