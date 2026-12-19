import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { ConfigService } from "../config/config.service";
import {
  GetCandlesResponseSchema,
  T_INVEST_PATHS,
  quotationToMinorUnits,
  tinvestFetch,
} from "./tinvest/tinvest.client";

export interface PriceHistoryPoint {
  /** YYYY-MM-DD */
  date: string;
  closeRub: number;
}

export interface PriceHistory {
  ticker: string;
  name: string;
  isDemo: boolean;
  note?: string;
  periodDays: number;
  points: PriceHistoryPoint[];
  firstCloseRub: number;
  lastCloseRub: number;
  changePercent: number;
}

const MIN_LIVE_POINTS = 2;
const CANDLE_INTERVAL_DAY = "CANDLE_INTERVAL_DAY";
const DAY_MS = 24 * 3600 * 1000;

/**
 * Daily close price history for the agent's get_price_history tool.
 *
 * - BROKER_MODE=mock (or no instrument id / no token): deterministic demo
 *   series, explicitly marked isDemo.
 * - BROKER_MODE=sandbox|live with a real T-Invest token: real daily candles
 *   from the MarketDataService (read-only). On any failure it degrades to the
 *   demo series with an honest note instead of throwing.
 */
@Injectable()
export class PriceHistoryService {
  /** Injectable HTTP transport (overridden in tests). */
  fetchImpl: typeof tinvestFetch = tinvestFetch;

  constructor(private readonly config: ConfigService) {}

  async history(
    ticker: string,
    name: string,
    currentPriceRub: number,
    days: number,
    instrumentId?: string,
  ): Promise<PriceHistory> {
    if (this.canFetchLive() && instrumentId) {
      const live = await this.tryLiveHistory(ticker, name, days, instrumentId);
      if (live) return live;
      const demo = this.demoHistory(ticker, name, currentPriceRub, days);
      return {
        ...demo,
        note: "Реальные котировки Т-Инвестиций временно недоступны; показана демо-история — она не является реальными котировками.",
      };
    }
    return this.demoHistory(ticker, name, currentPriceRub, days);
  }

  private canFetchLive(): boolean {
    return this.config.env.BROKER_MODE !== "mock" && this.config.env.T_INVEST_TOKEN.length > 0;
  }

  private async tryLiveHistory(
    ticker: string,
    name: string,
    days: number,
    instrumentId: string,
  ): Promise<PriceHistory | null> {
    try {
      const to = new Date();
      // Small margin so weekends/holidays at the start of the window still
      // yield the requested number of trading days.
      const from = new Date(to.getTime() - (days + 4) * DAY_MS);
      const res = await this.fetchImpl(
        this.config,
        T_INVEST_PATHS.candles,
        {
          instrumentId,
          interval: CANDLE_INTERVAL_DAY,
          fromIsoString: from.toISOString(),
          toIsoString: to.toISOString(),
        },
        GetCandlesResponseSchema.parse,
      );

      const points = [...res.candles]
        .map((c) => ({
          date: c.time.slice(0, 10),
          closeRub: quotationToMinorUnits(c.close) / 100,
        }))
        .filter((p) => p.date.length === 10 && Number.isFinite(p.closeRub) && p.closeRub > 0)
        .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

      if (points.length < MIN_LIVE_POINTS) return null;

      const first = points[0]!;
      const last = points[points.length - 1]!;
      const changePercent =
        first.closeRub === 0
          ? 0
          : Math.round(((last.closeRub - first.closeRub) / first.closeRub) * 10000) / 100;
      return {
        ticker,
        name,
        isDemo: false,
        periodDays: days,
        points,
        firstCloseRub: first.closeRub,
        lastCloseRub: last.closeRub,
        changePercent,
      };
    } catch {
      return null;
    }
  }

  private demoHistory(
    ticker: string,
    name: string,
    currentPriceRub: number,
    days: number,
  ): PriceHistory {
    const points = this.generate(ticker, currentPriceRub, days);
    const first = points[0] ?? { date: "", closeRub: currentPriceRub };
    const last = points[points.length - 1] ?? first;
    const changePercent =
      first.closeRub === 0 ? 0 : Math.round(((last.closeRub - first.closeRub) / first.closeRub) * 10000) / 100;
    return {
      ticker,
      name,
      isDemo: true,
      note: "Демо-режим: история цен сгенерирована детерминированно и не является реальными котировками.",
      periodDays: days,
      points,
      firstCloseRub: first.closeRub,
      lastCloseRub: last.closeRub,
      changePercent,
    };
  }

  generate(ticker: string, currentPriceRub: number, days: number): PriceHistoryPoint[] {
    const seed = this.seedFrom(ticker, days);
    const rand = mulberry32(seed);
    const n = Math.max(2, days);
    // Volatility ~1.2% daily; small positive drift.
    const dailyVol = 0.012;
    const drift = -0.0004;

    // Walk backwards from the current price, then reverse, so the last point
    // is always the demo current price.
    const closes: number[] = new Array(n).fill(currentPriceRub);
    for (let i = n - 2; i >= 0; i--) {
      const prev = closes[i + 1] ?? currentPriceRub;
      const shock = gaussian(rand) * dailyVol + drift;
      closes[i] = Math.max(0.01, prev / (1 + shock));
    }

    const today = new Date();
    const points: PriceHistoryPoint[] = closes.map((close, i) => {
      const d = new Date(today.getTime() - (n - 1 - i) * DAY_MS);
      return {
        date: d.toISOString().slice(0, 10),
        closeRub: Math.round(close * 100) / 100,
      };
    });
    return points;
  }

  private seedFrom(ticker: string, days: number): number {
    const hash = createHash("sha256").update(`${ticker}:${days}`).digest();
    return hash.readUInt32BE(0);
  }
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rand: () => number): number {
  // Box-Muller, deterministic per seed.
  let u = 0;
  let v = 0;
  while (u === 0) u = rand();
  while (v === 0) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
