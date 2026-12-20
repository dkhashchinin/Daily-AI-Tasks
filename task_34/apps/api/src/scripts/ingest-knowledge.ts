/**
 * Standalone knowledge-base (re)indexing command (task 5):
 *   pnpm --filter @investai/api kb:ingest [--force]
 * --force re-embeds even when document content is unchanged.
 */
import { ingestKnowledgeBase } from "../rag/ingest";
import { bootstrapScriptContext, knowledgeBaseDir, shutdownScriptContext } from "./script-context";

async function main(): Promise<void> {
  const force = process.argv.includes("--force");
  const ctx = bootstrapScriptContext();
  try {
    ctx.logger.log(`ingest: indexing ${knowledgeBaseDir()}${force ? " (force)" : ""}...`, "ingest");
    const report = await ingestKnowledgeBase(ctx.rag, knowledgeBaseDir(), force);
    for (const doc of report.processed) {
      ctx.logger.log(
        `ingest: kb/${doc.slug} — ${doc.skipped ? `unchanged (${doc.chunks} chunks)` : `ingested ${doc.chunks} chunks`}${doc.reason ? ` [${doc.reason}]` : ""}`,
        "ingest",
      );
    }
    for (const warning of report.warnings) {
      ctx.logger.warn(`ingest: ${warning}`, "ingest");
    }
    if (!report.ok) {
      process.stderr.write("ingest: finished with errors\n");
      process.exit(1);
    }
    ctx.logger.log("ingest: done", "ingest");
    process.exitCode = 0;
  } finally {
    await shutdownScriptContext(ctx);
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`ingest failed: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
