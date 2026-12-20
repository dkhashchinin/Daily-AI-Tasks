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
  /** Task 4 §11: position weight above which the auto-report warns about concentration. */
  PORTFOLIO_CONCENTRATION_THRESHOLD_PERCENT: z.coerce.number().min(0).max(100).default(30),
  /** RAG hits per search. */
  KNOWLEDGE_TOP_K: z.coerce.number().int().positive().default(5),
  /** Pending mutating action lifetime. */
  PENDING_ACTION_TTL_MS: z.coerce.number().int().positive().default(300_000),
  /** Task 5: directory with the knowledge-base documents (strategy source). */
  KB_DOCS_DIR: z.string().default("docs/knowledge-base"),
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

  // -------------------------------------------------------------------------
  // Task 4: AI Gateway — cost control, reliability, concurrency.
  // -------------------------------------------------------------------------

  /** ECONOMY route model (cheap, chat). Empty disables the ECONOMY route. */
  AI_ECONOMY_MODEL: z.string().default(""),
  /** FALLBACK route model (must support tool calling when used for agent).
   * Empty disables fallback. */
  AI_FALLBACK_MODEL: z.string().default(""),
  /** Task 5: dedicated model for Scenario Lab interpret/explain calls.
   * Empty falls back to the router (standard/economy by budget mode). */
  AI_SCENARIO_MODEL: z.string().default(""),

  /** Per-user request limits (sliding windows, in-memory). */
  AI_USER_REQUESTS_PER_MINUTE: z.coerce.number().int().positive().default(10),
  AI_USER_REQUESTS_PER_HOUR: z.coerce.number().int().positive().default(60),
  AI_USER_REQUESTS_PER_DAY: z.coerce.number().int().positive().default(150),
  AI_USER_MAX_CONCURRENT: z.coerce.number().int().positive().default(2),
  /** Server-side hard cap for one agent chat message (contract allows 4000). */
  AI_MAX_MESSAGE_LENGTH: z.coerce.number().int().positive().default(3000),
  /** Chat history messages sent to the model (task 4: trimmed 12 → 8). */
  AI_HISTORY_MESSAGE_LIMIT: z.coerce.number().int().positive().default(8),

  /** Gateway queue: max simultaneous model/embedding calls and queue depth. */
  AI_MAX_CONCURRENT_CALLS: z.coerce.number().int().positive().default(3),
  AI_MAX_QUEUE_SIZE: z.coerce.number().int().nonnegative().default(20),
  AI_QUEUE_WAIT_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),
  /** Observer-side concurrency guard (reported/enforced by the observer app). */
  AI_OBSERVER_MAX_CONCURRENT: z.coerce.number().int().positive().default(1),

  /** Timeout classes for outbound AI calls. */
  AI_SIMPLE_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  AI_COMPLEX_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  AI_EMBEDDINGS_TIMEOUT_MS: z.coerce.number().int().positive().default(8_000),
  /** Max retries per model call (attempt 1 + AI_MAX_RETRIES retries). */
  AI_MAX_RETRIES: z.coerce.number().int().nonnegative().default(2),

  /** Circuit breaker per model: failures before OPEN, OPEN duration, probes. */
  AI_BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().positive().default(5),
  AI_BREAKER_OPEN_MS: z.coerce.number().int().positive().default(30_000),
  AI_BREAKER_HALF_OPEN_PROBES: z.coerce.number().int().positive().default(1),

  /** Response cache TTLs (ms) and the bounded LRU capacity. */
  AI_CACHE_QUOTE_TTL_MS: z.coerce.number().int().positive().default(15_000),
  AI_CACHE_PORTFOLIO_TTL_MS: z.coerce.number().int().positive().default(30_000),
  AI_CACHE_ANALYSIS_TTL_MS: z.coerce.number().int().positive().default(600_000),
  AI_CACHE_AGENT_TTL_MS: z.coerce.number().int().positive().default(600_000),
  AI_CACHE_RAG_TTL_MS: z.coerce.number().int().positive().default(600_000),
  AI_CACHE_EMBEDDINGS_TTL_MS: z.coerce.number().int().positive().default(86_400_000),
  /** Task 5: interpret/explain result + snapshot cache TTL (ms). */
  AI_CACHE_SCENARIO_TTL_MS: z.coerce.number().int().positive().default(600_000),
  AI_CACHE_MAX_ENTRIES: z.coerce.number().int().positive().default(200),

  /** Daily AI spend budget in RUB. 0 disables the budget guard entirely. */
  AI_DAILY_BUDGET_RUB: z.coerce.number().min(0).default(100),
  /** Timezone used to compute the budget day (IANA name). */
  AI_BUDGET_TIMEZONE: z.string().default("Europe/Moscow"),
  /** Percent thresholds of the daily budget. */
  AI_BUDGET_WARNING_PERCENT: z.coerce.number().min(0).max(100).default(80),
  AI_BUDGET_ECONOMY_PERCENT: z.coerce.number().min(0).max(100).default(90),
  /** Conservative cost estimate for calls whose tariff is unknown. */
  AI_BUDGET_UNKNOWN_CALL_COST_RUB: z.coerce.number().min(0).default(1),

  /** DIRECT route toggle (deterministic backend answers without a model). */
  AI_DIRECT_ENABLED: z
    .string()
    .default("true")
    .transform((v) => v !== "false" && v !== "0"),

  /** Paid evaluation guard (task 4 §17): measurement scripts refuse to run
   * against a paid provider unless explicitly allowed. */
  ALLOW_PAID_EVALUATION: z
    .string()
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  /** Hard spend cap for one paid evaluation run. */
  EVALUATION_MAX_COST_RUB: z.coerce.number().min(0).default(20),
  /** Read-only path of the Day-33 baseline snapshot for compare-baseline. */
  BASELINE_REPORT_FILE: z.string().default("/app/reports/day-33-source/baseline.json"),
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
