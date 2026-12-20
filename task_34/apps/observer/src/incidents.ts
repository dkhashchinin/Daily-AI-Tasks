import { Pool } from "pg";
import type { Logger } from "./logger";

export interface IncidentInput {
  type: string;
  fingerprint: string;
  startedAt: Date;
}

/**
 * MonitoringIncident writer (task 3, section 8). The Observer is the ONLY
 * writer of this monitoring table — via raw SQL, and only here. Product
 * tables stay untouched.
 */
export class IncidentStore {
  private pool: Pool | null = null;

  constructor(private readonly databaseUrl: string, private readonly logger: Logger) {}

  get enabled(): boolean {
    return this.databaseUrl.length > 0;
  }

  private getPool(): Pool {
    if (!this.pool) {
      this.pool = new Pool({
        connectionString: this.databaseUrl,
        max: 2,
        connectionTimeoutMillis: 5_000,
      });
      this.pool.on("error", (err: Error) => this.logger.warn("incidents", "pg pool error", err.message));
    }
    return this.pool;
  }

  /** Inserts a firing incident; returns the created row id or null. */
  async open(input: IncidentInput): Promise<string | null> {
    if (!this.enabled) return null;
    try {
      const res = await this.getPool().query<{ id: string }>(
        `INSERT INTO "MonitoringIncident" (id, type, fingerprint, status, "startedAt")
         VALUES (gen_random_uuid(), $1, $2, 'firing', $3)
         ON CONFLICT (fingerprint, "startedAt") DO NOTHING
         RETURNING id`,
        [input.type, input.fingerprint, input.startedAt],
      );
      return res.rows[0]?.id ?? null;
    } catch (err) {
      this.logger.warn("incidents", "open failed", err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  /**
   * Marks an open incident resolved. Returns true when a row was updated
   * (i.e. the resolved notification should be sent).
   */
  async resolve(fingerprint: string, endedAt: Date): Promise<boolean> {
    if (!this.enabled) return false;
    try {
      const res = await this.getPool().query(
        `UPDATE "MonitoringIncident"
            SET status = 'resolved', "endedAt" = $2
          WHERE fingerprint = $1 AND status = 'firing'`,
        [fingerprint, endedAt],
      );
      return (res.rowCount ?? 0) > 0;
    } catch (err) {
      this.logger.warn("incidents", "resolve failed", err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  /** Marks the resolved notification as delivered (best-effort). */
  async markResolvedNotified(fingerprint: string, notifiedAt: Date): Promise<void> {
    if (!this.enabled) return;
    try {
      await this.getPool().query(
        `UPDATE "MonitoringIncident"
            SET "resolvedNotifiedAt" = $2
          WHERE fingerprint = $1 AND status = 'resolved'`,
        [fingerprint, notifiedAt],
      );
    } catch (err) {
      this.logger.warn(
        "incidents",
        "markResolvedNotified failed",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end().catch(() => undefined);
      this.pool = null;
    }
  }
}
