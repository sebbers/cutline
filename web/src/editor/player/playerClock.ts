/**
 * The real PlaybackClock (Track F): two media elements ("decks") routed through Web Audio,
 * playing the kept ranges back to back with an equal-power crossfade at each join (C9).
 *
 * The decisions (when to pre-seek, preroll, nudge, commit a crossfade, or fall back to a
 * jump) come from the pure scheduler in ./scheduler.ts, called from a ~10 ms lookahead loop,
 * never from `timeupdate`. This file carries them out: it owns the elements, the audio graph,
 * the timers, the state snapshot and the listeners. See ./README.md for the design.
 */
import { computeTimeline, type Range, type Timeline } from "../../timeline/timeline";
import { placeEdited, placeSource, type PlaybackClock, type PlaybackFrame, type PlaybackState, type Unsubscribe } from "../core/clock";
import type { AudioGraph, MediaLike, ParamLike, PlayerEnv } from "./env";
import {
  decide,
  DEFAULT_SCHEDULER_CONFIG,
  editedAt,
  equalPowerCurve,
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
/** A seek inside the edit tolerates this much of a just-joined deck reporting early. */
const REPLAN_EDGE_MS = 15;

export const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const;

/** One join, as it happened: for the dev harness and for debugging. */
export interface BoundaryEvent {
  readonly kind: "crossfade" | "jump" | "end";
  readonly reason?: JumpReason | "seek" | "timeline";
  /** The kept range left and the one joined (-1 for none). */
  readonly fromRange: number;
  readonly toRange: number;
  /** Planned source times of the join. */
  readonly plannedEndMs: number;
  readonly plannedStartMs: number;
  /**
   * Measured at the join on the element clocks. Out: the old deck's position at the fade-out
   * centre minus the planned end (positive: cut audio heard; negative: kept tail dropped).
   * In: the new deck's position at the fade-in centre minus the planned start (positive: kept
   * audio skipped; negative: cut audio heard). Null for a jump or the end.
   */
  readonly outErrorMs: number | null;
  readonly inErrorMs: number | null;
  /** Silence between the fade-out and fade-in centres (wall ms); 0 for a clean crossfade. */
  readonly gapMs: number;
  /** What the scheduler predicted for the new deck at the commit (content ms). */
  readonly predictedErrorMs: number | null;
  /** The start latency estimate in use (wall ms). */
  readonly startLeadMs: number;
  /** The decks left and joined, and the fade centres on the audio clock (s), for crossfades. */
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
  /** The deck's gain: Web Audio once the graph exists, else `soft`. */
  gain: ParamLike;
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
  /** When play() was called for the preroll (wall ms), until it is seen moving. */
  prerollPlayedAt: number | null;
  readonly off: (() => void)[];
}

type Transition =
  | {
      kind: "switch";
      to: Deck;
      range: number;
      outAt: number;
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
  private primed = false;
  private mode: Mode = "paused";
  private transition: Transition | null = null;
  private awaitingStart = false;
  private replanAfterTransition = false;
  private resumeAfterLoad = false;
  /** Recovering, and the fresh URL has been set on the decks. */
  private reloading = false;
  private lastEdited: number | null = null;
  private lastCoarse = 0;
  private interval: number | null = null;
  private frameHandle: number | null = null;
  private errors: number[] = [];
  /** The learned start latency of a standby's play() (wall ms). */
  private startLeadMs: number;
  private startLeadSamples = 0;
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
    if (this.mode === "recovering" && this.current.error === null) {
      this.resumeAfterLoad = true;
      this.update({ playing: true });
      return;
    }
    if (this.disposed || this.mode !== "paused" || !this.current.ready || this.current.error !== null) return;
    if (this.playTimeline.total_ms === 0) return;
    // A user gesture: the only safe moment to create or resume the AudioContext.
    this.ensureGraph();
    this.graph?.resume();
    this.primeStandby();
    if (this.atEnd()) this.place(this.placeEditedPos(0));
    this.cancelTransition();
    this.start();
  }

  pause(): void {
    if (this.mode === "recovering") {
      this.resumeAfterLoad = false;
      this.update({ playing: false });
      return;
    }
    if (this.mode !== "playing") return;
    this.update({ ...this.position(), playing: false });
    this.mode = "paused";
    this.awaitingStart = false;
    this.cancelTransition();
    this.releaseStandby();
    const now = this.audioNow();
    this.fade(this.active, "out", now + this.config.dipMs / 2000, this.config.dipMs);
    this.transition = { kind: "pause", at: now + this.config.dipMs / 1000 };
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
    if (!this.controlsState.original) this.playTimeline = timeline;
    this.replan("timeline");
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopLoops();
    for (const deck of this.decks) {
      this.cancelPreroll(deck);
      if (deck.videoFrameHandle !== null) deck.media.cancelVideoFrameCallback?.(deck.videoFrameHandle);
      for (const off of deck.off) off();
      if (!deck.media.paused) deck.media.pause();
      deck.media.removeAttribute("src");
      // Reloading with no src releases the network connection and the decoder.
      if (deck.media.readyState > 0) deck.media.load();
    }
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
    if (!(rate > 0) || rate === this.controlsState.rate) return;
    this.updateControls({ rate });
    // A committed switch was timed for the old rate.
    this.cancelPendingSwitch();
    for (const deck of this.decks) this.setDeckRate(deck, rate);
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
      gain: soft,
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
      off: [],
    };
    soft.value = index === 0 ? 1 : 0;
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
    if (url !== null) media.src = url;
    return deck;
  }

  private onLoaded(deck: Deck): void {
    if (this.disposed) return;
    deck.loaded = true;
    if (this.mediaDurationMs === null && Number.isFinite(deck.media.duration) && this.controlsState.sourceDurationMs === 0) {
      this.updateControls({ sourceDurationMs: Math.round(deck.media.duration * 1000) });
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

  // --- the audio graph ------------------------------------------------------------------

  private ensureGraph(): void {
    if (this.graphTried) return;
    this.graphTried = true;
    const graph = this.env.createAudioGraph();
    if (graph === null) return;
    // Move each deck from its element volume to a Web Audio gain, at the same level.
    for (const deck of this.decks) {
      const level = deck.gain.value;
      deck.media.volume = 1;
      deck.gain = graph.attach(deck.media);
      deck.gain.value = level;
    }
    this.graph = graph;
    graph.master.value = this.masterVolume();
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

  /** Set a deck's gain now, dropping anything scheduled. */
  private setGain(deck: Deck, value: number): void {
    const now = this.audioNow();
    deck.gain.cancelScheduledValues(0);
    deck.gain.value = value;
    deck.gain.setValueAtTime(value, now);
  }

  /** An equal-power fade of `durMs`, centred on `centre` (audio clock, s). */
  private fade(deck: Deck, direction: "in" | "out", centre: number, durMs: number): void {
    const now = this.audioNow();
    const dur = durMs / 1000;
    let start = centre - dur / 2;
    let length = dur;
    if (start < now + 0.001) {
      length = Math.max(0.002, start + dur - now - 0.001);
      start = now + 0.001;
    }
    const from = deck.gain.value;
    const to = direction === "in" ? 1 : 0;
    deck.gain.cancelScheduledValues(now);
    deck.gain.setValueAtTime(from, now);
    const shape = equalPowerCurve(direction);
    const curve = shape.map((g) => (direction === "in" ? from + (to - from) * g : to + (from - to) * g));
    try {
      deck.gain.setValueCurveAtTime(curve, start, length);
    } catch {
      deck.gain.linearRampToValueAtTime(to, start + length);
    }
  }

  // --- playing --------------------------------------------------------------------------

  private start(): void {
    const target = this.current.sourceMs;
    this.activeRange = this.rangeAt(target);
    const deck = this.active;
    if (Math.abs(deck.media.currentTime * 1000 - target) > 2 || deck.seekPending) this.seekDeck(deck, target);
    this.setGain(deck, 0);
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
      // An AbortError is a play() interrupted by our own pause(); anything else is real.
      if (error instanceof Error && error.name === "AbortError") return;
      if (deck === this.active && this.mode === "playing") {
        this.fail(error instanceof Error && error.name === "NotAllowedError" ? "The browser blocked playback. Press play again." : "The media couldn't be played.");
      }
    });
  }

  private setDeckRate(deck: Deck, rate: number): void {
    deck.rate = rate;
    deck.media.playbackRate = rate;
  }

  /** Pause the standby and point it nowhere (the scheduler prepares it again). */
  private releaseStandby(): void {
    const standby = this.standby();
    this.cancelPreroll(standby);
    if (standby.videoFrameHandle !== null) {
      standby.media.cancelVideoFrameCallback?.(standby.videoFrameHandle);
      standby.videoFrameHandle = null;
    }
    this.setGain(standby, 0);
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
   * it got) and fold that start latency into the estimate the scheduler uses.
   */
  private learnStartLead(deck: Deck, posMs: number): void {
    const playedAt = deck.prerollPlayedAt;
    deck.prerollPlayedAt = null;
    if (playedAt === null || deck.target === null) return;
    const started = this.env.now() - (posMs - deck.target.seekMs) / deck.rate;
    const latency = started - playedAt;
    if (latency < -5 || latency > 300) return; // a stall or a misread: ignore
    // The first measurement replaces the default guess; later ones are averaged in.
    const estimate = this.startLeadSamples === 0 ? latency : 0.6 * this.startLeadMs + 0.4 * latency;
    this.startLeadSamples += 1;
    this.startLeadMs = Math.min(150, Math.max(0, estimate));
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

    this.runTransition(now);

    const standby = this.standby();
    if (standby.phase === "busy" && now >= standby.releaseAt) {
      this.setGain(standby, 0);
      standby.media.pause();
      this.setDeckRate(standby, this.controlsState.rate);
      standby.phase = "idle";
      standby.target = null;
      this.showDeck(this.active.index);
    }

    if (this.mode === "playing" && this.awaitingStart && this.active.advancing && !this.active.seekPending) {
      this.awaitingStart = false;
      this.fade(this.active, "in", this.audioNow() + this.config.dipMs / 2000, this.config.dipMs);
    }

    if (this.mode === "playing" && this.transition === null && !this.awaitingStart) {
      for (const action of decide({
        kept: this.playTimeline.kept,
        rate: this.controlsState.rate,
        active: { range: this.activeRange, posMs: this.posMs(this.active) },
        standby: this.standbyView(),
        config: { ...this.config, startLeadMs: this.startLeadMs },
      })) {
        this.apply(action);
      }
    }

    if (this.mode === "paused" && this.transition === null) this.stopLoops();
  }

  private observe(deck: Deck): void {
    const pos = this.posMs(deck);
    if (!deck.media.paused && !deck.seekPending && pos > deck.lastPosMs + 0.05) {
      if (!deck.advancing && deck.phase === "prerolling" && deck.prerollPlayedAt !== null && deck.target !== null) {
        this.learnStartLead(deck, pos);
      }
      deck.advancing = true;
    }
    deck.lastPosMs = pos;
    if (deck.phase === "seeking" && deck.loaded && !deck.seekPending && deck.pendingSeekMs === null) {
      const enough = deck.media.readyState >= HAVE_FUTURE_DATA;
      // A browser that won't buffer a paused element further (HAVE_CURRENT_DATA) is used anyway
      // after a moment: the preroll and nudging absorb a slower start.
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
    return { phase: "prerolling", target: s.target, posMs: this.posMs(s), advancing: s.advancing, rate: s.rate };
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
        this.setGain(standby, 0);
        if (!standby.media.paused) standby.media.pause();
        this.setDeckRate(standby, this.controlsState.rate);
        standby.target = action.target;
        standby.phase = "seeking";
        this.seekDeck(standby, action.target.seekMs);
        return;
      }
      case "preroll": {
        this.setGain(standby, 0);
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
        const outAt = now + action.outInMs / 1000 + lat;
        const inAt = now + action.inInMs / 1000 + lat;
        this.fade(this.active, "out", outAt, this.config.fadeMs);
        this.fade(standby, "in", inAt, this.config.fadeMs);
        const range = this.playTimeline.kept[this.activeRange] as Range;
        const next = this.playTimeline.kept[action.range] as Range;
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
        const at = now + action.inMs / 1000 + lat;
        const range = this.playTimeline.kept[this.activeRange] as Range;
        this.beginJump(at, action.range, action.toMs, action.reason, range[1]);
        return;
      }
      case "end": {
        const at = now + action.inMs / 1000 + lat;
        this.fade(this.active, "out", at - this.config.dipMs / 2000, this.config.dipMs);
        const range = this.playTimeline.kept[this.activeRange];
        this.transition = { kind: "end", at, fromRange: this.activeRange, plannedEndMs: range?.[1] ?? this.posMs(this.active) };
        return;
      }
    }
  }

  private beginJump(at: number, range: number, toMs: number, reason: BoundaryEvent["reason"], plannedEndMs: number): void {
    // The standby may have been prerolling for this join: let it go.
    this.releaseStandby();
    this.fade(this.active, "out", at - this.config.dipMs / 2000, this.config.dipMs);
    this.transition = { kind: "jump", phase: "fading", at, range, toMs, fromRange: this.activeRange, plannedEndMs, reason };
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
        from.releaseAt = Math.max(t.outAt, t.inAt) + this.config.fadeMs / 2000 + RELEASE_MARGIN_S;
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
          gapMs: Math.max(0, (t.inAt - t.outAt) * 1000),
          predictedErrorMs: t.predictedErrorMs,
          startLeadMs: this.startLeadMs,
          fromDeck: from.index,
          toDeck: t.to.index,
          outAt: t.outAt,
          inAt: t.inAt,
        });
        this.afterTransition();
        return;
      }
      case "jump": {
        if (t.phase === "fading") {
          if (now < t.at) return;
          t.phase = "seeking";
          this.activeRange = t.range;
          this.seekDeck(this.active, t.toMs);
          if (this.mode === "playing" && this.active.media.paused) this.playMedia(this.active);
          return;
        }
        if (this.active.seekPending || !this.active.advancing) return;
        this.transition = null;
        if (this.mode === "playing") this.fade(this.active, "in", now + this.config.dipMs / 2000, this.config.dipMs);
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
          fromDeck: this.active.index,
          toDeck: this.active.index,
          outAt: null,
          inAt: null,
        });
        this.afterTransition();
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
          this.setGain(this.active, 0);
        }
        return;
      }
    }
  }

  private afterTransition(): void {
    if (!this.replanAfterTransition) return;
    this.replanAfterTransition = false;
    this.replan("timeline");
  }

  /** The end of the edit: stop there. */
  private finish(): void {
    for (const deck of this.decks) {
      deck.media.pause();
      this.setGain(deck, 0);
    }
    this.releaseStandby();
    this.mode = "paused";
    this.awaitingStart = false;
    this.lastEdited = null;
    const end = this.placeEditedPos(this.playTimeline.total_ms);
    this.update({ ...this.report(end.sourceMs), playing: false });
    this.emitFrame();
  }

  // --- seeking and replanning -----------------------------------------------------------

  private seekTo(placed: { sourceMs: number; editedMs: number }, reason: BoundaryEvent["reason"]): void {
    this.cancelTransition();
    this.lastEdited = null;
    if (this.mode === "playing") {
      const loc = locate(this.playTimeline.kept, placed.sourceMs);
      if (loc.kind === "end") {
        this.update(placed);
        this.lastEdited = placed.editedMs;
        const now = this.audioNow();
        this.releaseStandby();
        this.fade(this.active, "out", now + this.config.dipMs / 2000, this.config.dipMs);
        this.transition = { kind: "end", at: now + this.config.dipMs / 1000, fromRange: this.activeRange, plannedEndMs: placed.sourceMs };
      } else {
        this.update(placed);
        this.lastEdited = placed.editedMs;
        this.beginJump(this.audioNow() + this.config.dipMs / 1000, loc.range, placed.sourceMs, reason, this.posMs(this.active));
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
    // Playing. A fade already under way finishes first, then this runs again.
    if (!this.cancelPendingSwitch() && this.transition !== null && this.transition.kind !== "pause") {
      this.replanAfterTransition = true;
      this.update({ durationEditedMs });
      return;
    }
    this.lastEdited = null;
    const pos = this.posMs(this.active);
    const loc = locate(this.playTimeline.kept, pos, REPLAN_EDGE_MS);
    if (loc.kind === "inside") {
      this.activeRange = loc.range;
      this.update({ ...this.position(), durationEditedMs });
    } else if (loc.kind === "cut") {
      const to = (this.playTimeline.kept[loc.range] as Range)[0];
      this.update({ ...this.report(to), durationEditedMs });
      this.lastEdited = this.current.editedMs;
      this.beginJump(this.audioNow() + this.config.dipMs / 1000, loc.range, to, reason, pos);
    } else {
      this.update({ durationEditedMs });
      const now = this.audioNow();
      this.releaseStandby();
      this.fade(this.active, "out", now + this.config.dipMs / 2000, this.config.dipMs);
      this.transition = { kind: "end", at: now + this.config.dipMs / 1000, fromRange: this.activeRange, plannedEndMs: pos };
    }
    this.emitFrame();
  }

  /**
   * Cancel a committed crossfade whose fades haven't started. Returns false when one is
   * already under way (it must finish) and true otherwise.
   */
  private cancelPendingSwitch(): boolean {
    const t = this.transition;
    if (t === null) return true;
    if (t.kind !== "switch") return t.kind === "pause";
    const now = this.audioNow();
    if (now >= Math.min(t.outAt, t.inAt) - this.config.fadeMs / 2000) return false;
    this.setGain(this.active, 1);
    this.setGain(t.to, 0);
    if (t.to.videoFrameHandle !== null) {
      t.to.media.cancelVideoFrameCallback?.(t.to.videoFrameHandle);
      t.to.videoFrameHandle = null;
    }
    this.transition = null;
    return true;
  }

  /** Drop any transition at once (a seek, play, or pause takes over). */
  private cancelTransition(): void {
    const t = this.transition;
    this.transition = null;
    this.replanAfterTransition = false;
    if (t === null) return;
    if (t.kind === "switch") {
      const pastOut = this.audioNow() >= t.outAt;
      if (pastOut) {
        // The new deck is effectively playing: adopt it.
        this.active = t.to;
        this.activeRange = t.range;
        this.showDeck(t.to.index);
      }
      t.to.phase = "idle";
      t.to.target = null;
    }
  }

  // --- errors and URL refresh -----------------------------------------------------------

  private onMediaError(deck: Deck): void {
    // While recovering, errors from the old URL are expected; only the new URL's count.
    if (this.disposed || (this.mode === "recovering" && !this.reloading) || this.current.error !== null) return;
    const code = deck.media.error?.code ?? 0;
    if (code === MEDIA_ERR_ABORTED) return;
    const now = this.env.now();
    this.errors = [...this.errors.filter((t) => now - t < ERROR_WINDOW_MS), now];
    if (this.errors.length > MAX_ERRORS) {
      this.fail("The media couldn't be played. Reload the page to try again.");
      return;
    }
    this.recover();
  }

  /** The URL probably expired: get a fresh one, reload both decks, restore the position. */
  private recover(): void {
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
      this.setGain(deck, 0);
      deck.loaded = false;
      deck.seekPending = false;
      deck.phase = "idle";
      deck.target = null;
      deck.pendingSeekMs = null;
    }
    this.active.pendingSeekMs = position.sourceMs;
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
  }

  private fail(message: string): void {
    this.stopLoops();
    this.cancelTransition();
    this.mode = "paused";
    this.awaitingStart = false;
    this.resumeAfterLoad = false;
    for (const deck of this.decks) {
      deck.media.pause();
      this.setGain(deck, 0);
    }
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
