/**
 * The boundary scheduler: pure decisions for seamless cut playback (C9).
 *
 * The player has two media elements ("decks"). The ACTIVE deck plays kept range i. The
 * STANDBY deck is pre-seeked a little before the start of range i+1 (the preroll point),
 * and is started early, muted, so that it is already running when the boundary arrives;
 * while it runs muted its playback rate is nudged so that it reaches the start of range
 * i+1 exactly when the active deck reaches the end of range i. A few tens of ms before the
 * boundary the switch is committed: an equal-power crossfade on the AudioContext clock.
 * When that can't work (the standby isn't ready, a range is too short, a deck is still busy)
 * the fallback is a "jump": a short fade out, a seek of the active deck, a fade back in.
 *
 * Nothing here touches media or timers. `decide` is called on every lookahead tick (about
 * every 10 ms) with what the engine observes and returns what to do now. Times are ms:
 * "content" ms are source-media positions, "wall" ms are real time (content / rate).
 */
import type { Range } from "../../timeline/timeline";

export interface SchedulerConfig {
  /** Content ms the standby plays, muted, before its range starts (at most). */
  prerollMs: number;
  /** The least preroll, used when the active range is too short for the full one. */
  minPrerollMs: number;
  /** Wall ms a pre-seek of the standby is expected to take. */
  seekBudgetMs: number;
  /**
   * Wall ms between play() and the standby actually moving. The engine learns it as it goes
   * and passes its estimate here.
   */
  startLeadMs: number;
  /** Ask for the preroll up to this many wall ms early (about one tick), with its exact delay. */
  prerollLookaheadMs: number;
  /** Wall ms before a boundary at which the switch is committed to the audio clock. */
  commitMs: number;
  /** The standby is back at the nominal rate this many wall ms before the commit. */
  settleMs: number;
  /** A nudge aims to absorb the standby's lateness over this many wall ms. */
  nudgeHorizonMs: number;
  /** Equal-power crossfade length, wall ms. */
  fadeMs: number;
  /** Fade out / fade in length around a jump, a seek, a pause, the end. */
  dipMs: number;
  /** Below this many wall ms of standby lateness the crossfade is centred on the boundary. */
  toleranceMs: number;
  /** A standby later than this at the commit is abandoned for a jump. */
  maxLateMs: number;
  /** A standby earlier than this at the commit (it would skip kept audio) is abandoned for a jump. */
  maxEarlyMs: number;
  /**
   * The standby's rate may be nudged by at most this fraction of the nominal rate. Off (0) by
   * default: Chrome's currentTime drifts at non-1 rates and jumps when the rate changes back,
   * so a position-based nudge there adds error instead of removing it.
   */
  maxNudge: number;
  /** A position this close before a range start still counts as inside the range. */
  edgeToleranceMs: number;
}

export const DEFAULT_SCHEDULER_CONFIG: SchedulerConfig = {
  prerollMs: 250,
  minPrerollMs: 30,
  seekBudgetMs: 60,
  startLeadMs: 5,
  prerollLookaheadMs: 15,
  commitMs: 40,
  settleMs: 60,
  nudgeHorizonMs: 120,
  fadeMs: 10,
  dipMs: 8,
  toleranceMs: 2,
  maxLateMs: 60,
  maxEarlyMs: 25,
  maxNudge: 0,
  edgeToleranceMs: 60,
};

/** Where the standby deck is pointed: the range start it will join, and where it was seeked. */
export interface StandbyTarget {
  readonly startMs: number;
  readonly seekMs: number;
}

/** What the engine observes about the standby deck. */
export type StandbyView =
  /** Free, not pointed anywhere useful (or pointed at a stale target). */
  | { readonly phase: "idle" }
  /** Still fading out after the last switch: can't be used yet. */
  | { readonly phase: "busy" }
  /** Seek issued, not yet able to play. */
  | { readonly phase: "seeking"; readonly target: StandbyTarget }
  /** Paused at `target.seekMs` with data to play. */
  | { readonly phase: "ready"; readonly target: StandbyTarget }
  /** Playing muted. `advancing` once its position has been seen to move. */
  | {
      readonly phase: "prerolling";
      readonly target: StandbyTarget;
      readonly posMs: number;
      readonly advancing: boolean;
      /** The rate it is playing at now (nominal, or nudged). */
      readonly rate: number;
    };

export interface TickInput {
  readonly kept: readonly Range[];
  /** Nominal playback rate (1 = normal speed). */
  readonly rate: number;
  /** The kept range the active deck is playing, and its position. */
  readonly active: { readonly range: number; readonly posMs: number };
  readonly standby: StandbyView;
  readonly config?: SchedulerConfig;
}

export type Action =
  /** Point the standby at `target`: pause it, mute it, seek it to `target.seekMs`. */
  | { readonly type: "prepare"; readonly target: StandbyTarget }
  /** Start the (ready) standby playing, muted, `inMs` wall ms from now. */
  | { readonly type: "preroll"; readonly inMs: number }
  /** Set the prerolling standby's rate (it is muted, so this is inaudible). */
  | { readonly type: "nudge"; readonly rate: number }
  /**
   * Commit the switch to range `range`: restore the standby's nominal rate; fade the active
   * deck out centred `outInMs` wall ms from now and the standby in centred `inInMs` from now.
   * `errorMs` is the standby's predicted lateness in content ms (positive: a gap of that
   * length; negative: that much of the new range is skipped, and as much of the old range's
   * tail is dropped).
   */
  | {
      readonly type: "crossfade";
      readonly range: number;
      readonly outInMs: number;
      readonly inInMs: number;
      readonly errorMs: number;
    }
  /** Fall back: fade the active deck out ending `inMs` from now, seek it to `toMs` (range `range`), fade in. */
  | { readonly type: "jump"; readonly range: number; readonly inMs: number; readonly toMs: number; readonly reason: JumpReason }
  /** The last range ends `inMs` from now: fade out ending then, and stop. */
  | { readonly type: "end"; readonly inMs: number };

export type JumpReason = "not-ready" | "busy" | "too-late" | "too-early" | "not-started";

/**
 * The preroll point for a range starting at `startMs`, when the boundary is `remainingMs`
 * wall ms away: the full preroll when there is time, less when the active range is short
 * (a shorter preroll can be started later), never less than `minPrerollMs`.
 */
export function standbyTarget(
  startMs: number,
  remainingMs: number,
  rate: number,
  config: SchedulerConfig = DEFAULT_SCHEDULER_CONFIG,
): StandbyTarget {
  const fits = (remainingMs - config.seekBudgetMs - config.startLeadMs) * rate;
  const preroll = clamp(fits, config.minPrerollMs, config.prerollMs);
  return { startMs, seekMs: Math.max(0, Math.round(startMs - preroll)) };
}

/** One lookahead tick: what to do now. Returns [] when nothing is due. */
export function decide(input: TickInput): Action[] {
  const config = input.config ?? DEFAULT_SCHEDULER_CONFIG;
  const { kept, rate, active, standby } = input;
  const current = kept[active.range];
  if (current === undefined) return [{ type: "end", inMs: 0 }];
  // Wall ms until the active deck reaches the end of its range (0 if it is already past).
  const remaining = Math.max(0, (current[1] - active.posMs) / rate);
  const next = kept[active.range + 1];
  if (next === undefined) return remaining <= config.commitMs ? [{ type: "end", inMs: remaining }] : [];

  const range = active.range + 1;
  const jump = (reason: JumpReason): Action => ({ type: "jump", range, inMs: remaining, toMs: next[0], reason });
  const due = remaining <= config.commitMs;

  if (standby.phase === "busy") return due ? [jump("busy")] : [];
  if (standby.phase === "idle" || standby.target.startMs !== next[0]) {
    // Too late to prepare: jump. Otherwise point the standby at the next range.
    return due ? [jump("not-ready")] : [{ type: "prepare", target: standbyTarget(next[0], remaining, rate, config) }];
  }
  const { target } = standby;

  switch (standby.phase) {
    case "seeking":
      return due ? [jump("not-ready")] : [];
    case "ready": {
      if (due) return [jump("not-started")];
      // Start it when the preroll (plus start latency) would end at the boundary: up to one
      // tick early, with the exact delay, so the engine can start it on a precise timer.
      const lead = (target.startMs - target.seekMs) / rate + config.startLeadMs;
      return remaining <= lead + config.prerollLookaheadMs ? [{ type: "preroll", inMs: Math.max(0, remaining - lead) }] : [];
    }
    case "prerolling": {
      if (!standby.advancing) return due ? [jump("not-started")] : [];
      // Wall ms until the standby reaches its range start, at the nominal rate.
      const standbyArrives = (target.startMs - standby.posMs) / rate;
      const late = standbyArrives - remaining;
      if (due) {
        if (late > config.maxLateMs) return [jump("too-late")];
        if (late < -config.maxEarlyMs) return [jump("too-early")];
        if (late > config.toleranceMs) {
          // Late: fade in when it arrives. A short gap (both sides are mid-gap silence by
          // construction) is better than letting the old deck play cut audio.
          return [{ type: "crossfade", range, outInMs: remaining, inInMs: remaining + late, errorMs: late * rate }];
        }
        if (late < -config.toleranceMs) {
          // Early: centre the crossfade halfway, so each side loses half the error.
          const at = Math.max(0, remaining + late / 2);
          return [{ type: "crossfade", range, outInMs: at, inInMs: at, errorMs: (late / 2) * rate }];
        }
        return [{ type: "crossfade", range, outInMs: remaining, inInMs: remaining, errorMs: late * rate }];
      }
      // Nudge until the settle window, then hand back the nominal rate, so the prediction made
      // at the commit is made at the nominal rate (a rate change takes effect a little late).
      const window = remaining - config.commitMs - config.settleMs;
      if (window <= 0) return standby.rate !== rate ? [{ type: "nudge", rate }] : [];
      // Too early to fix by slowing down (e.g. the range grew with an edit): start over if
      // there is time.
      const prerollWall = (target.startMs - target.seekMs) / rate;
      const fixable = config.maxNudge * window + config.maxEarlyMs;
      if (-late > fixable && remaining > prerollWall + config.startLeadMs + config.seekBudgetMs) {
        return [{ type: "prepare", target: standbyTarget(next[0], remaining, rate, config) }];
      }
      if (config.maxNudge === 0) return [];
      // Proportional: absorb the lateness over the next `nudgeHorizonMs` (or what is left).
      const horizon = Math.min(config.nudgeHorizonMs, window);
      const nudged = rate * (1 + clamp(late / horizon, -config.maxNudge, config.maxNudge));
      return Math.abs(nudged - standby.rate) > rate * 0.002 ? [{ type: "nudge", rate: nudged }] : [];
    }
  }
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

/** Where a source position falls on the kept ranges. */
export type Location =
  | { readonly kind: "inside"; readonly range: number }
  /** Inside a cut (or before the first range): play from `range`'s start. */
  | { readonly kind: "cut"; readonly range: number }
  /** At or past the end of the last range (or nothing is kept). */
  | { readonly kind: "end" };

/**
 * Locate `posMs` on `kept`. A position up to `edgeToleranceMs` before a range start counts as
 * inside that range (a deck that just joined it may report a few ms early).
 */
export function locate(kept: readonly Range[], posMs: number, edgeToleranceMs = 0): Location {
  for (let k = 0; k < kept.length; k += 1) {
    const [start, end] = kept[k] as Range;
    if (posMs < end) {
      if (posMs >= start - edgeToleranceMs) return { kind: "inside", range: k };
      return { kind: "cut", range: k };
    }
  }
  return { kind: "end" };
}

/**
 * Edited time of a content position heard on range `range`, continuous across the joins: a
 * position a little before the range start maps to a little before its edited offset.
 */
export function editedAt(kept: readonly Range[], offsets: readonly number[], range: number, posMs: number): number {
  const r = kept[range];
  const off = offsets[range];
  if (r === undefined || off === undefined) return 0;
  return off + (Math.min(posMs, r[1]) - r[0]);
}

/** An equal-power fade curve (cos/sin quarter wave), `n` points, from `from` to `to` gain. */
export function equalPowerCurve(direction: "in" | "out", n = 64): Float32Array {
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const x = (i / (n - 1)) * (Math.PI / 2);
    curve[i] = direction === "in" ? Math.sin(x) : Math.cos(x);
  }
  return curve;
}
