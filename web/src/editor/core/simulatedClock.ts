/**
 * A PlaybackClock with no media: time moves only when `advance(ms)` is called, or with the
 * wall clock when `realtime` is set. It follows every rule of the interface (snapping,
 * clamping, setTimeline keeping the source position), so it is both the reference
 * behaviour for Track F's real clock and the clock the page uses until Track F lands.
 * Tests use it through `createFakeClock` (web/src/editor/testing/fakeClock.ts).
 */
import { computeTimeline, type Timeline } from "../../timeline/timeline";
import { placeEdited, placeSource, type PlaybackClock, type PlaybackFrame, type PlaybackState, type Unsubscribe } from "./clock";

/** Coarse listeners hear about playback progress at most this often (in played ms). */
export const COARSE_INTERVAL_MS = 250;

export interface SimulatedClockOptions {
  timeline?: Timeline;
  /** Advance with the wall clock while playing (requestAnimationFrame, or a 16 ms timer). */
  realtime?: boolean;
  /** Start ready (default true). */
  ready?: boolean;
}

const EMPTY_TIMELINE = computeTimeline({ words: [], duration_ms: 0, cuts: [] });

export class SimulatedClock implements PlaybackClock {
  private current: PlaybackState;
  private timeline: Timeline;
  private readonly listeners = new Set<() => void>();
  private readonly frames = new Set<(frame: PlaybackFrame) => void>();
  private readonly realtime: boolean;
  private loop: { cancel: () => void } | null = null;
  private lastTick = 0;
  private disposed = false;

  constructor(options: SimulatedClockOptions = {}) {
    this.timeline = options.timeline ?? EMPTY_TIMELINE;
    this.realtime = options.realtime ?? false;
    this.current = {
      playing: false,
      sourceMs: this.timeline.editedToSource(0),
      editedMs: 0,
      durationEditedMs: this.timeline.total_ms,
      ready: options.ready ?? true,
      error: null,
    };
  }

  get state(): PlaybackState {
    return this.current;
  }

  subscribe(listener: () => void): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onFrame(callback: (frame: PlaybackFrame) => void): Unsubscribe {
    this.frames.add(callback);
    return () => {
      this.frames.delete(callback);
    };
  }

  play(): void {
    if (this.current.playing || !this.current.ready || this.disposed) return;
    // Playing from the end starts over, like a media element.
    if (this.current.editedMs >= this.current.durationEditedMs) this.place(placeEdited(this.timeline, 0));
    if (this.current.durationEditedMs === 0) return;
    this.update({ playing: true });
    this.startLoop();
  }

  pause(): void {
    if (!this.current.playing) return;
    this.stopLoop();
    this.update({ playing: false });
  }

  toggle(): void {
    if (this.current.playing) this.pause();
    else this.play();
  }

  seekSource(ms: number): void {
    this.place(placeSource(this.timeline, ms));
    this.frame();
  }

  seekEdited(ms: number): void {
    this.place(placeEdited(this.timeline, ms));
    this.frame();
  }

  setTimeline(timeline: Timeline): void {
    if (timeline === this.timeline) return;
    this.timeline = timeline;
    const placed = placeSource(timeline, this.current.sourceMs);
    this.update({ ...placed, durationEditedMs: timeline.total_ms });
    if (placed.editedMs >= timeline.total_ms && this.current.playing) this.pause();
    this.frame();
  }

  dispose(): void {
    this.stopLoop();
    this.disposed = true;
    this.listeners.clear();
    this.frames.clear();
  }

  // --- simulation controls -------------------------------------------------------------

  /** Move playback forward by `ms` of edited time (only while playing). Stops at the end. */
  advance(ms: number): void {
    if (!this.current.playing || ms <= 0) return;
    const before = this.current.editedMs;
    const placed = placeEdited(this.timeline, before + ms);
    const ended = placed.editedMs >= this.timeline.total_ms;
    const coarse =
      ended || Math.floor(placed.editedMs / COARSE_INTERVAL_MS) !== Math.floor(before / COARSE_INTERVAL_MS);
    this.current = { ...this.current, ...placed, playing: !ended };
    if (ended) this.stopLoop();
    this.frame();
    if (coarse) this.emit();
  }

  /** Become ready (or not), as a media element finishing loading would. */
  setReady(ready: boolean): void {
    this.update({ ready });
  }

  /** Fail with a user-facing message; playback stops. */
  fail(message: string | null): void {
    this.stopLoop();
    this.update({ error: message, playing: message === null ? this.current.playing : false });
  }

  // --- internals -----------------------------------------------------------------------

  private place(placed: { sourceMs: number; editedMs: number }): void {
    this.update(placed);
  }

  private update(patch: Partial<PlaybackState>): void {
    const next = { ...this.current, ...patch };
    const keys = Object.keys(patch) as (keyof PlaybackState)[];
    if (keys.every((k) => next[k] === this.current[k])) return;
    this.current = next;
    this.emit();
  }

  private emit(): void {
    for (const l of [...this.listeners]) l();
  }

  private frame(): void {
    const { sourceMs, editedMs, playing } = this.current;
    for (const f of [...this.frames]) f({ sourceMs, editedMs, playing });
  }

  private startLoop(): void {
    if (!this.realtime || this.loop !== null) return;
    this.lastTick = performance.now();
    const tick = () => {
      const now = performance.now();
      const elapsed = Math.round(now - this.lastTick);
      this.lastTick = now;
      this.advance(elapsed);
    };
    if (typeof requestAnimationFrame === "function") {
      let id = 0;
      const step = () => {
        tick();
        if (this.loop !== null) id = requestAnimationFrame(step);
      };
      id = requestAnimationFrame(step);
      this.loop = {
        cancel: () => {
          cancelAnimationFrame(id);
        },
      };
    } else {
      const id = setInterval(tick, 16);
      this.loop = {
        cancel: () => {
          clearInterval(id);
        },
      };
    }
  }

  private stopLoop(): void {
    this.loop?.cancel();
    this.loop = null;
  }
}
