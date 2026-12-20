import { Injectable, Logger, LoggerService } from "@nestjs/common";
import { getRequestId } from "./request-context";

type Level = "info" | "warn" | "error";

interface LogRecord {
  level: Level;
  time: string;
  requestId?: string;
  context?: string;
  message: string;
  stack?: string;
  [key: string]: unknown;
}

function emit(record: LogRecord): void {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

/**
 * Minimal structured JSON logger. Never logs request bodies or env values,
 * so AI keys and broker tokens cannot leak into logs.
 */
@Injectable()
export class StructuredLogger implements LoggerService {
  private readonly nestLogger = new Logger("Bootstrap");

  log(message: unknown, context?: string): void {
    this.write("info", message, context);
  }

  warn(message: unknown, context?: string): void {
    this.write("warn", message, context);
  }

  error(message: unknown, trace?: string, context?: string): void {
    this.write("error", message, context, trace);
  }

  write(level: Level, message: unknown, context?: string, trace?: string): void {
    const record: LogRecord = {
      level,
      time: new Date().toISOString(),
      requestId: getRequestId(),
      message: typeof message === "string" ? message : JSON.stringify(message),
    };
    if (context) record.context = context;
    if (trace) record.stack = trace;
    emit(record);
  }
}
