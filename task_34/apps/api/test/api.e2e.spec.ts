import { Test } from "@nestjs/testing";
import { INestApplication } from "@nestjs/common";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module";
import { configureApiApp } from "../src/create-app";
import { caches } from "../src/gateway/caches";
import { AI_PROVIDER, AiError, type AiProvider } from "../src/ai/ai.types";

const VALID_MODEL_JSON = {
  overview: "Портфель умеренно диверсифицирован, крупнейшая позиция занимает заметную долю.",
  strengths: ["Есть денежная подушка", "Доходность портфеля положительна"],
  risks: ["Высокая доля одной акции"],
  concentration: ["Сбербанк — более 30% портфеля"],
  attention: ["Следить за концентрацией в финансовом секторе"],
  limitations: ["Анализ носит информационный характер и не является ИИР"],
};

function makeAiMock(completeAnalysis?: AiProvider["completeAnalysis"]): AiProvider {
  return {
    model: "mock-model",
    completeAnalysis:
      completeAnalysis ??
      (async () => ({
        content: JSON.stringify(VALID_MODEL_JSON),
        model: "mock-model",
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
        latencyMs: 42,
      })),
  };
}

let app: INestApplication;

async function buildApp(aiProvider: AiProvider): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(AI_PROVIDER)
    .useValue(aiProvider)
    .compile();

  const built = moduleRef.createNestApplication();
  configureApiApp(built);
  await built.init();
  return built;
}

beforeAll(async () => {
  process.env.AI_RATE_LIMIT_MAX = "100";
  app = await buildApp(makeAiMock());
});

afterAll(async () => {
  await app.close();
});

describe("GET /api/v1/health", () => {
  it("returns ok without calling the AI provider", async () => {
    const res = await request(app.getHttpServer()).get("/api/v1/health").expect(200);
    expect(res.body).toMatchObject({ status: "ok", service: "investai-api", dataMode: "mock" });
    expect(res.headers["x-request-id"]).toBeDefined();
  });
});

describe("GET /api/v1/portfolio", () => {
  it("returns a contract-valid portfolio with computed summary", async () => {
    const res = await request(app.getHttpServer()).get("/api/v1/portfolio").expect(200);

    expect(res.body.portfolio.isDemo).toBe(true);
    expect(res.body.dataMode).toBe("mock");
    expect(res.body.portfolio.positions.length).toBeGreaterThanOrEqual(5);

    const { summary } = res.body;
    expect(summary.totalValue.currency).toBe("RUB");
    expect(summary.positionsCount).toBe(res.body.portfolio.positions.length);

    const weightSum = summary.positions.reduce((s: number, p: { weightPercent: number }) => s + p.weightPercent, 0);
    expect(weightSum).toBeGreaterThan(99.9);
    expect(weightSum).toBeLessThan(100.1);

    const tickers = res.body.portfolio.positions.map((p: { ticker: string }) => p.ticker);
    expect(tickers).toContain("SBER");
    expect(tickers).toContain("SU26238RMFS4");

    const pl = summary.positions.map((p: { profitOrLoss: { amountMinor: number } }) => p.profitOrLoss.amountMinor);
    expect(pl.some((v: number) => v > 0)).toBe(true);
    expect(pl.some((v: number) => v < 0)).toBe(true);
  });
});

describe("POST /api/v1/ai/portfolio-analysis", () => {
  it("returns a validated analysis for the demo request", async () => {
    const res = await request(app.getHttpServer())
      .post("/api/v1/ai/portfolio-analysis")
      .send({
        question:
          "Проанализируй мой инвестиционный портфель: оцени диверсификацию, концентрацию рисков, сильные стороны и укажи, на что стоит обратить внимание",
      })
      .expect(200);

    expect(res.body.requestId).toBeDefined();
    expect(res.body.dataMode).toBe("mock");
    expect(res.body.model).toBe("mock-model");
    expect(typeof res.body.latencyMs).toBe("number");
    expect(res.body.usage).toEqual({ promptTokens: 100, completionTokens: 50, totalTokens: 150 });
    expect(res.body.analysis.overview).toContain("диверсифицирован");
    expect(res.body.analysis.limitations.join(" ")).toContain("ИИР");
  });

  it("rejects an invalid request with a unified 400 error", async () => {
    const res = await request(app.getHttpServer())
      .post("/api/v1/ai/portfolio-analysis")
      .send({ question: "hi" })
      .expect(400);

    expect(res.body.statusCode).toBe(400);
    expect(res.body.error).toBe("VALIDATION_ERROR");
    expect(res.body.requestId).toBeDefined();
  });

  it("maps AI provider failure to a unified 503 error", async () => {
    // Module-level caches persist across apps in this worker: the first test
    // cached the default-question analysis, so clear it to exercise the error path.
    caches.analysis.clear();
    const failing = await buildApp(
      makeAiMock(
        vi.fn(async () => {
          throw new AiError("AI_UNAVAILABLE", "provider down");
        }),
      ),
    );
    try {
      const res = await request(failing.getHttpServer()).post("/api/v1/ai/portfolio-analysis").send({}).expect(503);
      expect(res.body.error).toBe("AI_UNAVAILABLE");
      expect(res.body.statusCode).toBe(503);
    } finally {
      await failing.close();
    }
  });

  it("maps AI timeout to 504", async () => {
    caches.analysis.clear();
    const timingOut = await buildApp(
      makeAiMock(
        vi.fn(async () => {
          throw new AiError("AI_TIMEOUT", "timed out");
        }),
      ),
    );
    try {
      const res = await request(timingOut.getHttpServer()).post("/api/v1/ai/portfolio-analysis").send({}).expect(504);
      expect(res.body.error).toBe("AI_TIMEOUT");
    } finally {
      await timingOut.close();
    }
  });

  it("maps invalid model output to a unified 502 error", async () => {
    caches.analysis.clear();
    const garbage = await buildApp(
      makeAiMock(
        vi.fn(async () => ({
          content: "Извините, я не могу ответить JSON-ем.",
          model: "mock-model",
          usage: null,
          latencyMs: 10,
        })),
      ),
    );
    try {
      const res = await request(garbage.getHttpServer()).post("/api/v1/ai/portfolio-analysis").send({}).expect(502);
      expect(res.body.error).toBe("AI_INVALID_RESPONSE");
    } finally {
      await garbage.close();
    }
  });

  it("maps unconfigured AI to 503 AI_NOT_CONFIGURED", async () => {
    caches.analysis.clear();
    const unconfigured = await buildApp(
      makeAiMock(
        vi.fn(async () => {
          throw new AiError("AI_NOT_CONFIGURED", "not configured");
        }),
      ),
    );
    try {
      const res = await request(unconfigured.getHttpServer())
        .post("/api/v1/ai/portfolio-analysis")
        .send({})
        .expect(503);
      expect(res.body.error).toBe("AI_NOT_CONFIGURED");
    } finally {
      await unconfigured.close();
    }
  });

  it("rate-limits excessive AI requests with 429", async () => {
    caches.analysis.clear();
    // Task 4: the AI rate limit moved to per-user admission (AI_USER_REQUESTS_PER_MINUTE).
    process.env.AI_USER_REQUESTS_PER_MINUTE = "2";
    const limited = await buildApp(makeAiMock());
    try {
      await request(limited.getHttpServer()).post("/api/v1/ai/portfolio-analysis").send({}).expect(200);
      await request(limited.getHttpServer()).post("/api/v1/ai/portfolio-analysis").send({}).expect(200);
      const res = await request(limited.getHttpServer())
        .post("/api/v1/ai/portfolio-analysis")
        .send({})
        .expect(429);
      expect(res.body.error).toBe("RATE_LIMITED");
    } finally {
      process.env.AI_USER_REQUESTS_PER_MINUTE = "10";
      await limited.close();
    }
  });
});
