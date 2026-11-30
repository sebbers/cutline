/**
 * What the player needs from the browser, as narrow interfaces, so the clock's state machine
 * runs the same against real media elements and Web Audio (`browserEnv`) and against the
 * deterministic fakes in ./testing/fakeEnv.ts.
 */

/** The part of HTMLMediaElement the player uses. */
export interface MediaLike {
  src: string;
  currentTime: number;
  playbackRate: number;
  volume: number;
  muted: boolean;
  preload: string;
  crossOrigin: string | null;
  readonly paused: boolean;
  readonly readyState: number;
  readonly duration: number;
  readonly error: { readonly code: number; readonly message: string } | null;
  play(): Promise<void> | undefined;
  pause(): void;
  load(): void;
  removeAttribute(name: string): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  /** Video only, where supported: called with each presented frame's media time (s). */
  requestVideoFrameCallback?: (callback: (now: number, metadata: { mediaTime: number }) => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
}

/** The part of AudioParam the player uses. */
export interface ParamLike {
  value: number;
  setValueAtTime(value: number, time: number): unknown;
  linearRampToValueAtTime(value: number, time: number): unknown;
  setValueCurveAtTime(values: Float32Array, time: number, duration: number): unknown;
  cancelScheduledValues(time: number): unknown;
}

/** The audio graph: one gain per deck into a master gain into the speakers. */
export interface AudioGraph {
  /** The audio clock, in seconds (what gain automation is scheduled against). */
  now(): number;
  /** Route a deck's element through its own gain; returns that gain. Once per element. */
  attach(media: MediaLike): ParamLike;
  /** The master (volume) gain. */
  readonly master: ParamLike;
  /** Seconds between the graph's clock and the speakers (output + base latency). */
  outputLatency(): number;
  resume(): void;
  close(): void;
}

export interface PlayerEnv {
  createMedia(kind: "audio" | "video"): MediaLike;
  /** Called on the first play() (a user gesture). Null when Web Audio is unavailable. */
  createAudioGraph(): AudioGraph | null;
  /** Wall clock, ms (performance.now). */
  now(): number;
  /** The lookahead loop's timer. */
  setInterval(callback: () => void, ms: number): number;
  clearInterval(handle: number): void;
  /** One-off timer (the precise preroll start). */
  setTimeout(callback: () => void, ms: number): number;
  clearTimeout(handle: number): void;
  /** Animation frames (for onFrame). */
  requestFrame(callback: () => void): number;
  cancelFrame(handle: number): void;
}

type AudioContextCtor = new (options?: AudioContextOptions) => AudioContext;

function audioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

/** Debug hooks for the dev harness: see the graph it builds (e.g. to tap each deck). */
export interface GraphHooks {
  onDeckSource?: (context: AudioContext, source: AudioNode, deck: number) => void;
}

export function createBrowserAudioGraph(hooks: GraphHooks = {}): AudioGraph | null {
  const Ctor = audioContextCtor();
  if (Ctor === null) return null;
  let context: AudioContext;
  try {
    context = new Ctor({ latencyHint: "interactive" });
  } catch {
    return null;
  }
  const master = context.createGain();
  master.connect(context.destination);
  let decks = 0;
  let lastContextTime = -1;
  let lastWall = 0;
  return {
    now() {
      // currentTime moves in steps (one audio callback, often ~10 ms); extrapolate within a
      // step with the wall clock so scheduling isn't quantised to it.
      const t = context.currentTime;
      const wall = performance.now();
      if (t !== lastContextTime) {
        lastContextTime = t;
        lastWall = wall;
      }
      return t + Math.min((wall - lastWall) / 1000, 0.025);
    },
    attach(media) {
      if (!(media instanceof HTMLMediaElement)) throw new Error("attach needs a media element");
      const source = context.createMediaElementSource(media);
      const gain = context.createGain();
      gain.gain.value = 0;
      source.connect(gain);
      gain.connect(master);
      hooks.onDeckSource?.(context, source, decks);
      decks += 1;
      return gain.gain;
    },
    master: master.gain,
    outputLatency() {
      // Safari has no outputLatency.
      const output = "outputLatency" in context ? context.outputLatency : 0;
      return output + context.baseLatency;
    },
    resume() {
      if (context.state === "suspended") void context.resume().catch(() => undefined);
    },
    close() {
      void context.close().catch(() => undefined);
    },
  };
}

export function browserEnv(hooks: GraphHooks = {}): PlayerEnv {
  return {
    createMedia(kind) {
      const el = document.createElement(kind);
      if (el instanceof HTMLVideoElement) el.playsInline = true;
      return el;
    },
    createAudioGraph: () => createBrowserAudioGraph(hooks),
    now: () => performance.now(),
    setInterval: (callback, ms) => window.setInterval(callback, ms),
    clearInterval: (handle) => {
      window.clearInterval(handle);
    },
    setTimeout: (callback, ms) => window.setTimeout(callback, ms),
    clearTimeout: (handle) => {
      window.clearTimeout(handle);
    },
    requestFrame: (callback) =>
      typeof requestAnimationFrame === "function" ? requestAnimationFrame(callback) : window.setTimeout(callback, 16),
    cancelFrame: (handle) => {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(handle);
      else window.clearTimeout(handle);
    },
  };
}
