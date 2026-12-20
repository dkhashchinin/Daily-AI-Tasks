import { describe, expect, it } from "vitest";
import { PortfolioSchema } from "@investai/contracts";
import { MockPortfolioProvider } from "../src/portfolio/mock-portfolio.provider";
import { DEMO_PORTFOLIO } from "../src/portfolio/mock-portfolio.data";

describe("MockPortfolioProvider", () => {
  it("returns a stable, contract-valid demo portfolio", async () => {
    const provider = new MockPortfolioProvider();
    const first = await provider.getPortfolio();
    const second = await provider.getPortfolio();

    expect(provider.dataMode).toBe("mock");
    expect(first).toEqual(second);
    expect(() => PortfolioSchema.parse(first)).not.toThrow();
  });

  it("contains required demo portfolio characteristics", async () => {
    const portfolio = await new MockPortfolioProvider().getPortfolio();

    expect(portfolio.isDemo).toBe(true);
    expect(portfolio.currency).toBe("RUB");

    const types = new Set(portfolio.positions.map((p) => p.assetType));
    expect(types.has("stock")).toBe(true);
    expect(types.has("bond")).toBe(true);
    expect(types.has("etf")).toBe(true);

    const sectors = new Set(
      portfolio.positions.map((p) => p.sector).filter((s): s is string => s !== null),
    );
    expect(sectors.size).toBeGreaterThanOrEqual(4);

    const quantityAndPrice = portfolio.positions.map((p) => ({
      value: p.quantity * p.currentPrice.amountMinor,
      invested: p.quantity * p.averagePrice.amountMinor,
    }));
    expect(quantityAndPrice.some((p) => p.value > p.invested)).toBe(true);
    expect(quantityAndPrice.some((p) => p.value < p.invested)).toBe(true);
  });

  it("has a clearly concentrated largest position", async () => {
    const portfolio = await new MockPortfolioProvider().getPortfolio();
    const values = portfolio.positions
      .map((p) => p.quantity * p.currentPrice.amountMinor)
      .sort((a, b) => b - a);
    const largestShare = (values[0] ?? 0) / values.reduce((s, v) => s + v, 0);
    expect(largestShare).toBeGreaterThan(0.2);
  });
});

describe("DEMO_PORTFOLIO data integrity", () => {
  it("uses unique ids and positive quantities", () => {
    const ids = DEMO_PORTFOLIO.positions.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(DEMO_PORTFOLIO.positions.every((p) => p.quantity > 0)).toBe(true);
    expect(DEMO_PORTFOLIO.positions.every((p) => p.currentPrice.amountMinor > 0)).toBe(true);
  });
});
