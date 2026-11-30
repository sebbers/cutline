/**
 * The playback clock: the one source of truth for "where is playback, and is it playing".
 *
 * Ownership (see web/src/editor/README.md):
 * - Track F (player) IMPLEMENTS it, in web/src/editor/player, on top of the media element
 *   and Web Audio scheduling (C9). Nothing else creates a real clock.
 * - Track E (transcript) and Track G (waveform) CONSUME it: they read `state`, subscribe,
 *   register `onFrame` callbacks, and call play/pause/seek. They never touch a media element.
 * - The editor store PUSHES the timeline into it (`setTimeline`) whenever the cuts change;
 *   no one else calls `setTimeline`.
 *
 * Times are integer milliseconds. Source time is a position in the uploaded media; edited
 * time is a position in the edit (the kept ranges played back to back). Every conversion
 * between them goes through the Timeline (web/src/timeline/timeline.ts).
 */
import type { Timeline } from "../../timeline/timeline";

export interface PlaybackState {
  /** True while the edit is playing (false while paused, ended, buffering before start, or failed). */
  readonly playing: boolean;
  /** The playhead in source time. Never inside a cut: it snaps forward per the timeline. */
  readonly sourceMs: number;
  /** The playhead in edited time: `timeline.sourceToEdited(sourceMs)`. */
  readonly editedMs: number;
  /** Length of the edit: `timeline.total_ms`. */
  readonly durationEditedMs: number;
  /** True once the media can play (metadata loaded and the first range scheduled). */
  readonly ready: boolean;
  /** A user-facing message when playback failed, else null. */
  readonly error: string | null;
}

/** What `onFrame` callbacks get on every animation frame. */
export interface PlaybackFrame {
  readonly sourceMs: number;
  readonly editedMs: number;
  readonly playing: boolean;
}

export type Unsubscribe = () => void;

export interface PlaybackClock {
  /**
   * The current state, as an immutable snapshot. A new object only when something changed,
   * so it works directly as a `useSyncExternalStore` snapshot.
   */
  readonly state: PlaybackState;

  /**
   * Coarse updates for React: called on every discrete change (play, pause, seek, ready,
   * error, new timeline) and at most ~4 times a second while playing. Never per frame.
   */
  subscribe(listener: () => void): Unsubscribe;

  /**
   * Frame-rate updates (requestAnimationFrame) while playing, plus one call after each seek
   * or timeline change. For the word highlight and the waveform playhead, which must not
   * re-render React per frame: update the DOM or canvas directly in the callback.
   */
  onFrame(callback: (frame: PlaybackFrame) => void): Unsubscribe;

  play(): void;
  pause(): void;
  toggle(): void;

  /**
   * Seek to a source time. A time inside a cut snaps forward to the start of the next kept
   * range (`timeline.sourceToEdited`, then `editedToSource`); past the end, it goes to the end.
   */
  seekSource(ms: number): void;
  /** Seek to an edited time, clamped to `[0, durationEditedMs]`. */
  seekEdited(ms: number): void;

  /**
   * Called by the editor store whenever the cuts change. Playback keeps its source
   * position; if that is now inside a cut it snaps forward, and a playing clock reschedules
   * the following ranges.
   */
  setTimeline(timeline: Timeline): void;

  /** Stop playback and release everything (media element, audio graph, timers). */
  dispose(): void;
}

/**
 * Where a source time lands on the timeline: snapped out of cuts, plus its edited time.
 * Implementations of the clock use this so they all snap the same way.
 */
export function placeSource(timeline: Timeline, sourceMs: number): { sourceMs: number; editedMs: number } {
  const editedMs = timeline.sourceToEdited(Math.max(0, Math.round(sourceMs)));
  return { editedMs, sourceMs: timeline.editedToSource(editedMs) };
}

/** Where an edited time lands: clamped to the edit, plus its source time. */
export function placeEdited(timeline: Timeline, editedMs: number): { sourceMs: number; editedMs: number } {
  const clamped = Math.min(Math.max(0, Math.round(editedMs)), timeline.total_ms);
  return { editedMs: clamped, sourceMs: timeline.editedToSource(clamped) };
}

/** How far J and L jump, in edited time. */
export const JUMP_MS = 5000;
