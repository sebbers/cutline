/** Shared editor types. Cuts are the contract's WordCut / PauseCut, nothing more. */
import type { PauseCut, WordCut } from "../../api/types";

export type { Edit, Media, PauseCut, Transcript, TranscriptWord, WordCut } from "../../api/types";

export type Cut = WordCut | PauseCut;

/** A half-open range of word indices `[start, end)`. */
export interface WordRange {
  start: number;
  end: number;
}

/**
 * The selection: word indices, both inclusive. `anchor` is where it started (click), `focus`
 * where it ends (shift+click, drag, shift+arrow). `focus` may be before `anchor`.
 */
export interface Selection {
  readonly anchor: number;
  readonly focus: number;
}
