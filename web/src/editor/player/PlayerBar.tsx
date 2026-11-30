/**
 * The player bar: play/pause, back and forward 5 s, the edited-time scrubber, the playback
 * rate, volume and mute, and "Play original" (the source without cuts, for comparison).
 *
 * The scrubber follows the clock per frame by writing to the input directly (no React render
 * per frame); the time readout follows the coarse state (~4 Hz). The extra controls (rate,
 * volume, original) exist only on the real player clock; with another clock (tests, the
 * simulated clock) the bar shows the transport alone.
 *
 * Space and J/K/L are registered by the editor core (registerEditorShortcuts).
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { JUMP_MS, type PlaybackClock, type Unsubscribe } from "../core/clock";
import { formatTime } from "../core/format";
import { useClockFrame, useClockState, useEditorState } from "../core/hooks";
import type { EditorStore } from "../core/store";
import { getPlayerControls } from "./createPlayerClock";
import { PLAYBACK_RATES, type PlayerControls, type PlayerControlsState } from "./playerClock";
import styles from "./PlayerBar.module.css";

export interface PlayerBarProps {
  store: EditorStore;
  clock: PlaybackClock;
}

const noSubscribe = (): Unsubscribe => () => undefined;

export function usePlayerControls(controls: PlayerControls | null): PlayerControlsState | null {
  return useSyncExternalStore(
    controls === null ? noSubscribe : (l) => controls.subscribeControls(l),
    () => controls?.controls ?? null,
    () => controls?.controls ?? null,
  );
}

/** "1:05 of 3:20", for screen readers. */
function spoken(ms: number, total: number): string {
  return `${formatTime(ms)} of ${formatTime(total)}`;
}

export function PlayerBar({ store, clock }: PlayerBarProps) {
  const state = useClockState(clock);
  const controls = getPlayerControls(clock);
  const extra = usePlayerControls(controls);
  const storeDurationMs = useEditorState(store, (s) => s.durationMs);
  const original = extra?.original === true;
  const sourceDurationMs = extra !== null && extra.sourceDurationMs > 0 ? extra.sourceDurationMs : storeDurationMs;

  // In "original" mode the scrubber is over source time; otherwise over edited time.
  const total = original ? sourceDurationMs : state.durationEditedMs;
  const position = original ? state.sourceMs : state.editedMs;

  const slider = useRef<HTMLInputElement>(null);
  const dragging = useRef(false);
  const [dragValue, setDragValue] = useState<number | null>(null);

  const showPosition = useCallback(
    (ms: number) => {
      const el = slider.current;
      if (el === null || dragging.current) return;
      el.value = String(ms);
      el.setAttribute("aria-valuetext", spoken(ms, total));
    },
    [total],
  );
  useClockFrame(clock, (frame) => {
    showPosition(original ? frame.sourceMs : frame.editedMs);
  });
  useEffect(() => {
    showPosition(position);
  }, [position, showPosition]);

  const seek = (ms: number) => {
    if (original) clock.seekSource(ms);
    else clock.seekEdited(ms);
  };
  const jump = (delta: number) => {
    if (original) clock.seekSource(state.sourceMs + delta);
    else clock.seekEdited(state.editedMs + delta);
  };
  const endDrag = () => {
    if (!dragging.current) return;
    dragging.current = false;
    if (dragValue !== null) seek(dragValue);
    setDragValue(null);
  };

  const shown = dragValue ?? position;
  const volumePct = Math.round((extra?.volume ?? 1) * 100);
  const muted = extra?.muted === true;
  const label = original ? "Position in the original" : "Position in the edit";

  return (
    <div className={styles.bar} data-player="bar">
      <div className={styles.transport}>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          aria-keyshortcuts="J"
          title="Back 5 seconds (J)"
          disabled={!state.ready}
          onClick={() => {
            jump(-JUMP_MS);
          }}
        >
          Back 5 s
        </button>
        <button
          type="button"
          className={`btn btn-primary btn-sm ${styles.play}`}
          aria-keyshortcuts="Space"
          title={state.playing ? "Pause (Space)" : "Play (Space)"}
          disabled={!state.ready}
          onClick={() => {
            clock.toggle();
          }}
        >
          {state.playing ? "Pause" : "Play"}
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          aria-keyshortcuts="L"
          title="Forward 5 seconds (L)"
          disabled={!state.ready}
          onClick={() => {
            jump(JUMP_MS);
          }}
        >
          Forward 5 s
        </button>
      </div>

      <div className={styles.scrub}>
        <input
          ref={slider}
          className={styles.slider}
          type="range"
          min={0}
          max={Math.max(total, 1)}
          step={100}
          defaultValue={position}
          aria-label={label}
          aria-valuetext={spoken(shown, total)}
          disabled={!state.ready || total === 0}
          onPointerDown={() => {
            dragging.current = true;
          }}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onBlur={endDrag}
          onChange={(e) => {
            const ms = Number(e.currentTarget.value);
            e.currentTarget.setAttribute("aria-valuetext", spoken(ms, total));
            // Keyboard: seek at once. Dragging: seek when released.
            if (dragging.current) setDragValue(ms);
            else seek(ms);
          }}
        />
        <span className={`mono ${styles.time}`} role="timer" aria-label="Playback position">
          {formatTime(shown)} / {formatTime(total)}
        </span>
      </div>

      {controls !== null && extra !== null && (
        <div className={styles.options}>
          <select
            className={styles.select}
            aria-label="Playback speed"
            value={extra.rate}
            onChange={(e) => {
              controls.setRate(Number(e.currentTarget.value));
            }}
          >
            {PLAYBACK_RATES.map((r) => (
              <option key={r} value={r}>
                {r}×
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-pressed={muted}
            title={muted ? "Unmute" : "Mute"}
            onClick={() => {
              controls.setMuted(!muted);
            }}
          >
            Mute
          </button>
          <input
            className={styles.volume}
            type="range"
            min={0}
            max={100}
            step={5}
            value={muted ? 0 : volumePct}
            aria-label="Volume"
            aria-valuetext={muted ? "Muted" : `${volumePct}%`}
            onChange={(e) => {
              const v = Number(e.currentTarget.value) / 100;
              controls.setVolume(v);
              if (v > 0 && muted) controls.setMuted(false);
            }}
          />
          <button
            type="button"
            className={`btn btn-ghost btn-sm ${styles.original}`}
            aria-pressed={original}
            title="Play the recording without any cuts, to compare"
            onClick={() => {
              controls.setOriginal(!original);
            }}
          >
            Play original
          </button>
        </div>
      )}

      {extra?.buffering === true && state.playing && (
        <span className={`muted ${styles.time}`} role="status">
          Buffering…
        </span>
      )}
      {state.error !== null && (
        <span className={`notice notice-error ${styles.error}`} role="alert">
          {state.error}
        </span>
      )}
    </div>
  );
}
