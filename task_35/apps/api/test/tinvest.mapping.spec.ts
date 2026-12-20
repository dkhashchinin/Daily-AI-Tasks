import { describe, expect, it, vi } from "vitest";
import { ConfigService } from "../src/config/config.service";
import {
  quotationToMinorUnits,
  mapInstrumentType,
  T_INVEST_PATHS,
} from "../src/portfolio/tinvest/tinvest.client";
import { TInvestPortfolioProvider } from "../src/portfolio/tinvest/tinvest-portfolio.provider";

function makeConfig(): ConfigService {
  const service = Object.create(ConfigService.prototype) as ConfigService;
  Object.defineProperty(service, "env", {
    value: {
      NODE_ENV: "test",
      BROKER_MODE: "sandbox",
      T_INVEST_TOKEN: "test-token",
      T_INVEST_API_BASE_URL: "https://t-invest-mock.local/rest/",
    },
  });
  return service;
}

describe("quotationToMinorUnits", () => {
  it("converts units+nano to integer minor units", () => {
    expect(quotationToMinorUnits({ units: "123", nano: 450000000 })).toBe(12345);
    expect(quotationToMinorUnits({ units: "0", nano: 999999999 })).toBe(100);
    expect(quotationToMinorUnits({ units: "292", nano: 0 })).toBe(29200);
    expect(quotationToMinorUnits(null)).toBe(0);
    expect(quotationToMinorUnits(undefined)).toBe(0);
  });
});

describe("mapInstrumentType", () => {
  it("maps official instrument types", () => {
    expect(mapInstrumentType("share")).toBe("stock");
    expect(mapInstrumentType("bond")).toBe("bond");
    expect(mapInstrumentType("etf")).toBe("etf");
    expect(mapInstrumentType("currency")).toBe("currency");
    expect(mapInstrumentType("unknown")).toBe("stock");
  });
});

describe("TInvestPortfolioProvider", () => {
  it("maps accounts + portfolio + instruments into the shared Portfolio contract", async () => {
    const fetchFn = vi.fn(async (_config, path: string, _body, parse) => {
      if (path === T_INVEST_PATHS.accounts) {
        return parse({
          accounts: [{ id: "acc-1", type: "TINKOFF", name: "Брокерский" }],
        });
      }
      if (path === T_INVEST_PATHS.portfolio) {
        return parse({
          accountId: "acc-1",
          positions: [
            {
              figi: "FIGI1",
              instrumentUid: "uid-sber",
              instrumentType: "share",
              quantity: { units: "700", nano: 0 },
              averagePositionPrice: { units: "255", nano: 0, currency: "rub" },
              currentPrice: { units: "292", nano: 100000000, currency: "rub" },
            },
            {
              figi: "FIGI2",
              instrumentUid: "uid-ofz",
              instrumentType: "bond",
              quantity: { units: "55", nano: 0 },
              averagePositionPrice: { units: "615", nano: 400000000, currency: "rub" },
              currentPrice: { units: "628", nano: 750000000, currency: "rub" },
            },
          ],
        });
      }
      if (path === T_INVEST_PATHS.instrument) {
        return parse({
          instrument:
            _body.id === "uid-sber"
              ? { uid: "uid-sber", ticker: "SBER", name: "Сбербанк", sector: "Финансы", instrumentType: "share" }
              : { uid: "uid-ofz", ticker: "SU26238RMFS4", name: "ОФЗ-ПД 26238", sector: "", instrumentType: "bond" },
        });
      }
      throw new Error(`unexpected path ${path}`);
    });

    const provider = new TInvestPortfolioProvider(makeConfig());
    provider.fetchImpl = fetchFn as never;
    const portfolio = await provider.getPortfolio();

    expect(provider.dataMode).toBe("sandbox");
    expect(portfolio.id).toBe("tinvest-acc-1");
    expect(portfolio.name).toBe("Брокерский");
    expect(portfolio.isDemo).toBe(false);
    expect(portfolio.currency).toBe("RUB");

    const [sber, ofz] = portfolio.positions;
    expect(sber).toBeDefined();
    expect(ofz).toBeDefined();
    if (!sber || !ofz) throw new Error("expected two positions");

    expect(sber.ticker).toBe("SBER");
    expect(sber.assetType).toBe("stock");
    expect(sber.sector).toBe("Финансы");
    expect(sber.quantity).toBe(700);
    expect(sber.averagePrice).toEqual({ amountMinor: 25500, currency: "RUB" });
    expect(sber.currentPrice).toEqual({ amountMinor: 29210, currency: "RUB" });

    expect(ofz.ticker).toBe("SU26238RMFS4");
    expect(ofz.sector).toBeNull();
    expect(ofz.currentPrice.amountMinor).toBe(62875);
  });

  it("throws when no accounts are returned", async () => {
    const fetchFn = vi.fn(async (_config, path: string, _body, parse) => {
      if (path === T_INVEST_PATHS.accounts) return parse({ accounts: [] });
      throw new Error(`unexpected path ${path}`);
    });
    const provider = new TInvestPortfolioProvider(makeConfig());
    provider.fetchImpl = fetchFn as never;
    await expect(provider.getPortfolio()).rejects.toThrow(/no accounts/i);
  });
});
