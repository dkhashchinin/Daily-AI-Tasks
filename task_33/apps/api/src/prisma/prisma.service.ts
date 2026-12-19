import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { ConfigService } from "../config/config.service";
import { StructuredLogger } from "../common/logger";

/**
 * PrismaClient wrapper. Injected wherever DB access is needed; unit tests
 * substitute a lightweight in-memory double.
 *
 * The connection is lazy: when DATABASE_URL is not configured (e.g. a local
 * dev run without docker compose) the API still boots for task-1 endpoints
 * (portfolio / AI analysis); DB-backed endpoints respond with
 * DB_NOT_CONFIGURED (503) instead of crashing the process.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  readonly databaseConfigured: boolean;

  constructor(
    config: ConfigService,
    private readonly logger: StructuredLogger,
  ) {
    const url = config.env.DATABASE_URL.trim();
    super({
      ...(url ? { datasources: { db: { url } } } : {}),
      log: [
        { emit: "event", level: "error" },
        { emit: "event", level: "warn" },
      ],
    });
    this.databaseConfigured = url.length > 0;
    this.$on("error" as never, (e: unknown) => {
      this.logger.error(`prisma: ${JSON.stringify(e)}`, undefined, "PrismaService");
    });
    this.$on("warn" as never, (e: unknown) => {
      this.logger.warn(`prisma: ${JSON.stringify(e)}`, "PrismaService");
    });
  }

  async onModuleInit(): Promise<void> {
    if (!this.databaseConfigured) {
      this.logger.warn(
        "prisma: DATABASE_URL не задан — функции с базой данных (помощник, watchlist/notes/alerts, RAG) отключены",
        "PrismaService",
      );
      return;
    }
    try {
      await this.$connect();
    } catch (err) {
      this.logger.error(
        `prisma: не удалось подключиться к базе данных: ${(err as Error).message}`,
        undefined,
        "PrismaService",
      );
      throw err;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
