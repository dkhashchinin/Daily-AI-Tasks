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

export interface ScriptContext {
  config: ConfigService;
  logger: StructuredLogger;
  prisma: PrismaService;
  rag: RagService;
}

export function bootstrapScriptContext(): ScriptContext {
  const config = new ConfigService();
  const logger = new StructuredLogger();
  const prisma = new PrismaService(config, logger);
  const embeddings = new EmbeddingsProvider(config, logger);
  const rag = new RagService(prisma, embeddings, config);
  return { config, logger, prisma, rag };
}

export async function shutdownScriptContext(ctx: ScriptContext): Promise<void> {
  await ctx.prisma.$disconnect();
}

/** Where the knowledge-base markdown lives (host repo or container image). */
export function knowledgeBaseDir(): string {
  return process.env.KB_DOCS_DIR?.trim() || "docs/knowledge-base";
}
