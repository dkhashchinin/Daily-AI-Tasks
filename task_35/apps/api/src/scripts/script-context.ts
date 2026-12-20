/**
 * Shared bootstrap for standalone scripts (seed / ingest / verify-db).
 * Builds plain instances without a Nest runtime so the scripts also run from
 * the compiled dist in Docker.
 */
import { ConfigService } from "../config/config.service";
import { StructuredLogger } from "../common/logger";
import { PrismaService } from "../prisma/prisma.service";
import { EmbeddingsProvider } from "../rag/embeddings.provider";
import { RagService } from "../rag/rag.service";
import { MetricsService } from "../telemetry/metrics.service";
import { PricingService } from "../telemetry/pricing.service";
import { TelemetryService } from "../telemetry/telemetry.service";

export interface ScriptContext {
  config: ConfigService;
  logger: StructuredLogger;
  prisma: PrismaService;
  rag: RagService;
  telemetry: TelemetryService;
}

export function bootstrapScriptContext(): ScriptContext {
  const config = new ConfigService();
  const logger = new StructuredLogger();
  const prisma = new PrismaService(config, logger);
  const metrics = new MetricsService();
  const pricing = new PricingService(prisma, logger);
  const telemetry = new TelemetryService(prisma, pricing, metrics, logger);
  const embeddings = new EmbeddingsProvider(config, telemetry, logger);
  const rag = new RagService(prisma, embeddings, config, telemetry);
  return { config, logger, prisma, rag, telemetry };
}

export async function shutdownScriptContext(ctx: ScriptContext): Promise<void> {
  await ctx.prisma.$disconnect();
}

/** Where the knowledge-base markdown lives (host repo or container image). */
export function knowledgeBaseDir(): string {
  return process.env.KB_DOCS_DIR?.trim() || "docs/knowledge-base";
}
