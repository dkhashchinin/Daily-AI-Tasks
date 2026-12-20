import type { AiUsage } from "@investai/contracts";

export const AI_PROVIDER = Symbol("AI_PROVIDER");

export interface AiAnalysisInput {
  question: string;
  /** Precomputed, server-side metrics sent to the model as JSON. */
  payload: Record<string, unknown>;
  /** Task 4: route chosen by the gateway model router (standard|economy). */
  route?: "standard" | "economy";
  /** Task 4: model override from the router (empty = AI_MODEL default). */
  modelOverride?: string;
}

export interface AiCompletion {
  content: string;
  model: string;
  usage: AiUsage;
  latencyMs: number;
  /** Number of HTTP attempts made against the provider (>=1). */
  attempts?: number;
}

export interface AiProvider {
  readonly model: string;
  completeAnalysis(input: AiAnalysisInput): Promise<AiCompletion>;
}

export type AiErrorCode =
  | "AI_NOT_CONFIGURED"
  | "AI_TIMEOUT"
  | "AI_UNAVAILABLE"
  | "AI_PROVIDER_UNAVAILABLE"
  | "AI_INVALID_RESPONSE";

export class AiError extends Error {
  constructor(
    readonly code: AiErrorCode,
    message: string,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = "AiError";
  }
}
