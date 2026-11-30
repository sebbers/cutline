/** The time ruler: tick spacing that adapts to the zoom, and the tick labels. */
import { formatTime } from "../core/format";
import { msAtPx, type View } from "./view";

/** Label spacing candidates (ms) and how many minor divisions each gets. */
const STEPS: readonly (readonly [number, number])[] = [
  [100, 5],
  [200, 4],
  [500, 5],
  [1_000, 5],
  [2_000, 4],
  [5_000, 5],
  [10_000, 5],
  [15_000, 3],
  [30_000, 6],
  [60_000, 6],
  [120_000, 4],
  [300_000, 5],
  [600_000, 5],
  [900_000, 3],
  [1_800_000, 6],
  [3_600_000, 6],
];

/** Labels are at least this far apart. */
export const MIN_LABEL_SPACING_PX = 72;

/** The smallest label step that keeps labels `minPx` apart, and its minor step. */
export function tickStep(msPerPx: number, minPx = MIN_LABEL_SPACING_PX): { major: number; minor: number } {
  const want = msPerPx * minPx;
  for (const [step, divisions] of STEPS) {
    if (step >= want) return { major: step, minor: step / divisions };
  }
  // Beyond 6 hours per label: whole hours.
  const hours = Math.ceil(want / 3_600_000);
  return { major: hours * 3_600_000, minor: hours * 600_000 };
}

/** "m:ss" for whole seconds; "m:ss.d" when the labels are less than a second apart. */
export function tickLabel(ms: number, majorStep: number): string {
  if (majorStep >= 1000) return formatTime(ms);
  const tenths = Math.round((ms % 1000) / 100) % 10;
  return `${formatTime(ms)}.${tenths}`;
}

export interface Tick {
  readonly px: number;
  readonly ms: number;
  /** Major ticks carry a label. */
  readonly label: string | null;
}

/** The ticks visible in `widthPx`, from just left of the view to its right edge. */
export function rulerTicks(view: View, widthPx: number, durationMs: number): Tick[] {
  const { major, minor } = tickStep(view.msPerPx);
  const end = Math.min(durationMs, msAtPx(view, widthPx));
  const ticks: Tick[] = [];
  const firstIndex = Math.max(0, Math.floor(view.startMs / minor));
  for (let i = firstIndex; ; i += 1) {
    const ms = Math.round(i * minor);
    if (ms > end) break;
    const isMajor = ms % major === 0;
    ticks.push({ px: (ms - view.startMs) / view.msPerPx, ms, label: isMajor ? tickLabel(ms, major) : null });
  }
  return ticks;
}
