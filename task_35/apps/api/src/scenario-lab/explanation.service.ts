import { Injectable } from "@nestjs/common";
import {
  type ScenarioExplainResponse,
  type ScenarioExplanation,
  type ScenarioParameters,
  type ScenarioSnapshot,
  type SimulationResult,
} from "@investai/contracts";
import { ConfigService } from "../config/config.service";
import { StructuredLogger } from "../common/logger";
import { Coalescer } from "../gateway/coalescer";
import { caches } from "../gateway/caches";
import { hashKey } from "../gateway/llm-cache";
import { getRequestSource } from "../common/request-context";
import { MetricsService } from "../telemetry/metrics.service";
import { TelemetryService } from "../telemetry/telemetry.service";
import { SCENARIO_EXPLAIN_PROMPT_VERSION } from "./prompts";
import { ScenarioSimulationService } from "./simulation.service";
import { ScenarioSnapshotService } from "./snapshot.service";
import { Inject } from "@nestjs/common";
import {
  SCENARIO_AI_PROVIDER,
  type ScenarioAiProvider,
} from "./scenario-ai";

const CLASS_LABELS: Record<string, string> = {
  stock: "акции",
  bond: "облигации",
  etf: "фонды",
  cash: "кэш",
  currency: "валюта",
  futures: "фьючерсы",
};

export interface ExplainTarget {
  snapshot: ScenarioSnapshot;
  parameters: ScenarioParameters;
  result: SimulationResult;
  snapshotRefreshed: boolean;
}

/**
 * Scenario explanations (task 5 §8): any AI failure degrades to a
 * deterministic, numbers-only fallback text — explain NEVER fails with 5xx.
 */
@Injectable()
export class ScenarioExplanationService {
  private readonly coalescer = new Coalescer();

  constructor(
    @Inject(SCENARIO_AI_PROVIDER) private readonly ai: ScenarioAiProvider,
    private readonly simulations: ScenarioSimulationService,
    private readonly snapshots: ScenarioSnapshotService,
    private readonly telemetry: TelemetryService,
    private readonly metrics: MetricsService,
    private readonly config: ConfigService,
    private readonly logger: StructuredLogger,
  ) {}

  async explain(input: {
    scenarioId?: string;
    snapshotId?: string;
    parameters?: ScenarioParameters;
  }): Promise<ScenarioExplainResponse> {
    const source = getRequestSource();
    const target = await this.resolveTarget(input);
    return this.cachedExplain(source, target);
  }

  /** Explain a saved scenario: recomputed from the stored snapshot. */
  async explainSaved(target: ExplainTarget): Promise<ScenarioExplainResponse> {
    return this.cachedExplain(getRequestSource(), target);
  }

  private async cachedExplain(source: string, target: ExplainTarget): Promise<ScenarioExplainResponse> {
    const cacheKey = hashKey(
      "scenario-explain",
      String(SCENARIO_EXPLAIN_PROMPT_VERSION),
      target.result.snapshotId,
      JSON.stringify(target.parameters.shocks),
    );
    const hit = caches.scenario.get<{ explanation: ScenarioExplanation }>(cacheKey);
    if (hit) {
      this.metrics.observeExplanation("cached", source);
      return {
        requestId: this.newRequestId(),
        explanation: { ...hit.value.explanation, cached: true },
      };
    }

    const { promise } = this.coalescer.run(cacheKey, async () => {
      const explanation = await this.explainInner(target, source);
      caches.scenario.set(
        cacheKey,
        { explanation },
        this.config.env.AI_CACHE_SCENARIO_TTL_MS,
      );
      return explanation;
    });
    const explanation = await promise;
    return { requestId: this.newRequestId(), explanation };
  }

  private async explainInner(target: ExplainTarget, source: string): Promise<ScenarioExplanation> {
    const aiRequestId = await this.telemetry.startAiRequest("scenario_explain");
    const startedAt = Date.now();
    try {
      const completion = await this.ai.explain({
        parameters: target.parameters,
        result: target.result,
      });
      const text = this.extractText(completion.content);
      await this.telemetry.finishAiRequest({
        aiRequestId,
        status: "success",
        totalLatencyMs: Date.now() - startedAt,
        modelCallCount: 1,
      });
      this.metrics.observeExplanation("success", source);
      return { fallback: false, text, model: completion.model, cached: false };
    } catch (error) {
      await this.telemetry.finishAiRequest({
        aiRequestId,
        status: "error",
        totalLatencyMs: Date.now() - startedAt,
        errorType: error instanceof Error ? error.name : "SCENARIO_EXPLAIN_FAILED",
      });
      this.metrics.observeExplanation("fallback", source);
      this.logger.warn(
        `scenario.explain_fallback: ${error instanceof Error ? error.message : String(error)}`,
      );
      return {
        fallback: true,
        text: this.buildFallbackText(target),
        model: null,
        cached: false,
      };
    }
  }

  private async resolveTarget(input: {
    scenarioId?: string;
    snapshotId?: string;
    parameters?: ScenarioParameters;
  }): Promise<ExplainTarget> {
    if (input.parameters) {
      const fresh = await this.snapshots.current();
      let snapshot = fresh;
      let snapshotRefreshed = false;
      if (input.snapshotId) {
        const stored = this.snapshots.getById(input.snapshotId);
        if (stored) {
          snapshot = stored;
        } else {
          snapshotRefreshed = true;
        }
      }
      const result = await this.simulations.simulate(snapshot, input.parameters);
      return { snapshot, parameters: input.parameters, result, snapshotRefreshed };
    }

    throw new Error("Scenario explanation requires parameters or scenarioId");
  }

  private extractText(content: string): string {
    const trimmed = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
    try {
      const parsed = JSON.parse(trimmed) as { text?: unknown };
      if (typeof parsed.text === "string" && parsed.text.trim().length > 0) {
        return parsed.text.trim();
      }
    } catch {
      // Fall through: accept plain prose responses as valid text.
    }
    if (trimmed.length === 0) throw new Error("empty explanation");
    return trimmed;
  }

  private buildFallbackText(target: ExplainTarget): string {
    const r = target.result;
    const fmt = (minor: number | null): string => {
      if (minor === null || !Number.isFinite(minor)) return "—";
      return new Intl.NumberFormat("ru-RU", {
        style: "currency",
        currency: "RUB",
        maximumFractionDigits: 0,
      }).format(minor / 100);
    };
    const pct = r.percentChange === null ? "—" : `${r.percentChange > 0 ? "+" : ""}${r.percentChange}%`;

    const shockLabels = target.parameters.shocks
      .map((s) => {
        if (s.target.type === "asset_class") {
          const cls = s.target.assetClass ?? "";
          return `${CLASS_LABELS[cls] ?? cls} ${s.shockPercent > 0 ? "+" : ""}${s.shockPercent}%`;
        }
        if (s.target.type === "sector") {
          return `отрасль «${s.target.sector}» ${s.shockPercent > 0 ? "+" : ""}${s.shockPercent}%`;
        }
        return `${s.shockPercent > 0 ? "+" : ""}${s.shockPercent}%`;
      })
      .join("; ");

    const lines: string[] = [];
    lines.push(
      `Гипотетический сценарий (${shockLabels || "без изменений"}): портфель ${fmt(r.baseValue.amountMinor)} → ${fmt(r.simulatedValue.amountMinor)} (${pct}).`,
    );
    const top = r.positionResults
      .filter((p) => p.absoluteContribution.amountMinor !== 0)
      .slice(0, 3);
    if (top.length > 0) {
      const parts = top.map(
        (p) => `${p.ticker}: ${fmt(p.absoluteContribution.amountMinor)}`,
      );
      lines.push(`Наибольший вклад в изменение: ${parts.join(", ")}.`);
    }
    const violated = (r.strategyComparison?.checks ?? []).filter((c) => c.status === "violated");
    if (violated.length > 0) {
      lines.push(`После сценария нарушаются лимиты стратегии: ${violated.map((c) => c.label).join("; ")}.`);
    }
    if (r.warnings.length > 0) {
      lines.push(r.warnings.slice(0, 2).join(" "));
    }
    lines.push(
      "Это гипотетический расчёт на снимке портфеля, а не прогноз и не инвестиционная рекомендация.",
    );
    return lines.join(" ");
  }

  private newRequestId(): string {
    return `scexp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }
}
