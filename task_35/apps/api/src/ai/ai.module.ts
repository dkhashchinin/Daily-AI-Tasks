import { Module } from "@nestjs/common";
import { CoreModule } from "../config/core.module";
import { PortfolioModule } from "../portfolio/portfolio.module";
import { AiAnalysisService } from "./analysis.service";
import { AiController } from "./analysis.controller";
import { OpenAiCompatibleProvider } from "./openai-compatible.provider";
import { AI_PROVIDER } from "./ai.types";

@Module({
  imports: [CoreModule, PortfolioModule],
  controllers: [AiController],
  providers: [
    AiAnalysisService,
    {
      provide: AI_PROVIDER,
      useClass: OpenAiCompatibleProvider,
    },
  ],
})
export class AiModule {}
