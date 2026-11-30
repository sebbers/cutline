/**
 * A min/max pyramid over the peaks, so any bucket range's min and max costs O(log range)
 * instead of O(range). Level 0 is the file's own pairs (not copied); level k + 1 halves
 * level k, element j covering level-k elements 2j and 2j + 1 (just 2j for an odd last one).
 * So level k element j covers buckets `[j·2^k, min((j+1)·2^k, count))`.
 *
 * Memory: the levels above 0 add up to at most the size of level 0.
 */
import type { Peaks } from "./peaks";

export interface Pyramid {
  readonly bucketMs: number;
  readonly count: number;
  readonly decodedMs: number;
  /** `levels[k]` holds `ceil(count / 2^k)` min/max pairs, interleaved like the file. */
  readonly levels: readonly Int16Array[];
}

export function buildPyramid(peaks: Peaks): Pyramid {
  const levels: Int16Array[] = [peaks.pairs];
  let prev = peaks.pairs;
  let n = peaks.count;
  while (n > 1) {
    const m = (n + 1) >>> 1;
    const next = new Int16Array(m * 2);
    for (let j = 0; j < m; j += 1) {
      const a = 4 * j;
      let lo = prev[a] as number;
      let hi = prev[a + 1] as number;
      if (2 * j + 1 < n) {
        const b = prev[a + 2] as number;
        const c = prev[a + 3] as number;
        if (b < lo) lo = b;
        if (c > hi) hi = c;
      }
      next[2 * j] = lo;
      next[2 * j + 1] = hi;
    }
    levels.push(next);
    prev = next;
    n = m;
  }
  return { bucketMs: peaks.bucketMs, count: peaks.count, decodedMs: peaks.decodedMs, levels };
}

/**
 * Min and max of buckets `[from, to)` (clamped to the file), written to `out[0]`, `out[1]`.
 * Returns false (and leaves `out` alone) for an empty range. Allocates nothing.
 *
 * The usual bottom-up segment-tree walk: at each level take the odd ends, then halve.
 */
export function rangeMinMax(pyramid: Pyramid, from: number, to: number, out: Int16Array | number[]): boolean {
  let lo = Math.max(0, Math.floor(from));
  let hi = Math.min(pyramid.count, Math.ceil(to));
  if (lo >= hi) return false;
  let min = 32767;
  let max = -32768;
  const { levels } = pyramid;
  for (let k = 0; lo < hi; k += 1) {
    const level = levels[k] as Int16Array;
    if (lo & 1) {
      const a = level[2 * lo] as number;
      const b = level[2 * lo + 1] as number;
      if (a < min) min = a;
      if (b > max) max = b;
      lo += 1;
    }
    if (hi & 1) {
      hi -= 1;
      const a = level[2 * hi] as number;
      const b = level[2 * hi + 1] as number;
      if (a < min) min = a;
      if (b > max) max = b;
    }
    lo >>>= 1;
    hi >>>= 1;
  }
  out[0] = min;
  out[1] = max;
  return true;
}
