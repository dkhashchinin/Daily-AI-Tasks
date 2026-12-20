import type { Portfolio, PortfolioPosition } from "@investai/contracts";

/**
 * Demonstration portfolio (BROKER_MODE=mock).
 *
 * Static, deterministic data explicitly marked with isDemo: true. Values are
 * plausible for the Russian market but are NOT live quotes.
 *
 * Composition intentionally includes:
 * - a large single-stock concentration (SBER) to make the AI analysis meaningful;
 * - stocks from different sectors;
 * - government and corporate bonds;
 * - a money-market fund and a cash position;
 * - several profitable and several losing positions.
 */

const RUB = "RUB";

/** RUB string ("255.40") -> integer minor units (kopecks). */
function k(rubles: number): number {
  return Math.round(rubles * 100);
}

function position(p: {
  id: string;
  ticker: string;
  name: string;
  assetType: PortfolioPosition["assetType"];
  sector: string | null;
  quantity: number;
  averagePriceRub: number;
  currentPriceRub: number;
}): PortfolioPosition {
  return {
    id: p.id,
    ticker: p.ticker,
    name: p.name,
    assetType: p.assetType,
    sector: p.sector,
    quantity: p.quantity,
    averagePrice: { amountMinor: k(p.averagePriceRub), currency: RUB },
    currentPrice: { amountMinor: k(p.currentPriceRub), currency: RUB },
    currency: RUB,
  };
}

export const DEMO_PORTFOLIO: Portfolio = {
  id: "demo-portfolio",
  name: "Демонстрационный портфель",
  currency: RUB,
  isDemo: true,
  positions: [
    position({
      id: "sber",
      ticker: "SBER",
      name: "Сбербанк, акции",
      assetType: "stock",
      sector: "Финансы",
      quantity: 700,
      averagePriceRub: 255.0,
      currentPriceRub: 292.0,
    }),
    position({
      id: "ydex",
      ticker: "YDEX",
      name: "Яндекс, акции",
      assetType: "stock",
      sector: "IT",
      quantity: 30,
      averagePriceRub: 3900.0,
      currentPriceRub: 5150.0,
    }),
    position({
      id: "lkmh",
      ticker: "LKOH",
      name: "ЛУКОЙЛ, акции",
      assetType: "stock",
      sector: "Нефть и газ",
      quantity: 12,
      averagePriceRub: 6850.0,
      currentPriceRub: 7280.0,
    }),
    position({
      id: "gazp",
      ticker: "GAZP",
      name: "Газпром, акции",
      assetType: "stock",
      sector: "Нефть и газ",
      quantity: 200,
      averagePriceRub: 132.5,
      currentPriceRub: 118.4,
    }),
    position({
      id: "ozon",
      ticker: "OZON",
      name: "Озон, акции",
      assetType: "stock",
      sector: "Ритейл",
      quantity: 15,
      averagePriceRub: 3850.0,
      currentPriceRub: 4620.0,
    }),
    position({
      id: "mtss",
      ticker: "MTSS",
      name: "МТС, акции",
      assetType: "stock",
      sector: "Телеком",
      quantity: 60,
      averagePriceRub: 215.0,
      currentPriceRub: 189.3,
    }),
    position({
      id: "ofz-26238",
      ticker: "SU26238RMFS4",
      name: "ОФЗ-ПД 26238",
      assetType: "bond",
      sector: "Гособлигации",
      quantity: 55,
      averagePriceRub: 615.4,
      currentPriceRub: 628.75,
    }),
    position({
      id: "pik-bo06",
      ticker: "PISG06",
      name: "ПИК-Лизинг БО-П06",
      assetType: "bond",
      sector: "Финансы",
      quantity: 30,
      averagePriceRub: 982.1,
      currentPriceRub: 975.6,
    }),
    position({
      id: "lqdt",
      ticker: "LQDT",
      name: "Фонд ликвидности ВИМ",
      assetType: "etf",
      sector: null,
      quantity: 3000,
      averagePriceRub: 1.56,
      currentPriceRub: 1.602,
    }),
    position({
      id: "cash-rub",
      ticker: "RUB",
      name: "Свободные средства (RUB)",
      assetType: "cash",
      sector: null,
      quantity: 25000,
      averagePriceRub: 1.0,
      currentPriceRub: 1.0,
    }),
  ],
};
