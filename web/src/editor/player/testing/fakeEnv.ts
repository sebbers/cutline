/**
 * A deterministic stand-in for the browser (media elements, Web Audio, timers, frames) so the
 * player's state machine can be tested in Node. Time moves only through `env.advance(ms)`,
 * in 1 ms steps: playing elements advance by `rate` ms per ms (after a start latency), seeks
 * complete after a seek latency, intervals and animation frames fire when due.
 */
import type { AudioGraph, MediaLike, ParamLike, PlayerEnv } from "../env";

export interface FakeEnvOptions {
  /** Source duration (ms) the fake media reports. */
  durationMs?: number;
  /** Wall ms between play() and the element's time moving. */
  startLatencyMs?: number;
  /** Wall ms between setting currentTime and `seeked`. */
  seekLatencyMs?: number;
  /** Wall ms between setting src and `loadedmetadata`. */
  loadLatencyMs?: number;
  /** Provide Web Audio (default true). */
  webAudio?: boolean;
  /** readyState after a seek completes (default 4). */
  readyStateAfterSeek?: number;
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
  events: ParamEvent[] = [];
  private base = 0;
  readonly log: ParamEvent[] = [];

  constructor(private readonly clock: () => number) {}

  get value(): number {
    return this.valueAt(this.clock());
  }
  set value(v: number) {
    this.base = v;
    this.events = [];
  }
  setValueAtTime(value: number, time: number): this {
    this.add({ type: "set", value, time });
    return this;
  }
  linearRampToValueAtTime(value: number, time: number): this {
    this.add({ type: "ramp", value, time });
    return this;
  }
  setValueCurveAtTime(values: Float32Array, time: number, duration: number): this {
    if (this.events.some((e) => e.time > time && e.time < time + duration)) throw new Error("NotSupportedError: overlapping curve");
    this.add({ type: "curve", values, time, duration });
    return this;
  }
  cancelScheduledValues(time: number): this {
    this.events = this.events.filter((e) => e.time < time);
    return this;
  }

  /** The automated value at `time` (seconds), like an AudioParam would compute it. */
  valueAt(time: number): number {
    let v = this.base;
    let lastTime = -Infinity;
    for (const e of this.events) {
      if (e.type === "curve") {
        if (time < e.time) break;
        const end = e.time + e.duration;
        const n = e.values.length;
        if (time >= end) {
          v = e.values[n - 1] ?? v;
        } else {
          const x = ((time - e.time) / e.duration) * (n - 1);
          const i = Math.floor(x);
          const a = e.values[i] ?? v;
          const b = e.values[Math.min(n - 1, i + 1)] ?? a;
          return a + (b - a) * (x - i);
        }
        lastTime = end;
      } else if (e.type === "set") {
        if (time < e.time) break;
        v = e.value;
        lastTime = e.time;
      } else {
        if (time < e.time) {
          const from = Number.isFinite(lastTime) ? lastTime : e.time;
          return from >= e.time ? e.value : v + ((e.value - v) * (time - from)) / (e.time - from);
        }
        v = e.value;
        lastTime = e.time;
      }
    }
    return v;
  }

  private add(e: ParamEvent): void {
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
  get currentTime(): number {
    return this.position / 1000;
  }
  set currentTime(s: number) {
    this.position = s * 1000;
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
  get playbackRate(): number {
    return this.rateValue;
  }
  set playbackRate(r: number) {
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
    if (this.pausedValue) {
      this.pausedValue = false;
      this.movesFrom = Math.max(this.env.time + this.env.options.startLatencyMs, this.seekingUntil);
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

  /** Move time by 1 ms of wall clock. */
  step(): void {
    if (this.pausedValue || this.env.time < this.movesFrom) return;
    this.position = Math.min(this.position + this.rateValue, this.env.options.durationMs);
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

  constructor(private readonly env: FakeEnv) {
    this.master = new FakeParam(() => this.now());
    this.master.value = 1;
  }
  now(): number {
    return this.env.time / 1000;
  }
  attach(): ParamLike {
    const gain = new FakeParam(() => this.now());
    this.gains.push(gain);
    return gain;
  }
  outputLatency(): number {
    return this.latencyS;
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
  readonly options: Required<FakeEnvOptions>;
  readonly media: FakeMedia[] = [];
  graph: FakeGraph | null = null;
  /** URLs that fail to load. */
  readonly failing = new Set<string>();
  private pending: Pending[] = [];
  private intervals = new Map<number, { every: number; next: number; run: () => void }>();
  private frameQueue = new Map<number, () => void>();
  private timeouts = new Map<number, Pending>();
  private nextHandle = 1;
  private nextFrameAt = 16;

  constructor(options: FakeEnvOptions = {}) {
    this.options = {
      durationMs: 60_000,
      startLatencyMs: 5,
      seekLatencyMs: 20,
      loadLatencyMs: 5,
      webAudio: true,
      readyStateAfterSeek: 4,
      ...options,
    };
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

  /** Run `run` after `ms` of fake time. */
  after(ms: number, run: () => void): void {
    this.pending.push({ at: this.time + ms, run });
  }

  /** Let fake time pass, 1 ms at a time. */
  advance(ms: number): void {
    for (let i = 0; i < ms; i += 1) {
      this.time += 1;
      for (const m of this.media) m.step();
      this.runPending();
      for (const [handle, timeout] of [...this.timeouts]) {
        if (this.time >= timeout.at) {
          this.timeouts.delete(handle);
          timeout.run();
        }
      }
      for (const [handle, interval] of [...this.intervals]) {
        if (this.time >= interval.next && this.intervals.has(handle)) {
          interval.next += interval.every;
          interval.run();
        }
      }
      if (this.time >= this.nextFrameAt) {
        this.nextFrameAt += 16;
        const due = [...this.frameQueue.values()];
        this.frameQueue.clear();
        for (const f of due) f();
      }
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
