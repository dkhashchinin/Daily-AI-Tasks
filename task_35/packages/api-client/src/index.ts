import { z } from "zod";
import {
  ApiErrorResponseSchema,
  AgentActionResponseSchema,
  AgentChatRequestSchema,
  AgentChatResponseSchema,
  HealthResponseSchema,
  NotesResponseSchema,
  PortfolioAnalysisRequestSchema,
  PortfolioAnalysisResponseSchema,
  PortfolioAutoReportSchema,
  PortfolioResponseSchema,
  PriceAlertsResponseSchema,
  WatchlistResponseSchema,
  VulnerabilitiesResponseSchema,
  ScenarioSimulateRequestSchema,
  ScenarioSimulateResponseSchema,
  ScenarioInterpretRequestSchema,
  ScenarioInterpretResponseSchema,
  ScenarioExplainRequestSchema,
  ScenarioExplainResponseSchema,
  ScenarioCreateRequestSchema,
  SavedScenarioDetailResponseSchema,
  SavedScenarioListResponseSchema,
  ScenarioCompareRequestSchema,
  ScenarioCompareResponseSchema,
  agentActionCancelPath,
  agentActionConfirmPath,
  API_ROUTES,
  scenarioLabScenarioPath,
  type AgentActionResponse,
  type AgentChatRequest,
  type AgentChatResponse,
  type HealthResponse,
  type NotesResponse,
  type PortfolioAnalysisRequest,
  type PortfolioAnalysisResponse,
  type PortfolioAutoReport,
  type PortfolioResponse,
  type PriceAlertsResponse,
  type WatchlistResponse,
  type ApiErrorResponse,
  type ScenarioSimulateRequest,
  type ScenarioSimulateResponse,
  type ScenarioInterpretRequest,
  type ScenarioInterpretResponse,
  type ScenarioExplainRequest,
  type ScenarioExplainResponse,
  type ScenarioCreateRequest,
  type SavedScenarioDetailResponse,
  type SavedScenarioListResponse,
  type ScenarioCompareRequest,
  type ScenarioCompareResponse,
  type VulnerabilitiesResponse,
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
  /** Client platform reported to the server telemetry as the `x-client` header. */
  clientPlatform?: "web" | "mobile";
}

interface RequestOptions {
  method: "GET" | "POST" | "DELETE";
  path: string;
  body?: unknown;
  responseSchema: z.ZodTypeAny;
}

export class ApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly clientPlatform?: string;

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
    this.clientPlatform = config.clientPlatform;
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
    options?: { refresh?: boolean },
  ): Promise<PortfolioAnalysisResponse> {
    const parsedBody = PortfolioAnalysisRequestSchema.parse(request);
    // Task 4: refresh=true asks the backend to bypass the response cache.
    const path = options?.refresh
      ? `${API_ROUTES.aiPortfolioAnalysis}?refresh=true`
      : API_ROUTES.aiPortfolioAnalysis;
    return this.request({
      method: "POST",
      path,
      body: parsedBody,
      responseSchema: PortfolioAnalysisResponseSchema,
    }) as Promise<PortfolioAnalysisResponse>;
  }

  /** GET /api/v1/portfolio/auto-report — deterministic fallback without AI (task 4). */
  async getAutoReport(): Promise<PortfolioAutoReport> {
    return this.request({
      method: "GET",
      path: API_ROUTES.portfolioAutoReport,
      responseSchema: PortfolioAutoReportSchema,
    }) as Promise<PortfolioAutoReport>;
  }

  /**
   * Task 4 §11: analysis with graceful degradation — on 429 (rate limit) or
   * any AI-unavailable error the client falls back to the deterministic
   * auto-report so the user always gets a useful answer. The thrown error is
   * attached as `cause` for UI hints (retryAfterSeconds etc.).
   */
  async analyzePortfolioWithFallback(
    request: PortfolioAnalysisRequest = {},
  ): Promise<{ kind: "analysis"; data: PortfolioAnalysisResponse } | { kind: "auto-report"; data: PortfolioAutoReport; cause: ApiError }> {
    try {
      return { kind: "analysis", data: await this.analyzePortfolio(request) };
    } catch (err) {
      const apiError =
        err instanceof ApiError
          ? err
          : new ApiError("network", err instanceof Error ? err.message : String(err));
      const rateLimited = apiError.status === 429;
      const aiUnavailable = [502, 503, 504].includes(apiError.status ?? 0);
      if (!rateLimited && !aiUnavailable) throw apiError;
      const report = await this.getAutoReport();
      return { kind: "auto-report", data: report, cause: apiError };
    }
  }

  /** POST /api/v1/agent/chat */
  async agentChat(request: AgentChatRequest): Promise<AgentChatResponse> {
    const parsedBody = AgentChatRequestSchema.parse(request);
    return this.request({
      method: "POST",
      path: API_ROUTES.agentChat,
      body: parsedBody,
      responseSchema: AgentChatResponseSchema,
    }) as Promise<AgentChatResponse>;
  }

  /** POST /api/v1/agent/actions/:id/confirm */
  async confirmAgentAction(actionId: string): Promise<AgentActionResponse> {
    return this.request({
      method: "POST",
      path: agentActionConfirmPath(actionId),
      body: {},
      responseSchema: AgentActionResponseSchema,
    }) as Promise<AgentActionResponse>;
  }

  /** POST /api/v1/agent/actions/:id/cancel */
  async cancelAgentAction(actionId: string): Promise<AgentActionResponse> {
    return this.request({
      method: "POST",
      path: agentActionCancelPath(actionId),
      body: {},
      responseSchema: AgentActionResponseSchema,
    }) as Promise<AgentActionResponse>;
  }

  /** GET /api/v1/watchlist */
  async getWatchlist(): Promise<WatchlistResponse> {
    return this.request({
      method: "GET",
      path: API_ROUTES.watchlist,
      responseSchema: WatchlistResponseSchema,
    }) as Promise<WatchlistResponse>;
  }

  /** GET /api/v1/notes */
  async getNotes(): Promise<NotesResponse> {
    return this.request({
      method: "GET",
      path: API_ROUTES.notes,
      responseSchema: NotesResponseSchema,
    }) as Promise<NotesResponse>;
  }

  /** GET /api/v1/alerts */
  async getPriceAlerts(): Promise<PriceAlertsResponse> {
    return this.request({
      method: "GET",
      path: API_ROUTES.alerts,
      responseSchema: PriceAlertsResponseSchema,
    }) as Promise<PriceAlertsResponse>;
  }

  /** GET /api/v1/scenario-lab/vulnerabilities */
  async getScenarioVulnerabilities(): Promise<VulnerabilitiesResponse> {
    return this.request({
      method: "GET",
      path: API_ROUTES.scenarioLabVulnerabilities,
      responseSchema: VulnerabilitiesResponseSchema,
    }) as Promise<VulnerabilitiesResponse>;
  }

  /** POST /api/v1/scenario-lab/simulate */
  async simulateScenario(request: ScenarioSimulateRequest): Promise<ScenarioSimulateResponse> {
    const parsedBody = ScenarioSimulateRequestSchema.parse(request);
    return this.request({
      method: "POST",
      path: API_ROUTES.scenarioLabSimulate,
      body: parsedBody,
      responseSchema: ScenarioSimulateResponseSchema,
    }) as Promise<ScenarioSimulateResponse>;
  }

  /** POST /api/v1/scenario-lab/interpret */
  async interpretScenario(request: ScenarioInterpretRequest): Promise<ScenarioInterpretResponse> {
    const parsedBody = ScenarioInterpretRequestSchema.parse(request);
    return this.request({
      method: "POST",
      path: API_ROUTES.scenarioLabInterpret,
      body: parsedBody,
      responseSchema: ScenarioInterpretResponseSchema,
    }) as Promise<ScenarioInterpretResponse>;
  }

  /** POST /api/v1/scenario-lab/explain */
  async explainScenario(request: ScenarioExplainRequest): Promise<ScenarioExplainResponse> {
    const parsedBody = ScenarioExplainRequestSchema.parse(request);
    return this.request({
      method: "POST",
      path: API_ROUTES.scenarioLabExplain,
      body: parsedBody,
      responseSchema: ScenarioExplainResponseSchema,
    }) as Promise<ScenarioExplainResponse>;
  }

  /** POST /api/v1/scenario-lab/scenarios */
  async createScenario(request: ScenarioCreateRequest): Promise<SavedScenarioDetailResponse> {
    const parsedBody = ScenarioCreateRequestSchema.parse(request);
    return this.request({
      method: "POST",
      path: API_ROUTES.scenarioLabScenarios,
      body: parsedBody,
      responseSchema: SavedScenarioDetailResponseSchema,
    }) as Promise<SavedScenarioDetailResponse>;
  }

  /** GET /api/v1/scenario-lab/scenarios */
  async listScenarios(): Promise<SavedScenarioListResponse> {
    return this.request({
      method: "GET",
      path: API_ROUTES.scenarioLabScenarios,
      responseSchema: SavedScenarioListResponseSchema,
    }) as Promise<SavedScenarioListResponse>;
  }

  /** GET /api/v1/scenario-lab/scenarios/:id */
  async getScenario(scenarioId: string): Promise<SavedScenarioDetailResponse> {
    return this.request({
      method: "GET",
      path: scenarioLabScenarioPath(scenarioId),
      responseSchema: SavedScenarioDetailResponseSchema,
    }) as Promise<SavedScenarioDetailResponse>;
  }

  /** DELETE /api/v1/scenario-lab/scenarios/:id */
  async deleteScenario(scenarioId: string): Promise<{ deleted: boolean }> {
    return this.request({
      method: "DELETE",
      path: scenarioLabScenarioPath(scenarioId),
      responseSchema: z.object({ deleted: z.boolean() }),
    }) as Promise<{ deleted: boolean }>;
  }

  /** POST /api/v1/scenario-lab/compare */
  async compareScenarios(request: ScenarioCompareRequest): Promise<ScenarioCompareResponse> {
    const parsedBody = ScenarioCompareRequestSchema.parse(request);
    return this.request({
      method: "POST",
      path: API_ROUTES.scenarioLabCompare,
      body: parsedBody,
      responseSchema: ScenarioCompareResponseSchema,
    }) as Promise<ScenarioCompareResponse>;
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
          ...(this.clientPlatform ? { "x-client": this.clientPlatform } : {}),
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
