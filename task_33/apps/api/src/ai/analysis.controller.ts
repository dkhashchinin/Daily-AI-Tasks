import { Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from "@nestjs/common";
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
  analyzePortfolio(@Body(new ZodValidationPipe(PortfolioAnalysisRequestSchema)) body: unknown) {
    const request = body as { question?: string };
    return this.analysisService.analyze(request.question);
  }
}
