import { LruTtlCache } from "./llm-cache";
import { Coalescer } from "./coalescer";

/**
 * Named cache instances shared across the API process. Created once at module
 * load: they hold only serialized JSON payloads sized by AI_CACHE_MAX_ENTRIES
 * (default 200), i.e. a few MB worst case on the 2 GB VPS.
 *
 * Lives in its own import-free module to avoid circular imports: services
 * (portfolio, agent, analysis) import the caches, while gateway.module
 * imports those services' modules.
 */
export const caches = {
  analysis: new LruTtlCache("analysis", 50),
  agent: new LruTtlCache("agent", 50),
  rag: new LruTtlCache("rag", 50),
  embeddings: new LruTtlCache("embeddings", 200),
  portfolio: new LruTtlCache("portfolio", 10),
  quote: new LruTtlCache("quote", 50),
  /** Task 5: scenario snapshots, simulated results, interpretations, explanations. */
  scenario: new LruTtlCache("scenario", 50),
};

/** Singleflight coalescer shared by analysis and agent paths. */
export const coalescer = new Coalescer();
