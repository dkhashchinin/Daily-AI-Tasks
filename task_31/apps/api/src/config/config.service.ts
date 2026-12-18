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
  AI_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().default(1200),
  AI_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
  AI_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  BROKER_MODE: z.enum(["mock", "sandbox", "live"]).default("mock"),
  T_INVEST_TOKEN: z.string().default(""),
  T_INVEST_API_BASE_URL: z.string().default("https://invest-public-api.tinkoff.ru/rest/"),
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

  get isProduction(): boolean {
    return this.env.NODE_ENV === "production";
  }
}
