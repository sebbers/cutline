/** Which kept word is playing: pure helpers for the share page's synced transcript. */
import type { PublicWord } from "../api/client";

/**
 * The index of the word playing at `ms` (edited time): the last word that has started,
 * as long as `ms` is before the next word starts. -1 before the first word.
 */
export function wordAt(words: readonly PublicWord[], ms: number): number {
  let lo = 0;
  let hi = words.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const word = words[mid];
    if (word === undefined) break;
    if (word.start_ms <= ms) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/** The longest delay setTimeout takes (2^31 - 1 ms, about 24.8 days); longer ones fire at once. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Milliseconds until the refetch: `expiresAt` less a margin of 10% of the remaining time
 * (between 10 s and 5 min), at least 1 s, at most what setTimeout can wait.
 */
export function refetchDelayMs(expiresAt: string, now: number): number {
  const remaining = Date.parse(expiresAt) - now;
  if (Number.isNaN(remaining)) return 60_000;
  const margin = Math.min(5 * 60_000, Math.max(10_000, remaining * 0.1));
  return Math.min(MAX_TIMEOUT_MS, Math.max(1_000, remaining - margin));
}
