import { Injectable } from "@nestjs/common";
import { ConfigService } from "../config/config.service";
import { MetricsService } from "../telemetry/metrics.service";

export interface LimitCheckResult {
  allowed: boolean;
  /** Which window would have been exceeded (set when not allowed). */
  scope?: "minute" | "hour" | "day" | "concurrent";
  retryAfterMs?: number;
  limit?: number;
  remaining?: number;
}

interface Windows {
  minute: number[];
  hour: number[];
  day: number[];
  /** Active (not yet released) request count. */
  concurrent: number;
}

const MAX_KEYS = 10_000;

/**
 * Per-user sliding-window limits + concurrency cap (task 4, section 7).
 *
 * Single-instance in-memory implementation; the existing IP guard semantics
 * are preserved (AiRateLimitGuard delegates to this service). All limits are
 * configurable via env and used by every AI entry point (agent, analysis).
 */
@Injectable()
export class UserLimitsService {
  private readonly windows = new Map<string, Windows>();

  constructor(
    private readonly config: ConfigService,
    private readonly metrics: MetricsService,
  ) {}

  private env() {
    return {
      perMinute: this.config.env.AI_USER_REQUESTS_PER_MINUTE,
      perHour: this.config.env.AI_USER_REQUESTS_PER_HOUR,
      perDay: this.config.env.AI_USER_REQUESTS_PER_DAY,
      concurrent: this.config.env.AI_USER_MAX_CONCURRENT,
    };
  }

  /**
   * Checks all windows for `userKey` WITHOUT recording a request.
   * Throws nothing: callers map the result to an ApiException.
   */
  check(userKey: string): LimitCheckResult {
    const { perMinute, perHour, perDay, concurrent } = this.env();
    const now = Date.now();
    const w = this.getOrCreate(userKey);

    w.minute = w.minute.filter((t) => now - t < 60_000);
    w.hour = w.hour.filter((t) => now - t < 3_600_000);
    w.day = w.day.filter((t) => now - t < 86_400_000);

    if (w.minute.length >= perMinute) {
      return {
        allowed: false,
        scope: "minute",
        retryAfterMs: Math.max(60_000 - (now - (w.minute[0] ?? now)), 1_000),
        limit: perMinute,
        remaining: 0,
      };
    }
    if (w.hour.length >= perHour) {
      return {
        allowed: false,
        scope: "hour",
        retryAfterMs: Math.max(3_600_000 - (now - (w.hour[0] ?? now)), 1_000),
        limit: perHour,
        remaining: 0,
      };
    }
    if (w.day.length >= perDay) {
      return {
        allowed: false,
        scope: "day",
        retryAfterMs: Math.max(86_400_000 - (now - (w.day[0] ?? now)), 1_000),
        limit: perDay,
        remaining: 0,
      };
    }
    if (w.concurrent >= concurrent) {
      return {
        allowed: false,
        scope: "concurrent",
        retryAfterMs: 5_000,
        limit: concurrent,
        remaining: 0,
      };
    }
    return {
      allowed: true,
      remaining:
        Math.min(
          perMinute - w.minute.length - 1,
          perHour - w.hour.length - 1,
          perDay - w.day.length - 1,
        ),
    };
  }

  /** Records one request across all windows. */
  record(userKey: string): void {
    const w = this.getOrCreate(userKey);
    const now = Date.now();
    w.minute.push(now);
    w.hour.push(now);
    w.day.push(now);
  }

  /** Increments the concurrency counter; returns false when at the cap. */
  tryAcquireSlot(userKey: string): boolean {
    const { concurrent } = this.env();
    const w = this.getOrCreate(userKey);
    if (w.concurrent >= concurrent) {
      this.metrics.observeUserLimitRejection("concurrent");
      return false;
    }
    w.concurrent++;
    return true;
  }

  releaseSlot(userKey: string): void {
    const w = this.windows.get(userKey);
    if (!w) return;
    w.concurrent = Math.max(w.concurrent - 1, 0);
  }

  /** Full admission check + record for one incoming AI request. */
  admit(userKey: string): LimitCheckResult {
    const result = this.check(userKey);
    if (!result.allowed && result.scope) {
      this.metrics.observeUserLimitRejection(result.scope);
    }
    if (!result.allowed) return result;
    this.record(userKey);
    if (!this.tryAcquireSlot(userKey)) {
      return { allowed: false, scope: "concurrent", retryAfterMs: 5_000, limit: this.env().concurrent };
    }
    return result;
  }

  /** Releases the concurrency slot after the request completes. */
  complete(userKey: string): void {
    this.releaseSlot(userKey);
  }

  private getOrCreate(key: string): Windows {
    let w = this.windows.get(key);
    if (!w) {
      if (this.windows.size >= MAX_KEYS) {
        const now = Date.now();
        for (const [k, v] of this.windows) {
          const lastDay = v.day.length > 0 ? v.day[v.day.length - 1] : undefined;
          const idleDay = lastDay === undefined || now - lastDay >= 86_400_000;
          if (v.concurrent === 0 && idleDay) {
            this.windows.delete(k);
            if (this.windows.size < MAX_KEYS) break;
          }
        }
      }
      w = { minute: [], hour: [], day: [], concurrent: 0 };
      this.windows.set(key, w);
    }
    return w;
  }

  /** Test/ops helper: current state snapshot for a key. */
  snapshot(userKey: string): { minute: number; hour: number; day: number; concurrent: number } | null {
    const w = this.windows.get(userKey);
    if (!w) return null;
    return { minute: w.minute.length, hour: w.hour.length, day: w.day.length, concurrent: w.concurrent };
  }
}
