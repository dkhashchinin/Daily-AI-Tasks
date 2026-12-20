import type { Logger } from "./logger";

export interface PromQueryResult {
  value: number | null;
  /** Raw Prometheus timestamp of the sample, ms epoch. */
  timestampMs: number | null;
}

interface PromInstantVector {
  metric: Record<string, string>;
  value: [number, string];
}

interface PromResponse {
  status: string;
  data?: {
    resultType?: string;
    /** vector: [{metric,value}]; scalar: [timestamp, valueString]. */
    result?: unknown;
  };
  error?: string;
}

/**
 * Minimal Prometheus v1 HTTP API client. Only instant queries are needed for
 * summaries; range data is not required because Prometheus itself aggregates
 * with rate()/increase() windows.
 */
export class PrometheusClient {
  constructor(
    private readonly baseUrl: string,
    private readonly logger: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** Returns the first sample value of an instant query, or null. */
  async queryScalar(query: string, timeoutMs = 10_000): PromQueryResultPromise {
    const url = `${this.baseUrl}/api/v1/query?query=${encodeURIComponent(query)}`;
    try {
      const res = await this.fetchImpl(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: "application/json" },
      });
      if (!res.ok) {
        throw new Error(`Prometheus HTTP ${res.status}`);
      }
      const body = (await res.json()) as PromResponse;
      if (body.status !== "success" || body.data === undefined) {
        throw new Error(body.error ?? "unexpected Prometheus response");
      }
      // Scalar queries ("1", single-number expressions) return result as
      // [timestamp, valueString] instead of a vector of samples.
      if (body.data.resultType === "scalar" && Array.isArray(body.data.result)) {
        const [ts, raw] = body.data.result as [number, string];
        const parsed = Number(raw);
        return {
          value: Number.isFinite(parsed) ? parsed : null,
          timestampMs: Number.isFinite(ts) ? Math.round(ts * 1000) : null,
        };
      }
      const samples = Array.isArray(body.data.result) ? (body.data.result as PromInstantVector[]) : [];
      const first = samples[0];
      if (!first) return { value: null, timestampMs: null };
      const parsed = Number(first.value[1]);
      return {
        value: Number.isFinite(parsed) ? parsed : null,
        timestampMs: Math.round(first.value[0] * 1000),
      };
    } catch (err) {
      this.logger.warn(
        "prometheus",
        `query failed: ${query}`,
        err instanceof Error ? err.message : String(err),
      );
      return { value: null, timestampMs: null };
    }
  }

  /** Returns all samples of an instant query with their labels. */
  async queryVectors(
    query: string,
    timeoutMs = 10_000,
  ): Promise<Array<{ labels: Record<string, string>; value: number }>> {
    const url = `${this.baseUrl}/api/v1/query?query=${encodeURIComponent(query)}`;
    try {
      const res = await this.fetchImpl(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: "application/json" },
      });
      if (!res.ok) throw new Error(`Prometheus HTTP ${res.status}`);
      const body = (await res.json()) as PromResponse;
      if (body.status !== "success" || body.data === undefined) {
        throw new Error(body.error ?? "unexpected Prometheus response");
      }
      const samples = Array.isArray(body.data.result) ? (body.data.result as PromInstantVector[]) : [];
      return samples
        .map((r) => ({
          labels: r.metric,
          value: Number(r.value[1]),
        }))
        .filter((r) => Number.isFinite(r.value));
    } catch (err) {
      this.logger.warn(
        "prometheus",
        `query failed: ${query}`,
        err instanceof Error ? err.message : String(err),
      );
      return [];
    }
  }

  /** Verify the Prometheus API answers; used for the health endpoint. */
  async ping(timeoutMs = 5_000): Promise<boolean> {
    const result = await this.queryScalar("1", timeoutMs);
    return result.value === 1;
  }
}

type PromQueryResultPromise = Promise<PromQueryResult>;
