import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export type RequestSource = "web" | "mobile" | "telegram" | "baseline" | "test";

export interface RequestContext {
  requestId: string;
  /** Low-cardinality client platform for AI telemetry. */
  source: RequestSource;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(requestId: string, fn: () => T, source?: RequestSource): T {
  return storage.run({ requestId, source: source ?? "web" }, fn);
}

export function getRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}

export function getRequestSource(): RequestSource {
  return storage.getStore()?.source ?? "web";
}

const ALLOWED_SOURCES = new Set<RequestSource>(["web", "mobile", "telegram", "baseline", "test"]);

export function resolveRequestSource(headerValue: unknown): RequestSource {
  if (typeof headerValue === "string" && ALLOWED_SOURCES.has(headerValue as RequestSource)) {
    return headerValue as RequestSource;
  }
  return "web";
}

export function resolveRequestId(headerValue: unknown): string {
  if (typeof headerValue === "string" && headerValue.length > 0 && headerValue.length <= 128) {
    return headerValue;
  }
  return randomUUID();
}
