import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";

export interface PriceHistoryPoint {
  /** YYYY-MM-DD */
  date: string;
  closeRub: number;
}

export interface PriceHistory {
  ticker: string;
  name: string;
  isDemo: true;
  note: string;
  periodDays: number;
  points: PriceHistoryPoint[];
  firstCloseRub: number;
  lastCloseRub: number;
  changePercent: number;
}

/**
 * Deterministic mock price history for BROKER_MODE=mock (task 3, tool 4).
 *
 * The series is a pure function of (ticker, days): a seeded PRNG (mulberry32,
 * seed from the ticker hash) produces a plausible random walk ending near the
 * current demo price. Same ticker + same period => byte-identical output, so
 * demos are reproducible. Data is explicitly marked as demo.
 */
@Injectable()
export class PriceHistoryService {
  /** Generates daily closes for the last `days` calendar days (inclusive today). */
  history(ticker: string, name: string, currentPriceRub: number, days: number): PriceHistory {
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
      const d = new Date(today.getTime() - (n - 1 - i) * 24 * 3600 * 1000);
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
