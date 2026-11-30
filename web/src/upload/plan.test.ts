import { describe, expect, it, vi } from "vitest";

import {
  MB,
  ProgressTracker,
  abortError,
  backoffDelay,
  isAbortError,
  planParts,
  runPool,
  sleep,
  withRetry,
} from "./plan";

describe("planParts", () => {
  it("splits into equal parts with a shorter last part", () => {
    const parts = planParts(20 * MB + 3, 8 * MB);
    expect(parts).toEqual([
      { partNumber: 1, start: 0, end: 8 * MB },
      { partNumber: 2, start: 8 * MB, end: 16 * MB },
      { partNumber: 3, start: 16 * MB, end: 20 * MB + 3 },
    ]);
  });

  it("gives one part when the file fits in one", () => {
    expect(planParts(10, 8 * MB)).toEqual([{ partNumber: 1, start: 0, end: 10 }]);
  });

  it("does not add an empty part when the size is an exact multiple", () => {
    const parts = planParts(16 * MB, 8 * MB);
    expect(parts).toHaveLength(2);
    expect(parts.at(-1)?.end).toBe(16 * MB);
  });

  it("covers every byte exactly once", () => {
    const size = 123_456_789;
    const parts = planParts(size, 8 * MB);
    let cursor = 0;
    for (const [i, p] of parts.entries()) {
      expect(p.partNumber).toBe(i + 1);
      expect(p.start).toBe(cursor);
      expect(p.end).toBeGreaterThan(p.start);
      cursor = p.end;
    }
    expect(cursor).toBe(size);
  });

  it("gives an empty file one empty part", () => {
    expect(planParts(0, 8 * MB)).toEqual([{ partNumber: 1, start: 0, end: 0 }]);
  });

  it("rejects invalid sizes", () => {
    expect(() => planParts(-1, 8)).toThrow(RangeError);
    expect(() => planParts(10, 0)).toThrow(RangeError);
    expect(() => planParts(1.5, 8)).toThrow(RangeError);
  });
});

describe("backoffDelay", () => {
  const opts = { baseMs: 500, maxMs: 4_000, jitter: 0.5 };

  it("doubles per retry without jitter", () => {
    const noJitter = () => 0;
    expect([1, 2, 3, 4].map((r) => backoffDelay(r, opts, noJitter))).toEqual([500, 1000, 2000, 4000]);
  });

  it("caps at maxMs", () => {
    expect(backoffDelay(10, opts, () => 0)).toBe(4_000);
  });

  it("jitters downwards by at most the jitter share", () => {
    expect(backoffDelay(1, opts, () => 1)).toBe(250);
    expect(backoffDelay(1, opts, () => 0.5)).toBe(375);
  });
});

describe("withRetry", () => {
  const backoff = { baseMs: 100, maxMs: 1_000, jitter: 0 };

  it("returns the first success and sleeps with backoff between attempts", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const result = await withRetry(
      () => {
        calls += 1;
        return calls < 3 ? Promise.reject(new Error("flaky")) : Promise.resolve("ok");
      },
      { retries: 3, backoff, sleep: (ms) => (sleeps.push(ms), Promise.resolve()) },
    );
    expect(result).toBe("ok");
    expect(calls).toBe(3);
    expect(sleeps).toEqual([100, 200]);
  });

  it("gives up after the retries run out and rethrows the last error", async () => {
    let calls = 0;
    const onRetry = vi.fn();
    await expect(
      withRetry(
        (n) => {
          calls += 1;
          return Promise.reject(new Error(`fail ${n}`));
        },
        { retries: 3, backoff, onRetry, sleep: () => Promise.resolve() },
      ),
    ).rejects.toThrow("fail 3");
    expect(calls).toBe(4);
    expect(onRetry.mock.calls.map((c) => c[0] as number)).toEqual([1, 2, 3]);
  });

  it("does not retry what shouldRetry rejects", async () => {
    let calls = 0;
    await expect(
      withRetry(
        () => {
          calls += 1;
          return Promise.reject(new Error("bad request"));
        },
        { retries: 3, backoff, shouldRetry: () => false, sleep: () => Promise.resolve() },
      ),
    ).rejects.toThrow("bad request");
    expect(calls).toBe(1);
  });

  it("never retries an abort", async () => {
    let calls = 0;
    await expect(
      withRetry(
        () => {
          calls += 1;
          return Promise.reject(abortError());
        },
        { retries: 3, backoff, sleep: () => Promise.resolve() },
      ),
    ).rejects.toSatisfy(isAbortError);
    expect(calls).toBe(1);
  });

  it("stops waiting when the signal aborts during the backoff", async () => {
    const controller = new AbortController();
    const promise = withRetry(
      () => {
        controller.abort();
        return Promise.reject(new Error("flaky"));
      },
      { retries: 3, backoff: { baseMs: 60_000, maxMs: 60_000, jitter: 0 }, signal: controller.signal },
    );
    await expect(promise).rejects.toSatisfy(isAbortError);
  });
});

describe("sleep", () => {
  it("rejects at once when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(sleep(10_000, controller.signal)).rejects.toSatisfy(isAbortError);
  });
});

describe("runPool", () => {
  it("never runs more than the limit at once and keeps result order", async () => {
    let running = 0;
    let peak = 0;
    const results = await runPool([1, 2, 3, 4, 5, 6, 7, 8, 9], 4, async (n) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, (10 - n) % 4));
      running -= 1;
      return n * 10;
    });
    expect(peak).toBe(4);
    expect(results).toEqual([10, 20, 30, 40, 50, 60, 70, 80, 90]);
  });

  it("aborts the other tasks and rethrows on the first failure", async () => {
    const aborted: number[] = [];
    const started: number[] = [];
    await expect(
      runPool([1, 2, 3, 4, 5, 6], 2, (n, signal) => {
        started.push(n);
        if (n === 1) return Promise.reject(new Error("part 1 failed"));
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => {
            aborted.push(n);
            reject(abortError());
          });
        });
      }),
    ).rejects.toThrow("part 1 failed");
    expect(started).toEqual([1, 2]);
    expect(aborted).toEqual([2]);
  });

  it("rejects with an AbortError when the outer signal aborts", async () => {
    const controller = new AbortController();
    const promise = runPool([1, 2, 3], 2, (_n, signal) => {
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => {
          reject(abortError());
        });
      });
    }, controller.signal);
    controller.abort();
    await expect(promise).rejects.toSatisfy(isAbortError);
  });
});

describe("ProgressTracker", () => {
  it("sums bytes across parts and resets a part on retry", () => {
    const t = new ProgressTracker(100);
    t.set(1, 40);
    t.set(2, 30);
    expect(t.bytes).toBe(70);
    t.set(2, 0); // part 2 retried
    expect(t.bytes).toBe(40);
    t.set(2, 60);
    expect(t.fraction).toBe(1);
  });

  it("treats an empty file as done", () => {
    expect(new ProgressTracker(0).fraction).toBe(1);
  });
});
