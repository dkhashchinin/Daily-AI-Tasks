/**
 * Startup guard: fails with a CLEAR error when the pgvector column dimension
 * does not match EMBEDDING_DIMENSIONS (task 5 requirement). Run before the
 * API (entrypoint) so a mismatch never starts a half-working service.
 */
import { bootstrapScriptContext, shutdownScriptContext } from "./script-context";

async function main(): Promise<void> {
  const ctx = bootstrapScriptContext();
  try {
    await ctx.prisma.$queryRaw`SELECT 1`;
    await ctx.prisma.$queryRaw`CREATE EXTENSION IF NOT EXISTS vector`;

    const rows = await ctx.prisma.$queryRaw<Array<{ formatted: string }>>`
      SELECT format_type(a.atttypid, a.atttypmod) AS formatted
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      WHERE c.relname = 'KnowledgeChunk' AND a.attname = 'embedding' AND NOT a.attisdropped
    `;

    const formatted = rows[0]?.formatted;

    if (!formatted) {
      process.stderr.write(
        "verify-db: колонка KnowledgeChunk.embedding не найдена. Примените миграции: prisma migrate deploy\n",
      );
      process.exit(1);
    }

    const match = /^vector\((\d+)\)$/.exec(formatted);
    if (!match) {
      if (formatted === "vector") {
        ctx.logger.warn(
          "verify-db: колонка vector без фиксированной размерности — OK, проверка на этапе ingestion",
          "verify-db",
        );
        process.exitCode = 0;
        return;
      }
      process.stderr.write(`verify-db: неожиданный тип колонки embedding: ${formatted}\n`);
      process.exit(1);
    }

    const columnDim = Number(match[1]);
    const envDim = ctx.config.env.EMBEDDING_DIMENSIONS;
    if (columnDim !== envDim) {
      process.stderr.write(
        `verify-db: РАЗМЕРНОСТЬ ВЕКТОРА НЕ СОВПАДАЕТ: колонка vector(${columnDim}), EMBEDDING_DIMENSIONS=${envDim}.\n` +
          `Возможные причины: изменили модель эмбеддингов (см. docs/model-selection.md) без пересоздания колонки.\n` +
          `Исправление: установите EMBEDDING_DIMENSIONS=${columnDim} либо пересоздайте колонку под ${envDim} ` +
          `(ALTER TABLE "KnowledgeChunk" ALTER COLUMN "embedding" TYPE vector(${envDim});) и выполните переиндексацию (kb:ingest --force).\n`,
      );
      process.exit(1);
    }
    ctx.logger.log(
      `verify-db: ok (vector(${columnDim}) == EMBEDDING_DIMENSIONS=${envDim})`,
      "verify-db",
    );
    process.exitCode = 0;
  } finally {
    await shutdownScriptContext(ctx);
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`verify-db failed: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
