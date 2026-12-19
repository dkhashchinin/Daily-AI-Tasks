import { CanActivate, ExecutionContext, Injectable } from "@nestjs/common";
import { ConfigService } from "../config/config.service";
import { ApiException } from "./api-exception";
import { HttpStatus } from "@nestjs/common";

interface Bucket {
  hits: number[];
}

const MAX_BUCKETS = 10_000;

/**
 * Simple in-memory sliding-window rate limiter for the AI endpoint.
 * Sufficient for a single-instance MVP; a Redis-backed limiter can replace
 * this guard in a later iteration without changing the route contract.
 */
@Injectable()
export class AiRateLimitGuard implements CanActivate {
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const key = typeof request.ip === "string" && request.ip ? request.ip : "unknown";
    const { AI_RATE_LIMIT_MAX: max, AI_RATE_LIMIT_WINDOW_MS: windowMs } = this.config.env;
    const now = Date.now();

    const bucket = this.buckets.get(key) ?? { hits: [] };
    bucket.hits = bucket.hits.filter((t) => now - t < windowMs);

    if (bucket.hits.length >= max) {
      const oldest = bucket.hits[0] ?? now;
      const retryAfterMs = bucket.hits.length > 0 ? windowMs - (now - oldest) : windowMs;
      throw new ApiException(
        "RATE_LIMITED",
        "Слишком много запросов к AI. Попробуйте позже.",
        HttpStatus.TOO_MANY_REQUESTS,
        { retryAfterMs: Math.max(retryAfterMs, 1000) },
      );
    }

    bucket.hits.push(now);
    if (this.buckets.size > MAX_BUCKETS) {
      for (const [k, b] of this.buckets) {
        if (b.hits.every((t) => now - t >= windowMs)) {
          this.buckets.delete(k);
        }
        if (this.buckets.size <= MAX_BUCKETS) break;
      }
    }
    this.buckets.set(key, bucket);
    return true;
  }
}
