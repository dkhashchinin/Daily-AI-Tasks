import { CanActivate, ExecutionContext, Injectable } from "@nestjs/common";
import { HttpStatus } from "@nestjs/common";
import { UserLimitsService } from "../gateway/user-limits.service";
import { ApiException } from "./api-exception";

/**
 * HTTP-level AI rate limit guard. Task 4: delegates the sliding-window logic
 * to the gateway UserLimitsService (per-key windows + concurrency cap) and
 * maps a rejection to the unified 429 error contract.
 */
@Injectable()
export class AiRateLimitGuard implements CanActivate {
  constructor(private readonly limits: UserLimitsService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const key = typeof request.ip === "string" && request.ip ? request.ip : "unknown";
    const result = this.limits.admit(`ip:${key}`);
    if (!result.allowed) {
      throw new ApiException(
        "RATE_LIMITED",
        "Слишком много запросов к AI. Попробуйте позже.",
        HttpStatus.TOO_MANY_REQUESTS,
        {
          retryAfterMs: result.retryAfterMs ?? 1_000,
          limit: result.limit,
          remaining: result.remaining ?? 0,
          scope: result.scope,
        },
      );
    }
    // The guard records the request in its own windows; the concurrency slot
    // is released by the per-user admission in the service layer, so here we
    // do not need to track the request lifecycle beyond admission.
    this.limits.complete(`ip:${key}`);
    return true;
  }
}
