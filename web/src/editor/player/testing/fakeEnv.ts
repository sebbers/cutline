/**
 * A deterministic stand-in for the browser (media elements, Web Audio, timers, frames) so the
 * player's state machine can be tested in Node. Time moves only through `env.advance(ms)`,
 * in 1 ms steps: playing elements advance by `rate` ms per ms (after a start latency), seeks
 * complete after a seek latency, intervals and animation frames fire when due.
 *
 * It is deliberately imperfect, like a real browser:
 * - `play()` takes a (possibly variable) time to get an element moving, and can reject
 *   (`rejectNextPlay("NotAllowedError" | "AbortError")`);
 * - `currentTime` is quantised (`quantumMs`) and the element clock drifts against the audio
 *   clock (`drift`); `truePositionMs` is what is really reaching the audio graph;
 * - the main thread can stall (`stall(ms)`: media and audio go on, timers and frames don't);
 * - an element can starve (`starve(ms)`: `waiting`, then `playing`), and fires `ended`.
 *
 * The AudioParam fake follows the Web Audio automation rules the player relies on (events,
 * linear ramps, curves with the overlap check, `cancelScheduledValues`, `cancelAndHoldAtTime`).
 */
import type { AudioGraph, MediaLike, ParamLike, PlayerEnv } from "../env";

export interface FakeEnvOptions {
  /** Source duration (ms) the fake media reports. */
  durationMs?: number;
  /** Wall ms between play() and the element's time moving (a function: drawn per call). */
  startLatencyMs?: number | (() => number);
  /** Wall ms between setting currentTime and `seeked`. */
  seekLatencyMs?: number;
  /** Wall ms between setting src and `loadedmetadata`. */
  loadLatencyMs?: number;
  /** Provide Web Audio (default true). */
  webAudio?: boolean;
  /** readyState after a seek completes (default 4). */
  readyStateAfterSeek?: number;
  /** `currentTime` is reported rounded down to this many ms (0: exact). */
  quantumMs?: number;
  /** The element clock runs this much fast (+) or slow (-) against the audio clock. */
  drift?: number;
  /**
   * The audio clock's step (ms): `graph.now()` moves in jumps of this size, like Chrome's
   * currentTime moves once per audio callback. 0: exact.
   */
  audioStepMs?: number;
  /**
   * How far `graph.now()` is ahead of the audio entering the graph right after a jump (ms);
   * the audio then catches up over the step, so the graph audio is from `audioLeadMs` before
   * now to `audioStepMs − audioLeadMs` after it. Default: the whole step (macOS Chrome,
   * measured: −2.6..0 ms around 2.67–5.33 ms steps). Linux headless Chrome (null sink),
   * measured: steps of 8.7–11.6 ms and the audio −1.2..+3.4 ms around currentTime: a step of
   * ~10 with a lead of ~5 covers it.
   */
  audioLeadMs?: number;
  /**
   * At rates other than 1 (time-stretched), how far the audio entering the graph lags the
   * element's own clock, in wall ms (negative: it runs ahead). Drawn at each rate change.
   * Measured in Chrome: from about -42 (0.75×) to +10 (2×).
   */
  stretchLagMs?: () => number;
}

interface Pending {
  at: number;
  run: () => void;
}

/** A recorded gain automation event. */
export type ParamEvent =
  | { type: "set"; value: number; time: number }
  | { type: "ramp"; value: number; time: number }
  | { type: "curve"; values: Float32Array; time: number; duration: number };

export class FakeParam implements ParamLike {
  /** The live automation timeline. */
  events: ParamEvent[] = [];
  /** Every call, for assertions. */
  readonly log: ParamEvent[] = [];
  private defaultValue: number;

  constructor(
    private readonly clock: () => number,
    initial = 1,
  ) {
    this.defaultValue = initial;
  }

  get value(): number {
    return this.valueAt(this.clock());
  }
  /** Like the spec: setting `value` is setValueAtTime(value, currentTime). */
  set value(v: number) {
    if (this.events.length === 0) this.defaultValue = v;
    else this.setValueAtTime(v, this.clock());
  }
  setValueAtTime(value: number, time: number): this {
    this.checkNotInsideCurve(time);
    this.add({ type: "set", value, time });
    return this;
  }
  linearRampToValueAtTime(value: number, time: number): this {
    this.checkNotInsideCurve(time);
    this.add({ type: "ramp", value, time });
    return this;
  }
  setValueCurveAtTime(values: Float32Array, time: number, duration: number): this {
    // The spec: a curve may not overlap any other event, nor start inside another curve.
    if (this.events.some((e) => e.time >= time && e.time < time + duration)) throw new Error("NotSupportedError: curve overlaps an event");
    this.checkNotInsideCurve(time);
    this.add({ type: "curve", values, time, duration });
    return this;
  }
  cancelScheduledValues(time: number): this {
    this.events = this.events.filter((e) => e.time < time);
    return this;
  }
  /**
   * As the spec (and Chrome) do it: a ramp in progress at `time` is cut to end there at its
   * current value, a curve in progress is truncated, and every later event is removed. When
   * nothing is in progress NO event is inserted: a ramp scheduled next starts from the
   * previous event, however long ago.
   */
  cancelAndHoldAtTime(time: number): this {
    const held = this.valueAt(time);
    const next = this.events.find((e) => e.time > time);
    const last = this.events.filter((e) => e.time <= time).at(-1);
    this.events = this.events.filter((e) => e.time <= time);
    if (last?.type === "curve" && last.time + last.duration > time) {
      this.events[this.events.length - 1] = { ...last, duration: Math.max(1e-9, time - last.time) };
      this.events.push({ type: "set", value: held, time });
    } else if (next?.type === "ramp") {
      this.events.push({ type: "ramp", value: held, time });
    }
    return this;
  }

  /** The automated value at `time` (seconds), as an AudioParam computes it. */
  valueAt(time: number): number {
    let v = this.defaultValue;
    let prevTime = 0;
    for (const e of this.events) {
      if (e.type === "curve") {
        if (time < e.time) return v;
        const n = e.values.length;
        if (time >= e.time + e.duration) {
          v = e.values[n - 1] ?? v;
          prevTime = e.time + e.duration;
          continue;
        }
        const x = ((time - e.time) / e.duration) * (n - 1);
        const i = Math.floor(x);
        const a = e.values[i] ?? v;
        const b = e.values[Math.min(n - 1, i + 1)] ?? a;
        return a + (b - a) * (x - i);
      }
      if (e.type === "set") {
        if (time < e.time) return v;
        v = e.value;
        prevTime = e.time;
        continue;
      }
      // A ramp from the previous event's (time, value) to this one.
      if (time < e.time) {
        if (e.time <= prevTime) return e.value;
        return v + ((e.value - v) * (time - prevTime)) / (e.time - prevTime);
      }
      v = e.value;
      prevTime = e.time;
    }
    return v;
  }

  private checkNotInsideCurve(time: number): void {
    if (this.events.some((e) => e.type === "curve" && time > e.time && time < e.time + e.duration)) {
      throw new Error("NotSupportedError: event inside a curve");
    }
  }

  private add(e: ParamEvent): void {
    // Events at the same time keep their insertion order (stable sort).
    this.events.push(e);
    this.events.sort((a, b) => a.time - b.time);
    this.log.push(e);
  }
}

export class FakeMedia implements MediaLike {
  private srcValue = "";
  private position = 0;
  private rateValue = 1;
  private pausedValue = true;
  private ready = 0;
  private listeners = new Map<string, Set<() => void>>();
  /** Env time (ms) from which a play()ed element moves. */
  private movesFrom = Infinity;
  private seekingUntil = -Infinity;
  private starvedUntil = -Infinity;
  private endedFired = false;
  private stretchLag = 0;
  volume = 1;
  muted = false;
  preload = "";
  crossOrigin: string | null = null;
  error: { code: number; message: string } | null = null;
  playCalls = 0;
  /** Every currentTime assignment (ms). */
  readonly seeks: number[] = [];

  constructor(
    private readonly env: FakeEnv,
    readonly kind: "audio" | "video",
  ) {}

  get src(): string {
    return this.srcValue;
  }
  set src(url: string) {
    this.srcValue = url;
    this.error = null;
    this.ready = 0;
    this.pausedValue = true;
    this.env.after(this.env.options.loadLatencyMs, () => {
      if (this.srcValue !== url) return;
      if (this.env.failing.has(url)) {
        this.fail(4);
        return;
      }
      this.ready = 4;
      this.dispatch("loadedmetadata");
      this.dispatch("canplay");
    });
  }
  /** What the page sees: quantised. */
  get currentTime(): number {
    const q = this.env.options.quantumMs;
    return (q > 0 ? Math.floor(this.position / q) * q : this.position) / 1000;
  }
  set currentTime(s: number) {
    this.position = s * 1000;
    this.endedFired = false;
    this.seeks.push(Math.round(s * 1000));
    const until = this.env.time + this.env.options.seekLatencyMs;
    this.seekingUntil = until;
    if (!this.pausedValue) this.movesFrom = Math.max(this.movesFrom, until);
    this.env.after(this.env.options.seekLatencyMs, () => {
      if (this.seekingUntil !== until) return;
      this.ready = this.env.options.readyStateAfterSeek;
      this.dispatch("seeked");
    });
  }
  /** What is really entering the audio graph now (source ms). */
  get truePositionMs(): number {
    return this.rateValue === 1 ? this.position : this.position - this.stretchLag * this.rateValue;
  }
  get playbackRate(): number {
    return this.rateValue;
  }
  set playbackRate(r: number) {
    if (r !== this.rateValue && r !== 1) this.stretchLag = this.env.options.stretchLagMs();
    this.rateValue = r;
  }
  get paused(): boolean {
    return this.pausedValue;
  }
  get readyState(): number {
    return this.ready;
  }
  get duration(): number {
    return this.env.options.durationMs / 1000;
  }
  play(): Promise<void> {
    this.playCalls += 1;
    const rejection = this.env.playRejections.shift();
    if (rejection !== undefined) {
      const error = new Error(`play() failed: ${rejection}`);
      error.name = rejection;
      return Promise.reject(error);
    }
    if (this.pausedValue) {
      this.pausedValue = false;
      this.movesFrom = Math.max(this.env.time + this.env.startLatency(), this.seekingUntil);
    }
    return Promise.resolve();
  }
  pause(): void {
    this.pausedValue = true;
    this.movesFrom = Infinity;
  }
  load(): void {
    // Reloads the current src (or releases it when there is none).
    if (this.srcValue !== "") this.src = this.srcValue;
  }
  removeAttribute(name: string): void {
    if (name === "src") this.srcValue = "";
  }
  addEventListener(type: string, listener: () => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  listenerCount(): number {
    let n = 0;
    for (const set of this.listeners.values()) n += set.size;
    return n;
  }

  /** Fail now, as a 403 (code 2, network) or unsupported source (code 4) would. */
  fail(code = 2): void {
    this.error = { code, message: "fake failure" };
    this.pausedValue = true;
    this.movesFrom = Infinity;
    this.dispatch("error");
  }

  /** Run out of data for `ms`: `waiting` now, `playing` when it resumes. */
  starve(ms: number): void {
    this.starvedUntil = this.env.time + ms;
    this.ready = 2;
    this.dispatch("waiting");
    this.env.after(ms, () => {
      this.ready = 4;
      if (!this.pausedValue) this.dispatch("playing");
    });
  }

  /** Move time by 1 ms of wall clock. */
  step(): void {
    if (this.pausedValue || this.env.time < this.movesFrom || this.env.time <= this.starvedUntil) return;
    const end = this.env.options.durationMs;
    this.position = Math.min(this.position + this.rateValue * (1 + this.env.options.drift), end);
    if (this.position >= end && !this.endedFired) {
      this.endedFired = true;
      this.env.after(0, () => {
        this.dispatch("ended");
      });
    }
  }

  private dispatch(type: string): void {
    for (const l of [...(this.listeners.get(type) ?? [])]) l();
  }
}

export class FakeGraph implements AudioGraph {
  readonly gains: FakeParam[] = [];
  readonly master: FakeParam;
  closed = false;
  resumed = 0;
  latencyS = 0;
  private stateValue = "running";
  private stateListeners = new Set<() => void>();

  constructor(private readonly env: FakeEnv) {
    this.master = new FakeParam(() => this.now(), 1);
  }
  now(): number {
    const step = this.env.options.audioStepMs;
    if (step <= 0) return this.env.time / 1000;
    const lead = this.env.options.audioLeadMs ?? step;
    return (Math.floor(this.env.time / step) * step + lead) / 1000;
  }
  clockStep(): number {
    return this.env.options.audioStepMs / 1000;
  }
  attach(): ParamLike {
    const gain = new FakeParam(() => this.now(), 1);
    this.gains.push(gain);
    return gain;
  }
  outputLatency(): number {
    return this.latencyS;
  }
  state(): string {
    return this.stateValue;
  }
  onStateChange(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }
  /** Simulate e.g. an iOS interruption ("interrupted") or its end ("running"). */
  setState(state: string): void {
    this.stateValue = state;
    for (const l of [...this.stateListeners]) l();
  }
  resume(): void {
    this.resumed += 1;
  }
  close(): void {
    this.closed = true;
  }
}

export class FakeEnv implements PlayerEnv {
  time = 0;
  readonly options: Required<Omit<FakeEnvOptions, "startLatencyMs" | "audioLeadMs">> & {
    startLatencyMs: number | (() => number);
    audioLeadMs?: number;
  };
  readonly media: FakeMedia[] = [];
  graph: FakeGraph | null = null;
  /** URLs that fail to load. */
  readonly failing = new Set<string>();
  /** Error names the next play() calls reject with, in order. */
  readonly playRejections: string[] = [];
  private pending: Pending[] = [];
  private intervals = new Map<number, { every: number; next: number; run: () => void }>();
  private frameQueue = new Map<number, () => void>();
  private timeouts = new Map<number, Pending>();
  private nextHandle = 1;
  private nextFrameAt = 16;
  private stalledUntil = -Infinity;

  constructor(options: FakeEnvOptions = {}) {
    this.options = {
      durationMs: 60_000,
      startLatencyMs: 5,
      seekLatencyMs: 20,
      loadLatencyMs: 5,
      webAudio: true,
      readyStateAfterSeek: 4,
      quantumMs: 0,
      drift: 0,
      audioStepMs: 0,
      stretchLagMs: () => 0,
      ...options,
    };
  }

  startLatency(): number {
    const l = this.options.startLatencyMs;
    return typeof l === "function" ? l() : l;
  }

  /** Reject the next play() call with this error name. */
  rejectNextPlay(name: "NotAllowedError" | "AbortError"): void {
    this.playRejections.push(name);
  }

  createMedia(kind: "audio" | "video"): MediaLike {
    const m = new FakeMedia(this, kind);
    this.media.push(m);
    return m;
  }
  createAudioGraph(): AudioGraph | null {
    if (!this.options.webAudio) return null;
    this.graph = new FakeGraph(this);
    return this.graph;
  }
  now(): number {
    return this.time;
  }
  setInterval(callback: () => void, ms: number): number {
    const handle = this.nextHandle++;
    this.intervals.set(handle, { every: ms, next: this.time + ms, run: callback });
    return handle;
  }
  clearInterval(handle: number): void {
    this.intervals.delete(handle);
  }
  setTimeout(callback: () => void, ms: number): number {
    const handle = this.nextHandle++;
    this.timeouts.set(handle, { at: this.time + Math.max(1, Math.round(ms)), run: callback });
    return handle;
  }
  clearTimeout(handle: number): void {
    this.timeouts.delete(handle);
  }
  requestFrame(callback: () => void): number {
    const handle = this.nextHandle++;
    this.frameQueue.set(handle, callback);
    return handle;
  }
  cancelFrame(handle: number): void {
    this.frameQueue.delete(handle);
  }

  /** Run `run` after `ms` of fake time (media events: not delayed by a main-thread stall). */
  after(ms: number, run: () => void): void {
    this.pending.push({ at: this.time + ms, run });
  }

  /** The main thread is busy for `ms`: media and audio go on, no timer or frame runs. */
  stall(ms: number): void {
    this.stalledUntil = this.time + ms;
  }

  /** Let fake time pass, 1 ms at a time. `each` runs after every ms (for invariant checks). */
  advance(ms: number, each?: () => void): void {
    for (let i = 0; i < ms; i += 1) {
      this.time += 1;
      for (const m of this.media) m.step();
      if (this.time > this.stalledUntil) {
        this.runPending();
        for (const [handle, timeout] of [...this.timeouts]) {
          if (this.time >= timeout.at && this.timeouts.has(handle)) {
            this.timeouts.delete(handle);
            timeout.run();
          }
        }
        for (const [handle, interval] of [...this.intervals]) {
          if (this.time >= interval.next && this.intervals.has(handle)) {
            interval.next = Math.max(interval.next + interval.every, this.time + 1);
            interval.run();
          }
        }
        if (this.time >= this.nextFrameAt) {
          this.nextFrameAt = this.time + 16;
          const due = [...this.frameQueue.values()];
          this.frameQueue.clear();
          for (const f of due) f();
        }
      }
      each?.();
    }
  }

  /** Run what's due now (events queued at zero latency) without moving time. */
  flush(): void {
    this.runPending();
  }

  /** Live timers and frames: zero after dispose. */
  liveHandles(): number {
    return this.intervals.size + this.frameQueue.size + this.timeouts.size;
  }

  private runPending(): void {
    for (;;) {
      const due = this.pending.filter((p) => p.at <= this.time);
      if (due.length === 0) return;
      this.pending = this.pending.filter((p) => p.at > this.time);
      for (const p of due) p.run();
    }
  }
}

/** A small seeded PRNG (mulberry32) for reproducible randomised tests. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
