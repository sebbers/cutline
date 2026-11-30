/**
 * Cutting and restoring ONE pause from its marker, through the store's `cutPause(gap)` and
 * `restorePause(gap)` (each one undo step). A marker can't be toggled only when the pause
 * lies inside cut words: restoring the words brings it back.
 */
import type { EditorStore } from "../core/store";
import type { Cut } from "../core/types";

/** Gaps that hold a pause cut. */
export function pauseCutGaps(cuts: readonly Cut[]): ReadonlySet<number> {
  const gaps = new Set<number>();
  for (const c of cuts) if (c.kind === "pause") gaps.add(c.gap);
  return gaps;
}

export type PauseState = "kept" | "cut" | "in-word-cut";

/** How gap g (between words g-1 and g) is shown. */
export function pauseState(gap: number, cutMask: Uint8Array, pauseCut: ReadonlySet<number>): PauseState {
  if (cutMask[gap - 1] === 1 && cutMask[gap] === 1) return "in-word-cut";
  return pauseCut.has(gap) ? "cut" : "kept";
}

export type PauseAction = "cut" | "restore";

/** What clicking gap g's marker would do, or null when it can't, from the view's data. */
export function pauseActionFor(gap: number, cutMask: Uint8Array, pauseCut: ReadonlySet<number>): PauseAction | null {
  const state = pauseState(gap, cutMask, pauseCut);
  if (state === "in-word-cut") return null;
  return state === "cut" ? "restore" : "cut";
}

/** Why a marker can't be toggled (for its tooltip and the P key's status message). */
export const PAUSE_IN_CUT_WORDS = "This pause is inside cut words";

/** What clicking the marker would do, or null when it can't. */
export function pauseAction(store: EditorStore, gap: number): PauseAction | null {
  const { cutMask, cuts } = store.getState();
  return pauseActionFor(gap, cutMask, pauseCutGaps(cuts));
}

/** Toggle the cut of the pause in gap g. True if the cuts changed. */
export function togglePause(store: EditorStore, gap: number): boolean {
  const action = pauseAction(store, gap);
  if (action === null) return false;
  return action === "cut" ? store.cutPause(gap) : store.restorePause(gap);
}
