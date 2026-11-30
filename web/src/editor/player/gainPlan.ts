/**
 * One deck's gain automation, kept as a model alongside the real AudioParam so the player can
 * re-plan safely at any moment.
 *
 * Fades are piecewise-linear approximations of equal-power (sin/cos) curves: linear ramps
 * can be cancelled and re-planned at any time, where `setValueCurveAtTime` throws when
 * anything overlaps it.
 *
 * Two operations matter:
 * - `fadeIn(start, dur)`: from silence to full, beginning exactly at `start`. A fade-in is
 *   never cut short by a later plan (it is "fixed" until it ends).
 * - `fadeOutBy(end, dur)`: be silent by `end` at the latest. Called on every lookahead tick
 *   with the time the deck reaches the end of its kept range (minus a guard), so the gain
 *   automation itself keeps a deck from ever being heard inside a cut, even if the main
 *   thread stalls. Re-planning an earlier end tightens it; a later end (an edit or a slower
 *   rate) restores the level and plans again.
 */
import type { ParamLike } from "./env";

/** Points per fade: enough that the line segments stay within ~1% of the equal-power shape. */
const STEPS = 8;
/** Re-plans closer than this to the current plan are ignored (no churn from clock jitter). */
const SAME_S = 0.0003;
/** A fade-out under way is undone (level restored) only for a much later end than planned. */
const RESTORE_MIN_S = 0.004;

interface Point {
  time: number;
  value: number;
  ramp: boolean;
}

export class GainPlan {
  private points: Point[];
  /** The end of the last fade-in: nothing before it may be re-planned. */
  private fixedUntil = -Infinity;
  /** The planned fade-out, if any. */
  private out: { start: number; end: number } | null = null;

  constructor(
    private readonly param: ParamLike,
    private readonly now: () => number,
    initial: number,
  ) {
    param.cancelScheduledValues(0);
    param.value = initial;
    this.points = [{ time: now(), value: initial, ramp: false }];
    param.setValueAtTime(initial, now());
  }

  /** The planned level at `time` (s). */
  valueAt(time: number): number {
    let v = this.points[0]?.value ?? 0;
    let prev = this.points[0]?.time ?? 0;
    for (const p of this.points) {
      if (time < p.time) {
        if (!p.ramp || p.time <= prev) return v;
        return v + ((p.value - v) * (time - prev)) / (p.time - prev);
      }
      v = p.value;
      prev = p.time;
    }
    return v;
  }

  /** When the planned fade-out ends (s), or null. */
  get silentFrom(): number | null {
    return this.out?.end ?? null;
  }

  /** The level now, dropping every plan. */
  set(value: number): void {
    const now = this.now();
    this.param.cancelScheduledValues(0);
    this.param.value = value;
    this.param.setValueAtTime(value, now);
    this.points = [{ time: now, value, ramp: false }];
    this.fixedUntil = now;
    this.out = null;
  }

  /** Fade from the planned level up to 1 over [start, start + dur]; replaces later plans. */
  fadeIn(start: number, dur: number): void {
    const at = Math.max(start, this.now(), this.fixedUntil);
    this.cutAt(at);
    this.ramp(at, at + Math.max(dur, 0.0005), "in");
    this.fixedUntil = at + Math.max(dur, 0.0005);
    this.out = null;
  }

  /** Be silent by `end` (s) at the latest, fading over up to `dur` (s). */
  fadeOutBy(end: number, dur: number): void {
    const now = this.now();
    const out = this.out;
    if (out !== null) {
      if (Math.abs(out.end - end) < SAME_S) return;
      if (now >= out.start && end > out.end) {
        // Under way, but the deck may now play on (an edit, a slower rate). Bring it back up
        // only if there is clearly room; otherwise it just goes quiet a little early.
        if (end - now < dur + 2 * RESTORE_MIN_S) return;
        this.cutAt(now);
        this.ramp(now, now + RESTORE_MIN_S, "in");
        this.fixedUntil = now + RESTORE_MIN_S;
        this.out = null;
      }
    }
    if (this.valueAt(Math.max(now, this.fixedUntil)) <= 0 && this.out === null && this.levelAfterPlan() <= 0) return;
    const floor = Math.max(now, this.fixedUntil);
    let start = Math.max(floor, end - dur);
    let stop = end;
    if (stop <= start + 0.0002) {
      // No room for a fade (a late tick, or a fade-in still running): go silent from now.
      if (floor > now) this.fixedUntil = now; // give up the fade-in: silence wins
      start = now;
      stop = Math.max(end, now + 0.0005);
    }
    // Drop a not-yet-started fade-out that began earlier than the new one.
    const cut = this.out !== null && this.out.start > now ? Math.min(start, this.out.start) : start;
    this.cutAt(Math.max(now, Math.min(cut, start)));
    if (start > this.lastTime()) this.hold(start);
    this.ramp(start, stop, "out");
    this.out = { start, end: stop };
  }

  /** The level once every planned point has passed. */
  private levelAfterPlan(): number {
    return this.points.at(-1)?.value ?? 0;
  }

  private lastTime(): number {
    return this.points.at(-1)?.time ?? -Infinity;
  }

  /**
   * Cancel everything from `time` on, holding the planned level there, and ALWAYS end with an
   * explicit event at `time`: `cancelAndHoldAtTime` inserts one only when an automation is in
   * progress at `time`, and a ramp scheduled next would otherwise start from the previous
   * event, however long ago (a fade-in would then rise across the whole preroll, through the
   * cut: found in real Chrome).
   */
  private cutAt(time: number): void {
    const held = this.valueAt(time);
    const spansRamp = this.points.some((p) => p.time >= time && p.ramp);
    if (this.param.cancelAndHoldAtTime) this.param.cancelAndHoldAtTime(time);
    else this.param.cancelScheduledValues(time);
    this.param.setValueAtTime(held, time);
    this.points = this.points.filter((p) => p.time < time);
    // With cancel-and-hold a ramp in progress is kept up to `time`; without it, it's dropped
    // and the level steps there (the model follows whichever happened).
    if (spansRamp && this.param.cancelAndHoldAtTime) this.points.push({ time, value: held, ramp: true });
    this.points.push({ time, value: held, ramp: false });
  }

  /** Hold the current planned level until `time`. */
  private hold(time: number): void {
    const v = this.levelAfterPlan();
    this.param.setValueAtTime(v, time);
    this.points.push({ time, value: v, ramp: false });
  }

  /** Equal-power-shaped ramp from the planned level at `from` to 1 ("in") or 0 ("out"). */
  private ramp(from: number, to: number, direction: "in" | "out"): void {
    const start = this.valueAt(from);
    const target = direction === "in" ? 1 : 0;
    for (let i = 1; i <= STEPS; i += 1) {
      const x = (i / STEPS) * (Math.PI / 2);
      const shape = direction === "in" ? Math.sin(x) : 1 - Math.cos(x);
      const value = i === STEPS ? target : start + (target - start) * shape;
      const time = from + ((to - from) * i) / STEPS;
      this.param.linearRampToValueAtTime(value, time);
      this.points.push({ time, value, ramp: true });
    }
  }
}
