import type {
  AllocationItem,
  AssetType,
  Money,
  Portfolio,
  PortfolioSummary,
  PositionMetrics,
} from "@investai/contracts";

/**
 * Pure financial calculations for InvestAI.
 *
 * Precision policy (documented in @investai/contracts):
 * - money is transported as integers in minor units (kopecks for RUB);
 * - market values are computed as `quantity * priceMinor` and rounded to the
 *   nearest integer minor unit (half away from zero);
 * - ratios are expressed in percent and rounded to 2 decimal places;
 * - weight sums may therefore deviate from exactly 100% by up to ~0.05pp.
 */

export const ASSET_TYPE_LABELS: Record<AssetType, string> = {
  stock: "Акции",
  bond: "Облигации",
  etf: "Фонды",
  currency: "Валюта",
  cash: "Денежные средства",
  futures: "Фьючерсы",
};

/** Rounds to the nearest integer, half away from zero (1.5 -> 2, -1.5 -> -2). */
export function roundHalfAwayFromZero(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value >= 0 ? Math.round(value) : -Math.round(-value);
}

/** Rounds a percent-like value to 2 decimal places (half away from zero). */
export function roundPercent(value: number): number {
  return roundHalfAwayFromZero(value * 100) / 100;
}

function money(amountMinor: number, currency: string): Money {
  return { amountMinor: roundHalfAwayFromZero(amountMinor), currency };
}

function totalMinor(amounts: Money[]): number {
  return amounts.reduce((sum, m) => sum + m.amountMinor, 0);
}

export function calculatePositionMarketValue(
  quantity: number,
  currentPrice: Money,
): Money {
  return money(quantity * currentPrice.amountMinor, currentPrice.currency);
}

export function calculatePositionInvestedValue(
  quantity: number,
  averagePrice: Money,
): Money {
  return money(quantity * averagePrice.amountMinor, averagePrice.currency);
}

/**
 * Percent profit/loss relative to the invested value.
 * Returns 0 when the invested value is zero (e.g. quantity 0).
 */
export function calculateProfitOrLossPercent(
  profitOrLossMinor: number,
  investedValueMinor: number,
): number {
  if (investedValueMinor === 0) return 0;
  return roundPercent((profitOrLossMinor / investedValueMinor) * 100);
}

/**
 * Weight of a value within a total, in percent (rounded to 2 decimals).
 * Returns 0 for an empty/zero portfolio.
 */
export function calculateWeightPercent(valueMinor: number, totalMinor: number): number {
  if (totalMinor <= 0) return 0;
  return roundPercent((valueMinor / totalMinor) * 100);
}

export function calculatePositionMetrics(
  portfolio: Portfolio,
  totalValueMinor: number,
): PositionMetrics[] {
  return portfolio.positions.map((position) => {
    const marketValue = calculatePositionMarketValue(
      position.quantity,
      position.currentPrice,
    );
    const investedValue = calculatePositionInvestedValue(
      position.quantity,
      position.averagePrice,
    );
    const profitOrLoss = money(
      marketValue.amountMinor - investedValue.amountMinor,
      portfolio.currency,
    );
    return {
      positionId: position.id,
      ticker: position.ticker,
      name: position.name,
      assetType: position.assetType,
      sector: position.sector,
      quantity: position.quantity,
      averagePrice: position.averagePrice,
      currentPrice: position.currentPrice,
      marketValue,
      investedValue,
      profitOrLoss,
      profitOrLossPercent: calculateProfitOrLossPercent(
        profitOrLoss.amountMinor,
        investedValue.amountMinor,
      ),
      weightPercent: calculateWeightPercent(marketValue.amountMinor, totalValueMinor),
    };
  });
}

export function calculateAssetAllocation(
  metrics: PositionMetrics[],
  totalValueMinor: number,
  currency: string,
): AllocationItem[] {
  const groups = new Map<AssetType, number>();
  for (const m of metrics) {
    groups.set(m.assetType, (groups.get(m.assetType) ?? 0) + m.marketValue.amountMinor);
  }
  return [...groups.entries()]
    .map(([assetType, amountMinor]) => ({
      key: assetType,
      label: ASSET_TYPE_LABELS[assetType] ?? assetType,
      value: money(amountMinor, currency),
      weightPercent: calculateWeightPercent(amountMinor, totalValueMinor),
    }))
    .sort((a, b) => b.value.amountMinor - a.value.amountMinor);
}

export function calculateSectorAllocation(
  metrics: PositionMetrics[],
  totalValueMinor: number,
  currency: string,
): AllocationItem[] {
  const groups = new Map<string, number>();
  for (const m of metrics) {
    const key = m.sector ?? "other";
    groups.set(key, (groups.get(key) ?? 0) + m.marketValue.amountMinor);
  }
  return [...groups.entries()]
    .map(([key, amountMinor]) => ({
      key,
      label: key === "other" ? "Прочее" : key,
      value: money(amountMinor, currency),
      weightPercent: calculateWeightPercent(amountMinor, totalValueMinor),
    }))
    .sort((a, b) => b.value.amountMinor - a.value.amountMinor);
}

/** Largest positions sorted by market value desc. */
export function findLargestPositions(
  metrics: PositionMetrics[],
  limit = 3,
): PositionMetrics[] {
  return [...metrics]
    .sort((a, b) => b.marketValue.amountMinor - a.marketValue.amountMinor)
    .slice(0, limit);
}

/**
 * Full portfolio summary. Never throws for a valid Portfolio:
 * an empty portfolio yields zeros and empty allocations.
 */
export function calculatePortfolioSummary(portfolio: Portfolio): PortfolioSummary {
  const perPositionMarket = portfolio.positions.map((position) =>
    calculatePositionMarketValue(position.quantity, position.currentPrice),
  );
  const perPositionInvested = portfolio.positions.map((position) =>
    calculatePositionInvestedValue(position.quantity, position.averagePrice),
  );

  const totalValueMinor = totalMinor(perPositionMarket);
  const investedValueMinor = totalMinor(perPositionInvested);

  const metrics = calculatePositionMetrics(portfolio, totalValueMinor);
  const largest = findLargestPositions(metrics, 3);

  const profitOrLossMinor = totalValueMinor - investedValueMinor;
  const profitOrLoss = money(profitOrLossMinor, portfolio.currency);

  return {
    totalValue: money(totalValueMinor, portfolio.currency),
    investedValue: money(investedValueMinor, portfolio.currency),
    profitOrLoss,
    profitOrLossPercent: calculateProfitOrLossPercent(
      profitOrLossMinor,
      investedValueMinor,
    ),
    positionsCount: portfolio.positions.length,
    largestPositionWeightPercent: largest[0]?.weightPercent ?? 0,
    top3PositionsWeightPercent:
      roundPercent(largest.reduce((sum, m) => sum + m.weightPercent, 0)),
    assetAllocation: calculateAssetAllocation(metrics, totalValueMinor, portfolio.currency),
    sectorAllocation: calculateSectorAllocation(metrics, totalValueMinor, portfolio.currency),
      positions: [...metrics].sort(
        (a, b) => b.marketValue.amountMinor - a.marketValue.amountMinor,
      ),
    };
}

// ---------------------------------------------------------------------------
// Task 5: Scenario Lab deterministic simulation engine
// ---------------------------------------------------------------------------

export * from "./scenario";
