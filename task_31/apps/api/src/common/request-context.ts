import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export interface RequestContext {
  requestId: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(requestId: string, fn: () => T): T {
  return storage.run({ requestId }, fn);
}

export function getRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}

export function resolveRequestId(headerValue: unknown): string {
  if (typeof headerValue === "string" && headerValue.length > 0 && headerValue.length <= 128) {
    return headerValue;
  }
  return randomUUID();
}
