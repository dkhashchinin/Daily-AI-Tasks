import { Injectable, PipeTransform } from "@nestjs/common";
import type { ZodTypeAny } from "zod";
import { ApiException } from "./api-exception";
import { HttpStatus } from "@nestjs/common";

@Injectable()
export class ZodValidationPipe implements PipeTransform {
  constructor(private readonly schema: ZodTypeAny) {}

  transform(value: unknown): unknown {
    const result = this.schema.safeParse(value ?? {});
    if (!result.success) {
      throw new ApiException("VALIDATION_ERROR", "Некорректный формат запроса.", HttpStatus.BAD_REQUEST, {
        issues: result.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      });
    }
    return result.data;
  }
}
