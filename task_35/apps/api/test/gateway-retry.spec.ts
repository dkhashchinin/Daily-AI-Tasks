import { describe, expect, it } from "vitest";
import { computeBackoffMs, isRetryableFailure, parseRetryAfterHeader, pastDeadline } from "../src/gateway/retry";

describe("retry policy", () => {
  it("retries transient failures and never 4xx client errors", () => {
    expect(isRetryableFailure({ status: 429 })).toBe(true);
    expect(isRetryableFailure({ status: 500 })).toBe(true);
    expect(isRetryableFailure({ status: 502 })).toBe(true);
    expect(isRetryableFailure({ status: 503 })).toBe(true);
    expect(isRetryableFailure({ code: "AI_TIMEOUT" })).toBe(true);
    expect(isRetryableFailure({ code: "AI_UNAVAILABLE" })).toBe(true);
    expect(isRetryableFailure({ status: 400 })).toBe(false);
    expect(isRetryableFailure({ status: 401 })).toBe(false);
    expect(isRetryableFailure({ status: 404 })).toBe(false);
    expect(isRetryableFailure({ code: "AI_QUEUE_OVERFLOW" })).toBe(false);
    expect(isRetryableFailure({ code: "AI_BUDGET_RESTRICTED" })).toBe(false);
  });

  it("parses Retry-After headers (seconds, HTTP-date, garbage)", () => {
    expect(parseRetryAfterHeader("3")).toBe(3_000);
    expect(parseRetryAfterHeader(null)).toBeNull();
    expect(parseRetryAfterHeader("garbage")).toBeNull();
    const asDate = parseRetryAfterHeader(new Date(Date.now() + 5_000).toUTCString());
    expect(asDate).not.toBeNull();
    expect(asDate!).toBeLessThanOrEqual(5_000);
  });

  it("uses Retry-After over backoff, caps jitter and respects the deadline", () => {
    expect(computeBackoffMs(1, 300, 8_000, 1_500)).toBe(1_500);
    expect(computeBackoffMs(2, 300, 8_000, null)).toBeLessThanOrEqual(600);
    expect(computeBackoffMs(5, 300, 1_000, null)).toBeLessThanOrEqual(1_000);
    expect(pastDeadline(null, 10_000)).toBe(false);
    const past = Date.now() - 1_000;
    expect(pastDeadline(past, 0)).toBe(true);
  });
});
