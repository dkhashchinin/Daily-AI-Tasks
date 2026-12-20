import { describe, expect, it } from "vitest";
import { BreakerOpenError, CircuitBreaker } from "../src/gateway/circuit-breaker";

describe("CircuitBreaker", () => {
  it("opens after the failure threshold and rejects with retryAfterMs", () => {
    const breaker = new CircuitBreaker("model-a", 3, 100, 1);
    expect(breaker.currentState).toBe("closed");
    breaker.reportFailure();
    breaker.reportFailure();
    expect(breaker.currentState).toBe("closed");
    expect(() => breaker.admit()).not.toThrow();
    breaker.reportFailure();
    expect(breaker.currentState).toBe("open");
    expect(() => breaker.admit()).toThrowError(BreakerOpenError);
    try {
      breaker.admit();
    } catch (err) {
      expect((err as BreakerOpenError).retryAfterMs).toBeLessThanOrEqual(100);
      expect((err as BreakerOpenError).retryAfterMs).toBeGreaterThan(0);
    }
  });

  it("moves to half_open after openMs and admits a single probe", async () => {
    const breaker = new CircuitBreaker("model-b", 1, 30, 1);
    breaker.reportFailure();
    expect(breaker.currentState).toBe("open");
    await new Promise((r) => setTimeout(r, 40));
    expect(breaker.currentState).toBe("half_open");
    expect(() => breaker.admit()).not.toThrow();
    // Second caller while the probe is in flight is rejected.
    expect(() => breaker.admit()).toThrowError(BreakerOpenError);
    // Probe succeeds → circuit closes, everyone admitted again.
    breaker.reportSuccess();
    expect(breaker.currentState).toBe("closed");
    expect(() => breaker.admit()).not.toThrow();
  });

  it("re-opens when the half-open probe fails", async () => {
    const breaker = new CircuitBreaker("model-c", 1, 20, 1);
    breaker.reportFailure();
    await new Promise((r) => setTimeout(r, 25));
    breaker.admit();
    breaker.reportFailure();
    expect(breaker.currentState).toBe("open");
    expect(() => breaker.admit()).toThrowError(BreakerOpenError);
  });

  it("reset() force-closes and clears consecutive failures", () => {
    const breaker = new CircuitBreaker("model-d", 2, 60_000, 1);
    breaker.reportFailure();
    breaker.reportFailure();
    expect(breaker.currentState).toBe("open");
    breaker.reset();
    expect(breaker.currentState).toBe("closed");
    expect(breaker.currentFailures).toBe(0);
    expect(() => breaker.admit()).not.toThrow();
  });
});
