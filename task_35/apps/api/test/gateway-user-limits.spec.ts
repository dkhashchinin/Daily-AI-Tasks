import { describe, expect, it, vi } from "vitest";
import { ConfigService } from "../src/config/config.service";
import { UserLimitsService } from "../src/gateway/user-limits.service";

function makeConfig(overrides: Record<string, number> = {}): ConfigService {
  const service = Object.create(ConfigService.prototype) as ConfigService;
  Object.defineProperty(service, "env", {
    value: {
      AI_USER_REQUESTS_PER_MINUTE: 3,
      AI_USER_REQUESTS_PER_HOUR: 100,
      AI_USER_REQUESTS_PER_DAY: 1_000,
      AI_USER_MAX_CONCURRENT: 10,
      ...overrides,
    },
  });
  return service;
}

function makeMetrics() {
  return { observeUserLimitRejection: vi.fn() };
}

describe("UserLimitsService", () => {
  it("admits requests under the limit and rejects after the per-minute window is full", () => {
    const limits = new UserLimitsService(makeConfig(), makeMetrics() as never);
    expect(limits.admit("user-1").allowed).toBe(true);
    expect(limits.admit("user-1").allowed).toBe(true);
    expect(limits.admit("user-1").allowed).toBe(true);
    const fourth = limits.admit("user-1");
    expect(fourth.allowed).toBe(false);
    expect(fourth.scope).toBe("minute");
    expect(fourth.limit).toBe(3);
    expect((fourth.retryAfterMs ?? 0)).toBeGreaterThan(0);
  });

  it("enforces the concurrent-slot cap and frees slots on completion", () => {
    const limits = new UserLimitsService(
      makeConfig({ AI_USER_MAX_CONCURRENT: 2 }),
      makeMetrics() as never,
    );
    expect(limits.admit("user-2").allowed).toBe(true);
    expect(limits.admit("user-2").allowed).toBe(true);
    const third = limits.admit("user-2");
    expect(third.allowed).toBe(false);
    expect(third.scope).toBe("concurrent");
    limits.complete("user-2");
    expect(limits.admit("user-2").allowed).toBe(true);
    expect(limits.snapshot("user-2")?.concurrent).toBe(2);
  });

  it("keeps per-user windows isolated", () => {
    const limits = new UserLimitsService(makeConfig(), makeMetrics() as never);
    for (let i = 0; i < 3; i++) limits.admit("user-a");
    expect(limits.admit("user-a").allowed).toBe(false);
    expect(limits.admit("user-b").allowed).toBe(true);
  });
});
