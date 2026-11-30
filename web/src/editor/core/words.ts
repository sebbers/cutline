/** Word lookups by time (binary search over word start times; no timeline maths). */
import type { TranscriptWord } from "../../api/types";

/**
 * The word being spoken at source time `ms`: the last word starting at or before `ms`, if
 * `ms` is before its end; else -1 (silence). Words are sorted and never overlap.
 */
export function wordIndexAt(words: readonly Pick<TranscriptWord, "start_ms" | "end_ms">[], ms: number): number {
  const i = wordIndexAtOrBefore(words, ms);
  return i >= 0 && ms < (words[i] as Pick<TranscriptWord, "end_ms">).end_ms ? i : -1;
}

/** The last word starting at or before `ms`, or -1. For mapping a drag on the waveform to words. */
export function wordIndexAtOrBefore(words: readonly Pick<TranscriptWord, "start_ms">[], ms: number): number {
  let lo = 0;
  let hi = words.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if ((words[m] as Pick<TranscriptWord, "start_ms">).start_ms <= ms) lo = m + 1;
    else hi = m;
  }
  return lo - 1;
}
