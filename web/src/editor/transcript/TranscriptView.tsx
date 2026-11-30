/**
 * PLACEHOLDER: Track E replaces this file (and owns everything in this directory).
 * See ./README.md for the contract. It shows the words, marks cut ones, selects on click
 * (shift+click extends), seeks the clock to the clicked word, and highlights the word being
 * played, so the page works end to end before Track E lands.
 */
import { useRef } from "react";

import type { PlaybackClock } from "../core/clock";
import { useClockFrame, useEditorState } from "../core/hooks";
import type { ShortcutRegistry } from "../core/shortcuts";
import type { EditorStore } from "../core/store";
import { wordIndexAt } from "../core/words";
import styles from "./TranscriptView.module.css";

export interface TranscriptViewProps {
  store: EditorStore;
  clock: PlaybackClock;
  /** For Track E's own shortcuts (e.g. line-wise arrows). */
  registry: ShortcutRegistry;
}

export function TranscriptView({ store, clock }: TranscriptViewProps) {
  const words = useEditorState(store, (s) => s.words);
  const cutMask = useEditorState(store, (s) => s.cutMask);
  const selection = useEditorState(store, (s) => s.selection);
  const container = useRef<HTMLDivElement>(null);
  const active = useRef(-1);

  // Frame-rate highlight without re-rendering: toggle a data attribute directly.
  useClockFrame(clock, ({ sourceMs }) => {
    const i = wordIndexAt(words, sourceMs);
    if (i === active.current) return;
    const root = container.current;
    root?.querySelector(`[data-word="${active.current}"]`)?.removeAttribute("data-playing");
    root?.querySelector(`[data-word="${i}"]`)?.setAttribute("data-playing", "");
    active.current = i;
  });

  const lo = selection === null ? -1 : Math.min(selection.anchor, selection.focus);
  const hi = selection === null ? -1 : Math.max(selection.anchor, selection.focus);

  if (words.length === 0) {
    return <p className="muted">This recording has no words in its transcript.</p>;
  }
  return (
    <div ref={container} className={styles.transcript} data-placeholder="transcript">
      {words.map((w) => (
        <span
          key={w.index}
          data-word={w.index}
          data-cut={cutMask[w.index] === 1 ? "" : undefined}
          data-selected={w.index >= lo && w.index <= hi ? "" : undefined}
          className={styles.word}
          onClick={(e) => {
            if (e.shiftKey) store.extendSelection(w.index);
            else store.select(w.index);
            clock.seekSource(w.start_ms);
          }}
        >
          {w.text}
        </span>
      ))}
    </div>
  );
}
