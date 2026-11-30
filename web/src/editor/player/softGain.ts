/**
 * A gain for when Web Audio is unavailable (very old browsers, jsdom): the scheduled values
 * are applied to the element's `volume` from the lookahead loop, so a switch is a hard cut at
 * tick resolution instead of a crossfade. Real browsers always take the Web Audio path.
 */
import type { MediaLike, ParamLike } from "./env";

interface Step {
  time: number;
  value: number;
}

export class SoftGain implements ParamLike {
  private current = 0;
  private steps: Step[] = [];

  constructor(
    private readonly media: MediaLike | null,
    private readonly master: () => number,
  ) {}

  get value(): number {
    return this.current;
  }

  set value(v: number) {
    this.steps = [];
    this.set(v);
  }

  setValueAtTime(value: number, time: number): this {
    this.push({ time, value });
    return this;
  }

  linearRampToValueAtTime(value: number, time: number): this {
    this.push({ time, value });
    return this;
  }

  setValueCurveAtTime(values: Float32Array, time: number, duration: number): this {
    // The curve's midpoint decides; a hard switch there.
    const last = values[values.length - 1] ?? 0;
    this.push({ time: time + duration / 2, value: last });
    return this;
  }

  cancelScheduledValues(time: number): this {
    this.steps = this.steps.filter((s) => s.time < time);
    return this;
  }

  /** Apply every step due by `now` (seconds). */
  apply(now: number): void {
    while (this.steps.length > 0 && (this.steps[0] as Step).time <= now) {
      this.set((this.steps.shift() as Step).value);
    }
    this.sync();
  }

  /** Re-apply after the master volume changed. */
  sync(): void {
    if (this.media !== null) this.media.volume = Math.min(1, Math.max(0, this.current * this.master()));
  }

  private push(step: Step): void {
    this.steps.push(step);
    this.steps.sort((a, b) => a.time - b.time);
  }

  private set(v: number): void {
    this.current = v;
    this.sync();
  }
}
