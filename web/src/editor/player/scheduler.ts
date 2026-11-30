/**
 * The boundary scheduler: pure decisions for seamless cut playback (C9).
 *
 * The player has two media elements ("decks"). The ACTIVE deck plays kept range i. The
 * STANDBY deck is pre-seeked a little before the start of range i+1 (the preroll point) and
 * started early, muted, so that it is already running when the boundary arrives.
 *
 * The rule above all others: no deck is ever heard inside a cut. So every fade lies inside
 * kept audio: the active deck's fade-out ENDS a guard before the end of its range (the engine
 * keeps that fade-out armed on the audio clock at all times, so even a main-thread stall
 * can't let it play on into the cut), and the standby's fade-in STARTS a guard after it
 * reaches the start of its range. A standby on time gives a short dip at the join; an early
 * one overlaps two pieces of kept audio briefly; a late one leaves a short silence.
 * When a join can't be prepared (the standby isn't ready, a range is very short, a deck is
 * still busy) the fallback is a "jump": the same fade-out, a seek of the active deck, a fade
 * back in.
 *
 * Nothing here touches media or timers. `decide` is called on every lookahead tick (about
 * every 10 ms) with what the engine observes and returns what to do now. Times are ms:
 * "content" ms are source-media positions, "wall" ms are real time (content / rate).
 */
import type { Range } from "../../timeline/timeline";

export interface SchedulerConfig {
  /** Content ms the standby plays, muted, before its range starts (at most). */
  prerollMs: number;
  /** The least preroll at rate 1 (more at higher rates: see `minPreroll`). */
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
  /** Wall ms before a boundary at which the join is committed to the audio clock. */
  commitMs: number;
  /**
   * Wall ms of safety between a fade-out's end and the cut. The engine adds the audio clock's
   * step (its "now" may be up to one step ahead of the audio entering the graph).
   */
  guardMs: number;
  /**
   * Wall ms between the range start and the start of a fade-in. The engine adds the measured
   * spread of the element clock against the audio clock.
   */
  guardInMs: number;
  /** The clock spread (wall ms) assumed until it has been measured (engine only). */
  defaultClockSpreadMs: number;
  /**
   * Extra guards (wall ms) at rates other than 1, where Chrome's time-stretcher puts the audio
   * entering the graph anywhere from ~42 ms ahead of to ~10 ms behind the element's
   * currentTime, and splices content in ~7 ms jumps (measured in the harness). Audio running
   * ahead is what a fade-out must beat; audio running behind, what a fade-in must wait for.
   */
  stretchGuardOutMs: number;
  stretchGuardInMs: number;
  /** Fade length at a join (each side), wall ms. */
  fadeMs: number;
  /** Fade out / fade in length around a jump, a seek, a pause, the end. */
  dipMs: number;
  /** A standby this far off (wall ms) is re-prepared, if there is time. */
  reprepareMs: number;
  /** A standby later than this at the commit is abandoned for a jump. */
  maxLateMs: number;
  /** A standby earlier than this at the commit (two kept pieces would overlap) is abandoned for a jump. */
  maxEarlyMs: number;
  /** The standby is back at the nominal rate this many wall ms before the commit (nudging only). */
  settleMs: number;
  /** A nudge aims to absorb the standby's lateness over this many wall ms (nudging only). */
  nudgeHorizonMs: number;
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
  minPrerollMs: 40,
  seekBudgetMs: 60,
  startLeadMs: 5,
  prerollLookaheadMs: 15,
  commitMs: 25,
  guardMs: 2,
  guardInMs: 2,
  defaultClockSpreadMs: 12,
  stretchGuardOutMs: 70,
  stretchGuardInMs: 20,
  fadeMs: 6,
  dipMs: 8,
  reprepareMs: 8,
  maxLateMs: 60,
  maxEarlyMs: 25,
  settleMs: 60,
  nudgeHorizonMs: 120,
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
   * Commit the join to range `range`: restore the standby's nominal rate; the active deck's
   * fade-out ends `outEndInMs` wall ms from now (a guard before its range end) and the
   * standby's fade-in starts `inStartInMs` from now (a guard after it reaches its range
   * start). `errorMs` is the standby's lateness in content ms (positive: a silence of that
   * length; negative: two kept pieces overlap that long). No kept audio is skipped.
   */
  | {
      readonly type: "crossfade";
      readonly range: number;
      readonly outEndInMs: number;
      readonly inStartInMs: number;
      readonly errorMs: number;
    }
  /** Fall back: the active deck's fade-out ends `inMs` from now; seek it to `toMs` (range `range`), fade in. */
  | { readonly type: "jump"; readonly range: number; readonly inMs: number; readonly toMs: number; readonly reason: JumpReason }
  /** The last range ends: the fade-out ends `inMs` from now, then stop. */
  | { readonly type: "end"; readonly inMs: number };

export type JumpReason = "not-ready" | "busy" | "too-late" | "too-early" | "not-started" | "short";

/**
 * The least preroll (content ms) at `rate`: the standby must be seen moving (one tick)
 * before the commit, so its preroll must outlast the commit window.
 */
export function minPreroll(rate: number, config: SchedulerConfig = DEFAULT_SCHEDULER_CONFIG): number {
  return Math.max(config.minPrerollMs, (config.commitMs + config.prerollLookaheadMs) * rate);
}

/** The preroll (content ms) that fits before a boundary `remainingMs` wall ms away, or null if none does. */
export function prerollThatFits(remainingMs: number, rate: number, config: SchedulerConfig = DEFAULT_SCHEDULER_CONFIG): number | null {
  const fits = (remainingMs - config.seekBudgetMs - config.startLeadMs) * rate;
  return fits >= minPreroll(rate, config) ? Math.min(fits, config.prerollMs) : null;
}

/**
 * The preroll point for a range starting at `startMs`, when the boundary is `remainingMs`
 * wall ms away: the full preroll when there is time, less when the active range is short
 * (a shorter preroll can be started later), never less than `minPreroll`.
 */
export function standbyTarget(
  startMs: number,
  remainingMs: number,
  rate: number,
  config: SchedulerConfig = DEFAULT_SCHEDULER_CONFIG,
): StandbyTarget {
  const preroll = prerollThatFits(remainingMs, rate, config) ?? minPreroll(rate, config);
  return { startMs, seekMs: Math.max(0, Math.round(startMs - preroll)) };
}

/** One lookahead tick: what to do now. Returns [] when nothing is due. */
export function decide(input: TickInput): Action[] {
  const config = input.config ?? DEFAULT_SCHEDULER_CONFIG;
  const { kept, rate, active, standby } = input;
  const current = kept[active.range];
  if (current === undefined) return [{ type: "end", inMs: 0 }];
  // Wall ms until the active deck reaches the end of its range (0 if it is already past),
  // and until its fade-out must be over.
  const remaining = Math.max(0, (current[1] - active.posMs) / rate);
  const outEnd = Math.max(0, remaining - config.guardMs);
  const next = kept[active.range + 1];
  if (next === undefined) return remaining <= config.commitMs ? [{ type: "end", inMs: outEnd }] : [];

  const range = active.range + 1;
  const jump = (reason: JumpReason): Action => ({ type: "jump", range, inMs: outEnd, toMs: next[0], reason });
  const due = remaining <= config.commitMs;
  const prepare = (): Action => ({ type: "prepare", target: standbyTarget(next[0], remaining, rate, config) });

  // A kept range too short to fade in and back out inside it (with the guards) can't be
  // joined by a crossfade: jump to it (the engine keeps it silent if it is too short to hear).
  const nextWall = (next[1] - next[0]) / rate;
  if (nextWall < config.guardInMs + config.guardMs + 2 * config.fadeMs + config.prerollLookaheadMs) {
    return due ? [jump("short")] : [];
  }
  if (standby.phase === "busy") return due ? [jump("busy")] : [];
  if (standby.phase === "idle" || standby.target.startMs !== next[0]) {
    // Too late to prepare: jump. Otherwise point the standby at the next range.
    return due ? [jump("not-ready")] : [prepare()];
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
        const inStart = Math.max(0, standbyArrives + config.guardInMs);
        return [{ type: "crossfade", range, outEndInMs: outEnd, inStartInMs: inStart, errorMs: late * rate }];
      }
      // Well off (a bad start-latency estimate, or the range changed with an edit): start the
      // standby over from a fresh preroll point if one still fits.
      if (Math.abs(late) > config.reprepareMs && prerollThatFits(remaining, rate, config) !== null) return [prepare()];
      if (config.maxNudge === 0) return [];
      // Nudge until the settle window, then hand back the nominal rate, so the prediction made
      // at the commit is made at the nominal rate (a rate change takes effect a little late).
      const window = remaining - config.commitMs - config.settleMs;
      if (window <= 0) return standby.rate !== rate ? [{ type: "nudge", rate }] : [];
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
