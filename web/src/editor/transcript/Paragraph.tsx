/**
 * One paragraph block. Memoized with a comparator that looks only at this block's slice of
 * the cut mask, pause cuts, selection and expanded runs, so an edit re-renders just the
 * blocks it touches. Events are handled by delegation in TranscriptView (no handler props).
 */
import { memo, type ReactNode } from "react";

import type { TranscriptWord } from "../../api/types";
import { formatSeconds } from "../core/format";
import type { Block, Layout } from "./layout";
import { pauseActionFor, pauseBlockedReason, pauseState, type PauseAction, type PauseState } from "./pauseCommands";
import { countBlockRender } from "./renderStats";
import styles from "./TranscriptView.module.css";

export interface ParagraphProps {
  block: Block;
  words: readonly TranscriptWord[];
  layout: Layout;
  cutMask: Uint8Array;
  pauseCut: ReadonlySet<number>;
  /** The selection clipped to this block (inclusive), or -1/-1 when it misses the block. */
  selLo: number;
  selHi: number;
  /** The selection focus if it is in this block, else -1. */
  focus: number;
  hideCut: boolean;
  /** Word indices of cut runs the user expanded in hide-cut mode (a run shows if any of its words is here). */
  expanded: ReadonlySet<number>;
  /** False until the store can cut a single pause (see pauseCommands.ts). */
  canCutPause: boolean;
  wordId: (i: number) => string;
}

function sameMaskSlice(a: Uint8Array, b: Uint8Array, start: number, end: number): boolean {
  if (a === b) return true;
  for (let i = start; i < end; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function sameMembers(a: ReadonlySet<number>, b: ReadonlySet<number>, start: number, end: number): boolean {
  if (a === b) return true;
  for (const x of a) if (x >= start && x < end && !b.has(x)) return false;
  for (const x of b) if (x >= start && x < end && !a.has(x)) return false;
  return true;
}

function equal(p: ParagraphProps, q: ParagraphProps): boolean {
  const { start, end } = q.block;
  return (
    p.block === q.block &&
    p.words === q.words &&
    p.layout === q.layout &&
    p.selLo === q.selLo &&
    p.selHi === q.selHi &&
    p.focus === q.focus &&
    p.hideCut === q.hideCut &&
    p.canCutPause === q.canCutPause &&
    p.wordId === q.wordId &&
    sameMaskSlice(p.cutMask, q.cutMask, start, end) &&
    // Gap `start` sits in this block; it also depends on word start-1's cut state.
    p.cutMask[start - 1] === q.cutMask[start - 1] &&
    sameMembers(p.pauseCut, q.pauseCut, start, end) &&
    (!q.hideCut || sameMembers(p.expanded, q.expanded, start, end))
  );
}

interface PauseMarkerProps {
  gap: number;
  ms: number;
  state: PauseState;
  action: PauseAction | null;
  blocked: string;
}

function PauseMarker({ gap, ms, state, action, blocked }: PauseMarkerProps) {
  const label = formatSeconds(ms).replace(" ", "");
  const title = action === "restore" ? "Cut pause: click to restore (P)" : action === "cut" ? "Click to cut this pause (P)" : blocked;
  return (
    <span
      className={styles.pause}
      data-pause={gap}
      data-cut={state === "kept" ? undefined : ""}
      data-disabled={action === null ? "" : undefined}
      title={title}
      aria-hidden="true"
    >
      {label}
    </span>
  );
}

function ParagraphImpl(props: ParagraphProps) {
  countBlockRender();
  const { block, words, layout, cutMask, pauseCut, selLo, selHi, focus, hideCut, expanded, canCutPause, wordId } = props;
  const out: ReactNode[] = [];
  let i = block.start;
  let shownUntil = -1; // end of an expanded cut run being rendered
  while (i < block.end) {
    // Hide-cut mode: a run of cut words becomes one ⋯ marker unless expanded or selected.
    if (hideCut && cutMask[i] === 1 && i >= shownUntil) {
      let runEnd = i;
      while (runEnd < block.end && cutMask[runEnd] === 1) runEnd += 1;
      const touchesSelection = selLo !== -1 && selLo < runEnd && selHi >= i;
      let isExpanded = false;
      for (let k = i; k < runEnd && !isExpanded; k += 1) isExpanded = expanded.has(k);
      if (!isExpanded && !touchesSelection) {
        const count = runEnd - i;
        out.push(
          <span
            key={`run${i}`}
            className={styles.collapsed}
            data-run={i}
            data-run-end={runEnd}
            title={`${count} cut ${count === 1 ? "word" : "words"}: click to show`}
            aria-hidden="true"
          >
            ⋯
          </span>,
          " ",
        );
        i = runEnd;
        continue;
      }
      shownUntil = runEnd;
    }
    const w = words[i] as TranscriptWord;
    const cut = cutMask[i] === 1;
    const selected = i >= selLo && i <= selHi;
    const pause = i > 0 ? (layout.pauseMs[i] ?? 0) : 0;
    const pState = pause > 0 ? pauseState(i, cutMask, pauseCut) : "kept";
    const filler = layout.fillerMask[i] === 1;
    if (pause > 0) {
      const action = pauseActionFor(i, cutMask, pauseCut, canCutPause);
      const blocked = action === null ? pauseBlockedReason(i, cutMask, pauseCut) : "";
      out.push(<PauseMarker key={`p${i}`} gap={i} ms={pause} state={pState} action={action} blocked={blocked} />, " ");
    }
    const notes: string[] = [];
    if (cut) notes.push("cut");
    if (filler) notes.push("filler");
    if (pause > 0) notes.push(`after a ${formatSeconds(pause)} pause${pState === "kept" ? "" : ", cut"}`);
    out.push(
      <span
        key={i}
        id={wordId(i)}
        role="option"
        aria-selected={selected}
        aria-posinset={i + 1}
        aria-setsize={words.length}
        data-word={i}
        data-cut={cut ? "" : undefined}
        data-filler={filler ? "" : undefined}
        data-selected={selected ? "" : undefined}
        data-focus={i === focus ? "" : undefined}
        className={styles.word}
      >
        {w.text}
        {notes.length > 0 && <span className="visually-hidden">{` (${notes.join(", ")})`}</span>}
      </span>,
      // The space between two selected words is part of the selection band.
      selected && i < selHi ? (
        <span key={`s${i}`} className={styles.space} data-selected="">
          {" "}
        </span>
      ) : (
        " "
      ),
    );
    i += 1;
  }
  return (
    <p role="none" className={styles.paragraph}>
      {out}
    </p>
  );
}

export const Paragraph = memo(ParagraphImpl, equal);
