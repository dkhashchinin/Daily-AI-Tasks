import { Module } from "@nestjs/common";
import { CoreModule } from "../config/core.module";
import { AgentModule } from "../agent/agent.module";
import { UserListsController } from "./userlists.controller";

@Module({
  imports: [CoreModule, AgentModule],
  controllers: [UserListsController],
})
export class UserListsModule {}
