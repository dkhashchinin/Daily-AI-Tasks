import { Injectable } from "@nestjs/common";
import {
  ASSET_TYPES,
  SCENARIO_TARGET_TYPES,
  type ScenarioInterpretResponse,
  type ScenarioInterpretation,
  type ScenarioParameters,
  type ScenarioShock,
  type ScenarioSnapshot,
} from "@investai/contracts";
import { ConfigService } from "../config/config.service";
import { StructuredLogger } from "../common/logger";
import { AiError } from "../ai/ai.types";
import { Coalescer } from "../gateway/coalescer";
import { caches } from "../gateway/caches";
import { hashKey } from "../gateway/llm-cache";
import { getRequestSource } from "../common/request-context";
import { MetricsService } from "../telemetry/metrics.service";
import { TelemetryService } from "../telemetry/telemetry.service";
import {
  SCENARIO_INTERPRET_PROMPT_VERSION,
} from "./prompts";
import { ScenarioSnapshotService } from "./snapshot.service";
import {
  SCENARIO_AI_PROVIDER,
  type ScenarioAiProvider,
} from "./scenario-ai";
import { Inject } from "@nestjs/common";

const DEFAULT_CLARIFICATION =
  "Уточните, какие активы и на сколько процентов изменить. Например: «Если Сбер упадёт на 20%».";
const MAX_TARGET_SHOCKS = 10;

const ASSET_CLASS_LABELS: Record<string, string> = {
  stock: "Акции",
  bond: "Облигации",
  etf: "Фонды (ETF)",
  cash: "Кэш",
  currency: "Валюта",
  futures: "Фьючерсы",
};

interface CatalogEntry {
  id: string;
  ticker: string;
  name: string;
  sector: string | null;
  assetType: string;
  weightPercent: number;
}

interface RawShock {
  target: {
    type?: unknown;
    positionId?: unknown;
    ticker?: unknown;
    sector?: unknown;
    assetClass?: unknown;
  };
  shockPercent: unknown;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Turns free-text scenario requests into validated ScenarioParameters
 * (task 5 §5): one gateway call through the ScenarioAiProvider, tolerant
 * JSON parsing, strict target resolution against the portfolio catalog,
 * clamping and de-duplication. AI unavailability fails loudly (503);
 * unknown targets degrade to warnings, never exceptions.
 */
@Injectable()
export class ScenarioInterpretationService {
  private readonly coalescer = new Coalescer();

  constructor(
    @Inject(SCENARIO_AI_PROVIDER) private readonly ai: ScenarioAiProvider,
    private readonly snapshots: ScenarioSnapshotService,
    private readonly telemetry: TelemetryService,
    private readonly metrics: MetricsService,
    private readonly config: ConfigService,
    private readonly logger: StructuredLogger,
  ) {}

  async interpret(text: string, title?: string): Promise<ScenarioInterpretResponse> {
    const source = getRequestSource();
    const snapshot = await this.snapshots.current();
    const catalog = this.buildCatalog(snapshot);
    const catalogHash = hashKey(
      "catalog",
      snapshot.dataMode,
      JSON.stringify(catalog.map((c) => [c.id, c.ticker, c.sector ?? "", c.assetType])),
    );
    const normalized = text.trim().replace(/\s+/g, " ").toLowerCase();
    const cacheKey = hashKey(
      "scenario-interpret",
      String(SCENARIO_INTERPRET_PROMPT_VERSION),
      catalogHash,
      normalized,
      title ?? "",
    );

    const hit = caches.scenario.get<{ interpretation: ScenarioInterpretation }>(cacheKey);
    if (hit) {
      this.metrics.observeInterpretation("cached", source);
      return {
        requestId: `scint_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        interpretation: { ...hit.value.interpretation, cached: true },
      };
    }

    const { promise } = this.coalescer.run(cacheKey, async () => {
      const aiRequestId = await this.telemetry.startAiRequest("scenario_interpret");
      const startedAt = Date.now();
      try {
        const completion = await this.ai.interpret({
          text,
          catalog: { items: catalog },
          ...(title ? { title } : {}),
        });
        const interpretation = this.buildInterpretation(completion.content, text, snapshot, catalog);
        interpretation.model = completion.model;
        caches.scenario.set(
          cacheKey,
          { interpretation: { ...interpretation, cached: false } },
          this.config.env.AI_CACHE_SCENARIO_TTL_MS,
        );
        await this.telemetry.finishAiRequest({
          aiRequestId,
          status: "success",
          totalLatencyMs: Date.now() - startedAt,
          modelCallCount: 1,
        });
        this.metrics.observeInterpretation(interpretation.status === "ready" ? "ready" : "needs_clarification", source);
        return interpretation;
      } catch (error) {
        this.metrics.observeInterpretation("error", source);
        this.metrics.observeScenarioError(source);
        await this.telemetry.finishAiRequest({
          aiRequestId,
          status: "error",
          totalLatencyMs: Date.now() - startedAt,
          errorType: error instanceof AiError ? error.code : "SCENARIO_INTERPRET_FAILED",
        });
        this.logger.warn(
          `scenario.interpret_failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        throw error;
      }
    });
    const interpretation = await promise;
    return {
      requestId: `scint_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      interpretation,
    };
  }

  private buildInterpretation(
    content: string,
    text: string,
    snapshot: ScenarioSnapshot,
    catalog: CatalogEntry[],
  ): ScenarioInterpretation {
    let raw: {
      status: string;
      shocks: RawShock[];
      clarificationQuestion: unknown;
      notes: string[];
    };
    try {
      raw = this.parseRaw(content);
    } catch (error) {
      throw new AiError(
        "AI_INVALID_RESPONSE",
        "Scenario interpretation returned invalid JSON",
        error,
      );
    }

    const aiNotes = raw.notes.filter((n) => typeof n === "string" && n.length > 0).slice(0, 5);
    const warnings: string[] = [];
    const shocks: ScenarioShock[] = [];
    const items: ScenarioInterpretation["humanReadableItems"] = [];
    const seen = new Set<string>();

    const largestId = this.resolveLargestPositionId(snapshot);

    for (const rawShock of raw.shocks.slice(0, MAX_TARGET_SHOCKS * 2)) {
      if (shocks.length >= MAX_TARGET_SHOCKS) break;
      const percent = asFiniteNumber(rawShock.shockPercent);
      const type = asString(rawShock.target?.type);
      if (percent === null || type === null) {
        warnings.push("Пропущено нераспознанное правило (не удалось понять актив или процент).");
        continue;
      }
      const clamped = Math.max(-100, Math.min(100, Math.round(percent * 100) / 100));
      if (clamped !== percent) {
        warnings.push(`Процент изменения скорректирован до допустимого диапазона (${clamped}%).`);
      }

      const resolved = this.resolveTarget(type, rawShock.target, catalog, largestId, warnings);
      if (!resolved) continue;

      const dedupeKey = JSON.stringify([resolved.target, clamped]);
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      shocks.push({ target: resolved.target, shockPercent: clamped });
      items.push({ label: resolved.label, targetType: resolved.target.type, shockPercent: clamped });
    }

    let status: ScenarioInterpretation["status"] =
      raw.status === "needs_clarification" ? "needs_clarification" : "ready";
    if (status === "ready" && shocks.length === 0) {
      status = "needs_clarification";
      warnings.push("Не удалось распознать ни одного правила из запроса.");
    }

    if (status === "needs_clarification") {
      const question = asString(raw.clarificationQuestion);
      return {
        status,
        humanReadableItems: items,
        clarificationQuestion: question ?? DEFAULT_CLARIFICATION,
        warnings: [...aiNotes, ...warnings],
        model: undefined,
        cached: false,
      };
    }

    const parameters: ScenarioParameters = {
      shocks,
      sourceText: text,
      schemaVersion: 1,
    };
    return {
      status: "ready",
      parameters,
      humanReadableItems: items,
      warnings: [...aiNotes, ...warnings],
      model: undefined,
      cached: false,
    };
  }

  private parseRaw(content: string): {
    status: string;
    shocks: RawShock[];
    clarificationQuestion: unknown;
    notes: string[];
  } {
    const trimmed = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Tolerate prose around the JSON object: take the outermost {...}.
      const start = trimmed.indexOf("{");
      const end = trimmed.lastIndexOf("}");
      if (start === -1 || end <= start) throw new Error("no JSON object found");
      parsed = JSON.parse(trimmed.slice(start, end + 1));
    }
    if (typeof parsed !== "object" || parsed === null) throw new Error("not an object");
    const obj = parsed as Record<string, unknown>;
    const shocks = Array.isArray(obj.shocks) ? (obj.shocks as RawShock[]) : [];
    const notes = Array.isArray(obj.notes)
      ? (obj.notes as unknown[]).filter((n): n is string => typeof n === "string")
      : [];
    return {
      status: asString(obj.status) ?? "ready",
      shocks,
      clarificationQuestion: obj.clarificationQuestion,
      notes,
    };
  }

  private resolveTarget(
    type: string,
    raw: RawShock["target"],
    catalog: CatalogEntry[],
    largestId: string | null,
    warnings: string[],
  ): { target: ScenarioShock["target"]; label: string } | null {
    if (!SCENARIO_TARGET_TYPES.includes(type as never)) {
      warnings.push(`Неизвестный тип правила «${type}» — правило пропущено.`);
      return null;
    }
    if (type === "largest_position") {
      if (!largestId) {
        warnings.push("Не удалось определить крупнейшую позицию — правило пропущено.");
        return null;
      }
      const entry = catalog.find((c) => c.id === largestId);
      return {
        target: { type: "largest_position" },
        label: entry ? `Крупнейшая позиция: ${entry.ticker} (${entry.name})` : "Крупнейшая позиция",
      };
    }
    if (type === "position") {
      const ticker = asString(raw.ticker)?.toUpperCase() ?? null;
      const positionId = asString(raw.positionId);
      const entry = ticker
        ? catalog.find((c) => c.ticker.toUpperCase() === ticker)
        : positionId
          ? catalog.find((c) => c.id === positionId)
          : null;
      if (!entry) {
        warnings.push(
          `Актив ${ticker ?? positionId ?? "?"} не найден в портфеле — правило пропущено.`,
        );
        return null;
      }
      return {
        target: { type: "position", positionId: entry.id, ticker: entry.ticker },
        label: `${entry.ticker} (${entry.name})`,
      };
    }
    if (type === "sector") {
      const sector = asString(raw.sector);
      if (!sector) {
        warnings.push("Не указана отрасль — правило пропущено.");
        return null;
      }
      const known = catalog.some((c) => c.sector !== null);
      const normalized = sector.toLowerCase();
      const entry = catalog.find((c) => c.sector?.toLowerCase() === normalized);
      if (known && !entry) {
        warnings.push(`Отрасль «${sector}» не найдена в портфеле — правило пропущено.`);
        return null;
      }
      return { target: { type: "sector", sector }, label: `Отрасль: ${sector}` };
    }
    // asset_class
    const assetClass = asString(raw.assetClass);
    if (!assetClass || !ASSET_TYPES.includes(assetClass as never)) {
      warnings.push("Неизвестный класс активов — правило пропущено.");
      return null;
    }
    return {
      target: {
        type: "asset_class",
        assetClass: assetClass as (typeof ASSET_TYPES)[number],
      },
      label: `Класс активов: ${ASSET_CLASS_LABELS[assetClass] ?? assetClass}`,
    };
  }

  private resolveLargestPositionId(snapshot: ScenarioSnapshot): string | null {
    let best: { id: string; valueMinor: number } | null = null;
    for (const p of snapshot.positions) {
      if (!best || p.valueMinor > best.valueMinor || (p.valueMinor === best.valueMinor && p.id < best.id)) {
        best = { id: p.id, valueMinor: p.valueMinor };
      }
    }
    return best?.id ?? null;
  }

  private buildCatalog(snapshot: ScenarioSnapshot): CatalogEntry[] {
    const total = snapshot.positions.reduce((sum, p) => sum + p.valueMinor, 0);
    return snapshot.positions.map((p) => ({
      id: p.id,
      ticker: p.ticker,
      name: p.name,
      sector: p.sector,
      assetType: p.assetType,
      weightPercent: total > 0 ? Math.round((p.valueMinor / total) * 10000) / 100 : 0,
    }));
  }
}
