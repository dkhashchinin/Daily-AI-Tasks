import { z } from "zod";
import {
  ApiErrorResponseSchema,
  HealthResponseSchema,
  PortfolioAnalysisRequestSchema,
  PortfolioAnalysisResponseSchema,
  PortfolioResponseSchema,
  API_ROUTES,
  type HealthResponse,
  type PortfolioAnalysisRequest,
  type PortfolioAnalysisResponse,
  type PortfolioResponse,
  type ApiErrorResponse,
} from "@investai/contracts";

/**
 * Shared typed API client used by both the web app and the mobile app.
 *
 * - `baseUrl` points to the API root including the version prefix,
 *   e.g. `https://example.com/api/v1`.
 * - Uses `fetch`, available in browsers, React Native (Hermes) and Node 18+.
 * - Contains no secrets and no AI/broker logic.
 */

export type ApiErrorKind = "network" | "timeout" | "http" | "parse";

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status?: number;
  readonly body?: ApiErrorResponse;

  constructor(kind: ApiErrorKind, message: string, options?: { status?: number; body?: ApiErrorResponse }) {
    super(message);
    this.name = "ApiError";
    this.kind = kind;
    this.status = options?.status;
    this.body = options?.body;
  }
}

export interface ApiClientConfig {
  /** API root with version prefix, e.g. "http://localhost:3000/api/v1". */
  baseUrl: string;
  /** Custom fetch implementation (for tests or RN polyfills). Defaults to globalThis.fetch. */
  fetchImpl?: typeof fetch;
  /** Request timeout in milliseconds. Default 30000. */
  timeoutMs?: number;
}

interface RequestOptions {
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  responseSchema: z.ZodTypeAny;
}

export class ApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(config: ApiClientConfig) {
    this.baseUrl = config.baseUrl.trim().replace(/\/+$/, "");
    if (!this.baseUrl) {
      throw new Error("ApiClient: baseUrl must not be empty");
    }
    // Native fetch must be invoked with the global object as `this`
    // ("Illegal invocation" otherwise, e.g. in browsers).
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch.bind(globalThis);
    if (typeof this.fetchImpl !== "function") {
      throw new Error("ApiClient: fetch is not available in this environment");
    }
    this.timeoutMs = config.timeoutMs ?? 30_000;
  }

  /** GET /api/v1/health */
  async getHealth(): Promise<HealthResponse> {
    return this.request({
      method: "GET",
      path: API_ROUTES.health,
      responseSchema: HealthResponseSchema,
    }) as Promise<HealthResponse>;
  }

  /** GET /api/v1/portfolio */
  async getPortfolio(): Promise<PortfolioResponse> {
    return this.request({
      method: "GET",
      path: API_ROUTES.portfolio,
      responseSchema: PortfolioResponseSchema,
    }) as Promise<PortfolioResponse>;
  }

  /** POST /api/v1/ai/portfolio-analysis */
  async analyzePortfolio(
    request: PortfolioAnalysisRequest = {},
  ): Promise<PortfolioAnalysisResponse> {
    const parsedBody = PortfolioAnalysisRequestSchema.parse(request);
    return this.request({
      method: "POST",
      path: API_ROUTES.aiPortfolioAnalysis,
      body: parsedBody,
      responseSchema: PortfolioAnalysisResponseSchema,
    }) as Promise<PortfolioAnalysisResponse>;
  }

  private async request(options: RequestOptions): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${options.path}`, {
        method: options.method,
        headers: {
          Accept: "application/json",
          ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new ApiError("timeout", "Сервер не ответил за отведённое время");
      }
      const cause = err instanceof Error && err.message ? `: ${err.message}` : "";
      throw new ApiError("network", `Не удалось связаться с сервером${cause}`);
    } finally {
      clearTimeout(timeout);
    }

    const rawText = await response.text();
    let rawJson: unknown = undefined;
    try {
      rawJson = rawText ? JSON.parse(rawText) : undefined;
    } catch {
      rawJson = undefined;
    }

    if (!response.ok) {
      const parsedError = ApiErrorResponseSchema.safeParse(rawJson);
      const apiError: ApiErrorResponse | undefined = parsedError.success ? parsedError.data : undefined;
      const message = apiError?.message ?? `HTTP ${response.status}`;
      throw new ApiError("http", message, { status: response.status, body: apiError });
    }

    const parsed = options.responseSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new ApiError("parse", "Сервер вернул данные в неожиданном формате");
    }
    return parsed.data;
  }
}
