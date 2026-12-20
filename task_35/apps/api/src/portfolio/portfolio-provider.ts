import type { DataMode, Portfolio } from "@investai/contracts";

export const PORTFOLIO_PROVIDER = Symbol("PORTFOLIO_PROVIDER");

/**
 * Read-only source of portfolio data.
 *
 * Implementations:
 * - MockPortfolioProvider (BROKER_MODE=mock) — deterministic demo portfolio;
 * - TInvestPortfolioProvider (BROKER_MODE=sandbox|live) — read-only T-Invest
 *   integration via the official REST mirror.
 */
export interface PortfolioProvider {
  readonly dataMode: DataMode;
  getPortfolio(): Promise<Portfolio>;
}
