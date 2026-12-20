import type { Request, Response, NextFunction } from "express";
import type { MetricsService } from "./metrics.service";

/** Template of the matched route, e.g. "/agent/actions/:id/confirm". */
export function endpointTemplate(req: Request): string {
  const routable = req as Request & { route?: { path?: string }; baseUrl?: string };
  const routePath = routable.route?.path;
  if (typeof routePath === "string") {
    return `${routable.baseUrl ?? ""}${routePath}` || "unmatched";
  }
  // 404s and router-level failures have no matched route.
  return "unmatched";
}

/**
 * Express middleware counting http_requests_total and
 * http_request_duration_seconds. Labels use the matched route template
 * (never the raw URL), keeping cardinality bounded.
 */
export function httpMetricsMiddleware(
  metrics: MetricsService,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req: Request, res: Response, next: NextFunction): void => {
    const started = process.hrtime.bigint();
    res.on("finish", () => {
      try {
        const endpoint = endpointTemplate(req);
        const seconds = Number(process.hrtime.bigint() - started) / 1e9;
        metrics.httpRequestsTotal.labels(endpoint, req.method, String(res.statusCode)).inc();
        metrics.httpRequestDuration.labels(endpoint, req.method).observe(seconds);
      } catch {
        // Metrics are best-effort.
      }
    });
    next();
  };
}
