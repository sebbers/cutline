/**
 * The floating toolbar over a selection: Cut / Restore / Play from here. Positioned above
 * the focus end of the selection, where the user is working (below it near the top edge), by measuring the DOM after each
 * render; no state, so moving it never re-renders anything.
 */
import { useLayoutEffect, useRef } from "react";

import type { TranscriptWord } from "../../api/types";
import type { PlaybackClock } from "../core/clock";
import type { EditorStore } from "../core/store";
import styles from "./TranscriptView.module.css";

export interface MiniToolbarProps {
  store: EditorStore;
  clock: PlaybackClock;
  words: readonly TranscriptWord[];
  cutMask: Uint8Array;
  /** Inclusive selection bounds. */
  lo: number;
  hi: number;
  /** The selection focus (the end the user moves). */
  focus: number;
  wordId: (i: number) => string;
}

const GAP_PX = 6;

export function MiniToolbar({ store, clock, words, cutMask, lo, hi, focus, wordId }: MiniToolbarProps) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const bar = ref.current;
    const host = bar?.parentElement;
    if (!bar || !host) return;
    const anchor = document.getElementById(wordId(focus)) ?? document.getElementById(wordId(lo));
    if (anchor === null) {
      bar.style.visibility = "hidden";
      return;
    }
    const h = host.getBoundingClientRect();
    const r = anchor.getBoundingClientRect();
    let top = r.top - h.top - bar.offsetHeight - GAP_PX;
    if (r.top - bar.offsetHeight - GAP_PX < 0) top = r.bottom - h.top + GAP_PX;
    const left = Math.max(0, Math.min(r.left - h.left, h.width - bar.offsetWidth));
    bar.style.top = `${Math.round(top)}px`;
    bar.style.left = `${Math.round(left)}px`;
    bar.style.visibility = "visible";
  });

  const range = { start: lo, end: hi + 1 };
  const slice = cutMask.subarray(range.start, range.end);
  const anyKept = slice.includes(0);
  const anyCut = slice.includes(1);
  const count = hi - lo + 1;
  const what = count === 1 ? "word" : `${count} words`;

  return (
    <div ref={ref} className={styles.mini} role="toolbar" aria-label="Selection">
      {anyKept && (
        <button type="button" className={styles.miniButton} data-tone="cut" onClick={() => store.cutWords(range)} title={`Cut ${what} (Backspace)`}>
          Cut
        </button>
      )}
      {anyCut && (
        <button type="button" className={styles.miniButton} onClick={() => store.restoreWords(range)} title={`Restore ${what} (Shift+Backspace)`}>
          Restore
        </button>
      )}
      <button
        type="button"
        className={styles.miniButton}
        title="Play from the selection (Enter)"
        onClick={() => {
          clock.seekSource((words[lo] as TranscriptWord).start_ms);
          clock.play();
        }}
      >
        Play from here
      </button>
    </div>
  );
}
