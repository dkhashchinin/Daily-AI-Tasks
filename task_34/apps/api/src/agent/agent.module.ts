import { Module } from "@nestjs/common";
import { CoreModule } from "../config/core.module";
import { PortfolioModule } from "../portfolio/portfolio.module";
import { RagModule } from "../rag/rag.module";
import { AgentController } from "./agent.controller";
import { AgentService } from "./agent.service";
import { AgentLlmProvider } from "./agent-llm.provider";
import { ToolsRegistry } from "./tools/tools.registry";

@Module({
  imports: [CoreModule, PortfolioModule, RagModule],
  controllers: [AgentController],
  providers: [AgentService, AgentLlmProvider, ToolsRegistry],
  exports: [AgentService],
})
export class AgentModule {}
