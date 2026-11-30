/**
 * Edited time → source time, as pieces. Pure, with no drawing concerns; it belongs with the
 * timeline maths (web/src/timeline/timeline.ts) and moves there verbatim at the merge.
 */
import type { Timeline } from "../../timeline/timeline";

/** A stretch of the edit that plays one continuous stretch of the source. */
export interface EditedSourcePiece {
  /** Where it starts in edited time. */
  readonly editedStart: number;
  /** Where it starts in source time. */
  readonly sourceStart: number;
  /** Its length in ms (the same in both). */
  readonly length: number;
}

/**
 * The pieces of edited time `[editedStartMs, editedEndMs)`, clipped to it and to the edit,
 * in order. Consecutive pieces meet at a join (a cut between them in the source). The
 * bounds may be fractional (pixel columns); the pieces are then fractional too.
 */
export function editedSourcePieces(
  timeline: Pick<Timeline, "kept" | "offsets">,
  editedStartMs: number,
  editedEndMs: number,
): EditedSourcePiece[] {
  const { kept, offsets } = timeline;
  const out: EditedSourcePiece[] = [];
  if (!(editedEndMs > editedStartMs)) return out;
  // The last kept range starting at or before editedStartMs (binary search over offsets).
  let lo = 0;
  let hi = offsets.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if ((offsets[m] as number) <= editedStartMs) lo = m + 1;
    else hi = m;
  }
  for (let k = Math.max(0, lo - 1); k < kept.length; k += 1) {
    const off = offsets[k] as number;
    if (off >= editedEndMs) break;
    const [s, e] = kept[k] as readonly [number, number];
    const from = Math.max(editedStartMs, off);
    const to = Math.min(editedEndMs, off + (e - s));
    if (to > from) out.push({ editedStart: from, sourceStart: s + (from - off), length: to - from });
  }
  return out;
}
