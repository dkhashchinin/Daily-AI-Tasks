/**
 * RAG integration test against a REAL PostgreSQL + pgvector (task 6).
 *
 * Skipped unless TEST_DATABASE_URL points at a database with the vector
 * extension and migrated schema, e.g.:
 *   docker run -d -p 5433:5432 -e POSTGRES_PASSWORD=test pgvector/pgvector:pg16
 *   DATABASE_URL=... prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://... pnpm vitest run test/rag.pgvector.spec.ts
 */
import { describe, expect, it } from "vitest";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? "";
const skipReason = TEST_DATABASE_URL
  ? null
  : "TEST_DATABASE_URL не задан — RAG-тест на реальной БД пропущен";

describe.skipIf(!TEST_DATABASE_URL)("RAG search on real pgvector", () => {
  it(
    "ingests a document and finds relevant chunks above the threshold",
    { timeout: 60_000 },
    async () => {
      const { PrismaClient } = await import("@prisma/client");
      const { RagService } = await import("../src/rag/rag.service");
      const { EmbeddingsProvider } = await import("../src/rag/embeddings.provider");
      const { ConfigService } = await import("../src/config/config.service");
      const { StructuredLogger } = await import("../src/common/logger");

      process.env.DATABASE_URL = TEST_DATABASE_URL;
      const config = new ConfigService();
      if (!config.env.AI_API_KEY) {
        throw new Error("RAG integration test requires AI_API_KEY for embeddings");
      }

      const prisma = new PrismaClient({
        datasources: { db: { url: TEST_DATABASE_URL } },
      });
      try {
        await prisma.$executeRawUnsafe('CREATE EXTENSION IF NOT EXISTS vector');

        const rag = new RagService(
          prisma as never,
          new EmbeddingsProvider(config, new StructuredLogger()),
          config,
        );

        const suffix = Date.now().toString(36);
        const ingest = await rag.ingestDocument({
          slug: `test-doc-${suffix}`,
          title: "Тестовый документ",
          sourcePath: "test.md",
          content:
            "# Стратегия\n\nДоля облигаций в портфеле должна быть не менее 25 процентов. " +
            "Акции одной компании не должны занимать более 15 процентов портфеля. " +
            "Свободные деньги — не менее 5 процентов. Диверсификация снижает риск.\n\n" +
            "Повтор: облигации ≥25%, одна акция ≤15%, свободные деньги ≥5%.\n",
        });
        expect(ingest.chunks).toBeGreaterThan(0);

        const hits = await rag.search("какая должна быть доля облигаций?", 3);
        expect(hits.length).toBeGreaterThan(0);
        expect(hits[0]?.documentSlug).toBe(`test-doc-${suffix}`);
        expect(hits[0]?.similarity).toBeGreaterThan(0.3);

        // Idempotency: same content => skipped on re-ingest.
        const again = await rag.ingestDocument({
          slug: `test-doc-${suffix}`,
          title: "Тестовый документ",
          sourcePath: "test.md",
          content:
            "# Стратегия\n\nДоля облигаций в портфеле должна быть не менее 25 процентов. " +
            "Акции одной компании не должны занимать более 15 процентов портфеля. " +
            "Свободные деньги — не менее 5 процентов. Диверсификация снижает риск.\n\n" +
            "Повтор: облигации ≥25%, одна акция ≤15%, свободные деньги ≥5%.\n",
        });
        expect(again.skipped).toBe(true);
      } finally {
        await prisma.$disconnect();
      }
    },
  );
});

if (skipReason) {
  it.skip(skipReason, () => {});
}
