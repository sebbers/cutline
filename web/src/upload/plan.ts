/**
 * Pure pieces of the multipart upload: part planning, backoff, retry and progress.
 * No DOM and no network here, so every rule is unit-tested on its own.
 */

export const MB = 1024 * 1024;
/** S3 rejects parts under 5 MB, except the last one. */
export const MIN_PART_SIZE = 5 * MB;
export const DEFAULT_PART_SIZE = 8 * MB;
export const DEFAULT_CONCURRENCY = 4;
/** Retries after the first attempt, so a part gets at most 4 tries. */
export const DEFAULT_RETRIES = 3;

export interface PartPlan {
  /** 1-based, as S3 numbers parts. */
  partNumber: number;
  /** Byte offset of the first byte. */
  start: number;
  /** Byte offset one past the last byte. */
  end: number;
}

/**
 * Split `size` bytes into parts of `partSize` (the last one may be shorter).
 * An empty file still gets one (empty) part, since a multipart upload needs at least one.
 */
export function planParts(size: number, partSize: number): PartPlan[] {
  if (!Number.isInteger(size) || size < 0) throw new RangeError(`invalid size: ${size}`);
  if (!Number.isInteger(partSize) || partSize <= 0) throw new RangeError(`invalid part size: ${partSize}`);
  if (size === 0) return [{ partNumber: 1, start: 0, end: 0 }];
  const parts: PartPlan[] = [];
  for (let start = 0, n = 1; start < size; start += partSize, n += 1) {
    parts.push({ partNumber: n, start, end: Math.min(start + partSize, size) });
  }
  return parts;
}

export interface BackoffOptions {
  baseMs: number;
  maxMs: number;
  /** 0..1, the share of the delay that is randomised. */
  jitter: number;
}

export const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 500, maxMs: 8_000, jitter: 0.25 };

/**
 * Delay before retry number `retry` (1 for the first retry): base · 2^(retry-1), capped,
 * with up to `jitter` of it randomised downwards so parallel parts don't retry in step.
 */
export function backoffDelay(retry: number, options: BackoffOptions = DEFAULT_BACKOFF, random: () => number = Math.random): number {
  const exp = Math.min(options.maxMs, options.baseMs * 2 ** Math.max(0, retry - 1));
  return Math.round(exp * (1 - options.jitter * random()));
}

export function isAbortError(error: unknown): boolean {
  return (error instanceof DOMException || error instanceof Error) && error.name === "AbortError";
}

export function abortError(): DOMException {
  return new DOMException("The upload was cancelled.", "AbortError");
}

/** Resolve after `ms`, or reject with an AbortError as soon as `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RetryOptions {
  retries: number;
  backoff: BackoffOptions;
  signal?: AbortSignal;
  /** Return false to fail at once (e.g. a 4xx that a retry can't fix). */
  shouldRetry?: (error: unknown) => boolean;
  onRetry?: (retry: number, error: unknown, delayMs: number) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

/**
 * Run `attempt` until it succeeds, retrying up to `retries` times with backoff.
 * Never retries an abort; rethrows the last error once the retries run out.
 */
export async function withRetry<T>(attempt: (n: number) => Promise<T>, options: RetryOptions): Promise<T> {
  const wait = options.sleep ?? sleep;
  for (let n = 0; ; n += 1) {
    if (options.signal?.aborted) throw abortError();
    try {
      return await attempt(n);
    } catch (error) {
      if (isAbortError(error) || options.signal?.aborted) throw isAbortError(error) ? error : abortError();
      const retryable = options.shouldRetry?.(error) ?? true;
      if (!retryable || n >= options.retries) throw error;
      const delay = backoffDelay(n + 1, options.backoff, options.random);
      options.onRetry?.(n + 1, error, delay);
      await wait(delay, options.signal);
    }
  }
}

/**
 * Run `task` for every item with at most `limit` running at once. The first failure
 * aborts the rest (through the signal passed to each task) and is rethrown.
 */
export async function runPool<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, signal: AbortSignal) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const controller = new AbortController();
  const forward = () => {
    controller.abort();
  };
  signal?.addEventListener("abort", forward, { once: true });
  if (signal?.aborted) controller.abort();

  const results = new Array<R>(items.length);
  let next = 0;
  let failure: { error: unknown } | undefined;

  const worker = async () => {
    while (failure === undefined && !controller.signal.aborted && next < items.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await task(items[index] as T, controller.signal);
      } catch (error) {
        failure ??= { error };
        controller.abort();
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  } finally {
    signal?.removeEventListener("abort", forward);
  }
  if (failure !== undefined) throw failure.error;
  if (controller.signal.aborted) throw abortError();
  return results;
}

/**
 * Total progress across parts. Each part reports the bytes it has sent so far; a retry
 * resets that part to 0, so the total never counts a byte twice.
 */
export class ProgressTracker {
  private readonly loaded = new Map<number, number>();
  private sum = 0;

  constructor(readonly total: number) {}

  set(partNumber: number, bytes: number): void {
    const previous = this.loaded.get(partNumber) ?? 0;
    this.loaded.set(partNumber, bytes);
    this.sum += bytes - previous;
  }

  get bytes(): number {
    return this.sum;
  }

  /** 0..1; an empty file counts as done. */
  get fraction(): number {
    if (this.total <= 0) return 1;
    return Math.min(1, Math.max(0, this.sum / this.total));
  }
}
