/**
 * PLACEHOLDER: Track G replaces this file (and owns everything in this directory).
 * See ./README.md. It draws no peaks: just the source duration as a strip with the cut
 * regions shaded and a playhead, and click to seek, so the page works end to end.
 */
import { useRef } from "react";

import { removedRanges } from "../../timeline/timeline";
import type { PlaybackClock } from "../core/clock";
import { useClockFrame, useEditorState } from "../core/hooks";
import type { EditorStore } from "../core/store";
import styles from "./Waveform.module.css";

export interface WaveformProps {
  store: EditorStore;
  clock: PlaybackClock;
}

export function Waveform({ store, clock }: WaveformProps) {
  const timeline = useEditorState(store, (s) => s.timeline);
  const durationMs = useEditorState(store, (s) => s.durationMs);
  const peaksUrl = useEditorState(store, (s) => s.media.peaks_url ?? null);
  const playhead = useRef<HTMLDivElement>(null);

  useClockFrame(clock, ({ sourceMs }) => {
    if (playhead.current && durationMs > 0) playhead.current.style.left = `${(100 * sourceMs) / durationMs}%`;
  });

  const pct = (ms: number) => `${durationMs > 0 ? (100 * ms) / durationMs : 0}%`;
  const removed = removedRanges(timeline, durationMs);

  return (
    <div className={styles.wrap} data-placeholder="waveform">
      <div
        className={styles.strip}
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          if (rect.width > 0) clock.seekSource(Math.round(((e.clientX - rect.left) / rect.width) * durationMs));
        }}
      >
        {removed.map(([s, e]) => (
          <div key={s} className={styles.cut} style={{ left: pct(s), width: pct(e - s) }} />
        ))}
        <div ref={playhead} className={styles.playhead} />
      </div>
      <span className={`muted ${styles.note}`}>{peaksUrl === null ? "Waveform loading…" : "Waveform"}</span>
    </div>
  );
}
