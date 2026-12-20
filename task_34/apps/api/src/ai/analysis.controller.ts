import { Body, Controller, HttpCode, HttpStatus, Post, Query, UseGuards } from "@nestjs/common";
import { PortfolioAnalysisRequestSchema } from "@investai/contracts";
import { AiAnalysisService } from "./analysis.service";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { AiRateLimitGuard } from "../common/rate-limit.guard";

@Controller("ai")
export class AiController {
  constructor(private readonly analysisService: AiAnalysisService) {}

  @Post("portfolio-analysis")
  @HttpCode(HttpStatus.OK)
  @UseGuards(AiRateLimitGuard)
  analyzePortfolio(
    @Body(new ZodValidationPipe(PortfolioAnalysisRequestSchema)) body: unknown,
    @Query("refresh") refresh?: string,
  ) {
    const request = body as { question?: string };
    // Task 4 §4: refresh=true bypasses the cache READ (limits/budget still apply).
    const forceRefresh = refresh === "true" || refresh === "1";
    return this.analysisService.analyze(request.question, forceRefresh);
  }
}
