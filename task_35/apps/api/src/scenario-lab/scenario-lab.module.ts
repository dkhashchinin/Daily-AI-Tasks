import { Module } from "@nestjs/common";
import { CoreModule } from "../config/core.module";
import { PortfolioModule } from "../portfolio/portfolio.module";
import { ScenarioLabController } from "./scenario-lab.controller";
import { ScenarioExplanationService } from "./explanation.service";
import { ScenarioInterpretationService } from "./interpretation.service";
import { SavedScenariosService } from "./scenarios.service";
import { ScenarioSimulationService } from "./simulation.service";
import { ScenarioSnapshotService } from "./snapshot.service";
import { ScenarioStrategyService } from "./strategy.service";
import { ScenarioVulnerabilityService } from "./vulnerability.service";
import { GatewayScenarioAiProvider } from "./scenario-ai.provider";
import { SCENARIO_AI_PROVIDER } from "./scenario-ai";

/**
 * Task 5: Scenario Lab module. PrismaModule / GatewayModule / TelemetryModule
 * are global; CoreModule and PortfolioModule provide config/logging and the
 * portfolio source.
 */
@Module({
  imports: [CoreModule, PortfolioModule],
  controllers: [ScenarioLabController],
  providers: [
    ScenarioSnapshotService,
    ScenarioStrategyService,
    ScenarioSimulationService,
    ScenarioInterpretationService,
    ScenarioExplanationService,
    ScenarioVulnerabilityService,
    SavedScenariosService,
    { provide: SCENARIO_AI_PROVIDER, useClass: GatewayScenarioAiProvider },
  ],
  exports: [ScenarioSnapshotService, ScenarioSimulationService],
})
export class ScenarioLabModule {}
