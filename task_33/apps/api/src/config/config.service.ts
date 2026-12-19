import { z } from "zod";
import { Injectable } from "@nestjs/common";

export const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default("0.0.0.0"),
  PUBLIC_WEB_URL: z.string().default(""),
  AI_BASE_URL: z.string().default(""),
  AI_API_KEY: z.string().default(""),
  AI_MODEL: z.string().default(""),
  /** Agent model (assistant loop). Must support OpenAI-style tool calling. */
  AI_AGENT_MODEL: z.string().default("gpt-4.1-mini"),
  /** Embeddings model for RAG. */
  AI_EMBEDDINGS_MODEL: z.string().default("text-embedding-3-small"),
  /** Vector dimension; must match the pgvector column created by migrations. */
  EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().default(1536),
  AI_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().default(1200),
  AI_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
  AI_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  /** Max model<->tool iterations per agent chat turn. */
  AGENT_MAX_ITERATIONS: z.coerce.number().int().positive().default(5),
  /** Overall wall-clock budget for one agent chat turn. */
  AGENT_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  /** Minimum cosine similarity for RAG hits (0..1). */
  KNOWLEDGE_RELEVANCE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.3),
  /** RAG hits per search. */
  KNOWLEDGE_TOP_K: z.coerce.number().int().positive().default(5),
  /** Pending mutating action lifetime. */
  PENDING_ACTION_TTL_MS: z.coerce.number().int().positive().default(300_000),
  DATABASE_URL: z.string().default(""),
  BROKER_MODE: z.enum(["mock", "sandbox", "live"]).default("mock"),
  T_INVEST_TOKEN: z.string().default(""),
  T_INVEST_API_BASE_URL: z.string().default("https://invest-public-api.tinkoff.ru/rest/"),
  /**
   * Internal Monitoring API (task 3, section 4). Endpoints under
   * /internal/monitoring/* require the X-Monitoring-Secret header to equal
   * this value; empty disables the API entirely (secure default). The routes
   * are never proxied by Caddy.
   */
  MONITORING_API_SECRET: z.string().default(""),
  /** Prometheus HTTP API used by GET /internal/monitoring/server. */
  MONITORING_PROM_URL: z.string().default("http://prometheus:9090"),
  /**
   * Test failure mode (task 3, section 7). NEVER enable in production for
   * longer than a verification run: off | provider_unavailable | slow_tool |
   * tool_error.
   */
  AI_TEST_FAILURE_MODE: z
    .enum(["off", "provider_unavailable", "slow_tool", "tool_error"])
    .default("off"),
});

export type Env = z.infer<typeof EnvSchema>;

@Injectable()
export class ConfigService {
  readonly env: Env;

  constructor() {
    const parsed = EnvSchema.safeParse(process.env);
    if (!parsed.success) {
      const summary = parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ");
      throw new Error(`Invalid environment configuration: ${summary}`);
    }
    this.env = parsed.data;
  }

  get aiConfigured(): boolean {
    return Boolean(this.env.AI_BASE_URL && this.env.AI_API_KEY && this.env.AI_MODEL);
  }

  get agentConfigured(): boolean {
    return Boolean(this.env.AI_BASE_URL && this.env.AI_API_KEY && this.env.AI_AGENT_MODEL);
  }

  get isProduction(): boolean {
    return this.env.NODE_ENV === "production";
  }
}
