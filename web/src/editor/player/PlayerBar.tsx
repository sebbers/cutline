/**
 * PLACEHOLDER: Track F replaces this file. See ./README.md. Play/pause and the edited time,
 * driven by the clock.
 */
import type { PlaybackClock } from "../core/clock";
import { formatTime } from "../core/format";
import { useClockState } from "../core/hooks";
import type { EditorStore } from "../core/store";
import styles from "./PlayerBar.module.css";

export interface PlayerBarProps {
  store: EditorStore;
  clock: PlaybackClock;
}

export function PlayerBar({ clock }: PlayerBarProps) {
  const state = useClockState(clock);
  return (
    <div className={styles.bar} data-placeholder="player">
      <button
        type="button"
        className="btn btn-primary btn-sm"
        onClick={() => {
          clock.toggle();
        }}
        disabled={!state.ready}
      >
        {state.playing ? "Pause" : "Play"}
      </button>
      <span className={`mono ${styles.time}`} aria-label="Playback position">
        {formatTime(state.editedMs)} / {formatTime(state.durationEditedMs)}
      </span>
      {state.error !== null && (
        <span className="notice notice-error" role="alert">
          {state.error}
        </span>
      )}
      <span className={`muted ${styles.note}`}>Preview without sound until the player lands.</span>
    </div>
  );
}
