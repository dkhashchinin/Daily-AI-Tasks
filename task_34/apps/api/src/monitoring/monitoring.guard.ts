import { CanActivate, ExecutionContext, Injectable, UnauthorizedException, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "../config/config.service";
import type { Request } from "express";

/**
 * Guard for the Internal Monitoring API (task 3, section 4):
 * - the routes are never proxied by Caddy (network isolation);
 * - every request must carry X-Monitoring-Secret equal to MONITORING_API_SECRET;
 * - when the secret is not configured the whole API is disabled (secure
 *   default): the Observer must never be reachable through an open endpoint.
 */
@Injectable()
export class MonitoringGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const secret = this.config.env.MONITORING_API_SECRET;
    if (!secret) {
      throw new ServiceUnavailableException({
        code: "MONITORING_NOT_CONFIGURED",
        message: "Internal Monitoring API is disabled: MONITORING_API_SECRET is not set.",
      });
    }
    const req = context.switchToHttp().getRequest<Request>();
    const provided =
      (req.headers["x-monitoring-secret"] as string | undefined) ??
      (req.headers["authorization"]?.startsWith("Bearer ")
        ? req.headers["authorization"].slice(7)
        : undefined);
    if (provided !== secret) {
      throw new UnauthorizedException({
        code: "MONITORING_UNAUTHORIZED",
        message: "Invalid or missing X-Monitoring-Secret header.",
      });
    }
    return true;
  }
}
