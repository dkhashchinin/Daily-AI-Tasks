import type { Logger } from "./logger";

/**
 * Client for the API Internal Monitoring API (task 3, section 4).
 * All requests carry X-Monitoring-Secret; failures are returned as values,
 * never thrown into agent/tool paths.
 */
export class InternalApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly secret: string,
    private readonly logger: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get configured(): boolean {
    return this.baseUrl.length > 0 && this.secret.length > 0;
  }

  async get(path: string, params?: Record<string, string>): Promise<unknown | { error: string }> {
    if (!this.configured) return { error: "internal API is not configured" };
    const url = new URL(`${this.baseUrl}/internal/monitoring/${path.replace(/^\/+/, "")}`);
    for (const [k, v] of Object.entries(params ?? {})) {
      if (v !== undefined && v !== "") url.searchParams.set(k, v);
    }
    try {
      const res = await this.fetchImpl(url.toString(), {
        headers: { "x-monitoring-secret": this.secret },
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        this.logger.warn("internal-api", `GET ${path} -> HTTP ${res.status}`, body.slice(0, 200));
        return { error: `HTTP ${res.status}` };
      }
      return (await res.json()) as unknown;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn("internal-api", `GET ${path} failed`, message);
      return { error: message };
    }
  }
}
