/**
 * The real PlaybackClock (Track F): two media elements ("decks") routed through Web Audio,
 * playing the kept ranges back to back (C9).
 *
 * The invariant above all: no deck is ever heard inside a cut. The active deck's fade-out is
 * kept armed on the AudioContext clock, ending a guard before the end of its kept range,
 * and re-armed on every ~10 ms tick; a join only adds the next deck's fade-in, starting a
 * guard after that deck reaches its range start. A stalled main thread therefore gives a
 * short silence, never cut audio.
 *
 * The decisions (when to pre-seek, preroll, commit a join, or fall back to a jump) come from
 * the pure scheduler in ./scheduler.ts, called from the lookahead loop, never from
 * `timeupdate`. This file carries them out: it owns the elements, the audio graph, the
 * timers, the state snapshot and the listeners. See ./README.md for the design.
 */
import { computeTimeline, type Range, type Timeline } from "../../timeline/timeline";
import { placeEdited, placeSource, type PlaybackClock, type PlaybackFrame, type PlaybackState, type Unsubscribe } from "../core/clock";
import type { AudioGraph, MediaLike, PlayerEnv } from "./env";
import { GainPlan } from "./gainPlan";
import {
  decide,
  DEFAULT_SCHEDULER_CONFIG,
  editedAt,
  locate,
  type Action,
  type JumpReason,
  type SchedulerConfig,
  type StandbyTarget,
  type StandbyView,
} from "./scheduler";
import { SoftGain } from "./softGain";

/** Coarse listeners hear about progress at most this often while playing (wall ms). */
export const COARSE_INTERVAL_MS = 250;
/** The lookahead loop period (wall ms). */
export const TICK_MS = 10;
/** A deck whose fade-out ended is released (paused, rewound for reuse) this long after. */
const RELEASE_MARGIN_S = 0.015;
/** More errors than this within ERROR_WINDOW_MS is unrecoverable. */
const MAX_ERRORS = 3;
const ERROR_WINDOW_MS = 60_000;
/** Back-off before each URL refresh after a failure (ms), by attempt. */
const REFRESH_BACKOFF_MS = [0, 1000, 3000];
/** The fade when an edit cuts the audio that is playing right now (wall ms). */
const EDIT_DIP_MS = 2;
/** Start-latency samples kept; the estimate is their median. */
const LEAD_SAMPLES = 5;
/** A first start-latency sample above this is a cold start, not typical: ignored. */
const PLAUSIBLE_FIRST_LEAD_MS = 40;

export const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const;

/** One join, as it happened: for the dev harness and for debugging. */
export interface BoundaryEvent {
  readonly kind: "crossfade" | "jump" | "end";
  readonly reason?: JumpReason | "seek" | "timeline" | "rate";
  /** The kept range left and the one joined (-1 for none). */
  readonly fromRange: number;
  readonly toRange: number;
  /** Planned source times of the join. */
  readonly plannedEndMs: number;
  readonly plannedStartMs: number;
  /**
   * Measured at the join on the element clocks, for a crossfade. Out: the old deck's position
   * when its fade-out ended minus the planned end (≤ 0: it stopped inside kept audio).
   * In: the new deck's position when its fade-in began minus the planned start (≥ 0: it
   * began inside kept audio). Null for a jump or the end.
   */
  readonly outErrorMs: number | null;
  readonly inErrorMs: number | null;
  /** Wall ms from the fade-out's end to the fade-in's start (negative: the fades overlap). */
  readonly gapMs: number;
  /** The standby's lateness predicted at the commit (content ms). */
  readonly predictedErrorMs: number | null;
  /** The start latency estimate in use (wall ms). */
  readonly startLeadMs: number;
  /** The guards in use at this join (wall ms): fade-out end before the cut, fade-in start after. */
  readonly outGuardMs: number;
  readonly inGuardMs: number;
  /** The audio clock's observed step (ms), and the element-vs-audio clock spread in use (ms). */
  readonly clockStepMs: number;
  readonly clockSpreadMs: number;
  /** The decks left and joined, and when the fade-out ended / the fade-in began (audio clock, s). */
  readonly fromDeck: 0 | 1;
  readonly toDeck: 0 | 1;
  readonly outAt: number | null;
  readonly inAt: number | null;
}

export interface PlayerConfig extends SchedulerConfig {
  /** Seconds between an element's reported position and its audio reaching the graph. */
  pipelineLatencyS: number;
}

export const DEFAULT_PLAYER_CONFIG: PlayerConfig = { ...DEFAULT_SCHEDULER_CONFIG, pipelineLatencyS: 0 };

export interface PlayerClockInit {
  /** The media URL at mount (null: ask `getPlaybackUrl` for one). */
  url: string | null;
  hasVideo: boolean;
  /** Media duration (ms), for "Play original"; null to use the element's. */
  durationMs: number | null;
  timeline: Timeline;
  getPlaybackUrl: () => Promise<string>;
  env: PlayerEnv;
  config?: Partial<PlayerConfig>;
  onBoundary?: (event: BoundaryEvent) => void;
}

/** The player's own controls (beyond PlaybackClock), for PlayerBar and PlayerVideo. */
export interface PlayerControlsState {
  readonly rate: number;
  readonly volume: number;
  readonly muted: boolean;
  /** Playing the source with no cuts, for comparison. */
  readonly original: boolean;
  /** Which deck's video is showing. */
  readonly visibleDeck: 0 | 1;
  readonly hasVideo: boolean;
  /** Source duration (ms), once known. */
  readonly sourceDurationMs: number;
  /** Playing, but waiting for media data. */
  readonly buffering: boolean;
}

export interface PlayerControls {
  readonly controls: PlayerControlsState;
  subscribeControls(listener: () => void): Unsubscribe;
  setRate(rate: number): void;
  setVolume(volume: number): void;
  setMuted(muted: boolean): void;
  setOriginal(original: boolean): void;
  /** The decks' elements (videos for media with video), in deck order. */
  readonly elements: readonly MediaLike[];
}

type DeckPhase = "idle" | "busy" | "seeking" | "ready" | "prerolling";

interface Deck {
  readonly index: 0 | 1;
  readonly media: MediaLike;
  /** The deck's gain automation: Web Audio once the graph exists, else the element volume. */
  plan: GainPlan;
  /** The element-volume gain used without Web Audio. */
  readonly soft: SoftGain;
  loaded: boolean;
  seekPending: boolean;
  phase: DeckPhase;
  target: StandbyTarget | null;
  /** When a busy deck may be released (audio clock, s). */
  releaseAt: number;
  advancing: boolean;
  lastPosMs: number;
  /** The rate the element is set to now. */
  rate: number;
  /** Seek to apply once metadata arrives (ms). */
  pendingSeekMs: number | null;
  readyAt: number;
  videoFrameHandle: number | null;
  /** A preroll waiting for its precise start. */
  prerollTimer: number | null;
  /** Steady (audio ms, element ms − rate × audio ms) samples, for `predictedPos`. */
  fit: ClockFit;
  /** When play() was called for the preroll (wall ms), until it is seen moving. */
  prerollPlayedAt: number | null;
  readonly off: (() => void)[];
}

type Transition =
  | {
      kind: "switch";
      to: Deck;
      range: number;
      /** The active deck's fade-out ends (audio clock, s). */
      outAt: number;
      /** The joining deck's fade-in begins. */
      inAt: number;
      plannedEndMs: number;
      plannedStartMs: number;
      predictedErrorMs: number;
      fromRange: number;
    }
  | {
      kind: "jump";
      phase: "fading" | "seeking";
      at: number;
      range: number;
      toMs: number;
      fromRange: number;
      plannedEndMs: number;
      reason: BoundaryEvent["reason"];
    }
  | { kind: "end"; at: number; fromRange: number; plannedEndMs: number }
  | { kind: "pause"; at: number };

type Mode = "paused" | "playing" | "recovering";

const HAVE_CURRENT_DATA = 2;
const HAVE_FUTURE_DATA = 3;
const MEDIA_ERR_ABORTED = 1;

function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

interface ClockFit {
  rate: number;
  samples: [number, number][];
}

/** A least-squares line through a fit's samples (at least 15), or null. */
function fitLine(fit: ClockFit): { at: (t: number) => number; residuals: number[] } | null {
  const xs = fit.samples;
  const n = xs.length;
  if (n < 15) return null;
  const mt = xs.reduce((s, [t]) => s + t, 0) / n;
  const md = xs.reduce((s, [, d]) => s + d, 0) / n;
  const den = xs.reduce((s, [t]) => s + (t - mt) ** 2, 0);
  const slope = den === 0 ? 0 : xs.reduce((s, [t, d]) => s + (t - mt) * (d - md), 0) / den;
  const at = (t: number) => md + slope * (t - mt);
  return { at, residuals: xs.map(([t, d]) => d - at(t)) };
}

/** The p02..p98 range of a fit's residuals, in wall ms (at least 20 samples), or null. */
function fitSpread(fit: ClockFit): number | null {
  if (fit.samples.length < 20) return null;
  const line = fitLine(fit);
  if (line === null) return null;
  const r = [...line.residuals].sort((a, b) => a - b);
  const n = r.length;
  return ((r[Math.ceil(0.98 * (n - 1))] ?? 0) - (r[Math.floor(0.02 * (n - 1))] ?? 0)) / fit.rate;
}

export class PlayerClock implements PlaybackClock, PlayerControls {
  private current: PlaybackState;
  private controlsState: PlayerControlsState;
  private editTimeline: Timeline;
  private playTimeline: Timeline;
  private readonly config: PlayerConfig;
  private readonly env: PlayerEnv;
  private readonly decks: [Deck, Deck];
  private active: Deck;
  private activeRange = 0;
  private graph: AudioGraph | null = null;
  private graphTried = false;
  private offGraphState: (() => void) | null = null;
  private primed = false;
  private mode: Mode = "paused";
  private transition: Transition | null = null;
  private awaitingStart = false;
  /** play() asked while the AudioContext wasn't running: start once it is. */
  private startWhenRunning = false;
  private resumeAfterLoad = false;
  /** Recovering, and the fresh URL has been set on the decks. */
  private reloading = false;
  private refreshTimer: number | null = null;
  /** The last error was the browser refusing play(): the next play() clears it. */
  private blocked = false;
  /** "Play original" asked for before the duration was known. */
  private originalPending = false;
  private lastEdited: number | null = null;
  private lastCoarse = 0;
  private interval: number | null = null;
  private frameHandle: number | null = null;
  private errors: number[] = [];
  /** Start-latency samples (wall ms) and the estimate in use. */
  private leadSamples: number[] = [];
  /** Recent clock-spread measurements (wall ms), from closed fits. */
  private clockSpreads: number[] = [];
  private leadSeen = 0;
  private startLeadMs: number;
  private disposed = false;
  private readonly listeners = new Set<() => void>();
  private readonly controlListeners = new Set<() => void>();
  private readonly frames = new Set<(frame: PlaybackFrame) => void>();
  private readonly getPlaybackUrl: () => Promise<string>;
  private readonly onBoundary: ((event: BoundaryEvent) => void) | undefined;
  private readonly mediaDurationMs: number | null;

  constructor(init: PlayerClockInit) {
    this.env = init.env;
    this.config = { ...DEFAULT_PLAYER_CONFIG, ...init.config };
    this.startLeadMs = this.config.startLeadMs;
    this.editTimeline = init.timeline;
    this.playTimeline = init.timeline;
    this.getPlaybackUrl = init.getPlaybackUrl;
    this.onBoundary = init.onBoundary;
    this.mediaDurationMs = init.durationMs;
    const start = placeEdited(init.timeline, 0);
    this.current = {
      playing: false,
      sourceMs: start.sourceMs,
      editedMs: 0,
      durationEditedMs: init.timeline.total_ms,
      ready: false,
      error: null,
    };
    this.controlsState = {
      rate: 1,
      volume: 1,
      muted: false,
      original: false,
      visibleDeck: 0,
      hasVideo: init.hasVideo,
      sourceDurationMs: init.durationMs ?? 0,
      buffering: false,
    };
    const kind = init.hasVideo ? "video" : "audio";
    this.decks = [this.makeDeck(0, kind, init.url), this.makeDeck(1, kind, init.url)];
    this.active = this.decks[0];
    this.active.pendingSeekMs = start.sourceMs;
    this.activeRange = this.rangeAt(start.sourceMs);
    if (init.url === null) {
      this.getPlaybackUrl().then(
        (url) => {
          if (this.disposed) return;
          for (const deck of this.decks) deck.media.src = url;
        },
        () => {
          if (!this.disposed) this.fail("The media couldn't be loaded. Reload the page to try again.");
        },
      );
    }
  }

  // --- PlaybackClock --------------------------------------------------------------------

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
    if (this.disposed) return;
    if (this.blocked) {
      // The browser refused the last play(); this one comes from a user gesture.
      this.blocked = false;
      this.update({ error: null });
    }
    if (this.mode === "recovering" && this.current.error === null) {
      this.resumeAfterLoad = true;
      this.update({ playing: true });
      return;
    }
    if (this.mode !== "paused" || !this.current.ready || this.current.error !== null) return;
    if (this.playTimeline.total_ms === 0) return;
    // A user gesture: the only safe moment to create or resume the AudioContext.
    this.ensureGraph();
    this.graph?.resume();
    this.primeStandby();
    if (this.atEnd()) this.place(this.placeEditedPos(0));
    this.cancelTransition();
    if (this.graph !== null && this.graph.state() !== "running") {
      // Suspended or interrupted: start when the context runs (its clock drives every fade).
      this.startWhenRunning = true;
      this.update({ playing: true });
      return;
    }
    this.start();
  }

  pause(): void {
    this.startWhenRunning = false;
    if (this.mode === "recovering") {
      this.resumeAfterLoad = false;
      this.update({ playing: false });
      return;
    }
    if (this.mode !== "playing") {
      if (this.current.playing) this.update({ playing: false });
      return;
    }
    this.update({ ...this.position(), playing: false });
    this.mode = "paused";
    this.awaitingStart = false;
    this.setBuffering(false);
    this.cancelTransition();
    this.releaseStandby();
    const at = this.fadeOutActive(this.audioNow() + this.config.dipMs / 1000, this.config.dipMs);
    this.transition = { kind: "pause", at };
    this.emitFrame();
  }

  toggle(): void {
    if (this.current.playing) this.pause();
    else this.play();
  }

  seekSource(ms: number): void {
    if (this.disposed) return;
    const placed = this.controlsState.original
      ? { sourceMs: this.clampSource(ms), editedMs: this.editTimeline.sourceToEdited(this.clampSource(ms)) }
      : placeSource(this.editTimeline, ms);
    this.seekTo(placed, "seek");
  }

  seekEdited(ms: number): void {
    if (this.disposed) return;
    this.seekTo(placeEdited(this.editTimeline, ms), "seek");
  }

  setTimeline(timeline: Timeline): void {
    if (timeline === this.editTimeline || this.disposed) return;
    this.editTimeline = timeline;
    if (!this.controlsState.original || this.originalPending) this.playTimeline = timeline;
    this.replan("timeline");
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.mode = "paused";
    this.stopLoops();
    if (this.refreshTimer !== null) this.env.clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    for (const deck of this.decks) {
      this.cancelPreroll(deck);
      if (deck.videoFrameHandle !== null) deck.media.cancelVideoFrameCallback?.(deck.videoFrameHandle);
      for (const off of deck.off) off();
      if (!deck.media.paused) deck.media.pause();
      deck.media.removeAttribute("src");
      // Reloading with no src releases the network connection and the decoder.
      if (deck.media.readyState > 0) deck.media.load();
    }
    this.offGraphState?.();
    this.graph?.close();
    this.graph = null;
    this.listeners.clear();
    this.controlListeners.clear();
    this.frames.clear();
  }

  // --- PlayerControls -------------------------------------------------------------------

  get controls(): PlayerControlsState {
    return this.controlsState;
  }

  get elements(): readonly MediaLike[] {
    return this.decks.map((d) => d.media);
  }

  subscribeControls(listener: () => void): Unsubscribe {
    this.controlListeners.add(listener);
    return () => {
      this.controlListeners.delete(listener);
    };
  }

  setRate(rate: number): void {
    if (!(rate > 0) || rate === this.controlsState.rate || this.disposed) return;
    if (this.mode !== "playing" || this.transition?.kind === "end" || this.transition?.kind === "pause") {
      this.updateControls({ rate });
      for (const deck of this.decks) this.setDeckRate(deck, rate);
      return;
    }
    // Playing. Changing a playing element's rate makes Chrome's time-stretcher jump its output
    // (measured: ~12 ms forward or ~26 ms back, at once), which no guard can predict. So a rate
    // change is a jump to where playback is: fade out at the old rate, apply the new rate while
    // silent, re-seek the deck to its own position (realigning the stretcher), fade back in.
    const oldRate = this.controlsState.rate;
    const t = this.transition;
    let toMs: number;
    if (t?.kind === "jump") {
      toMs = t.toMs;
    } else {
      this.cancelTransition();
      toMs = this.posMs(this.active) + this.config.dipMs * oldRate;
    }
    const at = t?.kind === "jump" && t.phase === "fading" ? t.at : this.audioNow() + this.config.dipMs / 1000;
    const loc = locate(this.playTimeline.kept, toMs);
    if (loc.kind === "end") {
      this.releaseStandby();
      const silentAt = this.fadeOutActive(at, this.config.dipMs);
      this.transition = { kind: "end", at: silentAt, fromRange: this.activeRange, plannedEndMs: toMs };
      this.updateControls({ rate });
      return;
    }
    if (loc.kind === "cut") toMs = (this.playTimeline.kept[loc.range] as Range)[0];
    if (t?.kind === "jump" && t.phase === "seeking") {
      // Already silent and seeking: apply the rate and seek again.
      this.updateControls({ rate });
      for (const deck of this.decks) this.setDeckRate(deck, rate);
      this.seekDeck(this.active, t.toMs);
      return;
    }
    // Planned at the old rate (the decks still run at it until the jump's seek).
    this.beginJump(at, this.config.dipMs, loc.range, toMs, "rate", this.posMs(this.active));
    this.updateControls({ rate });
  }

  setVolume(volume: number): void {
    const v = Math.min(1, Math.max(0, volume));
    if (v === this.controlsState.volume) return;
    this.updateControls({ volume: v });
    this.applyVolume();
  }

  setMuted(muted: boolean): void {
    if (muted === this.controlsState.muted) return;
    this.updateControls({ muted });
    this.applyVolume();
  }

  setOriginal(original: boolean): void {
    if (original === this.controlsState.original || this.disposed) return;
    this.updateControls({ original });
    if (original && this.sourceDuration() === 0) {
      // The duration (and so the whole-source timeline) isn't known yet: wait for the metadata.
      this.originalPending = true;
      return;
    }
    this.originalPending = false;
    this.playTimeline = original ? this.identityTimeline() : this.editTimeline;
    this.replan("timeline");
  }

  // --- deck setup -----------------------------------------------------------------------

  private makeDeck(index: 0 | 1, kind: "audio" | "video", url: string | null): Deck {
    const media = this.env.createMedia(kind);
    // Cross-origin media must be CORS-enabled to be routed through Web Audio (else silence).
    media.crossOrigin = "anonymous";
    media.preload = "auto";
    const soft = new SoftGain(media, () => this.masterVolume());
    const deck: Deck = {
      index,
      media,
      plan: new GainPlan(soft, () => this.audioNow(), index === 0 ? 1 : 0),
      soft,
      loaded: false,
      seekPending: false,
      phase: "idle",
      target: null,
      releaseAt: 0,
      advancing: false,
      lastPosMs: 0,
      rate: 1,
      pendingSeekMs: null,
      readyAt: 0,
      videoFrameHandle: null,
      prerollTimer: null,
      prerollPlayedAt: null,
      fit: { rate: 1, samples: [] },
      off: [],
    };
    const on = (type: string, handler: () => void) => {
      media.addEventListener(type, handler);
      deck.off.push(() => {
        media.removeEventListener(type, handler);
      });
    };
    on("loadedmetadata", () => {
      this.onLoaded(deck);
    });
    on("seeked", () => {
      deck.seekPending = false;
      deck.readyAt = this.env.now();
    });
    on("error", () => {
      this.onMediaError(deck);
    });
    on("waiting", () => {
      if (deck === this.active && this.mode === "playing") this.startBuffering();
    });
    on("stalled", () => {
      if (deck === this.active && this.mode === "playing" && deck.media.readyState < HAVE_FUTURE_DATA) this.startBuffering();
    });
    on("playing", () => {
      if (deck === this.active) this.setBuffering(false);
    });
    on("ended", () => {
      if (deck === this.active && this.mode === "playing" && this.transition?.kind !== "end") {
        this.transition = null;
        this.finish();
      }
    });
    if (url !== null) media.src = url;
    return deck;
  }

  private onLoaded(deck: Deck): void {
    if (this.disposed) return;
    deck.loaded = true;
    if (this.mediaDurationMs === null && Number.isFinite(deck.media.duration) && this.controlsState.sourceDurationMs === 0) {
      this.updateControls({ sourceDurationMs: Math.round(deck.media.duration * 1000) });
      if (this.originalPending && this.controlsState.original) {
        this.originalPending = false;
        this.playTimeline = this.identityTimeline();
        this.replan("timeline");
      }
    }
    if (deck.pendingSeekMs !== null) {
      this.seekDeck(deck, deck.pendingSeekMs);
      deck.pendingSeekMs = null;
    }
    if (deck === this.active) {
      if (this.mode === "recovering") {
        this.mode = "paused";
        this.reloading = false;
        const resume = this.resumeAfterLoad;
        this.resumeAfterLoad = false;
        this.update({ playing: false });
        if (resume) this.play();
      } else if (!this.current.ready) {
        this.update({ ready: true });
      }
    }
  }

  private seekDeck(deck: Deck, ms: number): void {
    if (!deck.loaded) {
      deck.pendingSeekMs = ms;
      return;
    }
    deck.seekPending = true;
    deck.advancing = false;
    deck.media.currentTime = ms / 1000;
    deck.lastPosMs = ms;
  }

  // --- the audio graph and gains ----------------------------------------------------------

  private ensureGraph(): void {
    if (this.graphTried) return;
    this.graphTried = true;
    const graph = this.env.createAudioGraph();
    if (graph === null) return;
    this.graph = graph;
    // Move each deck from its element volume to a Web Audio gain, silent until it starts.
    for (const deck of this.decks) {
      deck.media.volume = 1;
      deck.plan = new GainPlan(graph.attach(deck.media), () => this.audioNow(), 0);
    }
    graph.master.value = this.masterVolume();
    this.offGraphState = graph.onStateChange(() => {
      this.onGraphState();
    });
  }

  /** The AudioContext stopped (suspended, or "interrupted" on iOS) or started running again. */
  private onGraphState(): void {
    const graph = this.graph;
    if (graph === null || this.disposed) return;
    const state = graph.state();
    if (state === "running") {
      if (this.startWhenRunning && this.mode === "paused") {
        this.startWhenRunning = false;
        this.start();
      }
      return;
    }
    if (state === "closed") return;
    // Its clock no longer moves, so no fade can be relied on: stop the elements at once.
    if (this.mode === "playing") {
      this.update({ ...this.position(), playing: false });
      this.mode = "paused";
      this.awaitingStart = false;
      this.cancelTransition();
      this.transition = null;
      for (const deck of this.decks) {
        this.cancelPreroll(deck);
        deck.media.pause();
        deck.plan.set(0);
        if (deck.phase === "prerolling" || deck.phase === "busy") {
          deck.phase = "idle";
          deck.target = null;
        }
      }
      this.stopLoops();
      this.emitFrame();
    }
  }

  /**
   * iOS lets a media element play with sound only once it has played inside a user gesture;
   * the standby is started later from a timer, so play and pause it once here, in the gesture.
   */
  private primeStandby(): void {
    if (this.primed) return;
    this.primed = true;
    const standby = this.standby().media;
    if (!standby.paused) return;
    let result: Promise<void> | undefined;
    try {
      result = standby.play();
    } catch {
      result = undefined;
    }
    standby.pause();
    result?.catch(() => undefined);
  }

  private masterVolume(): number {
    return this.controlsState.muted ? 0 : this.controlsState.volume;
  }

  private applyVolume(): void {
    const v = this.masterVolume();
    if (this.graph !== null) {
      const now = this.graph.now();
      const master = this.graph.master;
      master.cancelScheduledValues(now);
      master.setValueAtTime(master.value, now);
      master.linearRampToValueAtTime(v, now + 0.02);
    } else {
      for (const deck of this.decks) deck.soft.sync();
    }
  }

  private audioNow(): number {
    return this.graph !== null ? this.graph.now() : this.env.now() / 1000;
  }

  /**
   * The fade-out guard (wall ms): the configured margin, plus the measured spread of the
   * element clock against the audio clock (or the audio clock's step, if larger), plus the
   * time-stretch margin at rates other than 1.
   */
  private outGuardMs(): number {
    const stretch = this.controlsState.rate === 1 ? 0 : this.config.stretchGuardOutMs;
    const step = (this.graph?.clockStep() ?? 0) * 1000;
    return this.config.guardMs + Math.max(step, this.clockSpreadMs()) + stretch;
  }

  /** The fade-in guard (wall ms): the margin plus the measured clock spread. */
  private inGuardMs(): number {
    const stretch = this.controlsState.rate === 1 ? 0 : this.config.stretchGuardInMs;
    return this.config.guardInMs + this.clockSpreadMs() + stretch;
  }

  /**
   * How far the audio entering the graph can be from where the element clock and the audio
   * clock together say it is (wall ms): the spread of `element.currentTime − rate ×
   * AudioContext.currentTime` over steady playback (detrended). The audio clock moves in
   * callback-sized jumps (2.7–11.6 ms measured) against the element clock, so this spread is
   * the width of the uncertainty, measured on this machine at runtime; where that window sits
   * differs by platform (measured: audio entering the graph −2.6..0 ms from currentTime on
   * macOS, spread ~2.8; −1.2..+3.4 ms on Linux headless with a null sink). So each guard
   * allows a whole spread on its own side. Until measured, a conservative default.
   */
  private clockSpreadMs(): number {
    const live = this.decks.map((d) => fitSpread(d.fit)).filter((x): x is number => x !== null);
    const known = [...this.clockSpreads, ...live];
    return known.length === 0 ? this.config.defaultClockSpreadMs : Math.max(...known);
  }

  /**
   * One (audio ms, element ms − rate × audio ms) sample per playing deck per tick. A fit through
   * them predicts each deck's position (`predictedPos`), so one stale currentTime reading
   * can't move a fade; a pause, seek, rate change or jump starts a new fit.
   */
  private sampleClocks(): void {
    if (this.graph === null) return;
    const t = this.audioNow() * 1000;
    for (const deck of this.decks) {
      const steady = !deck.media.paused && deck.advancing && !deck.seekPending;
      const d = this.posMs(deck) - deck.rate * t;
      const last = deck.fit.samples.at(-1);
      if (!steady || deck.fit.rate !== deck.rate || (last !== undefined && Math.abs(d - last[1]) > 30)) this.closeFit(deck);
      if (!steady) continue;
      deck.fit.rate = deck.rate;
      deck.fit.samples.push([t, d]);
      if (deck.fit.samples.length > 120) deck.fit.samples.shift();
    }
  }

  private closeFit(deck: Deck): void {
    const spread = fitSpread(deck.fit);
    if (spread !== null) this.clockSpreads = [...this.clockSpreads, spread].slice(-8);
    deck.fit = { rate: deck.rate, samples: [] };
  }

  /** Where `deck` is now (source ms): from its fit when it has one, else its currentTime. */
  private predictedPos(deck: Deck): number {
    const line = fitLine(deck.fit);
    if (line === null) return this.posMs(deck);
    const t = this.audioNow() * 1000;
    return line.at(t) + deck.rate * t;
  }

  /** When `deck`, playing kept range `range`, must be silent (audio clock, s). */
  private silentBy(deck: Deck, range: number): number {
    const r = this.playTimeline.kept[range];
    if (r === undefined) return this.audioNow();
    return this.arrivalAt(deck, r[1]) - this.outGuardMs() / 1000;
  }

  /** Audio-clock time at which `deck` reaches source time `ms` (now if it already has). */
  private arrivalAt(deck: Deck, ms: number): number {
    const wallMs = Math.max(0, (ms - this.predictedPos(deck)) / this.controlsState.rate);
    return this.audioNow() + wallMs / 1000 + this.config.pipelineLatencyS;
  }

  /**
   * When the active deck must be silent: a guard before it reaches the end of its kept range
   * (audio clock, s).
   */
  private safetyEnd(): number {
    const range = this.playTimeline.kept[this.activeRange];
    if (range === undefined) return this.audioNow();
    return this.arrivalAt(this.active, range[1]) - this.outGuardMs() / 1000;
  }

  /**
   * Keep the active deck's fade-out armed to end before its range does. Called on every tick
   * (and whenever the range, the position or the rate changes): the crossfade, jump or end
   * that follows replaces it, but if the main thread stalls it still silences the deck.
   */
  private armSafety(): void {
    if (this.mode !== "playing" || this.awaitingStart) return;
    const t = this.transition;
    if (t !== null && t.kind !== "switch") return;
    const end = this.safetyEnd();
    this.active.plan.fadeOutBy(end, this.config.fadeMs / 1000);
    if (t?.kind === "switch") {
      t.outAt = this.active.plan.silentFrom ?? end;
      // The joining deck is armed too: a stall right after the commit must not let it play
      // on past its own (possibly very short) range.
      t.to.plan.fadeOutBy(this.silentBy(t.to, t.range), this.config.fadeMs / 1000);
    }
  }

  /** Fade the active deck out by `at` (never later than its safety end); returns when it is silent. */
  private fadeOutActive(at: number, durMs: number): number {
    const end = Math.min(at, this.safetyEnd());
    this.active.plan.fadeOutBy(end, durMs / 1000);
    return this.active.plan.silentFrom ?? end;
  }

  /** A fade-in length (s) that fits well inside the range being joined. */
  private fadeInSeconds(range: number, fromMs: number, durMs = this.config.fadeMs): number {
    const r = this.playTimeline.kept[range];
    // Leave room in the range for the guard and a fade-out of the same length.
    const room = r === undefined ? durMs : ((r[1] - fromMs) / this.controlsState.rate - this.outGuardMs()) / 2;
    return Math.max(0.0005, Math.min(durMs, room) / 1000);
  }

  /** Fade the active deck in from now (it is moving, inside its kept range), and arm its fade-out. */
  private fadeInActive(): void {
    const pos = this.posMs(this.active);
    const range = this.playTimeline.kept[this.activeRange];
    // Too close to the range end to fade in and out again safely: stay silent (the scheduler
    // moves on to the next range).
    if (range === undefined || (range[1] - pos) / this.controlsState.rate <= this.outGuardMs() + 1) return;
    // The audio entering the graph may lag the element (time-stretch): wait the in-guard.
    this.active.plan.fadeIn(this.audioNow() + this.inGuardMs() / 1000, this.fadeInSeconds(this.activeRange, pos, this.config.dipMs));
    this.armSafety();
  }

  // --- playing --------------------------------------------------------------------------

  private start(): void {
    const target = this.current.sourceMs;
    this.activeRange = this.rangeAt(target);
    const deck = this.active;
    if (Math.abs(deck.media.currentTime * 1000 - target) > 2 || deck.seekPending) this.seekDeck(deck, target);
    deck.plan.set(0);
    this.setDeckRate(deck, this.controlsState.rate);
    this.playMedia(deck);
    deck.advancing = false;
    deck.lastPosMs = deck.media.currentTime * 1000;
    this.awaitingStart = true;
    this.mode = "playing";
    this.lastEdited = this.current.editedMs;
    this.update({ playing: true });
    this.startLoops();
  }

  private playMedia(deck: Deck): void {
    let result: Promise<void> | undefined;
    try {
      result = deck.media.play();
    } catch {
      result = undefined;
    }
    result?.catch((error: unknown) => {
      if (this.disposed) return;
      // An AbortError is a play() interrupted by our own pause() or a new src.
      const name = error instanceof Error ? error.name : "";
      if (name === "AbortError") return;
      if (deck !== this.active) {
        // The standby couldn't start: let it go; the scheduler falls back to a jump.
        if (deck.phase === "prerolling") {
          this.cancelPreroll(deck);
          deck.phase = "idle";
          deck.target = null;
        }
        return;
      }
      if (this.mode !== "playing") return;
      if (name === "NotAllowedError") this.blockedByBrowser();
      else this.fail("The media couldn't be played.");
    });
  }

  /** The browser refused play() (autoplay policy): stop, and let the next user play() retry. */
  private blockedByBrowser(): void {
    this.stopEverything();
    this.blocked = true;
    this.update({ playing: false, error: "The browser blocked playback. Press play to start." });
  }

  private setDeckRate(deck: Deck, rate: number): void {
    deck.rate = rate;
    deck.media.playbackRate = rate;
  }

  /** Pause the standby, silence it, and point it nowhere (the scheduler prepares it again). */
  private releaseStandby(): void {
    const standby = this.standby();
    this.cancelPreroll(standby);
    if (standby.videoFrameHandle !== null) {
      standby.media.cancelVideoFrameCallback?.(standby.videoFrameHandle);
      standby.videoFrameHandle = null;
    }
    standby.plan.set(0);
    if (!standby.media.paused) standby.media.pause();
    this.setDeckRate(standby, this.controlsState.rate);
    if (standby.phase === "prerolling" || standby.phase === "busy") {
      standby.phase = "idle";
      standby.target = null;
    }
  }

  private cancelPreroll(deck: Deck): void {
    if (deck.prerollTimer !== null) this.env.clearTimeout(deck.prerollTimer);
    deck.prerollTimer = null;
    deck.prerollPlayedAt = null;
  }

  /**
   * A prerolling standby was just seen moving: work out when it really started (from how far
   * it got) and fold that start latency into the estimate: the median of the last few, with
   * an implausibly slow first one (a cold start) left out.
   */
  private learnStartLead(deck: Deck, posMs: number): void {
    const playedAt = deck.prerollPlayedAt;
    deck.prerollPlayedAt = null;
    if (playedAt === null || deck.target === null) return;
    const started = this.env.now() - (posMs - deck.target.seekMs) / deck.rate;
    const latency = Math.max(0, started - playedAt);
    if (started - playedAt < -5 || latency > 300) return; // a stall or a misread: ignore
    this.leadSeen += 1;
    if (this.leadSeen === 1 && latency > PLAUSIBLE_FIRST_LEAD_MS) return;
    this.leadSamples = [...this.leadSamples, latency].slice(-LEAD_SAMPLES);
    this.startLeadMs = Math.min(150, median(this.leadSamples));
  }

  private standby(): Deck {
    return this.decks[this.active.index === 0 ? 1 : 0];
  }

  private startLoops(): void {
    if (this.interval === null) {
      this.interval = this.env.setInterval(() => {
        this.tick();
      }, TICK_MS);
    }
    if (this.frameHandle === null) {
      const step = () => {
        this.frameHandle = null;
        this.onAnimationFrame();
        if (this.mode !== "paused" && !this.disposed) this.frameHandle = this.env.requestFrame(step);
      };
      this.frameHandle = this.env.requestFrame(step);
    }
  }

  private stopLoops(): void {
    if (this.interval !== null) this.env.clearInterval(this.interval);
    if (this.frameHandle !== null) this.env.cancelFrame(this.frameHandle);
    this.interval = null;
    this.frameHandle = null;
  }

  /** The lookahead loop. Public for tests that drive time by hand. */
  tick(): void {
    if (this.disposed) return;
    const now = this.audioNow();
    if (this.graph === null) for (const deck of this.decks) deck.soft.apply(now);
    for (const deck of this.decks) this.observe(deck);
    this.sampleClocks();

    this.runTransition(now);

    const standby = this.standby();
    if (standby.phase === "busy" && now >= standby.releaseAt) {
      standby.plan.set(0);
      standby.media.pause();
      this.setDeckRate(standby, this.controlsState.rate);
      standby.phase = "idle";
      standby.target = null;
      this.showDeck(this.active.index);
    }

    if (this.mode === "playing" && this.controlsState.buffering && this.active.advancing) this.setBuffering(false);

    if (this.mode === "playing" && this.awaitingStart && this.active.advancing && !this.active.seekPending) {
      this.awaitingStart = false;
      this.fadeInActive();
    }

    if (this.mode === "playing" && this.transition === null && !this.awaitingStart && !this.controlsState.buffering) {
      for (const action of decide({
        kept: this.playTimeline.kept,
        rate: this.controlsState.rate,
        active: { range: this.activeRange, posMs: this.predictedPos(this.active) },
        standby: this.standbyView(),
        config: { ...this.config, startLeadMs: this.startLeadMs, guardMs: this.outGuardMs(), guardInMs: this.inGuardMs() },
      })) {
        this.apply(action);
      }
    }

    this.armSafety();

    if (this.mode === "paused" && this.transition === null) this.stopLoops();
  }

  private observe(deck: Deck): void {
    const pos = this.posMs(deck);
    if (!deck.media.paused && !deck.seekPending && pos > deck.lastPosMs + 0.05) {
      if (!deck.advancing && deck.phase === "prerolling" && deck.prerollPlayedAt !== null && deck.target !== null) {
        this.learnStartLead(deck, pos);
      }
      deck.advancing = true;
    } else if (deck === this.active && !deck.media.paused && pos <= deck.lastPosMs && this.controlsState.buffering) {
      deck.advancing = false;
    }
    deck.lastPosMs = pos;
    if (deck.phase === "seeking" && deck.loaded && !deck.seekPending && deck.pendingSeekMs === null) {
      const enough = deck.media.readyState >= HAVE_FUTURE_DATA;
      // A browser that won't buffer a paused element further (HAVE_CURRENT_DATA) is used anyway
      // after a moment: a late standby just leaves a short silence at the join.
      const lenient = deck.media.readyState >= HAVE_CURRENT_DATA && this.env.now() - deck.readyAt > 250;
      if (enough || lenient) deck.phase = "ready";
    }
  }

  private standbyView(): StandbyView {
    const s = this.standby();
    if (s.phase === "busy") return { phase: "busy" };
    if (s.target === null || s.phase === "idle") return { phase: "idle" };
    if (s.phase === "seeking") return { phase: "seeking", target: s.target };
    if (s.phase === "ready") return { phase: "ready", target: s.target };
    return { phase: "prerolling", target: s.target, posMs: this.predictedPos(s), advancing: s.advancing, rate: s.rate };
  }

  private apply(action: Action): void {
    const standby = this.standby();
    const now = this.audioNow();
    const lat = this.config.pipelineLatencyS;
    switch (action.type) {
      case "prepare": {
        this.cancelPreroll(standby);
        if (standby.videoFrameHandle !== null) {
          standby.media.cancelVideoFrameCallback?.(standby.videoFrameHandle);
          standby.videoFrameHandle = null;
        }
        standby.plan.set(0);
        if (!standby.media.paused) standby.media.pause();
        this.setDeckRate(standby, this.controlsState.rate);
        standby.target = action.target;
        standby.phase = "seeking";
        this.seekDeck(standby, action.target.seekMs);
        return;
      }
      case "preroll": {
        standby.plan.set(0);
        standby.phase = "prerolling";
        standby.advancing = false;
        const go = () => {
          standby.prerollTimer = null;
          standby.prerollPlayedAt = this.env.now();
          this.playMedia(standby);
        };
        if (action.inMs < 1) go();
        else standby.prerollTimer = this.env.setTimeout(go, action.inMs);
        return;
      }
      case "nudge":
        this.setDeckRate(standby, action.rate);
        return;
      case "crossfade": {
        this.setDeckRate(standby, this.controlsState.rate);
        const outAt = this.fadeOutActive(now + action.outEndInMs / 1000 + lat, this.config.fadeMs);
        const range = this.playTimeline.kept[this.activeRange] as Range;
        const next = this.playTimeline.kept[action.range] as Range;
        const inAt = now + action.inStartInMs / 1000 + lat;
        standby.plan.fadeIn(inAt, this.fadeInSeconds(action.range, next[0]));
        standby.plan.fadeOutBy(this.silentBy(standby, action.range), this.config.fadeMs / 1000);
        this.transition = {
          kind: "switch",
          to: standby,
          range: action.range,
          outAt,
          inAt,
          plannedEndMs: range[1],
          plannedStartMs: next[0],
          predictedErrorMs: action.errorMs,
          fromRange: this.activeRange,
        };
        this.watchVideoJoin(standby, next[0]);
        return;
      }
      case "jump": {
        const range = this.playTimeline.kept[this.activeRange] as Range;
        this.beginJump(now + action.inMs / 1000 + lat, this.config.fadeMs, action.range, action.toMs, action.reason, range[1]);
        return;
      }
      case "end": {
        const at = this.fadeOutActive(now + action.inMs / 1000 + lat, this.config.fadeMs);
        const range = this.playTimeline.kept[this.activeRange];
        this.transition = { kind: "end", at, fromRange: this.activeRange, plannedEndMs: range?.[1] ?? this.posMs(this.active) };
        return;
      }
    }
  }

  private beginJump(at: number, durMs: number, range: number, toMs: number, reason: BoundaryEvent["reason"], plannedEndMs: number): void {
    // The standby may have been prerolling for this join: let it go.
    this.releaseStandby();
    const silentAt = this.fadeOutActive(at, durMs);
    this.transition = { kind: "jump", phase: "fading", at: silentAt, range, toMs, fromRange: this.activeRange, plannedEndMs, reason };
  }

  private runTransition(now: number): void {
    const t = this.transition;
    if (t === null) return;
    switch (t.kind) {
      case "switch": {
        if (now < t.outAt) return;
        const from = this.active;
        const rate = this.controlsState.rate;
        const outErrorMs = this.posMs(from) - (now - t.outAt) * 1000 * rate - t.plannedEndMs;
        const inErrorMs = this.posMs(t.to) - (now - t.inAt) * 1000 * rate - t.plannedStartMs;
        this.active = t.to;
        this.activeRange = t.range;
        t.to.phase = "idle";
        t.to.target = null;
        from.phase = "busy";
        from.target = null;
        from.releaseAt = t.outAt + RELEASE_MARGIN_S;
        if (t.to.videoFrameHandle === null) this.showDeck(t.to.index);
        this.transition = null;
        this.onBoundary?.({
          kind: "crossfade",
          fromRange: t.fromRange,
          toRange: t.range,
          plannedEndMs: t.plannedEndMs,
          plannedStartMs: t.plannedStartMs,
          outErrorMs,
          inErrorMs,
          gapMs: (t.inAt - t.outAt) * 1000,
          predictedErrorMs: t.predictedErrorMs,
          startLeadMs: this.startLeadMs,
          outGuardMs: this.outGuardMs(),
          inGuardMs: this.inGuardMs(),
          clockStepMs: (this.graph?.clockStep() ?? 0) * 1000,
          clockSpreadMs: this.clockSpreadMs(),
          fromDeck: from.index,
          toDeck: t.to.index,
          outAt: t.outAt,
          inAt: t.inAt,
        });
        return;
      }
      case "jump": {
        if (t.phase === "fading") {
          if (now < t.at) return;
          t.phase = "seeking";
          this.activeRange = t.range;
          // A rate change waits for this silent moment (see setRate).
          for (const deck of this.decks) if (deck.rate !== this.controlsState.rate) this.setDeckRate(deck, this.controlsState.rate);
          this.seekDeck(this.active, t.toMs);
          if (this.mode === "playing" && this.active.media.paused) this.playMedia(this.active);
          return;
        }
        if (this.active.seekPending || !this.active.advancing) return;
        this.transition = null;
        if (this.mode === "playing") this.fadeInActive();
        const start = this.playTimeline.kept[t.range];
        this.onBoundary?.({
          kind: "jump",
          ...(t.reason === undefined ? {} : { reason: t.reason }),
          fromRange: t.fromRange,
          toRange: t.range,
          plannedEndMs: t.plannedEndMs,
          plannedStartMs: start?.[0] ?? t.toMs,
          outErrorMs: null,
          inErrorMs: null,
          gapMs: 0,
          predictedErrorMs: null,
          startLeadMs: this.startLeadMs,
          outGuardMs: this.outGuardMs(),
          inGuardMs: this.inGuardMs(),
          clockStepMs: (this.graph?.clockStep() ?? 0) * 1000,
          clockSpreadMs: this.clockSpreadMs(),
          fromDeck: this.active.index,
          toDeck: this.active.index,
          outAt: null,
          inAt: null,
        });
        return;
      }
      case "end": {
        if (now < t.at) return;
        this.transition = null;
        this.finish();
        this.onBoundary?.({
          kind: "end",
          fromRange: t.fromRange,
          toRange: -1,
          plannedEndMs: t.plannedEndMs,
          plannedStartMs: t.plannedEndMs,
          outErrorMs: null,
          inErrorMs: null,
          gapMs: 0,
          predictedErrorMs: null,
          startLeadMs: this.startLeadMs,
          outGuardMs: this.outGuardMs(),
          inGuardMs: this.inGuardMs(),
          clockStepMs: (this.graph?.clockStep() ?? 0) * 1000,
          clockSpreadMs: this.clockSpreadMs(),
          fromDeck: this.active.index,
          toDeck: this.active.index,
          outAt: null,
          inAt: null,
        });
        return;
      }
      case "pause": {
        if (now < t.at) return;
        this.transition = null;
        if (this.mode !== "playing") {
          this.active.media.pause();
          this.active.plan.set(0);
        }
        return;
      }
    }
  }

  /** The end of the edit: stop there. */
  private finish(): void {
    this.stopEverything();
    const end = this.placeEditedPos(this.playTimeline.total_ms);
    this.update({ ...this.report(end.sourceMs), playing: false });
    this.emitFrame();
  }

  /** Pause and silence both decks at once, drop the transition, stop the loops. */
  private stopEverything(): void {
    this.cancelTransition();
    this.transition = null;
    this.stopLoops();
    for (const deck of this.decks) {
      this.cancelPreroll(deck);
      deck.media.pause();
      deck.plan.set(0);
    }
    this.releaseStandby();
    this.mode = "paused";
    this.awaitingStart = false;
    this.startWhenRunning = false;
    this.lastEdited = null;
    this.setBuffering(false);
  }

  // --- buffering ------------------------------------------------------------------------

  /** The active deck ran out of data: hold the scheduler and let the standby go. */
  private startBuffering(): void {
    if (this.controlsState.buffering) return;
    this.setBuffering(true);
    this.active.advancing = false;
    if (this.transition?.kind === "switch") this.cancelSwitch();
    this.releaseStandby();
  }

  private setBuffering(buffering: boolean): void {
    if (this.controlsState.buffering !== buffering) this.updateControls({ buffering });
  }

  // --- seeking and replanning -----------------------------------------------------------

  private seekTo(placed: { sourceMs: number; editedMs: number }, reason: BoundaryEvent["reason"]): void {
    this.cancelTransition();
    this.lastEdited = null;
    if (this.mode === "playing") {
      const loc = locate(this.playTimeline.kept, placed.sourceMs);
      this.update(placed);
      this.lastEdited = placed.editedMs;
      const at = this.audioNow() + this.config.dipMs / 1000;
      if (loc.kind === "end") {
        this.releaseStandby();
        const silentAt = this.fadeOutActive(at, this.config.dipMs);
        this.transition = { kind: "end", at: silentAt, fromRange: this.activeRange, plannedEndMs: placed.sourceMs };
      } else {
        this.beginJump(at, this.config.dipMs, loc.range, placed.sourceMs, reason, this.posMs(this.active));
      }
    } else {
      this.update(placed);
      if (this.mode === "paused") {
        this.activeRange = this.rangeAt(placed.sourceMs);
        this.seekDeck(this.active, placed.sourceMs);
      } else {
        // Recovering: the reload restores this position.
        this.active.pendingSeekMs = placed.sourceMs;
      }
    }
    this.emitFrame();
  }

  /** The play timeline changed (an edit, or "Play original"): keep the source position. */
  private replan(reason: BoundaryEvent["reason"]): void {
    const durationEditedMs = this.editTimeline.total_ms;
    if (this.mode !== "playing") {
      const placed = this.controlsState.original
        ? this.report(this.current.sourceMs)
        : placeSource(this.editTimeline, this.current.sourceMs);
      const moved = placed.sourceMs !== this.current.sourceMs;
      this.update({ ...placed, durationEditedMs });
      if (moved && this.mode === "paused") this.seekDeck(this.active, placed.sourceMs);
      else if (moved) this.active.pendingSeekMs = placed.sourceMs;
      this.activeRange = this.rangeAt(placed.sourceMs);
      this.emitFrame();
      return;
    }
    const kept = this.playTimeline.kept;
    const t = this.transition;
    // A committed join was planned on the old ranges: drop it (the scheduler plans again).
    if (t?.kind === "switch") this.cancelSwitch();
    if (t?.kind === "jump") {
      // Re-aim a jump at the new ranges.
      const loc = locate(kept, t.toMs);
      if (loc.kind === "end") {
        // The deck is fading out (or already silent and seeking): just stop when it is silent.
        this.transition = { kind: "end", at: t.phase === "fading" ? t.at : this.audioNow(), fromRange: t.fromRange, plannedEndMs: t.toMs };
      } else {
        if (loc.kind === "cut") t.toMs = (kept[loc.range] as Range)[0];
        t.range = loc.range;
        if (t.phase === "seeking") {
          this.activeRange = t.range;
          this.seekDeck(this.active, t.toMs);
        }
      }
      this.update({ durationEditedMs });
      this.emitFrame();
      return;
    }
    if (t?.kind === "end") {
      this.update({ durationEditedMs });
      return;
    }
    this.lastEdited = null;
    const pos = this.posMs(this.active);
    const loc = locate(kept, pos);
    if (loc.kind === "inside") {
      this.activeRange = loc.range;
      this.update({ ...this.position(), durationEditedMs });
      this.armSafety();
    } else if (loc.kind === "cut") {
      // The audio playing now was just cut: get out of it fast.
      const to = (kept[loc.range] as Range)[0];
      this.update({ ...this.report(to), durationEditedMs });
      this.lastEdited = this.current.editedMs;
      this.beginJump(this.audioNow() + EDIT_DIP_MS / 1000, EDIT_DIP_MS, loc.range, to, reason, pos);
    } else {
      this.update({ durationEditedMs });
      this.releaseStandby();
      this.active.plan.fadeOutBy(this.audioNow() + EDIT_DIP_MS / 1000, EDIT_DIP_MS / 1000);
      const at = this.active.plan.silentFrom ?? this.audioNow();
      this.transition = { kind: "end", at, fromRange: this.activeRange, plannedEndMs: pos };
    }
    this.emitFrame();
  }

  /** Drop a committed join that hasn't swapped yet: silence the joining deck, keep it prerolling. */
  private cancelSwitch(): void {
    const t = this.transition;
    if (t?.kind !== "switch") return;
    t.to.plan.set(0);
    if (t.to.videoFrameHandle !== null) {
      t.to.media.cancelVideoFrameCallback?.(t.to.videoFrameHandle);
      t.to.videoFrameHandle = null;
    }
    this.transition = null;
  }

  /** Drop any transition at once (a seek, play, or pause takes over). */
  private cancelTransition(): void {
    const t = this.transition;
    this.transition = null;
    if (t?.kind !== "switch") return;
    if (this.audioNow() >= t.outAt) {
      // The old deck is already silent: adopt the new one.
      this.active = t.to;
      this.activeRange = t.range;
      this.showDeck(t.to.index);
    }
    t.to.phase = "idle";
    t.to.target = null;
    this.releaseStandby();
  }

  // --- errors and URL refresh -----------------------------------------------------------

  private onMediaError(deck: Deck): void {
    // While recovering, errors from the old URL are expected; only the new URL's count.
    if (this.disposed || (this.mode === "recovering" && !this.reloading) || this.current.error !== null) return;
    const code = deck.media.error?.code ?? 0;
    if (code === MEDIA_ERR_ABORTED) return;
    const now = this.env.now();
    this.errors = [...this.errors.filter((t) => now - t < ERROR_WINDOW_MS), now];
    if (this.errors.length >= 2) {
      console.warn(
        `Cutline player: the media failed to load ${this.errors.length} times. If this keeps happening, check that the ` +
          `storage bucket allows CORS GET requests from ${typeof location === "undefined" ? "this origin" : location.origin}.`,
      );
    }
    if (this.errors.length > MAX_ERRORS) {
      this.fail("The media couldn't be played. Reload the page to try again.");
      return;
    }
    this.recover(REFRESH_BACKOFF_MS[this.errors.length - 1] ?? 3000);
  }

  /** The URL probably expired: get a fresh one, reload both decks, restore the position. */
  private recover(delayMs: number): void {
    const wasPlaying = this.mode === "playing" || (this.mode === "recovering" && this.resumeAfterLoad);
    this.reloading = false;
    const position = this.mode === "playing" ? this.position() : { sourceMs: this.current.sourceMs, editedMs: this.current.editedMs };
    this.cancelTransition();
    this.awaitingStart = false;
    this.mode = "recovering";
    this.resumeAfterLoad = wasPlaying;
    this.update(position);
    for (const deck of this.decks) {
      this.cancelPreroll(deck);
      deck.media.pause();
      deck.plan.set(0);
      deck.loaded = false;
      deck.seekPending = false;
      deck.phase = "idle";
      deck.target = null;
      deck.pendingSeekMs = null;
    }
    this.active.pendingSeekMs = position.sourceMs;
    const refresh = () => {
      this.refreshTimer = null;
      this.getPlaybackUrl().then(
        (url) => {
          if (this.disposed || this.mode !== "recovering") return;
          this.reloading = true;
          for (const deck of this.decks) {
            deck.media.src = url;
            deck.media.load();
          }
        },
        () => {
          if (!this.disposed) this.fail("The media link expired and couldn't be renewed. Reload the page to try again.");
        },
      );
    };
    if (this.refreshTimer !== null) this.env.clearTimeout(this.refreshTimer);
    if (delayMs <= 0) refresh();
    else this.refreshTimer = this.env.setTimeout(refresh, delayMs);
  }

  private fail(message: string): void {
    this.stopEverything();
    this.resumeAfterLoad = false;
    this.update({ error: message, playing: false });
  }

  // --- video ----------------------------------------------------------------------------

  /** Show the joining deck's video on its first frame at or after the join. */
  private watchVideoJoin(deck: Deck, startMs: number): void {
    const request = deck.media.requestVideoFrameCallback;
    if (!this.controlsState.hasVideo || request === undefined) return;
    const check = (_now: number, metadata: { mediaTime: number }) => {
      deck.videoFrameHandle = null;
      const joining = this.transition?.kind === "switch" && this.transition.to === deck;
      if (this.disposed || (!joining && deck !== this.active)) return;
      if (metadata.mediaTime * 1000 >= startMs - 1) this.showDeck(deck.index);
      else deck.videoFrameHandle = request.call(deck.media, check);
    };
    deck.videoFrameHandle = request.call(deck.media, check);
  }

  private showDeck(index: 0 | 1): void {
    if (this.controlsState.visibleDeck !== index) this.updateControls({ visibleDeck: index });
  }

  // --- positions and state --------------------------------------------------------------

  private posMs(deck: Deck): number {
    return deck.media.currentTime * 1000;
  }

  private rangeAt(sourceMs: number): number {
    const loc = locate(this.playTimeline.kept, sourceMs);
    return loc.kind === "end" ? Math.max(0, this.playTimeline.kept.length - 1) : loc.range;
  }

  private atEnd(): boolean {
    if (this.controlsState.original) {
      const duration = this.sourceDuration();
      return duration > 0 && this.current.sourceMs >= duration;
    }
    return this.current.editedMs >= this.editTimeline.total_ms;
  }

  private placeEditedPos(editedMs: number): { sourceMs: number; editedMs: number } {
    if (!this.controlsState.original) return placeEdited(this.editTimeline, editedMs);
    const sourceMs = this.playTimeline.editedToSource(Math.min(Math.max(0, Math.round(editedMs)), this.playTimeline.total_ms));
    return this.report(sourceMs);
  }

  /** The state for a source position: the edit's mapping (original mode may sit in a cut). */
  private report(sourceMs: number): { sourceMs: number; editedMs: number } {
    if (this.controlsState.original) {
      const s = this.clampSource(sourceMs);
      return { sourceMs: s, editedMs: this.editTimeline.sourceToEdited(s) };
    }
    return placeSource(this.editTimeline, sourceMs);
  }

  /** The audible position now: the active deck's time minus the output latency. */
  private position(): { sourceMs: number; editedMs: number } {
    const t = this.transition;
    // Mid-jump (a seek, or a fallback join) the playhead is already where the jump lands.
    if (t?.kind === "jump") {
      if (this.controlsState.original) return this.report(t.toMs);
      const edited = Math.round(editedAt(this.playTimeline.kept, this.playTimeline.offsets, t.range, t.toMs));
      return { editedMs: edited, sourceMs: this.editTimeline.editedToSource(edited) };
    }
    const rate = this.controlsState.rate;
    let pos = this.posMs(this.active);
    if (this.mode === "playing") pos -= ((this.graph?.outputLatency() ?? 0) + this.config.pipelineLatencyS) * 1000 * rate;
    if (this.controlsState.original) return this.report(pos);
    const kept = this.playTimeline.kept;
    let edited = Math.round(editedAt(kept, this.playTimeline.offsets, this.activeRange, pos));
    edited = Math.min(Math.max(0, edited), this.editTimeline.total_ms);
    if (this.mode === "playing" && this.lastEdited !== null) edited = Math.max(edited, this.lastEdited);
    return { editedMs: edited, sourceMs: this.editTimeline.editedToSource(edited) };
  }

  private onAnimationFrame(): void {
    if (this.mode !== "playing" || this.disposed) return;
    const pos = this.position();
    this.lastEdited = pos.editedMs;
    this.current = { ...this.current, ...pos };
    this.emitFrame();
    const now = this.env.now();
    if (now - this.lastCoarse >= COARSE_INTERVAL_MS) {
      this.lastCoarse = now;
      this.emit();
    }
  }

  private place(placed: { sourceMs: number; editedMs: number }): void {
    this.update(placed);
    this.activeRange = this.rangeAt(placed.sourceMs);
    this.seekDeck(this.active, placed.sourceMs);
  }

  private clampSource(ms: number): number {
    const duration = this.sourceDuration();
    const t = Math.max(0, Math.round(ms));
    return duration > 0 ? Math.min(t, duration) : t;
  }

  private sourceDuration(): number {
    return this.mediaDurationMs ?? this.controlsState.sourceDurationMs;
  }

  private identityTimeline(): Timeline {
    return computeTimeline({ words: [], duration_ms: this.sourceDuration(), cuts: [] });
  }

  private update(patch: Partial<PlaybackState>): void {
    const next = { ...this.current, ...patch };
    const keys = Object.keys(patch) as (keyof PlaybackState)[];
    if (keys.every((k) => next[k] === this.current[k])) return;
    this.current = next;
    this.lastCoarse = this.env.now();
    this.emit();
  }

  private updateControls(patch: Partial<PlayerControlsState>): void {
    this.controlsState = { ...this.controlsState, ...patch };
    for (const l of [...this.controlListeners]) l();
  }

  private emit(): void {
    for (const l of [...this.listeners]) l();
  }

  private emitFrame(): void {
    const { sourceMs, editedMs, playing } = this.current;
    for (const f of [...this.frames]) f({ sourceMs, editedMs, playing });
  }
}
