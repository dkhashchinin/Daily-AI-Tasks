import { Body, Controller, HttpCode, HttpStatus, Param, Post, UseGuards } from "@nestjs/common";
import { AgentChatRequestSchema } from "@investai/contracts";
import { AgentService } from "./agent.service";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { AiRateLimitGuard } from "../common/rate-limit.guard";

@Controller("agent")
@UseGuards(AiRateLimitGuard)
export class AgentController {
  constructor(private readonly agentService: AgentService) {}

  @Post("chat")
  @HttpCode(HttpStatus.OK)
  chat(@Body(new ZodValidationPipe(AgentChatRequestSchema)) body: unknown) {
    const request = body as { message: string; sessionId?: string };
    return this.agentService.chat(request.message, request.sessionId);
  }

  /** Path matches agentActionConfirmPath(actionId). */
  @Post("actions/:id/confirm")
  @HttpCode(HttpStatus.OK)
  confirm(@Param("id") id: string) {
    return this.agentService.confirm(id);
  }

  /** Path matches agentActionCancelPath(actionId). */
  @Post("actions/:id/cancel")
  @HttpCode(HttpStatus.OK)
  cancel(@Param("id") id: string) {
    return this.agentService.cancel(id);
  }
}
