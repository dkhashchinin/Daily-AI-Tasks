import { Module } from "@nestjs/common";
import { ConfigService } from "./config.service";
import { StructuredLogger } from "../common/logger";

@Module({
  providers: [ConfigService, StructuredLogger],
  exports: [ConfigService, StructuredLogger],
})
export class CoreModule {}
