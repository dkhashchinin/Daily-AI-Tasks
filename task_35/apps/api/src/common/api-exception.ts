import { HttpException, HttpStatus } from "@nestjs/common";

/**
 * Application error carrying a machine-readable code that is exposed to
 * clients through the unified ApiErrorResponse format.
 */
export class ApiException extends HttpException {
  readonly details?: Record<string, unknown>;

  constructor(
    readonly code: string,
    message: string,
    httpStatus: HttpStatus,
    details?: Record<string, unknown>,
  ) {
    super(message, httpStatus);
    this.details = details;
  }
}
