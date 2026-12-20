import { Injectable } from "@nestjs/common";
import { ApiException } from "../common/api-exception";
import {
  buildStrategyComparison,
  resolveLargestPositionId,
  ScenarioSimulationError,
  simulateScenario,
  type StrategyLimits,
  type StrategyWeights,
} from "@investai/finance";
import type {
  ScenarioParameters,
  ScenarioSnapshot,
  SimulationResult,
} from "@investai/contracts";
import { ConfigService } from "../config/config.service";
import { caches } from "../gateway/caches";
import { hashKey } from "../gateway/llm-cache";
import { MetricsService } from "../telemetry/metrics.service";
import { MONEY_MARKET_TICKERS, ScenarioStrategyService } from "./strategy.service";

const SIMULATION_ERROR_STATUS = 422;
const SIMULATION_ERROR_CODE: Record<string, string> = {
  EMPTY_SNAPSHOT: "SCENARIO_EMPTY_SNAPSHOT",
  MIXED_CURRENCY: "SCENARIO_MIXED_CURRENCY",
};
const SIMULATION_ERROR_MESSAGE: Record<string, string> = {
  EMPTY_SNAPSHOT: "Снимок портфеля пуст — симулировать нечего.",
  MIXED_CURRENCY: "Портфель содержит позиции в разных валютах — симуляция недоступна.",
};

/**
 * Deterministic scenario simulation (task 5 §6): pure finance engine +
 * strategy comparison, with result caching keyed by snapshot content hash and
 * canonical parameters. No AI involved.
 */
@Injectable()
export class ScenarioSimulationService {
  constructor(
    private readonly strategy: ScenarioStrategyService,
    private readonly metrics: MetricsService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Simulates parameters against a snapshot. Throws ApiException (422) for
   * engine-level errors (empty snapshot, mixed currency).
   */
  async simulate(snapshot: ScenarioSnapshot, parameters: ScenarioParameters): Promise<SimulationResult> {
    const cacheKey = hashKey(
      "scenario-result",
      String(parameters.schemaVersion ?? 1),
      snapshot.id,
      JSON.stringify(parameters.shocks),
    );
    const hit = caches.scenario.get<{ result: SimulationResult }>(cacheKey);
    if (hit) return hit.value.result;

    const startedAt = process.hrtime.bigint();
    const targetType = dominantTargetType(parameters);
    try {
      const strategyLimits = await this.strategy.getLimits();
      const result = this.run(snapshot, parameters, strategyLimits);
      caches.scenario.set(
        cacheKey,
        { result },
        this.config.env.AI_CACHE_SCENARIO_TTL_MS,
      );
      this.metrics.observeSimulation(
        "success",
        snapshot.dataMode,
        targetType,
        Number(process.hrtime.bigint() - startedAt) / 1_000_000,
      );
      return result;
    } catch (error) {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      this.metrics.observeSimulation("error", snapshot.dataMode, targetType, durationMs);
      if (error instanceof ScenarioSimulationError) {
        this.metrics.observeScenarioError("simulation");
        throw new ApiException(
          SIMULATION_ERROR_CODE[error.code] ?? "SCENARIO_SIMULATION_FAILED",
          SIMULATION_ERROR_MESSAGE[error.code] ?? "Не удалось выполнить симуляцию сценария.",
          SIMULATION_ERROR_STATUS,
        );
      }
      throw error;
    }
  }

  private run(
    snapshot: ScenarioSnapshot,
    parameters: ScenarioParameters,
    strategyLimits: { limits: StrategyLimits; source: string } | null,
  ): SimulationResult {
    const base = simulateScenario({
      snapshotId: snapshot.id,
      dataMode: snapshot.dataMode,
      portfolioAsOf: snapshot.asOf,
      currency: snapshot.currency,
      positions: snapshot.positions.map((p) => ({
        id: p.id,
        ticker: p.ticker,
        name: p.name,
        assetType: p.assetType,
        sector: p.sector,
        quantity: p.quantity,
        valueMinor: p.valueMinor,
        currency: p.currency,
      })),
      parameters,
    });

    const weights = this.computeWeights(base);
    const comparison = strategyLimits
      ? {
          source: strategyLimits.limits.source,
          checks: buildStrategyComparison(strategyLimits.limits, weights).checks,
        }
      : null;

    const result: SimulationResult = {
      ...base,
      strategyComparison: comparison,
    };
    return result;
  }

  private computeWeights(
    result: SimulationResult,
  ): StrategyWeights {
    const empty = (result.positionResults.length === 0);
    const largestCompanyBefore = empty
      ? null
      : Math.max(...result.positionResults.map((p) => p.allocationBefore));
    const largestCompanyAfter = empty
      ? null
      : Math.max(...result.positionResults.map((p) => p.allocationAfter));
    const largestSectorBefore = empty
      ? null
      : Math.max(...result.sectorAllocationBefore.map((s) => s.weightPercent));
    const largestSectorAfter = empty
      ? null
      : Math.max(...result.sectorAllocationAfter.map((s) => s.weightPercent));
    const bondsBefore = empty
      ? null
      : (result.allocationBefore.find((a) => a.key === "bond")?.weightPercent ?? 0);
    const bondsAfter = empty
      ? null
      : (result.allocationAfter.find((a) => a.key === "bond")?.weightPercent ?? 0);
    const freeMoneyBefore = empty ? null : this.freeMoneyShare(result, "allocationBefore");
    const freeMoneyAfter = empty ? null : this.freeMoneyShare(result, "allocationAfter");

    return {
      largestCompanyBeforePercent: largestCompanyBefore,
      largestCompanyAfterPercent: largestCompanyAfter,
      largestSectorBeforePercent: largestSectorBefore,
      largestSectorAfterPercent: largestSectorAfter,
      bondsBeforePercent: bondsBefore,
      bondsAfterPercent: bondsAfter,
      freeMoneyBeforePercent: freeMoneyBefore,
      freeMoneyAfterPercent: freeMoneyAfter,
    };
  }

  private freeMoneyShare(result: SimulationResult, field: "allocationBefore" | "allocationAfter"): number {
    const total = result.baseValue.amountMinor;
    if (total <= 0) return 0;
    const freeMoneyMinor = result.positionResults
      .filter(
        (p) =>
          p.assetType === "cash" ||
          (p.assetType === "etf" && MONEY_MARKET_TICKERS.has(p.ticker.toUpperCase())),
      )
      .reduce((sum, p) => sum + (field === "allocationBefore" ? p.valueBefore.amountMinor : p.valueAfter.amountMinor), 0);
    return Math.round((freeMoneyMinor / total) * 100 * 100) / 100;
  }

  /** Largest position id for the "largest_position" target resolution. */
  largestPositionId(snapshot: ScenarioSnapshot): string | null {
    return resolveLargestPositionId(
      snapshot.positions.map((p) => ({ id: p.id, valueMinor: p.valueMinor })),
    );
  }
}

function dominantTargetType(parameters: ScenarioParameters): string {
  const types = new Set(parameters.shocks.map((s) => s.target.type));
  if (types.size === 0) return "none";
  const first = parameters.shocks[0];
  return types.size === 1 && first ? String(first.target.type) : "mixed";
}
