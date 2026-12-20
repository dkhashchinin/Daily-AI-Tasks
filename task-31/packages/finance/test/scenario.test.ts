import { describe, expect, it } from "vitest";
import {
  buildStrategyComparison,
  positionValueMinor,
  resolveLargestPositionId,
  resolveShockForPosition,
  simulateScenario,
  ScenarioSimulationError,
  type SimulationInput,
} from "../src";
import type { ScenarioShock } from "@investai/contracts";

interface TestPosition {
  id: string;
  ticker: string;
  name: string;
  assetType: SimulationInput["positions"][number]["assetType"];
  sector: string | null;
  valueMinor: number;
  quantity?: number;
  currency?: string;
}

function pos(partial: Partial<TestPosition> & Pick<TestPosition, "id" | "valueMinor">): TestPosition {
  return {
    ticker: partial.id,
    name: partial.id,
    assetType: "stock",
    sector: null,
    quantity: 1,
    currency: "RUB",
    ...partial,
  };
}

function shock(target: ScenarioShock["target"], shockPercent: number): ScenarioShock {
  return { target, shockPercent };
}

function input(positions: TestPosition[], shocks: ScenarioShock[]): SimulationInput {
  return {
    snapshotId: "snap-1",
    dataMode: "mock",
    portfolioAsOf: "2026-12-20T10:00:00.000Z",
    currency: "RUB",
    positions: positions.map((p) => ({
      id: p.id,
      ticker: p.ticker,
      name: p.name,
      assetType: p.assetType,
      sector: p.sector,
      quantity: p.quantity ?? 1,
      valueMinor: p.valueMinor,
      currency: p.currency ?? "RUB",
    })),
    parameters: { shocks, schemaVersion: 1 },
  };
}

const standard: TestPosition[] = [
  pos({ id: "sber", ticker: "SBER", name: "Сбербанк", sector: "Финансы", valueMinor: 1_000_000 }),
  pos({ id: "gazp", ticker: "GAZP", name: "Газпром", sector: "Нефть и газ", valueMinor: 500_000 }),
  pos({ id: "ofz", ticker: "OFZ-PD", name: "ОФЗ 26238", assetType: "bond", valueMinor: 300_000 }),
  pos({ id: "lqdt", ticker: "LQDT", name: "ВБ Фонд ликвидности", assetType: "etf", valueMinor: 200_000 }),
];

describe("simulateScenario — полный расчёт", () => {
  it("позиция −20%: база, итог, Δ и процент считаются по формулам", () => {
    const result = simulateScenario(input(standard, [shock({ type: "position", ticker: "SBER" }, -20)]));
    expect(result.baseValue).toEqual({ amountMinor: 2_000_000, currency: "RUB" });
    expect(result.simulatedValue.amountMinor).toBe(1_800_000);
    expect(result.absoluteChange.amountMinor).toBe(-200_000);
    expect(result.percentChange).toBe(-10);
    const sber = result.positionResults.find((r) => r.ticker === "SBER");
    expect(sber?.appliedShockPercent).toBe(-20);
    expect(sber?.valueAfter.amountMinor).toBe(800_000);
    expect(sber?.matchedBy).toBe("position");
    expect(sber?.contributionShare).toBe(-100);
    expect(result.unaffectedPositions).toHaveLength(3);
  });

  it("приоритет: position перекрывает sector (без компаундирования)", () => {
    const result = simulateScenario(
      input(standard, [shock({ type: "sector", sector: "Финансы" }, -15), shock({ type: "position", ticker: "SBER" }, -20)]),
    );
    expect(result.simulatedValue.amountMinor).toBe(1_800_000);
    const sber = result.positionResults.find((r) => r.ticker === "SBER");
    expect(sber?.appliedShockPercent).toBe(-20);
    expect(sber?.matchedBy).toBe("position");
  });

  it("приоритет работает и когда position идёт первым в списке", () => {
    const result = simulateScenario(
      input(standard, [shock({ type: "position", ticker: "SBER" }, -20), shock({ type: "sector", sector: "Финансы" }, -15)]),
    );
    const sber = result.positionResults.find((r) => r.ticker === "SBER");
    expect(sber?.appliedShockPercent).toBe(-20);
  });

  it("приоритет: sector перекрывает asset_class", () => {
    const lqdt = pos({ id: "lqdt", ticker: "LQDT", name: "LQDT", assetType: "etf", sector: "Денежный рынок", valueMinor: 400_000 });
    const result = simulateScenario(
      input([lqdt], [shock({ type: "asset_class", assetClass: "etf" }, -50), shock({ type: "sector", sector: "Денежный рынок" }, -10)]),
    );
    const lqdtResult = result.positionResults.find((r) => r.ticker === "LQDT");
    expect(lqdtResult?.appliedShockPercent).toBe(-10);
    expect(lqdtResult?.matchedBy).toBe("sector");
  });

  it("шок по сектору покрывает несколько позиций и суммируется", () => {
    const result = simulateScenario(
      input(standard, [shock({ type: "sector", sector: "Нефть и газ" }, -10)]),
    );
    expect(result.simulatedValue.amountMinor).toBe(1_950_000);
    expect(result.absoluteChange.amountMinor).toBe(-50_000);
    expect(result.percentChange).toBe(-2.5);
  });

  it("шок по классу активов: облигации −25%", () => {
    const result = simulateScenario(input(standard, [shock({ type: "asset_class", assetClass: "bond" }, -25)]));
    const ofz = result.positionResults.find((r) => r.assetType === "bond");
    expect(ofz?.valueAfter.amountMinor).toBe(225_000);
    expect(result.simulatedValue.amountMinor).toBe(1_925_000);
  });
});

describe("simulateScenario — largest_position", () => {
  it("резолвится в позицию с максимальной стоимостью", () => {
    const result = simulateScenario(input(standard, [shock({ type: "largest_position" }, -20)]));
    const sber = result.positionResults.find((r) => r.ticker === "SBER");
    expect(sber?.appliedShockPercent).toBe(-20);
    expect(sber?.matchedBy).toBe("position");
    const gazp = result.positionResults.find((r) => r.ticker === "GAZP");
    expect(gazp?.appliedShockPercent).toBeNull();
  });

  it("при равной стоимости выбирает лексикографически меньший id (детерминизм)", () => {
    const tied: TestPosition[] = [
      pos({ id: "sber", ticker: "SBER", name: "S", valueMinor: 500_000 }),
      pos({ id: "aapl", ticker: "AAPL", name: "A", valueMinor: 500_000 }),
    ];
    const result = simulateScenario(input(tied, [shock({ type: "largest_position" }, -10)]));
    const aapl = result.positionResults.find((r) => r.ticker === "AAPL");
    const sber = result.positionResults.find((r) => r.ticker === "SBER");
    expect(aapl?.appliedShockPercent).toBe(-10);
    expect(sber?.appliedShockPercent).toBeNull();
  });

  it("resolveLargestPositionId возвращает null для пустого списка", () => {
    expect(resolveLargestPositionId([])).toBeNull();
  });
});

describe("simulateScenario — граничные случаи", () => {
  it("−100% обнуляет позицию и не уходит в минус", () => {
    const result = simulateScenario(input(standard, [shock({ type: "position", ticker: "SBER" }, -100)]));
    const sber = result.positionResults.find((r) => r.ticker === "SBER");
    expect(sber?.valueAfter.amountMinor).toBe(0);
    expect(result.simulatedValue.amountMinor).toBe(1_000_000);
    expect(result.percentChange).toBe(-50);
  });

  it("неизвестный тикер: портфель не меняется, движок фиксирует отсутствие эффекта", () => {
    const result = simulateScenario(input(standard, [shock({ type: "position", ticker: "TCSG" }, -20)]));
    expect(result.simulatedValue.amountMinor).toBe(2_000_000);
    expect(result.absoluteChange.amountMinor).toBe(0);
    expect(result.positionResults.every((r) => r.matchedBy === "none")).toBe(true);
    expect(result.unaffectedPositions).toHaveLength(4);
  });

  it("пустой портфель — EMPTY_SNAPSHOT", () => {
    expect(() => simulateScenario(input([], [shock({ type: "largest_position" }, -10)]))).toThrow(
      ScenarioSimulationError,
    );
    try {
      simulateScenario(input([], []));
    } catch (error) {
      expect((error as ScenarioSimulationError).code).toBe("EMPTY_SNAPSHOT");
    }
  });

  it("мультивалютный портфель — MIXED_CURRENCY", () => {
    const mixed: TestPosition[] = [
      pos({ id: "sber", valueMinor: 1_000_000 }),
      pos({ id: "aapl", ticker: "AAPL", valueMinor: 50_000, currency: "USD" }),
    ];
    expect(() => simulateScenario(input(mixed, [shock({ type: "position", ticker: "SBER" }, -10)]))).toThrowError(
      ScenarioSimulationError,
    );
  });

  it("базовая стоимость 0: percentChange = null, весовые доли 0", () => {
    const zero: TestPosition[] = [pos({ id: "sber", ticker: "SBER", valueMinor: 0 })];
    const result = simulateScenario(input(zero, [shock({ type: "position", ticker: "SBER" }, -20)]));
    expect(result.baseValue.amountMinor).toBe(0);
    expect(result.percentChange).toBeNull();
    expect(result.allocationAfter.every((a) => a.weightPercent === 0)).toBe(true);
  });

  it("Δ = 0: contributionShare = null у всех позиций", () => {
    const offsetting: TestPosition[] = [
      pos({ id: "sber", ticker: "SBER", valueMinor: 100_000 }),
      pos({ id: "gazp", ticker: "GAZP", valueMinor: 100_000 }),
    ];
    const result = simulateScenario(
      input(offsetting, [shock({ type: "position", ticker: "SBER" }, 50), shock({ type: "position", ticker: "GAZP" }, -50)]),
    );
    expect(result.absoluteChange.amountMinor).toBe(0);
    expect(result.positionResults.every((r) => r.contributionShare === null)).toBe(true);
    expect(result.simulatedValue.amountMinor).toBe(200_000);
  });

  it("входные данные не мутируются", () => {
    const snapshot = structuredClone(standard);
    simulateScenario(input(standard, [shock({ type: "sector", sector: "Финансы" }, -30)]));
    expect(standard).toEqual(snapshot);
  });
});

describe("simulateScenario — округление и детерминизм", () => {
  it("дробное количество округляется по правилу half away from zero", () => {
    expect(positionValueMinor(10.5, 10_005)).toBe(105_053);
    expect(positionValueMinor(3, 33_333)).toBe(99_999);
  });

  it("дробный шок округляется до целой копейки", () => {
    const one: TestPosition[] = [pos({ id: "sber", ticker: "SBER", valueMinor: 100_001 })];
    const result = simulateScenario(input(one, [shock({ type: "position", ticker: "SBER" }, -33.33)]));
    // 100001 × 0.6667 = 66670.6667 → 66671
    expect(result.simulatedValue.amountMinor).toBe(66_671);
    expect(Number.isInteger(result.simulatedValue.amountMinor)).toBe(true);
  });

  it("одинаковые параметры дают идентичный результат", () => {
    const shocks = [shock({ type: "sector", sector: "Финансы" }, -15)];
    const a = simulateScenario(input(standard, shocks));
    const b = simulateScenario(input(standard, shocks));
    expect(a).toEqual(b);
    expect(a.simulatedValue.amountMinor).toBe(b.simulatedValue.amountMinor);
  });

  it("позиции отсортированы по |вкладу| по убыванию", () => {
    const result = simulateScenario(
      input(standard, [shock({ type: "sector", sector: "Финансы" }, -10), shock({ type: "sector", sector: "Нефть и газ" }, -30)]),
    );
    const contributions = result.positionResults.map((r) => Math.abs(r.absoluteContribution.amountMinor));
    const sorted = [...contributions].sort((a, b) => b - a);
    expect(contributions).toEqual(sorted);
    expect(result.positionResults[0].ticker).toBe("GAZP");
  });

  it("распределение по классам пересчитывается после шока", () => {
    const result = simulateScenario(input(standard, [shock({ type: "position", ticker: "SBER" }, -50)]));
    const stocksBefore = result.allocationBefore.find((a) => a.key === "stock");
    const stocksAfter = result.allocationAfter.find((a) => a.key === "stock");
    expect(stocksBefore?.weightPercent).toBe(75);
    // после: SBER 0.5M + GAZP 0.5M = 1.0M при итоговой стоимости 1.5M
    expect(stocksAfter?.weightPercent).toBe(66.67);
    expect(result.sectorAllocationBefore.find((s) => s.key === "Финансы")?.weightPercent).toBe(50);
    // после: Финансы 0.5M из 1.5M
    expect(result.sectorAllocationAfter.find((s) => s.key === "Финансы")?.weightPercent).toBe(33.33);
  });
});

describe("resolveShockForPosition", () => {
  const position = { id: "sber", ticker: "SBER", assetType: "stock" as const, sector: "Финансы" };

  it("сопоставляет тикер без учёта регистра", () => {
    const resolved = resolveShockForPosition(position, null, [shock({ type: "position", ticker: "sber" }, -10)]);
    expect(resolved.kind).toBe("position");
    expect(resolved.shockPercent).toBe(-10);
  });

  it("сопоставляет по positionId", () => {
    const resolved = resolveShockForPosition(position, null, [shock({ type: "position", positionId: "sber" }, -5)]);
    expect(resolved.kind).toBe("position");
  });

  it("возвращает none, если ничего не совпало", () => {
    const resolved = resolveShockForPosition(position, "other-id", [
      shock({ type: "position", ticker: "GAZP" }, -5),
      shock({ type: "largest_position" }, -5),
    ]);
    expect(resolved).toEqual({ kind: "none", shockPercent: 0 });
  });
});

describe("buildStrategyComparison", () => {
  const limits = {
    source: "docs/knowledge-base/my-investment-strategy.md",
    maxSingleCompanyPercent: 15,
    maxSectorPercent: 30,
    minBondsPercent: 25,
    minFreeMoneyPercent: 5,
  };

  it("at_most: превышение лимита после шока — violated", () => {
    const comparison = buildStrategyComparison(limits, {
      largestCompanyBeforePercent: 10,
      largestCompanyAfterPercent: 18,
      largestSectorBeforePercent: 25,
      largestSectorAfterPercent: 25,
      bondsBeforePercent: 30,
      bondsAfterPercent: 30,
      freeMoneyBeforePercent: 10,
      freeMoneyAfterPercent: 10,
    });
    expect(comparison.checks[0]).toMatchObject({ status: "violated", valueAfterPercent: 18 });
    expect(comparison.checks[1]?.status).toBe("ok");
    expect(comparison.checks[2]?.status).toBe("ok");
    expect(comparison.checks[3]?.status).toBe("ok");
  });

  it("at_least: падение ниже минимума — violated", () => {
    const comparison = buildStrategyComparison(limits, {
      largestCompanyBeforePercent: 10,
      largestCompanyAfterPercent: 10,
      largestSectorBeforePercent: 25,
      largestSectorAfterPercent: 25,
      bondsBeforePercent: 30,
      bondsAfterPercent: 20,
      freeMoneyBeforePercent: 10,
      freeMoneyAfterPercent: 10,
    });
    expect(comparison.checks[2]).toMatchObject({ status: "violated", valueAfterPercent: 20 });
  });

  it("null лимит или вес — unavailable", () => {
    const comparison = buildStrategyComparison(
      { ...limits, minBondsPercent: null },
      {
        largestCompanyBeforePercent: 10,
        largestCompanyAfterPercent: 10,
        largestSectorBeforePercent: 25,
        largestSectorAfterPercent: 25,
        bondsBeforePercent: null,
        bondsAfterPercent: null,
        freeMoneyBeforePercent: 10,
        freeMoneyAfterPercent: 10,
      },
    );
    expect(comparison.checks[2]?.status).toBe("unavailable");
    expect(comparison.checks[2]?.valueAfterPercent).toBeNull();
  });
});
