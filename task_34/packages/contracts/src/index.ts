/**
 * InvestAI shared contracts.
 *
 * ## Money representation
 *
 * All monetary values are transported as integers in **minor currency units**
 * (for RUB: kopecks) together with an explicit 3-letter currency code:
 *
 *   Money = { amountMinor: number /* integer *\/, currency: "RUB" }
 *
 * Rationale:
 * - no floating point drift between layers;
 * - no ambiguous rounded strings;
 * - derived ratios (weights, percents) are numbers rounded to 2 decimal
 *   places by the finance package on the server; clients never recompute
 *   money from ratios.
 */

import { z } from "zod";

// ---------------------------------------------------------------------------
// Enums / scalar aliases
// ---------------------------------------------------------------------------

export const ASSET_TYPES = ["stock", "bond", "etf", "currency", "cash"] as const;
export const AssetTypeSchema = z.enum(ASSET_TYPES);
export type AssetType = z.infer<typeof AssetTypeSchema>;

export const DATA_MODES = ["mock", "sandbox", "live"] as const;
export const DataModeSchema = z.enum(DATA_MODES);
export type DataMode = z.infer<typeof DataModeSchema>;

export const CurrencyCodeSchema = z
  .string()
  .length(3)
  .regex(/^[A-Z]{3}$/, "currency must be an uppercase ISO-4217 code");
export type CurrencyCode = z.infer<typeof CurrencyCodeSchema>;

// ---------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------

export const MoneySchema = z.object({
  /** Integer amount in minor units (kopecks for RUB). Never fractional. */
  amountMinor: z
    .number()
    .int("amountMinor must be an integer number of minor units")
    .safe(),
  currency: CurrencyCodeSchema,
});
export type Money = z.infer<typeof MoneySchema>;

// ---------------------------------------------------------------------------
// Portfolio
// ---------------------------------------------------------------------------

export const PortfolioPositionSchema = z.object({
  id: z.string().min(1),
  ticker: z.string().min(1),
  name: z.string().min(1),
  assetType: AssetTypeSchema,
  /** Business sector; null for cash / fx positions where it does not apply. */
  sector: z.string().nullable(),
  /** Quantity in units; fractional values are allowed for funds/etf. */
  quantity: z.number().finite().nonnegative(),
  averagePrice: MoneySchema,
  currentPrice: MoneySchema,
  currency: CurrencyCodeSchema,
});
export type PortfolioPosition = z.infer<typeof PortfolioPositionSchema>;

export const PortfolioSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  currency: CurrencyCodeSchema,
  /** True for the built-in demonstration portfolio. */
  isDemo: z.boolean(),
  positions: z.array(PortfolioPositionSchema).max(200),
});
export type Portfolio = z.infer<typeof PortfolioSchema>;

// ---------------------------------------------------------------------------
// Computed portfolio metrics (produced by @investai/finance, server-side)
// ---------------------------------------------------------------------------

export const PositionMetricsSchema = z.object({
  positionId: z.string(),
  ticker: z.string(),
  name: z.string(),
  assetType: AssetTypeSchema,
  sector: z.string().nullable(),
  quantity: z.number(),
  averagePrice: MoneySchema,
  currentPrice: MoneySchema,
  marketValue: MoneySchema,
  investedValue: MoneySchema,
  profitOrLoss: MoneySchema,
  /** Profit/loss relative to invested value, in percent, rounded to 2 decimals. */
  profitOrLossPercent: z.number(),
  /** Share of the total portfolio value, in percent, rounded to 2 decimals. */
  weightPercent: z.number(),
});
export type PositionMetrics = z.infer<typeof PositionMetricsSchema>;

export const AllocationItemSchema = z.object({
  key: z.string(),
  label: z.string(),
  value: MoneySchema,
  weightPercent: z.number(),
});
export type AllocationItem = z.infer<typeof AllocationItemSchema>;

export const PortfolioSummarySchema = z.object({
  totalValue: MoneySchema,
  investedValue: MoneySchema,
  profitOrLoss: MoneySchema,
  /** Total P/L relative to invested value, in percent, rounded to 2 decimals. */
  profitOrLossPercent: z.number(),
  positionsCount: z.number().int().nonnegative(),
  /** Weight of the single largest position, in percent. */
  largestPositionWeightPercent: z.number(),
  /** Weight of the top-3 positions combined, in percent. */
  top3PositionsWeightPercent: z.number(),
  assetAllocation: z.array(AllocationItemSchema),
  sectorAllocation: z.array(AllocationItemSchema),
  positions: z.array(PositionMetricsSchema),
});
export type PortfolioSummary = z.infer<typeof PortfolioSummarySchema>;

export const PortfolioResponseSchema = z.object({
  portfolio: PortfolioSchema,
  summary: PortfolioSummarySchema,
  dataMode: DataModeSchema,
  /** ISO-8601 timestamp of when the response was produced. */
  generatedAt: z.string(),
});
export type PortfolioResponse = z.infer<typeof PortfolioResponseSchema>;

// ---------------------------------------------------------------------------
// AI analysis
// ---------------------------------------------------------------------------

export const DEFAULT_ANALYSIS_QUESTION =
  "Проанализируй мой инвестиционный портфель: оцени диверсификацию, концентрацию рисков, сильные стороны и укажи, на что стоит обратить внимание";

export const PortfolioAnalysisRequestSchema = z.object({
  question: z
    .string()
    .trim()
    .min(10, "question must contain at least 10 characters")
    .max(2000, "question must not exceed 2000 characters")
    .optional(),
});
export type PortfolioAnalysisRequest = z.infer<typeof PortfolioAnalysisRequestSchema>;

export const PortfolioAnalysisSchema = z.object({
  /** Краткая общая характеристика портфеля (plain text, 2-5 sentences). */
  overview: z.string().min(1),
  /** Сильные стороны. */
  strengths: z.array(z.string().min(1)).max(10),
  /** Основные риски. */
  risks: z.array(z.string().min(1)).max(10),
  /** Концентрация по отдельным компаниям и отраслям. */
  concentration: z.array(z.string().min(1)).max(10),
  /** На что обратить внимание. */
  attention: z.array(z.string().min(1)).max(10),
  /** Ограничения анализа. */
  limitations: z.array(z.string().min(1)).max(10),
});
export type PortfolioAnalysis = z.infer<typeof PortfolioAnalysisSchema>;

export const AiUsageSchema = z
  .object({
    promptTokens: z.number().int().nonnegative().optional(),
    completionTokens: z.number().int().nonnegative().optional(),
    totalTokens: z.number().int().nonnegative().optional(),
    /** Prompt tokens served from the provider cache, when reported. */
    cachedTokens: z.number().int().nonnegative().optional(),
  })
  .partial()
  .nullable();
export type AiUsage = z.infer<typeof AiUsageSchema>;

export const PortfolioAnalysisResponseSchema = z.object({
  requestId: z.string(),
  generatedAt: z.string(),
  dataMode: DataModeSchema,
  /** Identifier of the model that produced the analysis. */
  model: z.string(),
  /** Server-side latency of the AI call in milliseconds. */
  latencyMs: z.number().int().nonnegative(),
  /** Token usage as reported by the provider, when available. */
  usage: AiUsageSchema,
  analysis: PortfolioAnalysisSchema,
  /**
   * Task 4: true when the response was served from the analysis cache.
   * `cachedAt` is when the cached analysis was originally generated.
   */
  cached: z.boolean().optional(),
  cachedAt: z.string().optional(),
});
export type PortfolioAnalysisResponse = z.infer<typeof PortfolioAnalysisResponseSchema>;

// ---------------------------------------------------------------------------
// AI agent (assistant with tools, task 2)
// ---------------------------------------------------------------------------

export const AGENT_MAX_MESSAGE_LENGTH = 4000;

export const AgentChatRequestSchema = z.object({
  /** Free-form user message in chat. */
  message: z
    .string()
    .trim()
    .min(1, "message must not be empty")
    .max(AGENT_MAX_MESSAGE_LENGTH, `message must not exceed ${AGENT_MAX_MESSAGE_LENGTH} characters`),
  /** Existing session id; omitted => a new session is created. */
  sessionId: z.string().uuid().optional(),
});
export type AgentChatRequest = z.infer<typeof AgentChatRequestSchema>;

/** One tool invocation performed by the agent during the loop (for UI). */
export const AgentToolCallSummarySchema = z.object({
  name: z.string(),
  arguments: z.record(z.unknown()),
  ok: z.boolean(),
  error: z.string().optional(),
  durationMs: z.number().int().nonnegative(),
  /** True when the call was answered with a pending confirmation instead of executing. */
  pending: z.boolean().optional(),
});
export type AgentToolCallSummary = z.infer<typeof AgentToolCallSummarySchema>;

/** A mutating agent action awaiting user confirmation. */
export const PendingActionSchema = z.object({
  id: z.string().uuid(),
  tool: z.string(),
  arguments: z.record(z.unknown()),
  /** Human-readable description, e.g. "Добавить GAZP в список наблюдения". */
  description: z.string(),
  /** ISO-8601; after this moment the action can no longer be confirmed. */
  expiresAt: z.string(),
});
export type PendingAction = z.infer<typeof PendingActionSchema>;

/** How the gateway produced the answer (task 4). */
export const AiRouteSchema = z.enum(["direct", "cache", "economy", "standard", "fallback"]);
export type AiRoute = z.infer<typeof AiRouteSchema>;

export const AgentDiagnosticsSchema = z.object({
  /** Gateway route used for this answer. */
  route: AiRouteSchema,
  /** True when the answer came from the response cache. */
  cached: z.boolean(),
  /** ISO-8601 of when the cached answer was originally generated. */
  cachedAt: z.string().optional(),
  /** Number of paid model calls (0 for direct/cache hits). */
  modelCalls: z.number().int().nonnegative(),
  /** Number of retried model attempts (excluding the first attempt). */
  retries: z.number().int().nonnegative(),
  /** True when the fallback model produced (or attempted) the answer. */
  fallbackUsed: z.boolean(),
  /** Total wall-clock time of the turn. */
  totalMs: z.number().int().nonnegative(),
  /** Time spent waiting in the gateway queue. */
  queueWaitMs: z.number().int().nonnegative(),
  /** Actual model cost of the turn in ₽ (null when usage was unknown; 0 for direct/cache). */
  costRub: z.number().nullable().optional(),
  /** Daily budget mode at the time of the request (internal guard state). */
  budgetMode: z.enum(["NORMAL", "WARNING", "ECONOMY", "RESTRICTED"]).optional(),
});
export type AgentDiagnostics = z.infer<typeof AgentDiagnosticsSchema>;

export const AgentChatResponseSchema = z.object({
  requestId: z.string(),
  sessionId: z.string().uuid(),
  /** Final assistant answer in chat. */
  message: z.string(),
  /** Present when the assistant prepared a mutating action for confirmation. */
  pendingAction: PendingActionSchema.nullable(),
  /** Tool calls made during this turn (for the "Что сделал помощник" block). */
  toolCalls: z.array(AgentToolCallSummarySchema),
  dataMode: DataModeSchema,
  model: z.string(),
  iterations: z.number().int().nonnegative(),
  /**
   * Task 4 gateway diagnostics ("Что сделал помощник" extension). Optional so
   * that older clients keep parsing the response.
   */
  diagnostics: AgentDiagnosticsSchema.optional(),
});
export type AgentChatResponse = z.infer<typeof AgentChatResponseSchema>;

export const AgentActionStatusSchema = z.enum(["executed", "already_executed", "cancelled", "not_pending"]);
export type AgentActionStatus = z.infer<typeof AgentActionStatusSchema>;

export const AgentActionResponseSchema = z.object({
  requestId: z.string(),
  actionId: z.string().uuid(),
  tool: z.string(),
  status: AgentActionStatusSchema,
  /** Short human message about the outcome. */
  message: z.string(),
  /** Assistant's final phrasing produced after the action outcome. */
  agentMessage: z.string(),
  /** Machine result of the executed operation, when executed. */
  result: z.record(z.unknown()).nullable(),
});
export type AgentActionResponse = z.infer<typeof AgentActionResponseSchema>;

// ---------------------------------------------------------------------------
// Watchlist / notes / alerts (plain REST for agent-created data)
// ---------------------------------------------------------------------------

export const WatchlistItemSchema = z.object({
  id: z.string().uuid(),
  ticker: z.string(),
  name: z.string(),
  createdAt: z.string(),
});
export type WatchlistItem = z.infer<typeof WatchlistItemSchema>;

export const NoteSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  body: z.string(),
  createdAt: z.string(),
});
export type Note = z.infer<typeof NoteSchema>;

export const AlertDirectionSchema = z.enum(["above", "below"]);
export type AlertDirection = z.infer<typeof AlertDirectionSchema>;

export const PriceAlertSchema = z.object({
  id: z.string().uuid(),
  ticker: z.string(),
  name: z.string(),
  direction: AlertDirectionSchema,
  price: MoneySchema,
  createdAt: z.string(),
});
export type PriceAlert = z.infer<typeof PriceAlertSchema>;

export const WatchlistResponseSchema = z.object({ items: z.array(WatchlistItemSchema) });
export type WatchlistResponse = z.infer<typeof WatchlistResponseSchema>;

export const NotesResponseSchema = z.object({ items: z.array(NoteSchema) });
export type NotesResponse = z.infer<typeof NotesResponseSchema>;

export const PriceAlertsResponseSchema = z.object({ items: z.array(PriceAlertSchema) });
export type PriceAlertsResponse = z.infer<typeof PriceAlertsResponseSchema>;

// ---------------------------------------------------------------------------
// Unified API error
// ---------------------------------------------------------------------------

export const ApiErrorResponseSchema = z.object({
  statusCode: z.number().int(),
  /** Machine-readable error code, e.g. AI_TIMEOUT, AI_UNAVAILABLE. */
  error: z.string(),
  /** Human-readable message (safe to show to the user). */
  message: z.string(),
  requestId: z.string().optional(),
  timestamp: z.string().optional(),
  /** Optional extra details, e.g. validation issues. Must not contain secrets. */
  details: z.record(z.unknown()).optional(),
  /** Task 4: seconds after which the client may retry (rate/budget limits). */
  retryAfterSeconds: z.number().int().nonnegative().optional(),
  /** Task 4: the limit value that was hit, when applicable. */
  limit: z.number().int().nonnegative().optional(),
  /** Task 4: remaining allowed requests in the current window, when applicable. */
  remaining: z.number().int().nonnegative().optional(),
});
export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>;

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

export const HealthResponseSchema = z.object({
  status: z.literal("ok"),
  service: z.string(),
  version: z.string(),
  dataMode: DataModeSchema,
  uptimeSeconds: z.number().nonnegative(),
  timestamp: z.string(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

// ---------------------------------------------------------------------------
// Graceful degradation: deterministic auto-report WITHOUT any AI (task 4, §11)
// ---------------------------------------------------------------------------

export const PortfolioAutoReportSchema = z.object({
  requestId: z.string(),
  generatedAt: z.string(),
  dataMode: DataModeSchema,
  /** Always "auto-report": marks this as a deterministic backend calculation. */
  kind: z.literal("auto-report"),
  /** Explicit statement that no AI was involved. */
  notice: z.string(),
  currency: CurrencyCodeSchema,
  totalValue: MoneySchema,
  investedValue: MoneySchema,
  profitOrLoss: MoneySchema,
  profitOrLossPercent: z.number(),
  positionsCount: z.number().int().nonnegative(),
  largestPosition: z
    .object({
      ticker: z.string(),
      name: z.string(),
      weightPercent: z.number(),
      marketValue: MoneySchema,
    })
    .nullable(),
  assetAllocation: z.array(AllocationItemSchema),
  /** Positions above the configured concentration threshold. */
  concentrationWarnings: z.array(
    z.object({
      ticker: z.string(),
      name: z.string(),
      weightPercent: z.number(),
      thresholdPercent: z.number(),
    }),
  ),
});
export type PortfolioAutoReport = z.infer<typeof PortfolioAutoReportSchema>;

// ---------------------------------------------------------------------------
// API v1 route paths (single source of truth for client and server)
// ---------------------------------------------------------------------------

export const API_ROUTES = {
  health: "/api/v1/health",
  portfolio: "/api/v1/portfolio",
  portfolioAutoReport: "/api/v1/portfolio/auto-report",
  aiPortfolioAnalysis: "/api/v1/ai/portfolio-analysis",
  agentChat: "/api/v1/agent/chat",
  agentActionConfirm: "/api/v1/agent/actions/:id/confirm",
  agentActionCancel: "/api/v1/agent/actions/:id/cancel",
  watchlist: "/api/v1/watchlist",
  notes: "/api/v1/notes",
  alerts: "/api/v1/alerts",
} as const;

/** Builds the confirm endpoint path for a pending action id. */
export function agentActionConfirmPath(actionId: string): string {
  return `/api/v1/agent/actions/${encodeURIComponent(actionId)}/confirm`;
}

/** Builds the cancel endpoint path for a pending action id. */
export function agentActionCancelPath(actionId: string): string {
  return `/api/v1/agent/actions/${encodeURIComponent(actionId)}/cancel`;
}
