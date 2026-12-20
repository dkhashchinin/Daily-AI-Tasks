/**
 * Per-model circuit breaker (task 4, section 10).
 *
 * CLOSED → OPEN after `failureThreshold` consecutive qualifying failures;
 * OPEN for `openMs`, then HALF_OPEN with a single probe; success closes the
 * circuit, a failure re-opens it. Failures that must NOT trip the breaker
 * (4xx request errors, budget/limit rejections) are simply not reported.
 */

export type CircuitState = "closed" | "open" | "half_open";

export class BreakerOpenError extends Error {
  readonly code = "AI_BREAKER_OPEN";
  constructor(readonly model: string, readonly retryAfterMs: number) {
    super(`Circuit breaker for model ${model} is OPEN. Retry in ${retryAfterMs} ms.`);
    this.name = "BreakerOpenError";
  }
}

export class CircuitBreaker {
  private state: CircuitState = "closed";
  private consecutiveFailures = 0;
  private openedAt = 0;
  private halfOpenProbeInFlight = false;
  private stateChanges = 0;
  private lastTransitionAt: string | null = null;

  constructor(
    readonly name: string,
    private readonly failureThreshold: number,
    private readonly openMs: number,
    private readonly halfOpenProbes: number,
  ) {}

  /**
   * Gate before a call. Throws BreakerOpenError while OPEN; in HALF_OPEN it
   * admits at most one probe at a time and rejects the rest until the probe
   * resolves (the probe then reports success/failure and re-gates).
   */
  admit(): void {
    if (this.state === "closed") return;
    if (this.state === "open") {
      const elapsed = Date.now() - this.openedAt;
      if (elapsed < this.openMs) {
        throw new BreakerOpenError(this.name, this.openMs - elapsed);
      }
      this.transition("half_open");
    }
    // half_open: single probe policy
    if (this.halfOpenProbeInFlight) {
      throw new BreakerOpenError(this.name, Math.max(this.openMs - (Date.now() - this.openedAt), 1_000));
    }
    this.halfOpenProbeInFlight = true;
  }

  /** Must be called after every admitted attempt completes. */
  reportSuccess(): void {
    this.halfOpenProbeInFlight = false;
    if (this.state !== "closed") this.transition("closed");
    this.consecutiveFailures = 0;
  }

  reportFailure(): void {
    this.halfOpenProbeInFlight = false;
    if (this.state === "half_open") {
      this.transition("open");
      return;
    }
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.transition("open");
    }
  }

  /** Force-close (used by tests and the recovery scenario). */
  reset(): void {
    this.halfOpenProbeInFlight = false;
    this.consecutiveFailures = 0;
    if (this.state !== "closed") this.transition("closed");
  }

  get currentState(): CircuitState {
    if (this.state === "open" && Date.now() - this.openedAt >= this.openMs) {
      return "half_open";
    }
    return this.state;
  }

  get currentFailures(): number {
    return this.consecutiveFailures;
  }

  private transition(next: CircuitState): void {
    if (this.state === next) return;
    this.state = next;
    this.stateChanges++;
    this.lastTransitionAt = new Date().toISOString();
    if (next === "open") {
      this.openedAt = Date.now();
      this.consecutiveFailures = 0;
    }
  }

  stats(): {
    name: string;
    state: CircuitState;
    consecutiveFailures: number;
    failureThreshold: number;
    openMs: number;
    stateChanges: number;
    lastTransitionAt: string | null;
  } {
    return {
      name: this.name,
      state: this.currentState,
      consecutiveFailures: this.consecutiveFailures,
      failureThreshold: this.failureThreshold,
      openMs: this.openMs,
      stateChanges: this.stateChanges,
      lastTransitionAt: this.lastTransitionAt,
    };
  }
}
