import type { AiUsage, SimulationResult, ScenarioParameters } from "@investai/contracts";
import { AI_PROVIDER } from "../ai/ai.types";

/**
 * Overridable DI token for the Scenario Lab AI provider (mirrors AI_PROVIDER
 * so integration tests can stub interpret/explain without touching the
 * shared gateway).
 */
export const SCENARIO_AI_PROVIDER = Symbol("SCENARIO_AI_PROVIDER");

export interface ScenarioAiCompletion {
  content: string;
  model: string;
  usage: AiUsage;
  latencyMs: number;
  attempts?: number;
}

export interface ScenarioInterpretInput {
  /** Free-form scenario request from the user. */
  text: string;
  /** Server-computed position catalog (id/ticker/name/sector/assetType/weight). */
  catalog: Record<string, unknown>;
  /** Optional saved-scenario title to refine the answer. */
  title?: string;
}

export interface ScenarioExplainInput {
  parameters: ScenarioParameters;
  result: SimulationResult;
}

export interface ScenarioAiProvider {
  interpret(input: ScenarioInterpretInput): Promise<ScenarioAiCompletion>;
  explain(input: ScenarioExplainInput): Promise<ScenarioAiCompletion>;
}

export { AI_PROVIDER };
