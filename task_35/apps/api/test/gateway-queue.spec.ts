import { describe, expect, it } from "vitest";
import { BoundedQueue, QueueOverflowError, QueueTimeoutError } from "../src/gateway/ai-queue";

describe("BoundedQueue", () => {
  it("enforces maxConcurrent and rejects overflow with QueueOverflowError", async () => {
    const queue = new BoundedQueue("test", 1, 1, 5_000);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = queue.run(async () => {
      await gate;
      return "first";
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(queue.running).toBe(1);
    const second = queue.run(async () => "second"); // occupies the only waiter slot
    await new Promise((r) => setTimeout(r, 5));
    await expect(queue.run(async () => "third")).rejects.toBeInstanceOf(QueueOverflowError);
    release();
    await expect(first).resolves.toBe("first");
    await expect(second).resolves.toBe("second");
    expect(queue.stats().totalOverflow).toBe(1);
  });

  it("serves waiters in FIFO order", async () => {
    const queue = new BoundedQueue("fifo", 1, 5, 5_000);
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const blocker = queue.run(async () => {
      await gate;
      return 0;
    });
    await new Promise((r) => setTimeout(r, 5));
    const waiters = ["a", "b", "c"].map((tag) =>
      queue.run(async () => {
        order.push(tag);
        return tag;
      }),
    );
    await new Promise((r) => setTimeout(r, 5));
    expect(queue.depth).toBe(3);
    release();
    await expect(Promise.all(waiters)).resolves.toEqual(["a", "b", "c"]);
    expect(order).toEqual(["a", "b", "c"]);
    await blocker;
    expect(queue.running).toBe(0);
  });

  it("times out a waiter past waitTimeoutMs and frees its slot", async () => {
    const queue = new BoundedQueue("timeout", 1, 1, 40);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const blocker = queue.run(async () => {
      await gate;
      return null;
    });
    await new Promise((r) => setTimeout(r, 5));
    const slow = queue.run(async () => "never");
    await expect(slow).rejects.toBeInstanceOf(QueueTimeoutError);
    // Slot freed: a new waiter fits again.
    const next = queue.run(async () => "next");
    release();
    await expect(next).resolves.toBe("next");
    await blocker;
    expect(queue.stats().totalTimeouts).toBe(1);
  });

  it("tracks queue stats", async () => {
    const queue = new BoundedQueue("stats", 2, 4, 1_000);
    await queue.run(async () => 1);
    await queue.run(async () => 2);
    const stats = queue.stats();
    expect(stats.name).toBe("stats");
    expect(stats.totalEnqueued).toBe(2);
    expect(stats.maxConcurrent).toBe(2);
    expect(stats.lastWaitMs).toBe(0);
  });
});
