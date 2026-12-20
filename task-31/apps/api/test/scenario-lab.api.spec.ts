import { Test } from "@nestjs/testing";
import { INestApplication } from "@nestjs/common";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../src/app.module";
import { configureApiApp } from "../src/create-app";
import { PrismaService } from "../src/prisma/prisma.service";
import {
  SCENARIO_AI_PROVIDER,
  type ScenarioAiCompletion,
  type ScenarioAiProvider,
} from "../src/scenario-lab/scenario-ai";
import { caches } from "../src/gateway/caches";

const AI_USAGE = { promptTokens: 120, completionTokens: 60, totalTokens: 180 };

function completion(content: string): ScenarioAiCompletion {
  return { content, model: "mock-scenario-model", usage: AI_USAGE, latencyMs: 33 };
}

function makeAiMock(overrides?: {
  interpret?: ScenarioAiProvider["interpret"];
  explain?: ScenarioAiProvider["explain"];
}): ScenarioAiProvider {
  return {
    interpret:
      overrides?.interpret ??
      (async ({ text }) =>
        completion(
          JSON.stringify({
            status: "ready",
            shocks: [
              {
                target: text.toLowerCase().includes("нефтегаз")
                  ? { type: "sector", sector: "Нефть и газ" }
                  : { type: "position", ticker: "SBER" },
                shockPercent: -20,
              },
            ],
            notes: ["Распознал один шок."],
          }),
        )),
    explain:
      overrides?.explain ??
      (async () =>
        completion(
          JSON.stringify({ text: "Если Сбер упадёт на 20%, портфель потеряет около 6,45%." }),
        )),
  };
}

interface SavedRow {
  id: string;
  userId: string;
  title: string;
  parametersJson: string;
  sourceText: string | null;
  snapshotId: string;
  snapshotJson: string;
  dataMode: string;
  baseValueMinor: number;
  simulatedValueMinor: number;
  percentChange: number | null;
  createdAt: Date;
  updatedAt: Date;
}

/** In-memory SavedScenario store (no local Postgres in unit CI). */
function makePrismaFake() {
  const rows = new Map<string, SavedRow>();
  let seq = 0;
  return {
    databaseConfigured: false,
    savedScenario: {
      async create({ data }: { data: Omit<SavedRow, "id" | "createdAt" | "updatedAt"> }) {
        const id = `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
        const now = new Date();
        const row: SavedRow = { ...data, id, createdAt: now, updatedAt: now };
        rows.set(id, row);
        return { ...row };
      },
      async findMany({ where }: { where?: { userId?: string } } = {}) {
        return [...rows.values()].filter((r) => !where?.userId || r.userId === where.userId);
      },
      async findFirst({ where }: { where: { id: string; userId?: string } }) {
        const row = rows.get(where.id);
        if (!row) return null;
        if (where.userId && row.userId !== where.userId) return null;
        return { ...row };
      },
      async deleteMany({ where }: { where: { id: string; userId?: string } }) {
        const row = rows.get(where.id);
        if (!row || (where.userId && row.userId !== where.userId)) return { count: 0 };
        rows.delete(where.id);
        return { count: 1 };
      },
    },
  };
}

let app: INestApplication;

async function buildApp(ai: ScenarioAiProvider): Promise<INestApplication> {
  const prismaFake = makePrismaFake();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(SCENARIO_AI_PROVIDER)
    .useValue(ai)
    .overrideProvider(PrismaService)
    .useValue(prismaFake)
    .compile();
  const built = moduleRef.createNestApplication();
  configureApiApp(built);
  await built.init();
  return built;
}

beforeAll(async () => {
  process.env.AI_RATE_LIMIT_MAX = "100";
  process.env.MONITORING_API_SECRET = "test-secret";
  process.env.KB_DOCS_DIR = "../../docs/knowledge-base";
  caches.scenario.clear();
  app = await buildApp(makeAiMock());
});

afterAll(async () => {
  delete process.env.MONITORING_API_SECRET;
  await app.close();
});

async function pinnedSnapshotId(): Promise<string> {
  const res = await request(app.getHttpServer()).get("/api/v1/scenario-lab/vulnerabilities").expect(200);
  return res.body.snapshot.id as string;
}

describe("GET /api/v1/scenario-lab/vulnerabilities", () => {
  it("returns up to 3 proposals with previews from the demo portfolio", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/v1/scenario-lab/vulnerabilities")
      .expect(200);

    expect(res.body.proposals.length).toBeGreaterThanOrEqual(2);
    expect(res.body.proposals.length).toBeLessThanOrEqual(3);
    expect(res.body.snapshot.positions.length).toBe(10);

    const first = res.body.proposals[0];
    expect(first.kind).toBe("largest_position");
    expect(first.rationale).toContain("SBER");
    expect(first.preview.snapshotId).toBe(res.body.snapshot.id);
    expect(first.preview.percentChange).toBeLessThan(0);

    const kinds = res.body.proposals.map((p: { kind: string }) => p.kind);
    expect(kinds).toContain("largest_sector");
  });
});

describe("POST /api/v1/scenario-lab/simulate", () => {
  it("simulates a deterministic shock and attaches the strategy comparison", async () => {
    const res = await request(app.getHttpServer())
      .post("/api/v1/scenario-lab/simulate")
      .send({
        parameters: {
          shocks: [{ target: { type: "position", ticker: "SBER" }, shockPercent: -20 }],
          schemaVersion: 1,
        },
      })
      .expect(200);

    const result = res.body.result;
    expect(result.dataMode).toBe("mock");
    expect(result.percentChange).toBeLessThan(-6);
    expect(result.percentChange).toBeGreaterThan(-7);
    expect(result.positionResults[0].ticker).toBe("SBER");
    expect(result.positionResults[0].matchedBy).toBe("position");
    expect(result.strategyComparison).not.toBeNull();
    expect(result.strategyComparison.source).toBe("strategy_document");
    expect(result.strategyComparison.checks).toHaveLength(4);
    // Free money = cash + LQDT = 4.7% of the demo portfolio → the ≥5% limit
    // is violated already at baseline (legitimate engine result).
    const freeMoney = result.strategyComparison.checks[3];
    expect(freeMoney.status).toBe("violated");
    expect(res.body.snapshotRefreshed).toBeUndefined();

    const second = await request(app.getHttpServer())
      .post("/api/v1/scenario-lab/simulate")
      .send({
        parameters: {
          shocks: [{ target: { type: "position", ticker: "SBER" }, shockPercent: -20 }],
          schemaVersion: 1,
        },
        snapshotId: res.body.snapshot.id,
      })
      .expect(200);
    expect(second.body.snapshot.id).toBe(res.body.snapshot.id);
    expect(second.body.cached).toBeUndefined();
  });

  it("returns snapshotRefreshed when the pinned snapshot is unknown", async () => {
    const res = await request(app.getHttpServer())
      .post("/api/v1/scenario-lab/simulate")
      .send({
        parameters: {
          shocks: [{ target: { type: "position", ticker: "SBER" }, shockPercent: -10 }],
          schemaVersion: 1,
        },
        snapshotId: "snap_missing_snapshot_id",
      })
      .expect(200);
    expect(res.body.snapshotRefreshed).toBe(true);
  });

  it("validates the request body (400)", async () => {
    await request(app.getHttpServer())
      .post("/api/v1/scenario-lab/simulate")
      .send({ parameters: { shocks: [], schemaVersion: 1 } })
      .expect(400);
    await request(app.getHttpServer())
      .post("/api/v1/scenario-lab/simulate")
      .send({
        parameters: {
          shocks: [{ target: { type: "position" }, shockPercent: -10 }],
          schemaVersion: 1,
        },
      })
      .expect(400);
    await request(app.getHttpServer())
      .post("/api/v1/scenario-lab/simulate")
      .send({
        parameters: {
          shocks: [{ target: { type: "position", ticker: "SBER" }, shockPercent: -150 }],
          schemaVersion: 1,
        },
      })
      .expect(400);
  });
});

describe("POST /api/v1/scenario-lab/interpret", () => {
  it("turns text into validated parameters (ready)", async () => {
    caches.scenario.clear();
    const res = await request(app.getHttpServer())
      .post("/api/v1/scenario-lab/interpret")
      .send({ text: "Если Сбер упадёт на 20%" })
      .expect(200);

    const itp = res.body.interpretation;
    expect(itp.status).toBe("ready");
    expect(itp.cached).toBe(false);
    expect(itp.model).toBe("mock-scenario-model");
    expect(itp.parameters.shocks).toHaveLength(1);
    expect(itp.parameters.shocks[0].target).toMatchObject({ type: "position", ticker: "SBER" });
    expect(itp.parameters.shocks[0].shockPercent).toBe(-20);
    expect(itp.parameters.sourceText).toBe("Если Сбер упадёт на 20%");
    expect(itp.humanReadableItems[0].label).toContain("SBER");
    expect(itp.warnings.join(" ")).toContain("Распознал один шок");

    const again = await request(app.getHttpServer())
      .post("/api/v1/scenario-lab/interpret")
      .send({ text: "Если Сбер упадёт на 20%" })
      .expect(200);
    expect(again.body.interpretation.cached).toBe(true);
  });

  it("drops unknown targets into warnings and clamps out-of-range percents", async () => {
    caches.scenario.clear();
    const picky = await buildApp(
      makeAiMock({
        interpret: async () =>
          completion(
            JSON.stringify({
              status: "ready",
              shocks: [
                { target: { type: "position", ticker: "AAPL" }, shockPercent: -50 },
                { target: { type: "position", ticker: "GAZP" }, shockPercent: -250 },
                { target: { type: "sector", sector: "Космос" }, shockPercent: -10 },
                { target: { type: "position", ticker: "YDEX" }, shockPercent: 15 },
              ],
              notes: [],
            }),
          ),
      }),
    );
    try {
      const res = await request(picky.getHttpServer())
        .post("/api/v1/scenario-lab/interpret")
        .send({ text: "Если Apple, Газпром и космос рухнут, а Яндекс вырастет" })
        .expect(200);

      const itp = res.body.interpretation;
      expect(itp.status).toBe("ready");
      expect(itp.parameters.shocks).toHaveLength(2);
      expect(itp.parameters.shocks[0].shockPercent).toBe(-100);
      expect(itp.parameters.shocks[1].target).toMatchObject({ ticker: "YDEX" });
      expect(itp.warnings.length).toBeGreaterThanOrEqual(2);
    } finally {
      await picky.close();
    }
  });

  it("returns needs_clarification when nothing was recognized", async () => {
    caches.scenario.clear();
    const vague = await buildApp(
      makeAiMock({
        interpret: async () =>
          completion(
            JSON.stringify({
              status: "ready",
              shocks: [{ target: { type: "position", ticker: "AAPL" }, shockPercent: -10 }],
              notes: [],
            }),
          ),
      }),
    );
    try {
      const res = await request(vague.getHttpServer())
        .post("/api/v1/scenario-lab/interpret")
        .send({ text: "что-нибудь плохое произойдёт" })
        .expect(200);
      expect(res.body.interpretation.status).toBe("needs_clarification");
      expect(res.body.interpretation.parameters).toBeUndefined();
      expect(res.body.interpretation.clarificationQuestion).toBeTruthy();
    } finally {
      await vague.close();
    }
  });

  it("maps AI failure to 503 AI_UNAVAILABLE", async () => {
    caches.scenario.clear();
    const failing = await buildApp(
      makeAiMock({
        interpret: vi.fn(async () => {
          throw Object.assign(new Error("provider down"), { code: "AI_UNAVAILABLE" });
        }),
      }),
    );
    try {
      const res = await request(failing.getHttpServer())
        .post("/api/v1/scenario-lab/interpret")
        .send({ text: "Если Сбер упадёт на 20%" })
        .expect(503);
      expect(res.body.error).toBe("AI_UNAVAILABLE");
    } finally {
      await failing.close();
    }
  });

  it("maps invalid model JSON to 502 AI_INVALID_RESPONSE", async () => {
    caches.scenario.clear();
    const garbage = await buildApp(
      makeAiMock({ interpret: async () => completion("Никакого JSON здесь нет.") }),
    );
    try {
      const res = await request(garbage.getHttpServer())
        .post("/api/v1/scenario-lab/interpret")
        .send({ text: "Если Сбер упадёт на 20%" })
        .expect(502);
      expect(res.body.error).toBe("AI_INVALID_RESPONSE");
    } finally {
      await garbage.close();
    }
  });
});

describe("POST /api/v1/scenario-lab/explain", () => {
  it("returns the AI explanation when available", async () => {
    caches.scenario.clear();
    const snapshotId = await pinnedSnapshotId();
    const res = await request(app.getHttpServer())
      .post("/api/v1/scenario-lab/explain")
      .send({
        snapshotId,
        parameters: {
          shocks: [{ target: { type: "position", ticker: "SBER" }, shockPercent: -20 }],
          schemaVersion: 1,
        },
      })
      .expect(200);
    expect(res.body.explanation.fallback).toBe(false);
    expect(res.body.explanation.model).toBe("mock-scenario-model");
    expect(res.body.explanation.text).toContain("6,45%");
  });

  it("degrades to the deterministic fallback when AI fails (200, never 5xx)", async () => {
    caches.scenario.clear();
    const snapshotId = await pinnedSnapshotId();
    const failing = await buildApp(
      makeAiMock({
        explain: vi.fn(async () => {
          throw Object.assign(new Error("provider down"), { code: "AI_UNAVAILABLE" });
        }),
      }),
    );
    try {
      const res = await request(failing.getHttpServer())
        .post("/api/v1/scenario-lab/explain")
        .send({
          snapshotId,
          parameters: {
            shocks: [{ target: { type: "position", ticker: "SBER" }, shockPercent: -20 }],
            schemaVersion: 1,
          },
        })
        .expect(200);
      expect(res.body.explanation.fallback).toBe(true);
      expect(res.body.explanation.model).toBeNull();
      expect(res.body.explanation.text).toContain("Гипотетический сценарий");
      expect(res.body.explanation.text).toContain("SBER");
      expect(res.body.explanation.text).toContain("рекомендация");
    } finally {
      await failing.close();
    }
  });
});

describe("Saved scenarios CRUD + compare", () => {
  const ids: string[] = [];

  it("creates, lists, reads, compares and deletes scenarios", async () => {
    const create = (title: string, shockPercent: number, ticker: string) =>
      request(app.getHttpServer())
        .post("/api/v1/scenario-lab/scenarios")
        .send({
          title,
          parameters: {
            shocks: [{ target: { type: "position", ticker }, shockPercent }],
            schemaVersion: 1,
          },
          sourceText: `Если ${ticker} изменится на ${shockPercent}%`,
        });

    const first = await create("Сбер -20", -20, "SBER").expect(201);
    const second = await create("Сбер -30", -30, "SBER").expect(201);
    ids.push(first.body.scenario.id, second.body.scenario.id);

    expect(first.body.scenario.title).toBe("Сбер -20");
    expect(first.body.scenario.dataMode).toBe("mock");
    expect(first.body.scenario.percentChange).toBeLessThan(0);
    expect(first.body.scenario.baseValue.currency).toBe("RUB");
    expect(first.body.result.snapshotId).toBe(first.body.snapshot.id);

    const list = await request(app.getHttpServer()).get("/api/v1/scenario-lab/scenarios").expect(200);
    expect(list.body.items.length).toBeGreaterThanOrEqual(2);
    expect(list.body.items[0].staleSnapshot).toBe(false);

    const detail = await request(app.getHttpServer())
      .get(`/api/v1/scenario-lab/scenarios/${ids[0]}`)
      .expect(200);
    expect(detail.body.scenario.id).toBe(ids[0]);
    expect(detail.body.snapshot.positions.length).toBe(10);
    expect(detail.body.result.percentChange).toBeCloseTo(first.body.scenario.percentChange, 6);

    const compare = await request(app.getHttpServer())
      .post("/api/v1/scenario-lab/compare")
      .send({ scenarioIds: ids })
      .expect(200);
    expect(compare.body.sameSnapshot).toBe(true);
    expect(compare.body.rows).toHaveLength(2);
    expect(compare.body.rows[0].mainContributor).toContain("SBER");
    expect(compare.body.rows[1].percentChange).toBeLessThan(compare.body.rows[0].percentChange);

    await request(app.getHttpServer())
      .delete(`/api/v1/scenario-lab/scenarios/${ids[0]}`)
      .expect(200);
    await request(app.getHttpServer())
      .get(`/api/v1/scenario-lab/scenarios/${ids[0]}`)
      .expect(404);
  });

  it("returns 404 for an unknown scenario id", async () => {
    const res = await request(app.getHttpServer())
      .get("/api/v1/scenario-lab/scenarios/00000000-0000-4000-8000-000000000099")
      .expect(404);
    expect(res.body.error).toBe("SCENARIO_NOT_FOUND");
  });

  it("validates the compare request (2-3 uuids)", async () => {
    await request(app.getHttpServer())
      .post("/api/v1/scenario-lab/compare")
      .send({ scenarioIds: [ids[0]] })
      .expect(400);
    await request(app.getHttpServer())
      .post("/api/v1/scenario-lab/compare")
      .send({ scenarioIds: ["not-a-uuid", ids[0]] })
      .expect(400);
  });
});

describe("GET /internal/monitoring/scenario-lab", () => {
  it("exposes scenario stats when the monitoring secret is set", async () => {
    const res = await request(app.getHttpServer())
      .get("/internal/monitoring/scenario-lab")
      .set("X-Monitoring-Secret", "test-secret")
      .expect(200);
    expect(res.body).toHaveProperty("simulations");
    expect(res.body).toHaveProperty("interpretations");
    expect(res.body).toHaveProperty("explanations");
    expect(res.body).toHaveProperty("scenarioCache");
    expect(res.body.db.available).toBe(false);
  });
});
