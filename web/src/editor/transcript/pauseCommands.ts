/**
 * Cutting and restoring ONE pause from its marker.
 *
 * The core has `cutPauses(minGapMs)`, which replaces every pause cut, but no command for a
 * single gap. Track E has asked the foundation for `cutPause(gap)` and `restorePause(gap)`
 * (see README, "Core change requests"). Until they exist:
 * - restoring uses `restoreWords` over the two neighbouring words, which drops exactly the
 *   pause cut in that gap when neither neighbour is cut (so it changes nothing else);
 * - cutting a single pause is unavailable, and the marker says so.
 * When the store gains the two commands, they are used automatically.
 */
import type { EditorStore } from "../core/store";
import type { Cut } from "../core/types";

export interface PauseCommands {
  cutPause: (gap: number) => boolean;
  restorePause: (gap: number) => boolean;
}

export function hasPauseCommands(store: EditorStore): store is EditorStore & PauseCommands {
  const s = store as EditorStore & Partial<PauseCommands>;
  return typeof s.cutPause === "function" && typeof s.restorePause === "function";
}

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

/**
 * What clicking gap g's marker would do, or null when it can't, from the view's data.
 * `hasCommands`: the store has cutPause/restorePause.
 */
export function pauseActionFor(gap: number, cutMask: Uint8Array, pauseCut: ReadonlySet<number>, hasCommands: boolean): PauseAction | null {
  const state = pauseState(gap, cutMask, pauseCut);
  if (state === "in-word-cut") return null;
  if (hasCommands) return state === "cut" ? "restore" : "cut";
  // The restoreWords fallback is exact only when neither neighbour is cut.
  if (state === "cut") return cutMask[gap - 1] === 0 && cutMask[gap] === 0 ? "restore" : null;
  return null;
}

/** Why a marker can't be toggled (for its tooltip and the P key's status message). */
export function pauseBlockedReason(gap: number, cutMask: Uint8Array, pauseCut: ReadonlySet<number>): string {
  const state = pauseState(gap, cutMask, pauseCut);
  if (state === "in-word-cut") return "This pause is inside cut words";
  if (state === "cut") return "Restore the neighbouring word first to restore this pause";
  return "Cutting one pause isn’t available yet: use “Remove pauses” in the toolbar";
}

/** What clicking the marker would do, or null when it can't. */
export function pauseAction(store: EditorStore, gap: number): PauseAction | null {
  const { cutMask, cuts } = store.getState();
  return pauseActionFor(gap, cutMask, pauseCutGaps(cuts), hasPauseCommands(store));
}

/** Toggle the cut of the pause in gap g. True if the cuts changed. */
export function togglePause(store: EditorStore, gap: number): boolean {
  const action = pauseAction(store, gap);
  if (action === null) return false;
  if (hasPauseCommands(store)) return action === "cut" ? store.cutPause(gap) : store.restorePause(gap);
  return store.restoreWords({ start: gap - 1, end: gap + 1 });
}
