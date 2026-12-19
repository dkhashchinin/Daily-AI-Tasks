import { describe, expect, it } from "vitest";
import {
  calculateAssetAllocation,
  calculatePortfolioSummary,
  calculateProfitOrLossPercent,
  calculateWeightPercent,
  roundHalfAwayFromZero,
  roundPercent,
} from "../src";
import type { Portfolio, PortfolioPosition } from "@investai/contracts";

function rub(amountMinor: number) {
  return { amountMinor, currency: "RUB" as const };
}

function position(partial: Partial<PortfolioPosition> & Pick<PortfolioPosition, "id">): PortfolioPosition {
  return {
    ticker: partial.id,
    name: partial.id,
    assetType: partial.assetType ?? "stock",
    sector: partial.sector ?? null,
    quantity: partial.quantity ?? 10,
    averagePrice: partial.averagePrice ?? rub(100_00),
    currentPrice: partial.currentPrice ?? rub(100_00),
    currency: partial.currency ?? "RUB",
    ...partial,
  };
}

const portfolio: Portfolio = {
  id: "p1",
  name: "Test portfolio",
  currency: "RUB",
  isDemo: true,
  positions: [
    position({ id: "GAZP", quantity: 10, averagePrice: rub(12_000), currentPrice: rub(13_500), sector: "Нефть и газ" }),
    position({ id: "SBER", quantity: 20, averagePrice: rub(25_000), currentPrice: rub(23_000), sector: "Финансы" }),
    position({ id: "OZON", quantity: 5, averagePrice: rub(30_000), currentPrice: rub(42_000), sector: "Ритейл" }),
    position({
      id: "LQDT",
      assetType: "etf",
      sector: null,
      quantity: 1.5,
      averagePrice: rub(10_000),
      currentPrice: rub(10_000),
    }),
  ],
};

describe("rounding helpers", () => {
  it("rounds half away from zero", () => {
    expect(roundHalfAwayFromZero(1.5)).toBe(2);
    expect(roundHalfAwayFromZero(2.5)).toBe(3);
    expect(roundHalfAwayFromZero(-1.5)).toBe(-2);
    expect(roundHalfAwayFromZero(-2.5)).toBe(-3);
    expect(roundHalfAwayFromZero(1.499)).toBe(1);
  });

  it("rounds percents to 2 decimals", () => {
    expect(roundPercent(12.3456)).toBe(12.35);
    expect(roundPercent(-3.005)).toBeCloseTo(-3.01, 10);
  });
});

describe("calculatePortfolioSummary", () => {
  it("computes total value as sum of quantity * currentPrice", () => {
    const summary = calculatePortfolioSummary(portfolio);
    // 10*13500 + 20*23000 + 5*42000 + 1.5*10000 = 135000 + 460000 + 210000 + 15000
    expect(summary.totalValue).toEqual({ amountMinor: 820_000, currency: "RUB" });
    // 10*12000 + 20*25000 + 5*30000 + 1.5*10000 = 120000 + 500000 + 150000 + 15000
    expect(summary.investedValue.amountMinor).toBe(785_000);
    expect(summary.profitOrLoss.amountMinor).toBe(35_000);
  });

  it("computes relative profit/loss percent", () => {
    const summary = calculatePortfolioSummary(portfolio);
    expect(summary.profitOrLossPercent).toBeCloseTo(4.46, 2); // 35000/785000*100
  });

  it("marks profitable and losing positions", () => {
    const summary = calculatePortfolioSummary(portfolio);
    const byId = new Map(summary.positions.map((p) => [p.positionId, p]));

    const gazp = byId.get("GAZP")!;
    expect(gazp.profitOrLoss.amountMinor).toBe(15_000);
    expect(gazp.profitOrLossPercent).toBeCloseTo(12.5, 2);

    const sber = byId.get("SBER")!;
    expect(sber.profitOrLoss.amountMinor).toBe(-40_000);
    expect(sber.profitOrLossPercent).toBeCloseTo(-8, 2);
  });

  it("weights sum to approximately 100%", () => {
    const summary = calculatePortfolioSummary(portfolio);
    const positionWeightSum = summary.positions.reduce((s, p) => s + p.weightPercent, 0);
    const assetWeightSum = summary.assetAllocation.reduce((s, a) => s + a.weightPercent, 0);
    const sectorWeightSum = summary.sectorAllocation.reduce((s, a) => s + a.weightPercent, 0);
    expect(positionWeightSum).toBeGreaterThan(99.95);
    expect(positionWeightSum).toBeLessThan(100.05);
    expect(assetWeightSum).toBeGreaterThan(99.95);
    expect(assetWeightSum).toBeLessThan(100.05);
    expect(sectorWeightSum).toBeGreaterThan(99.95);
    expect(sectorWeightSum).toBeLessThan(100.05);
  });

  it("computes position weights", () => {
    const summary = calculatePortfolioSummary(portfolio);
    const byId = new Map(summary.positions.map((p) => [p.positionId, p]));
    expect(byId.get("SBER")!.weightPercent).toBeCloseTo(56.1, 2); // 460000/820000
    expect(byId.get("OZON")!.weightPercent).toBeCloseTo(25.61, 2); // 210000/820000
    expect(summary.largestPositionWeightPercent).toBeCloseTo(56.1, 2);
    expect(summary.top3PositionsWeightPercent).toBeCloseTo(98.17, 2); // SBER+OZON+GAZP = 805000/820000
  });

  it("groups asset and sector allocation", () => {
    const summary = calculatePortfolioSummary(portfolio);
    const assets = Object.fromEntries(summary.assetAllocation.map((a) => [a.key, a.weightPercent]));
    expect(assets["stock"]).toBeCloseTo(98.17, 2); // (135000+460000+210000)/820000
    expect(assets["etf"]).toBeCloseTo(1.83, 2);

    const sectors = Object.fromEntries(summary.sectorAllocation.map((a) => [a.key, a.weightPercent]));
    expect(sectors["Нефть и газ"]).toBeCloseTo(16.46, 2);
    expect(sectors["Финансы"]).toBeCloseTo(56.1, 2);
    expect(sectors["Ритейл"]).toBeCloseTo(25.61, 2);
    expect(sectors["other"]).toBeCloseTo(1.83, 2);
    expect(summary.sectorAllocation[0].label).toBe("Финансы");
  });

  it("handles zero portfolio without division by zero", () => {
    const empty: Portfolio = { id: "p0", name: "Empty", currency: "RUB", isDemo: true, positions: [] };
    const summary = calculatePortfolioSummary(empty);
    expect(summary.totalValue.amountMinor).toBe(0);
    expect(summary.investedValue.amountMinor).toBe(0);
    expect(summary.profitOrLossPercent).toBe(0);
    expect(summary.positionsCount).toBe(0);
    expect(summary.assetAllocation).toHaveLength(0);
    expect(summary.largestPositionWeightPercent).toBe(0);
  });

  it("handles positions with zero invested value", () => {
    const p: Portfolio = {
      id: "p1",
      name: "Zero qty",
      currency: "RUB",
      isDemo: true,
      positions: [position({ id: "X", quantity: 0 })],
    };
    const summary = calculatePortfolioSummary(p);
    expect(summary.totalValue.amountMinor).toBe(0);
    expect(summary.positions[0].profitOrLossPercent).toBe(0);
    expect(summary.positions[0].weightPercent).toBe(0);
  });

  it("rounds fractional quantity * price to integer minor units", () => {
    const p: Portfolio = {
      id: "p2",
      name: "Fractional",
      currency: "RUB",
      isDemo: true,
      positions: [position({ id: "F", quantity: 3.335, currentPrice: rub(100), averagePrice: rub(100) })],
    };
    const summary = calculatePortfolioSummary(p);
    expect(summary.totalValue.amountMinor).toBe(334); // 3.335*100 = 333.5 -> 334 (half away from zero)
  });

  it("sorts positions by market value desc", () => {
    const summary = calculatePortfolioSummary(portfolio);
    const values = summary.positions.map((p) => p.marketValue.amountMinor);
    expect(values).toEqual([...values].sort((a, b) => b - a));
  });
});

describe("helper functions", () => {
  it("calculateWeightPercent returns 0 for zero total", () => {
    expect(calculateWeightPercent(100, 0)).toBe(0);
  });

  it("calculateProfitOrLossPercent returns 0 for zero invested", () => {
    expect(calculateProfitOrLossPercent(100, 0)).toBe(0);
  });

  it("calculateAssetAllocation sorts desc and uses labels", () => {
    const items = calculateAssetAllocation(
      [
        {
          positionId: "1",
          ticker: "SBER",
          name: "Sber",
          assetType: "stock",
          sector: "Финансы",
          quantity: 1,
          averagePrice: rub(100),
          currentPrice: rub(100),
          marketValue: rub(100),
          investedValue: rub(100),
          profitOrLoss: rub(0),
          profitOrLossPercent: 0,
          weightPercent: 100,
        },
        {
          positionId: "2",
          ticker: "CASH",
          name: "Cash",
          assetType: "cash",
          sector: null,
          quantity: 1,
          averagePrice: rub(300),
          currentPrice: rub(300),
          marketValue: rub(300),
          investedValue: rub(300),
          profitOrLoss: rub(0),
          profitOrLossPercent: 0,
          weightPercent: 0,
        },
      ],
      400,
      "RUB",
    );
    expect(items[0].key).toBe("cash");
    expect(items[0].label).toBe("Денежные средства");
    expect(items[0].weightPercent).toBe(75);
  });
});
