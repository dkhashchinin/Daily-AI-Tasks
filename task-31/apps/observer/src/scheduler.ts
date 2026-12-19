import type { Logger } from "./logger";
import type { ReportService } from "./reports";
import type { Weekday } from "./config";

const WEEKDAY_INDEX: Record<Weekday, number> = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 0 };

/**
 * Wall-clock time in the given IANA timezone, as {h, m, weekday(0=Sun)}.
 * Uses Intl.DateTimeFormat parts — no external tz dependency.
 */
export function zonedTime(now: Date, timezone: string): { hour: number; minute: number; weekday: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    weekday: "short",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return {
    hour: Number(get("hour")) % 24,
    minute: Number(get("minute")),
    weekday: weekday < 0 ? 0 : weekday,
  };
}

/**
 * Delay (ms) until the next occurrence of hh:mm in the timezone.
 * Accuracy is ~1 minute, which is enough for daily/weekly reports.
 */
export function delayUntilNext(
  now: Date,
  timezone: string,
  hhmm: string,
  weekday: number | null,
): number {
  const [h = 0, m = 0] = hhmm.split(":").map(Number);
  const cur = zonedTime(now, timezone);
  const minutesNow = cur.hour * 60 + cur.minute;
  const minutesTarget = h * 60 + m;
  let daysAhead = 0;
  if (weekday === null) {
    daysAhead = minutesTarget > minutesNow ? 0 : 1;
  } else {
    let delta = (weekday - cur.weekday + 7) % 7;
    if (delta === 0 && minutesTarget <= minutesNow) delta = 7;
    daysAhead = delta;
  }
  // DST-safe: recompute against a shifted wall clock in small steps.
  let candidate = now.getTime() + daysAhead * 86_400_000 + (minutesTarget - minutesNow) * 60_000;
  for (let i = 0; i < 3; i++) {
    const z = zonedTime(new Date(candidate), timezone);
    const drift = (z.hour * 60 + z.minute) - minutesTarget;
    if (drift === 0) break;
    candidate -= drift * 60_000;
  }
  return Math.max(60_000, candidate - now.getTime());
}

/**
 * Schedules the daily report (OBSERVER_DAILY_REPORT_TIME) and the weekly one
 * (OBSERVER_WEEKLY_REPORT_DAY at the same time +15 min).
 */
export class ReportScheduler {
  private dailyTimer?: NodeJS.Timeout;
  private weeklyTimer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly reports: ReportService,
    private readonly timezone: string,
    private readonly dailyTime: string,
    private readonly weeklyDay: Weekday,
    private readonly logger: Logger,
  ) {}

  start(): void {
    const armDaily = (): void => {
      if (this.stopped) return;
      const delay = delayUntilNext(new Date(), this.timezone, this.dailyTime, null);
      this.logger.info("scheduler", `daily report in ${Math.round(delay / 60_000)} min`);
      this.dailyTimer = setTimeout(() => {
        void this.send("daily");
        armDaily();
      }, delay);
      this.dailyTimer.unref();
    };
    const armWeekly = (): void => {
      if (this.stopped) return;
      const weeklyTime = offsetMinutes(this.dailyTime, 15);
      const delay = delayUntilNext(new Date(), this.timezone, weeklyTime, WEEKDAY_INDEX[this.weeklyDay]);
      this.logger.info("scheduler", `weekly report in ${Math.round(delay / 60_000)} min`);
      this.weeklyTimer = setTimeout(() => {
        void this.send("weekly");
        armWeekly();
      }, delay);
      this.weeklyTimer.unref();
    };
    armDaily();
    armWeekly();
  }

  async send(kind: "daily" | "weekly"): Promise<boolean> {
    try {
      const outcome = kind === "daily" ? await this.reports.report() : await this.reports.week();
      const text = (kind === "daily" ? "📋 Дневной отчёт InvestAI\n\n" : "📋 Недельный отчёт InvestAI\n\n") + (outcome.ok ? outcome.text : `Не удалось собрать отчёт: ${outcome.error}`);
      await this.reports.sendToReportChat(text);
      this.logger.info("scheduler", `${kind} report sent`);
      return true;
    } catch (err) {
      this.logger.error("scheduler", `${kind} report failed`, err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.dailyTimer) clearTimeout(this.dailyTimer);
    if (this.weeklyTimer) clearTimeout(this.weeklyTimer);
  }
}

function offsetMinutes(hhmm: string, deltaMinutes: number): string {
  const [h = 0, m = 0] = hhmm.split(":").map(Number);
  const total = h * 60 + m + deltaMinutes;
  const hh = Math.floor(total / 60) % 24;
  const mm = total % 60;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}
