/**
 * Idempotent seed (task 2): creates the single demo user (no registration in
 * this product) and loads the knowledge-base documents (with embeddings when
 * the provider is configured). Running twice changes nothing.
 */
import { DEMO_USER_ID, DEMO_USER_NAME } from "../demo-user";
import { ingestKnowledgeBase } from "../rag/ingest";
import { bootstrapScriptContext, knowledgeBaseDir, shutdownScriptContext } from "./script-context";

async function main(): Promise<void> {
  const ctx = bootstrapScriptContext();
  try {
    const existing = await ctx.prisma.user.findUnique({ where: { id: DEMO_USER_ID } });
    if (existing) {
      ctx.logger.log(`seed: demo user ${DEMO_USER_ID} already exists — skipped`, "seed");
    } else {
      await ctx.prisma.user.create({ data: { id: DEMO_USER_ID, displayName: DEMO_USER_NAME } });
      ctx.logger.log(`seed: demo user ${DEMO_USER_ID} created`, "seed");
    }

    const report = await ingestKnowledgeBase(ctx.rag, knowledgeBaseDir());
    for (const doc of report.processed) {
      ctx.logger.log(
        `seed: kb/${doc.slug} — ${doc.skipped ? `unchanged (${doc.chunks} chunks)` : `ingested ${doc.chunks} chunks`}${doc.reason ? ` [${doc.reason}]` : ""}`,
        "seed",
      );
    }
    for (const warning of report.warnings) {
      ctx.logger.warn(`seed: ${warning}`, "seed");
    }
    ctx.logger.log("seed: done", "seed");
    process.exitCode = 0;
  } finally {
    await shutdownScriptContext(ctx);
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`seed failed: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
