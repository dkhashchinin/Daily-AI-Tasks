import { Module } from "@nestjs/common";
import { CoreModule } from "../config/core.module";
import { EmbeddingsProvider } from "./embeddings.provider";
import { RagService } from "./rag.service";

@Module({
  imports: [CoreModule],
  providers: [EmbeddingsProvider, RagService],
  exports: [EmbeddingsProvider, RagService],
})
export class RagModule {}
