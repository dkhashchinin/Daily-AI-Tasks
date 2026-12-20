import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, UseGuards } from "@nestjs/common";
import {
  ScenarioCompareRequestSchema,
  ScenarioCreateRequestSchema,
  ScenarioExplainRequestSchema,
  ScenarioInterpretRequestSchema,
  ScenarioSimulateRequestSchema,
  type ScenarioCreateRequest,
  type ScenarioExplainRequest,
  type ScenarioSimulateRequest,
} from "@investai/contracts";
import { ApiException } from "../common/api-exception";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { AiRateLimitGuard } from "../common/rate-limit.guard";
import { ScenarioExplanationService } from "./explanation.service";
import { ScenarioInterpretationService } from "./interpretation.service";
import { SavedScenariosService } from "./scenarios.service";
import { ScenarioSimulationService } from "./simulation.service";
import { ScenarioSnapshotService } from "./snapshot.service";
import { ScenarioVulnerabilityService } from "./vulnerability.service";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Scenario Lab controller (task 5 §12): AI interpretation/explanation are
 * rate-limited like other AI endpoints; deterministic endpoints are not.
 */
@Controller("scenario-lab")
export class ScenarioLabController {
  constructor(
    private readonly interpretations: ScenarioInterpretationService,
    private readonly simulations: ScenarioSimulationService,
    private readonly explanations: ScenarioExplanationService,
    private readonly vulnerabilityService: ScenarioVulnerabilityService,
    private readonly savedScenarios: SavedScenariosService,
    private readonly snapshots: ScenarioSnapshotService,
  ) {}

  @Post("interpret")
  @HttpCode(HttpStatus.OK)
  @UseGuards(AiRateLimitGuard)
  interpret(@Body(new ZodValidationPipe(ScenarioInterpretRequestSchema)) body: unknown) {
    const request = body as { text: string };
    return this.interpretations.interpret(request.text);
  }

  @Post("simulate")
  @HttpCode(HttpStatus.OK)
  async simulate(@Body(new ZodValidationPipe(ScenarioSimulateRequestSchema)) body: unknown) {
    const request = body as ScenarioSimulateRequest;
    const fresh = await this.snapshots.current();
    let snapshot = fresh;
    let snapshotRefreshed = false;
    if (request.snapshotId) {
      const stored = this.snapshots.getById(request.snapshotId);
      if (stored) {
        snapshot = stored;
      } else {
        snapshotRefreshed = true;
      }
    }
    const result = await this.simulations.simulate(snapshot, request.parameters);
    return {
      requestId: `scsim_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      snapshot,
      result,
      ...(snapshotRefreshed ? { snapshotRefreshed: true } : {}),
    };
  }

  @Post("explain")
  @HttpCode(HttpStatus.OK)
  @UseGuards(AiRateLimitGuard)
  async explain(@Body(new ZodValidationPipe(ScenarioExplainRequestSchema)) body: unknown) {
    const request = body as ScenarioExplainRequest;
    if (request.scenarioId) {
      const detail = await this.savedScenarios.detail(request.scenarioId);
      return this.explanations.explainSaved({
        snapshot: detail.snapshot,
        parameters: detail.scenario.parameters,
        result: detail.result,
        snapshotRefreshed: false,
      });
    }
    return this.explanations.explain({
      snapshotId: request.snapshotId,
      parameters: request.parameters,
    });
  }

  @Get("vulnerabilities")
  vulnerabilities() {
    return this.vulnerabilityService.vulnerabilities();
  }

  @Post("scenarios")
  @HttpCode(HttpStatus.CREATED)
  createScenario(@Body(new ZodValidationPipe(ScenarioCreateRequestSchema)) body: unknown) {
    return this.savedScenarios.create(body as ScenarioCreateRequest);
  }

  @Get("scenarios")
  listScenarios() {
    return this.savedScenarios.list();
  }

  @Get("scenarios/:id")
  scenarioDetail(@Param("id") id: string) {
    this.assertUuid(id);
    return this.savedScenarios.detail(id);
  }

  @Delete("scenarios/:id")
  @HttpCode(HttpStatus.OK)
  deleteScenario(@Param("id") id: string) {
    this.assertUuid(id);
    return this.savedScenarios.remove(id);
  }

  @Post("compare")
  @HttpCode(HttpStatus.OK)
  compare(@Body(new ZodValidationPipe(ScenarioCompareRequestSchema)) body: unknown) {
    const request = body as { scenarioIds: string[] };
    return this.savedScenarios.compare(request.scenarioIds);
  }

  private assertUuid(id: string): void {
    if (!UUID_RE.test(id)) {
      throw new ApiException("SCENARIO_NOT_FOUND", "Сохранённый сценарий не найден.", 404);
    }
  }
}
