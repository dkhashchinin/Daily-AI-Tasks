import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { ConfigService } from "../config/config.service";
import { StructuredLogger } from "../common/logger";
import { MetricsService } from "../telemetry/metrics.service";

export type BudgetMode = "NORMAL" | "WARNING" | "ECONOMY" | "RESTRICTED";

export interface BudgetStatus {
  enabled: boolean;
  day: string;
  timezone: string;
  budgetRub: number;
  spentRub: number;
  reservedRub: number;
  remainingRub: number;
  /** spent+reserved relative to budget, percent (0 when budget disabled). */
  usedPercent: number;
  mode: BudgetMode;
  unknownCostCalls: number;
}

export interface ReserveResult {
  ok: boolean;
  reason?: "budget_disabled" | "db_unavailable" | "insufficient";
  status?: BudgetStatus;
}

/**
 * Daily AI budget ledger with atomic reserve/settle (task 4, section 8).
 *
 * Correctness: reserve is a conditional UPDATE against a single row per day,
 * so N concurrent requests can never overspend the configured limit. Every
 * paid model call (agent iteration, retry, fallback, analysis, embeddings,
 * Observer-reported spend) reserves an estimate first and settles the actual
 * cost afterwards; a timeout or unknown outcome keeps the conservative
 * reserve as spent instead of assuming zero cost.
 *
 * IMPORTANT: the daily budget is an internal safety guard of THIS service —
 * it is not a billing guarantee of the AI provider.
 */
@Injectable()
export class BudgetService {
  /** Short in-memory status cache to avoid a DB read on every request. */
  private statusCache: { at: number; status: BudgetStatus } | null = null;
  private static STATUS_TTL_MS = 3_000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly metrics: MetricsService,
    private readonly logger: StructuredLogger,
  ) {}

  get enabled(): boolean {
    return this.config.env.AI_DAILY_BUDGET_RUB > 0 && this.prisma.databaseConfigured;
  }

  /** Synchronous accessor of the last known mode (null before first read). */
  cachedMode(): BudgetMode | null {
    if (!this.enabled) return null;
    return this.statusCache?.status.mode ?? null;
  }

  /** Current budget day in the configured timezone (YYYY-MM-DD). */
  currentDay(now = new Date()): string {
    const tz = this.config.env.AI_BUDGET_TIMEZONE || "Europe/Moscow";
    // en-CA formats as YYYY-MM-DD.
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  }

  /** Ensures the row for the day exists; returns false when DB is down. */
  private async ensureDay(day: string): Promise<boolean> {
    try {
      await this.prisma.$executeRaw`
        INSERT INTO "AiBudgetDay" ("id", "day", "budgetRub", "reservedRub", "spentRub", "unknownCostCalls", "createdAt", "updatedAt")
        VALUES (gen_random_uuid(), ${day}, ${this.config.env.AI_DAILY_BUDGET_RUB}, 0, 0, 0, now(), now())
        ON CONFLICT ("day") DO NOTHING
      `;
      return true;
    } catch (err) {
      this.logger.warn(`AiBudgetDay ensure failed: ${(err as Error).message}`, "BudgetService");
      return false;
    }
  }

  async getStatus(force = false): Promise<BudgetStatus> {
    const budget = this.config.env.AI_DAILY_BUDGET_RUB;
    const disabledStatus: BudgetStatus = {
      enabled: false,
      day: this.currentDay(),
      timezone: this.config.env.AI_BUDGET_TIMEZONE,
      budgetRub: budget,
      spentRub: 0,
      reservedRub: 0,
      remainingRub: budget,
      usedPercent: 0,
      mode: "NORMAL",
      unknownCostCalls: 0,
    };
    if (!this.enabled) return disabledStatus;

    if (!force && this.statusCache && Date.now() - this.statusCache.at < BudgetService.STATUS_TTL_MS) {
      return this.statusCache.status;
    }

    const day = this.currentDay();
    if (!(await this.ensureDay(day))) return disabledStatus;

    try {
      const rows = await this.prisma.$queryRaw<
        Array<{ spentRub: number; reservedRub: number; unknownCostCalls: number }>
      >`
        SELECT "spentRub", "reservedRub", "unknownCostCalls" FROM "AiBudgetDay" WHERE "day" = ${day}
      `;
      const row = rows[0];
      if (!row) return disabledStatus;
      const spent = Number(row.spentRub) || 0;
      const reserved = Number(row.reservedRub) || 0;
      const used = spent + reserved;
      const remaining = Math.max(budget - used, 0);
      const usedPercent = budget > 0 ? (used / budget) * 100 : 0;
      const status: BudgetStatus = {
        enabled: true,
        day,
        timezone: this.config.env.AI_BUDGET_TIMEZONE,
        budgetRub: budget,
        spentRub: round4(spent),
        reservedRub: round4(reserved),
        remainingRub: round4(remaining),
        usedPercent: Math.round(usedPercent * 10) / 10,
        mode: this.modeFor(usedPercent),
        unknownCostCalls: Number(row.unknownCostCalls) || 0,
      };
      this.statusCache = { at: Date.now(), status };
      this.metrics.setBudgetGauges(status.spentRub, status.reservedRub, status.remainingRub, status.mode);
      return status;
    } catch (err) {
      this.logger.warn(`AiBudgetDay read failed: ${(err as Error).message}`, "BudgetService");
      return disabledStatus;
    }
  }

  modeFor(usedPercent: number): BudgetMode {
    if (usedPercent >= 100) return "RESTRICTED";
    if (usedPercent >= this.config.env.AI_BUDGET_ECONOMY_PERCENT) return "ECONOMY";
    if (usedPercent >= this.config.env.AI_BUDGET_WARNING_PERCENT) return "WARNING";
    return "NORMAL";
  }

  /**
   * Atomically reserves `amountRub` for one upcoming paid call.
   * Returns ok=false when the remaining budget cannot cover the estimate.
   */
  async reserve(amountRub: number): Promise<ReserveResult> {
    if (!this.enabled) return { ok: true, reason: "budget_disabled" };
    if (!(amountRub > 0)) return { ok: true, reason: "budget_disabled" };
    const day = this.currentDay();
    if (!(await this.ensureDay(day))) {
      // Fail-open on DB outage: telemetry cannot block the whole product.
      // Logged and surfaced via status.enabled when DB is unreachable.
      return { ok: true, reason: "db_unavailable" };
    }
    try {
      const count = await this.prisma.$executeRaw`
        UPDATE "AiBudgetDay"
        SET "reservedRub" = "reservedRub" + ${amountRub}, "updatedAt" = now()
        WHERE "day" = ${day}
          AND "budgetRub" - "spentRub" - "reservedRub" >= ${amountRub}
      `;
      if (count === 1) {
        this.statusCache = null;
        return { ok: true };
      }
      const status = await this.getStatus(true);
      return { ok: false, reason: "insufficient", status };
    } catch (err) {
      this.logger.warn(`AiBudgetDay reserve failed: ${(err as Error).message}`, "BudgetService");
      return { ok: true, reason: "db_unavailable" };
    }
  }

  /**
   * Settles a reservation: releases the unused part and adds the actual cost
   * to the day's spend. `actualRub` may be null for calls without a
   * computable cost (unknown tariff) — then only the reservation is released
   * and unknownCostCalls is incremented (the tariff may still bill tokens).
   */
  async settle(reservedRub: number, actualRub: number | null, unknownCost = false): Promise<void> {
    if (!this.enabled) return;
    const day = this.currentDay();
    const spentDelta = typeof actualRub === "number" && Number.isFinite(actualRub) ? Math.max(actualRub, 0) : 0;
    try {
      await this.prisma.$executeRaw`
        UPDATE "AiBudgetDay"
        SET "reservedRub" = GREATEST("reservedRub" - ${reservedRub}, 0),
            "spentRub" = "spentRub" + ${spentDelta},
            "unknownCostCalls" = "unknownCostCalls" + ${unknownCost ? 1 : 0},
            "updatedAt" = now()
        WHERE "day" = ${day}
      `;
      this.statusCache = null;
    } catch (err) {
      this.logger.warn(`AiBudgetDay settle failed: ${(err as Error).message}`, "BudgetService");
    }
  }

  /**
   * Records spend of an already-completed call (e.g. Observer usage reports).
   * Best-effort: when the spend exceeds the remaining budget the row still
   * records it (an internal guard never loses real spend), and the mode
   * computed afterwards reflects the overage.
   */
  async recordSpend(costRub: number): Promise<void> {
    if (!this.enabled) return;
    if (!(costRub > 0)) return;
    const day = this.currentDay();
    if (!(await this.ensureDay(day))) return;
    try {
      await this.prisma.$executeRaw`
        UPDATE "AiBudgetDay"
        SET "spentRub" = "spentRub" + ${costRub}, "updatedAt" = now()
        WHERE "day" = ${day}
      `;
      this.statusCache = null;
    } catch (err) {
      this.logger.warn(`AiBudgetDay recordSpend failed: ${(err as Error).message}`, "BudgetService");
    }
  }

  /** Rough conservative max-cost estimate for one upcoming call. */
  estimateMaxCostRub(input: {
    tariff: { priceInputPer1M: number; priceOutputPer1M: number } | null;
    inputChars: number;
    maxOutputTokens: number;
  }): number {
    const unknownCost = this.config.env.AI_BUDGET_UNKNOWN_CALL_COST_RUB;
    if (!input.tariff) return Math.max(unknownCost, 0.0001);
    const inputTokens = Math.ceil(input.inputChars / 4);
    const cost =
      (inputTokens / 1_000_000) * Math.max(input.tariff.priceInputPer1M, 0) +
      (input.maxOutputTokens / 1_000_000) * Math.max(input.tariff.priceOutputPer1M, 0);
    if (!Number.isFinite(cost) || cost <= 0) return Math.max(unknownCost, 0.0001);
    return cost;
  }
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}
