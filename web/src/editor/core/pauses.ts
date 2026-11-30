/**
 * Pause shortening: the pause cuts that shorten every gap longer than `minGapMs` to about
 * `minGapMs`. Pure, so the toolbar preview and Phase 4's tools can share it.
 *
 * - A gap between two words longer than N keeps floor(N/2) after the earlier word and the
 *   rest of N before the later word; the middle is cut.
 * - The leading silence (gap 0) keeps floor(N/2) before the first word, and the trailing
 *   silence (gap n) keeps floor(N/2) after the last word; the media edge side is cut.
 * - Gap bounds come from the timeline module (`gapBounds`), and the caller passes the result
 *   through `normalizeCuts`, which clamps each cut to the padded interior of its gap. So a
 *   threshold below 2 x padding still keeps the padding next to every word.
 * - With no words there are no pauses to shorten.
 */
import type { PauseCut } from "../../api/types";
import { gapBounds, type TimelineWord } from "../../timeline/timeline";

export function findPauseCuts(words: readonly TimelineWord[], durationMs: number, minGapMs: number): PauseCut[] {
  const n = words.length;
  if (n === 0) return [];
  const threshold = Math.max(0, Math.floor(minGapMs));
  const half = Math.floor(threshold / 2);
  const cuts: PauseCut[] = [];
  for (let g = 0; g <= n; g += 1) {
    const [start, end] = gapBounds(words, durationMs, g);
    if (end - start <= threshold) continue;
    const a = g === 0 ? 0 : start + half;
    const b = g === 0 ? end - half : g === n ? end : end - (threshold - half);
    if (a < b) cuts.push({ kind: "pause", gap: g, start_ms: a, end_ms: b });
  }
  return cuts;
}
