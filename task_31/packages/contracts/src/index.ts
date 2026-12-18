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
});
export type PortfolioAnalysisResponse = z.infer<typeof PortfolioAnalysisResponseSchema>;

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
// API v1 route paths (single source of truth for client and server)
// ---------------------------------------------------------------------------

export const API_ROUTES = {
  health: "/api/v1/health",
  portfolio: "/api/v1/portfolio",
  aiPortfolioAnalysis: "/api/v1/ai/portfolio-analysis",
} as const;
