/**
 * Retry policy for outbound AI calls (task 4, section 10).
 *
 * Retryable: network failures, HTTP 429/500-class (502/503/504), timeouts.
 * NOT retryable: 400/401/403/404 and other 4xx, breaker/budget/queue/limit
 * rejections, provider "invalid response" shape errors that a retry cannot
 * fix (unless the caller decides otherwise).
 */

export interface RetryableErrorInfo {
  /** HTTP status when the failure came from a response. */
  status?: number;
  /** Coarse error code (AI_TIMEOUT, AI_UNAVAILABLE, ...). */
  code?: string;
  /** Provider-supplied Retry-After header value, if present. */
  retryAfterHeaderMs?: number | null;
}

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const RETRYABLE_CODES = new Set(["AI_TIMEOUT", "AI_UNAVAILABLE", "AGENT_LLM_TIMEOUT", "AGENT_LLM_UNAVAILABLE", "EMBEDDINGS_UNAVAILABLE"]);

export function isRetryableFailure(info: RetryableErrorInfo): boolean {
  if (typeof info.status === "number") {
    if (RETRYABLE_STATUS.has(info.status)) return true;
    if (info.status >= 400 && info.status < 500) return false;
  }
  if (info.code && RETRYABLE_CODES.has(info.code)) return true;
  return false;
}

/** Parses the Retry-After header (seconds or HTTP-date). */
export function parseRetryAfterHeader(value: string | null | undefined): number | null {
  if (!value) return null;
  const asNumber = Number(value);
  if (Number.isFinite(asNumber) && asNumber >= 0) return Math.round(asNumber * 1000);
  const asDate = Date.parse(value);
  if (!Number.isNaN(asDate)) return Math.max(asDate - Date.now(), 0);
  return null;
}

/**
 * Exponential backoff with full jitter; an explicit Retry-After wins.
 * The delay never pushes past `deadlineAt` — when the remaining time is
 * smaller than the computed delay, the caller should give up instead.
 */
export function computeBackoffMs(
  attempt: number,
  baseMs: number,
  maxMs: number,
  retryAfterHeaderMs?: number | null,
): number {
  if (typeof retryAfterHeaderMs === "number" && retryAfterHeaderMs >= 0) {
    return Math.min(retryAfterHeaderMs, maxMs * 4);
  }
  const expo = Math.min(baseMs * 2 ** Math.max(attempt - 1, 0), maxMs);
  return Math.round(Math.random() * expo);
}

export function pastDeadline(deadlineAt: number | null, neededMs: number): boolean {
  if (deadlineAt === null) return false;
  return Date.now() + neededMs > deadlineAt;
}
