/**
 * Bounded in-memory queue with a concurrency limit (task 4, section 9).
 *
 * Guarantees for one API instance:
 *  - at most `maxConcurrent` executions run at the same time;
 *  - at most `maxSize` waiters may queue; overflow throws QueueOverflowError;
 *  - a waiter that exceeds `waitTimeoutMs` throws QueueTimeoutError and frees
 *    its slot (no leaked waiters);
 *  - a caller that stops awaiting (client disconnect) still executes — the
 *    work item itself is never dropped mid-run.
 */

export class QueueOverflowError extends Error {
  readonly code = "AI_QUEUE_OVERFLOW";
  constructor(readonly queueSize: number) {
    super(`AI queue is full (${queueSize} waiting). Try again shortly.`);
    this.name = "QueueOverflowError";
  }
}

export class QueueTimeoutError extends Error {
  readonly code = "AI_QUEUE_TIMEOUT";
  constructor(readonly waitTimeoutMs: number, readonly waitedMs: number) {
    super(`AI queue wait exceeded ${waitTimeoutMs} ms (waited ${waitedMs} ms).`);
    this.name = "QueueTimeoutError";
  }
}

interface Waiter {
  id: number;
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  enqueuedAt: number;
}

export class BoundedQueue {
  private active = 0;
  private readonly waiters: Waiter[] = [];
  private waiterSeq = 0;
  private totalEnqueued = 0;
  private totalOverflow = 0;
  private totalTimeouts = 0;
  private lastWaitMs = 0;

  constructor(
    readonly name: string,
    private readonly maxConcurrent: number,
    private readonly maxSize: number,
    private readonly waitTimeoutMs: number,
  ) {}

  async run<T>(fn: () => Promise<T>, onWait?: (waitedMs: number) => void): Promise<T> {
    const release = await this.acquire(onWait);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private acquire(onWait?: (waitedMs: number) => void): Promise<() => void> {
    this.totalEnqueued++;
    if (this.active < this.maxConcurrent) {
      this.active++;
      if (onWait) onWait(0);
      return Promise.resolve(() => this.releaseSlot());
    }
    if (this.waiters.length >= this.maxSize) {
      this.totalOverflow++;
      throw new QueueOverflowError(this.maxSize);
    }
    return new Promise<() => void>((resolve, reject) => {
      const id = ++this.waiterSeq;
      const enqueuedAt = Date.now();
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.id === id);
        if (idx !== -1) {
          this.waiters.splice(idx, 1);
          this.totalTimeouts++;
          reject(new QueueTimeoutError(this.waitTimeoutMs, Date.now() - enqueuedAt));
        }
      }, this.waitTimeoutMs);
      this.waiters.push({
        id,
        enqueuedAt,
        timer,
        resolve: (releaseFn) => {
          clearTimeout(timer);
          const waited = Date.now() - enqueuedAt;
          this.lastWaitMs = waited;
          if (onWait) onWait(waited);
          // The slot is HANDED OVER by releaseSlot() (which does not
          // decrement `active` for handovers), so the waiter must not
          // increment it either — otherwise the running count drifts up.
          resolve(releaseFn);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });
  }

  private releaseSlot(): void {
    const next = this.waiters.shift();
    if (next) {
      next.resolve(() => this.releaseSlot());
    } else {
      this.active--;
    }
  }

  get depth(): number {
    return this.waiters.length;
  }

  get running(): number {
    return this.active;
  }

  get lastWaitTimeMs(): number {
    return this.lastWaitMs;
  }

  stats(): {
    name: string;
    running: number;
    depth: number;
    maxConcurrent: number;
    maxSize: number;
    totalEnqueued: number;
    totalOverflow: number;
    totalTimeouts: number;
    lastWaitMs: number;
  } {
    return {
      name: this.name,
      running: this.active,
      depth: this.waiters.length,
      maxConcurrent: this.maxConcurrent,
      maxSize: this.maxSize,
      totalEnqueued: this.totalEnqueued,
      totalOverflow: this.totalOverflow,
      totalTimeouts: this.totalTimeouts,
      lastWaitMs: this.lastWaitMs,
    };
  }
}
