import type {
  AllocationItem,
  AssetType,
  Money,
  Portfolio,
  ScenarioParameters,
  SimulationResult,
  StrategyComparison,
} from "@investai/contracts";
import { ASSET_TYPE_LABELS, roundHalfAwayFromZero, roundPercent } from "./index";

/**
 * Deterministic Scenario Lab simulation engine (task 5).
 *
 * PURE functions only: no I/O, no AI, no clock, no randomness. The AI layer
 * (interpretation / explanation) never performs any of these computations —
 * it only produces or describes `ScenarioParameters`.
 *
 * ## Formulas
 *
 *   shockedValue   = round(currentValue × (1 + shockPercent / 100))   (≥ 0)
 *   baseValue      = Σ currentValue
 *   simulatedValue = Σ shockedValue
 *   absoluteChange = simulatedValue − baseValue
 *   percentChange  = absoluteChange / baseValue × 100   (null when baseValue = 0)
 *
 * ## Shock resolution (documented in docs/scenario-lab.md)
 *
 * Each position matches AT MOST ONE shock, chosen by priority
 * `position > sector > asset_class` (a `largest_position` shock is resolved
 * to a `position` match before the priority comparison). Overlapping shocks
 * are NOT compounded: with SBER at −20% and the financial sector at −15%,
 * SBER receives exactly −20%.
 *
 * `largest_position` is resolved on the backend to the position with the
 * maximum current value; ties are broken by the lexicographically smallest
 * position id (deterministic and documented).
 *
 * ## Precision
 *
 * Money is transported in integer minor units. Position market values are
 * `quantity × priceMinor` rounded half away from zero; shocked values are
 * rounded the same way. Intermediate ratios keep full precision and only the
 * presented percents are rounded to 2 decimals. `shockPercent` is clamped to
 * [-100; 100] at the contract layer, so a shocked value can never be negative.
 */

export class ScenarioSimulationError extends Error {
  constructor(
    readonly code: "EMPTY_SNAPSHOT" | "MIXED_CURRENCY",
    message: string,
  ) {
    super(message);
    this.name = "ScenarioSimulationError";
  }
}

/** Engine input: a portfolio snapshot with precomputed per-position values. */
export interface SimulationInput {
  snapshotId: string;
  dataMode: "mock" | "sandbox" | "live";
  /** ISO-8601 time the snapshot was taken from the provider. */
  portfolioAsOf: string;
  currency: string;
  positions: Array<{
    id: string;
    ticker: string;
    name: string;
    assetType: AssetType;
    sector: string | null;
    quantity: number;
    /** Current market value in minor units (already rounded). */
    valueMinor: number;
    currency: string;
  }>;
  parameters: ScenarioParameters;
  /** Precomputed strategy comparison, produced by the backend (optional). */
  strategyComparison?: StrategyComparison | null;
}

/**
 * Market value of a position in minor units, rounded half away from zero.
 * Exported so snapshot builders produce engine inputs consistently with the
 * portfolio summary (same rounding policy as @investai/finance).
 */
export function positionValueMinor(quantity: number, currentPriceMinor: number): number {
  return roundHalfAwayFromZero(quantity * currentPriceMinor);
}

/**
 * Resolves the largest position by current value.
 * Tie-breaker: the lexicographically smallest position id wins (stable and
 * documented; values are integers so equality is exact).
 */
export function resolveLargestPositionId(
  positions: Array<{ id: string; valueMinor: number }>,
): string | null {
  let best: { id: string; valueMinor: number } | null = null;
  for (const p of positions) {
    if (!best || p.valueMinor > best.valueMinor || (p.valueMinor === best.valueMinor && p.id < best.id)) {
      best = p;
    }
  }
  return best?.id ?? null;
}

export type ShockMatchKind = "position" | "sector" | "asset_class" | "none";

/** Priority of a match kind for the position > sector > asset_class rule. */
const MATCH_PRIORITY: Record<ShockMatchKind, number> = {
  none: 0,
  asset_class: 1,
  sector: 2,
  position: 3,
};

interface ResolvedShock {
  kind: ShockMatchKind;
  shockPercent: number;
}

/**
 * Resolves the single applicable shock for one position following the
 * priority position > sector > asset_class. No compounding.
 */
export function resolveShockForPosition(
  position: { id: string; ticker: string; assetType: AssetType; sector: string | null },
  largestPositionId: string | null,
  shocks: ScenarioParameters["shocks"],
): ResolvedShock {
  let best: ResolvedShock = { kind: "none", shockPercent: 0 };

  for (const shock of shocks) {
    const t = shock.target;
    let kind: ShockMatchKind = "none";
    switch (t.type) {
      case "position": {
        const matches =
          (t.positionId !== undefined && t.positionId === position.id) ||
          (t.ticker !== undefined && t.ticker.toUpperCase() === position.ticker.toUpperCase());
        kind = matches ? "position" : "none";
        break;
      }
      case "sector": {
        kind = t.sector !== undefined && position.sector !== null && t.sector === position.sector
          ? "sector"
          : "none";
        break;
      }
      case "asset_class": {
        kind = t.assetClass === position.assetType ? "asset_class" : "none";
        break;
      }
      case "largest_position": {
        kind = largestPositionId !== null && position.id === largestPositionId ? "position" : "none";
        break;
      }
    }
    if (kind === "none") continue;
    if (MATCH_PRIORITY[kind] > MATCH_PRIORITY[best.kind]) {
      best = { kind, shockPercent: shock.shockPercent };
    }
  }

  return best;
}

function money(amountMinor: number, currency: string): Money {
  return { amountMinor, currency };
}

function allocationItems(
  groups: Array<{ key: string; label: string; amountMinor: number }>,
  totalMinor: number,
  currency: string,
): AllocationItem[] {
  return groups
    .map((g) => ({
      key: g.key,
      label: g.label,
      value: money(g.amountMinor, currency),
      weightPercent: totalMinor > 0 ? roundPercent((g.amountMinor / totalMinor) * 100) : 0,
    }))
    .sort((a, b) => b.value.amountMinor - a.value.amountMinor);
}

/**
 * Runs the deterministic simulation. Never mutates the input. Throws a
 * ScenarioSimulationError only for structurally impossible inputs: an empty
 * snapshot or a multi-currency portfolio without a normalization layer.
 */
export function simulateScenario(input: SimulationInput): SimulationResult {
  const { parameters, currency } = input;
  const positions = input.positions;

  if (positions.length === 0) {
    throw new ScenarioSimulationError(
      "EMPTY_SNAPSHOT",
      "Снапшот портфеля пуст: моделировать сценарий не на чем.",
    );
  }
  const mixed = positions.filter((p) => p.currency !== currency);
  if (mixed.length > 0) {
    throw new ScenarioSimulationError(
      "MIXED_CURRENCY",
      `Портфель мультивалютный (${mixed.length} поз. в валюте, отличной от ${currency}). ` +
        "Пересчёт валютной нормализации в сценариях пока не поддерживается.",
    );
  }

  const largestPositionId = resolveLargestPositionId(
    positions.map((p) => ({ id: p.id, valueMinor: p.valueMinor })),
  );

  const baseValueMinor = positions.reduce((sum, p) => sum + p.valueMinor, 0);

  const perPosition = positions.map((p) => {
    const shock = resolveShockForPosition(p, largestPositionId, parameters.shocks);
    const valueAfterMinor =
      shock.kind === "none"
        ? p.valueMinor
        : Math.max(0, roundHalfAwayFromZero(p.valueMinor * (1 + shock.shockPercent / 100)));
    return {
      position: p,
      valueBeforeMinor: p.valueMinor,
      valueAfterMinor,
      contributionMinor: valueAfterMinor - p.valueMinor,
      appliedShockPercent: shock.kind === "none" ? null : shock.shockPercent,
      matchedBy: shock.kind,
    };
  });

  const simulatedValueMinor = perPosition.reduce((sum, r) => sum + r.valueAfterMinor, 0);
  const absoluteChangeMinor = simulatedValueMinor - baseValueMinor;
  const percentChange =
    baseValueMinor === 0 ? null : roundPercent((absoluteChangeMinor / baseValueMinor) * 100);

  const positionResults: SimulationResult["positionResults"] = perPosition.map((r) => ({
    positionId: r.position.id,
    ticker: r.position.ticker,
    name: r.position.name,
    tickerName: `${r.position.ticker} (${r.position.name})`,
    sector: r.position.sector,
    assetType: r.position.assetType,
    valueBefore: money(r.valueBeforeMinor, currency),
    appliedShockPercent: r.appliedShockPercent,
    valueAfter: money(r.valueAfterMinor, currency),
    absoluteContribution: money(r.contributionMinor, currency),
    contributionShare:
      absoluteChangeMinor !== 0 && r.contributionMinor !== 0
        ? roundPercent(
            (Math.abs(r.contributionMinor) / Math.abs(absoluteChangeMinor)) *
              100 *
              Math.sign(r.contributionMinor),
          )
        : null,
    allocationBefore:
      baseValueMinor > 0 ? roundPercent((r.valueBeforeMinor / baseValueMinor) * 100) : 0,
    allocationAfter:
      simulatedValueMinor > 0 ? roundPercent((r.valueAfterMinor / simulatedValueMinor) * 100) : 0,
    matchedBy: r.matchedBy,
  }));

  const assetGroupsBefore = new Map<AssetType, number>();
  const assetGroupsAfter = new Map<AssetType, number>();
  const sectorGroupsBefore = new Map<string, number>();
  const sectorGroupsAfter = new Map<string, number>();
  for (const r of perPosition) {
    const asset = r.position.assetType;
    const sector = r.position.sector ?? "other";
    assetGroupsBefore.set(asset, (assetGroupsBefore.get(asset) ?? 0) + r.valueBeforeMinor);
    assetGroupsAfter.set(asset, (assetGroupsAfter.get(asset) ?? 0) + r.valueAfterMinor);
    sectorGroupsBefore.set(sector, (sectorGroupsBefore.get(sector) ?? 0) + r.valueBeforeMinor);
    sectorGroupsAfter.set(sector, (sectorGroupsAfter.get(sector) ?? 0) + r.valueAfterMinor);
  }

  const toItems = (groups: Map<string, number>, totalMinor: number): AllocationItem[] =>
    allocationItems(
      [...groups].map(([key, amountMinor]) => ({
        key,
        label: (ASSET_TYPE_LABELS as Record<string, string>)[key] ?? (key === "other" ? "Прочее" : key),
        amountMinor,
      })),
      totalMinor,
      currency,
    );

  const allocationBefore = toItems(assetGroupsBefore, baseValueMinor);
  const allocationAfter = toItems(assetGroupsAfter, simulatedValueMinor);
  const sectorAllocationBefore = toItems(sectorGroupsBefore, baseValueMinor);
  const sectorAllocationAfter = toItems(sectorGroupsAfter, simulatedValueMinor);

  const warnings: string[] = [];
  if (baseValueMinor === 0) {
    warnings.push("Стоимость портфеля равна нулю — процентное изменение не определено.");
  }
  if (absoluteChangeMinor === 0) {
    warnings.push("Сценарий не изменяет итоговую стоимость портфеля.");
  }

  return {
    snapshotId: input.snapshotId,
    dataMode: input.dataMode,
    portfolioAsOf: input.portfolioAsOf,
    currency,
    baseValue: money(baseValueMinor, currency),
    simulatedValue: money(simulatedValueMinor, currency),
    absoluteChange: money(absoluteChangeMinor, currency),
    percentChange,
    positionResults: [...positionResults].sort(
      (a, b) =>
        Math.abs(b.absoluteContribution.amountMinor) -
        Math.abs(a.absoluteContribution.amountMinor),
    ),
    allocationBefore,
    allocationAfter,
    sectorAllocationBefore,
    sectorAllocationAfter,
    unaffectedPositions: perPosition
      .filter((r) => r.matchedBy === "none")
      .map((r) => `${r.position.ticker} (${r.position.name})`),
    strategyComparison: input.strategyComparison ?? null,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Strategy comparison (pure; the backend supplies parsed limits and weights)
// ---------------------------------------------------------------------------

/** Limits parsed from the user's strategy document by the backend. */
export interface StrategyLimits {
  source: string;
  maxSingleCompanyPercent: number | null;
  maxSectorPercent: number | null;
  minBondsPercent: number | null;
  /** Cash + money-market funds (LQDT etc.), resolved by the backend. */
  minFreeMoneyPercent: number | null;
}

/** Portfolio weights before/after the shocks, as percent of total value. */
export interface StrategyWeights {
  largestCompanyBeforePercent: number | null;
  largestCompanyAfterPercent: number | null;
  largestSectorBeforePercent: number | null;
  largestSectorAfterPercent: number | null;
  bondsBeforePercent: number | null;
  bondsAfterPercent: number | null;
  freeMoneyBeforePercent: number | null;
  freeMoneyAfterPercent: number | null;
}

function strategyCheck(
  label: string,
  direction: "at_most" | "at_least",
  limitPercent: number | null,
  before: number | null,
  after: number | null,
): StrategyComparison["checks"][number] {
  if (limitPercent === null || before === null || after === null) {
    return {
      label,
      limitPercent,
      direction,
      valueBeforePercent: before,
      valueAfterPercent: after,
      status: "unavailable",
    };
  }
  const violated = direction === "at_most" ? after > limitPercent : after < limitPercent;
  return {
    label,
    limitPercent,
    direction,
    valueBeforePercent: before,
    valueAfterPercent: after,
    status: violated ? "violated" : "ok",
  };
}

/**
 * Deterministic strategy comparison: the engine (not an LLM) decides whether
 * a limit is violated after the simulated shocks.
 */
export function buildStrategyComparison(
  limits: StrategyLimits,
  weights: StrategyWeights,
): StrategyComparison {
  return {
    source: limits.source,
    checks: [
      strategyCheck(
        "Доля одной компании не более",
        "at_most",
        limits.maxSingleCompanyPercent,
        weights.largestCompanyBeforePercent,
        weights.largestCompanyAfterPercent,
      ),
      strategyCheck(
        "Доля одной отрасли не более",
        "at_most",
        limits.maxSectorPercent,
        weights.largestSectorBeforePercent,
        weights.largestSectorAfterPercent,
      ),
      strategyCheck(
        "Доля облигаций не менее",
        "at_least",
        limits.minBondsPercent,
        weights.bondsBeforePercent,
        weights.bondsAfterPercent,
      ),
      strategyCheck(
        "Свободные деньги (кэш + фонды денежного рынка) не менее",
        "at_least",
        limits.minFreeMoneyPercent,
        weights.freeMoneyBeforePercent,
        weights.freeMoneyAfterPercent,
      ),
    ],
  };
}

/**
 * Convenience adapter: builds engine input from a full Portfolio (used by
 * tests and the snapshot service). Values use the same rounding as
 * `calculatePositionMarketValue`.
 */
export function simulationInputFromPortfolio(
  portfolio: Portfolio,
  parameters: ScenarioParameters,
  meta: { snapshotId: string; dataMode: "mock" | "sandbox" | "live"; portfolioAsOf: string },
  strategyComparison?: StrategyComparison | null,
): SimulationInput {
  return {
    snapshotId: meta.snapshotId,
    dataMode: meta.dataMode,
    portfolioAsOf: meta.portfolioAsOf,
    currency: portfolio.currency,
    positions: portfolio.positions.map((p) => ({
      id: p.id,
      ticker: p.ticker,
      name: p.name,
      assetType: p.assetType,
      sector: p.sector,
      quantity: p.quantity,
      valueMinor: positionValueMinor(p.quantity, p.currentPrice.amountMinor),
      currency: p.currency,
    })),
    parameters,
    strategyComparison: strategyComparison ?? null,
  };
}
