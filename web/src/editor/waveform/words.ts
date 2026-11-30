/** Mapping between source time spans on the waveform and word ranges (no timeline maths). */
import type { TranscriptWord } from "../../api/types";
import type { Selection } from "../core/types";
import { wordIndexAtOrBefore } from "../core/words";

type TimedWord = Pick<TranscriptWord, "start_ms" | "end_ms">;

/**
 * The words a drag from `fromMs` to `toMs` covers: every word that overlaps the dragged
 * span, as `{ anchor, focus }` for `store.select` (anchor on the side the drag started, so
 * a right-to-left drag selects backwards). A drag that starts or ends in a gap covers the
 * words up to the gap; a drag entirely inside one gap covers none (null).
 */
export function wordsInDrag(words: readonly TimedWord[], fromMs: number, toMs: number): Selection | null {
  const a = Math.min(fromMs, toMs);
  const b = Math.max(fromMs, toMs);
  if (words.length === 0 || !(a < b)) return null;
  // First word ending after a: the word at or before a, unless it ends by a.
  let first = wordIndexAtOrBefore(words, a);
  if (first < 0 || (words[first] as TimedWord).end_ms <= a) first += 1;
  // Last word starting before b. start_ms is an integer, so "start < b" is "start <= ceil(b) - 1".
  const last = wordIndexAtOrBefore(words, Math.ceil(b) - 1);
  if (first > last || first >= words.length) return null;
  return fromMs <= toMs ? { anchor: first, focus: last } : { anchor: last, focus: first };
}

/** The source span of a selection: from its first word's start to its last word's end. */
export function selectionSpan(words: readonly TimedWord[], selection: Selection | null): readonly [number, number] | null {
  if (selection === null || words.length === 0) return null;
  const lo = words[Math.max(0, Math.min(selection.anchor, selection.focus))];
  const hi = words[Math.min(words.length - 1, Math.max(selection.anchor, selection.focus))];
  if (lo === undefined || hi === undefined) return null;
  return [lo.start_ms, hi.end_ms];
}
