import { Injectable } from "@nestjs/common";
import {
  ScenarioParametersSchema,
  ScenarioSnapshotSchema,
  type Money,
  type SavedScenario,
  type SavedScenarioDetailResponse,
  type SavedScenarioListResponse,
  type ScenarioCompareResponse,
  type ScenarioCompareRow,
  type ScenarioCreateRequest,
  type ScenarioParameters,
  type ScenarioSnapshot,
  type SimulationResult,
} from "@investai/contracts";
import { ApiException } from "../common/api-exception";
import { PrismaService } from "../prisma/prisma.service";
import { DEMO_USER_ID } from "../demo-user";
import { MetricsService } from "../telemetry/metrics.service";
import { ScenarioSimulationService } from "./simulation.service";
import { ScenarioSnapshotService } from "./snapshot.service";

const SCENARIO_NOT_FOUND = new ApiException(
  "SCENARIO_NOT_FOUND",
  "Сохранённый сценарий не найден.",
  404,
);

function money(amountMinor: number, currency: string): Money {
  return { amountMinor, currency: currency as Money["currency"] };
}

function contributorText(result: SimulationResult): string | null {
  const top = result.positionResults
    .filter((p) => p.absoluteContribution.amountMinor !== 0)
    .sort(
      (a, b) => Math.abs(b.absoluteContribution.amountMinor) - Math.abs(a.absoluteContribution.amountMinor),
    )[0];
  if (!top) return null;
  const minor = top.absoluteContribution.amountMinor;
  const rub = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 }).format(
    Math.round(minor / 100),
  );
  return `${top.ticker}: ${top.appliedShockPercent ?? 0}% (${minor > 0 ? "+" : "−"}${Math.abs(Number(rub))} ₽)`;
}

/**
 * Saved-scenario persistence and comparison (task 5 §11): Prisma-backed CRUD
 * scoped to the demo user, with full snapshot JSON stored per scenario for
 * reproducibility after restarts.
 */
@Injectable()
export class SavedScenariosService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly simulations: ScenarioSimulationService,
    private readonly snapshots: ScenarioSnapshotService,
    private readonly metrics: MetricsService,
  ) {}

  async create(input: ScenarioCreateRequest): Promise<SavedScenarioDetailResponse> {
    const currentSnapshot = await this.snapshots.current();
    const snapshot = input.snapshotId
      ? (this.snapshots.getById(input.snapshotId) ?? currentSnapshot)
      : currentSnapshot;
    const result = await this.simulations.simulate(snapshot, input.parameters);

    const row = await this.prisma.savedScenario.create({
      data: {
        userId: DEMO_USER_ID,
        title: input.title,
        parametersJson: JSON.stringify(input.parameters),
        sourceText: input.sourceText ?? null,
        snapshotId: snapshot.id,
        snapshotJson: JSON.stringify(snapshot),
        dataMode: snapshot.dataMode,
        baseValueMinor: result.baseValue.amountMinor,
        simulatedValueMinor: result.simulatedValue.amountMinor,
        percentChange: result.percentChange,
      },
    });
    this.metrics.observeScenarioSaved("created");

    const scenario = this.toSavedScenario(row, snapshot.currency, currentSnapshot.id);
    return {
      requestId: `scsv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      scenario,
      snapshot,
      result,
    };
  }

  async list(): Promise<SavedScenarioListResponse> {
    const [rows, currentSnapshot] = await Promise.all([
      this.prisma.savedScenario.findMany({
        where: { userId: DEMO_USER_ID },
        orderBy: { updatedAt: "desc" },
      }),
      this.snapshots.current(),
    ]);
    return {
      requestId: `sclst_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      items: rows.map((row) => this.toSavedScenario(row, currentSnapshot.currency, currentSnapshot.id)),
    };
  }

  async detail(id: string): Promise<SavedScenarioDetailResponse> {
    const row = await this.prisma.savedScenario.findFirst({ where: { id, userId: DEMO_USER_ID } });
    if (!row) throw SCENARIO_NOT_FOUND;

    const { snapshot, parameters } = this.parseRow(row);
    const currentSnapshot = await this.snapshots.current();
    const result = await this.simulations.simulate(snapshot, parameters);
    return {
      requestId: `scdtl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      scenario: this.toSavedScenario(row, snapshot.currency, currentSnapshot.id),
      snapshot,
      result,
    };
  }

  async remove(id: string): Promise<{ deleted: boolean }> {
    const deleted = await this.prisma.savedScenario.deleteMany({
      where: { id, userId: DEMO_USER_ID },
    });
    if (deleted.count === 0) {
      this.metrics.observeScenarioSaved("not_found");
      throw SCENARIO_NOT_FOUND;
    }
    this.metrics.observeScenarioSaved("deleted");
    return { deleted: true };
  }

  async compare(ids: string[]): Promise<ScenarioCompareResponse> {
    const rows = await this.prisma.savedScenario.findMany({
      where: { id: { in: ids }, userId: DEMO_USER_ID },
    });
    if (rows.length !== ids.length) throw SCENARIO_NOT_FOUND;

    const ordered = ids
      .map((id) => rows.find((r) => r.id === id))
      .filter((r): r is NonNullable<typeof r> => r !== undefined);
    const snapshotIds = new Set(ordered.map((r) => r.snapshotId));
    const sameSnapshot = snapshotIds.size === 1;

    const rowPromises = ordered.map(async (row): Promise<ScenarioCompareRow> => {
      const { snapshot, parameters } = this.parseRow(row);
      const result = await this.simulations.simulate(snapshot, parameters);
      return {
        scenarioId: row.id,
        title: row.title,
        baseValue: money(result.baseValue.amountMinor, result.currency),
        simulatedValue: money(result.simulatedValue.amountMinor, result.currency),
        absoluteChange: money(result.absoluteChange.amountMinor, result.currency),
        percentChange: result.percentChange,
        mainContributor: contributorText(result),
        warnings: result.warnings,
      };
    });
    const compareRows = await Promise.all(rowPromises);
    const firstSnapshotId = ordered[0]?.snapshotId ?? "";

    return {
      requestId: `sccmp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      snapshotId: firstSnapshotId,
      sameSnapshot,
      rows: compareRows,
      ...(sameSnapshot
        ? {}
        : {
            message:
              "Сценарии рассчитаны на разных снапшотах портфеля — сравнение показательно только в рамках одного снапшота.",
          }),
    };
  }

  private parseRow(row: {
    parametersJson: string;
    snapshotJson: string;
  }): { snapshot: ScenarioSnapshot; parameters: ScenarioParameters } {
    const snapshot = ScenarioSnapshotSchema.parse(JSON.parse(row.snapshotJson));
    const parameters = ScenarioParametersSchema.parse(JSON.parse(row.parametersJson));
    return { snapshot, parameters };
  }

  private toSavedScenario(
    row: {
      id: string;
      title: string;
      parametersJson: string;
      sourceText: string | null;
      snapshotId: string;
      dataMode: string;
      baseValueMinor: number;
      simulatedValueMinor: number;
      percentChange: number | null;
      createdAt: Date;
      updatedAt: Date;
    },
    currency: string,
    currentSnapshotId: string,
  ): SavedScenario {
    const parameters = ScenarioParametersSchema.parse(JSON.parse(row.parametersJson));
    return {
      id: row.id,
      title: row.title,
      parameters,
      sourceText: row.sourceText,
      snapshotId: row.snapshotId,
      dataMode: row.dataMode as SavedScenario["dataMode"],
      baseValue: money(row.baseValueMinor, currency),
      simulatedValue: money(row.simulatedValueMinor, currency),
      percentChange: row.percentChange,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      staleSnapshot: row.snapshotId !== currentSnapshotId,
    };
  }
}
