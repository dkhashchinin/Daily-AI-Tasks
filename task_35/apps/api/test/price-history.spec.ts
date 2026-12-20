import { describe, expect, it, vi } from "vitest";
import { ConfigService } from "../src/config/config.service";
import { PriceHistoryService } from "../src/portfolio/price-history.service";

function makeConfig(brokerMode: string, token = "t-token"): ConfigService {
  const service = Object.create(ConfigService.prototype) as ConfigService;
  Object.defineProperty(service, "env", {
    value: {
      BROKER_MODE: brokerMode,
      T_INVEST_TOKEN: token,
      T_INVEST_API_BASE_URL: "https://tinvest.local/rest/",
    },
  });
  return service;
}

function candle(time: string, units: string, nano = 0) {
  return { open: { units, nano }, close: { units, nano }, time };
}

describe("PriceHistoryService", () => {
  it("uses real T-Invest candles in live mode and marks them as non-demo", async () => {
    const service = new PriceHistoryService(makeConfig("live"));
    const fetchMock = vi.fn(async () => ({
      candles: [
        candle("2026-12-05T21:00:00Z", "300"),
        candle("2026-12-08T21:00:00Z", "310"),
        candle("2026-12-09T21:00:00Z", "305", 500000000),
      ],
    }));
    service.fetchImpl = fetchMock as never;

    const res = await service.history("SBER", "Сбербанк", 300, 30, "uid-123");

    expect(res.isDemo).toBe(false);
    expect(res.note).toBeUndefined();
    expect(res.points.map((p) => p.date)).toEqual(["2026-12-05", "2026-12-08", "2026-12-09"]);
    expect(res.firstCloseRub).toBe(300);
    expect(res.lastCloseRub).toBe(305.5);
    expect(res.changePercent).toBe(1.83);
    const [, path, body] = fetchMock.mock.calls[0] as unknown as [unknown, string, Record<string, unknown>];
    expect(path).toContain("MarketDataService/GetCandles");
    expect(body.instrumentId).toBe("uid-123");
    expect(body.interval).toBe("CANDLE_INTERVAL_DAY");
  });

  it("falls back to the demo series with an honest note when candles fail", async () => {
    const service = new PriceHistoryService(makeConfig("live"));
    service.fetchImpl = vi.fn(async () => {
      throw new Error("network down");
    }) as never;

    const res = await service.history("SBER", "Сбербанк", 300, 30, "uid-123");

    expect(res.isDemo).toBe(true);
    expect(res.note).toContain("временно недоступны");
    expect(res.points.length).toBe(30);
  });

  it("falls back when the live window yields too few candles", async () => {
    const service = new PriceHistoryService(makeConfig("live"));
    service.fetchImpl = vi.fn(async () => ({ candles: [candle("2026-12-09T21:00:00Z", "300")] })) as never;

    const res = await service.history("SBER", "Сбербанк", 300, 30, "uid-123");

    expect(res.isDemo).toBe(true);
    expect(res.note).toContain("временно недоступны");
  });

  it("stays demo in mock mode without any fetch", async () => {
    const service = new PriceHistoryService(makeConfig("mock"));
    const fetchMock = vi.fn();
    service.fetchImpl = fetchMock as never;

    const res = await service.history("SBER", "Сбербанк", 300, 10);

    expect(res.isDemo).toBe(true);
    expect(res.note).toContain("Демо-режим");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("generates a deterministic demo series for the same ticker and period", async () => {
    const service = new PriceHistoryService(makeConfig("mock"));
    const a = await service.history("SBER", "Сбербанк", 300, 30);
    const b = await service.history("SBER", "Сбербанк", 300, 30);
    expect(a.points).toEqual(b.points);
    expect(a.lastCloseRub).toBe(300);
  });
});
