type Level = "debug" | "info" | "warn" | "error";

const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export class Logger {
  constructor(private readonly min: Level = "info") {}

  private write(level: Level, context: string, message: string, extra?: unknown): void {
    if (ORDER[level] < ORDER[this.min]) return;
    const line: Record<string, unknown> = {
      level,
      time: new Date().toISOString(),
      message,
      context,
    };
    if (extra !== undefined) line.detail = extra;
    // One JSON object per line: works with json-file docker log rotation.
    process.stdout.write(`${JSON.stringify(line)}\n`);
  }

  debug(context: string, message: string, extra?: unknown): void {
    this.write("debug", context, message, extra);
  }

  info(context: string, message: string, extra?: unknown): void {
    this.write("info", context, message, extra);
  }

  warn(context: string, message: string, extra?: unknown): void {
    this.write("warn", context, message, extra);
  }

  error(context: string, message: string, extra?: unknown): void {
    this.write("error", context, message, extra);
  }
}
