/**
 * The kept timeline: cuts over word indices -> kept source ranges.
 *
 * The algorithm is specified in docs/timeline.md and mirrored line for line in
 * core/cutline_core/timeline.py. Both are tested against contracts/fixtures/timeline
 * (C3). Change the document first, then both implementations.
 */

export const DEFAULT_PADDING_MS = 40;

export type TimelineErrorCode =
  | "invalid_duration"
  | "invalid_padding"
  | "invalid_words"
  | "invalid_cut"
  | "invalid_time";

export class TimelineError extends Error {
  readonly code: TimelineErrorCode;
  constructor(code: TimelineErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "TimelineError";
    this.code = code;
  }
}

export interface TimelineWord {
  index: number;
  start_ms: number;
  end_ms: number;
}

export interface WordCut {
  kind: "words";
  start_word: number;
  end_word: number;
}

export interface PauseCut {
  kind: "pause";
  gap: number;
  start_ms: number;
  end_ms: number;
}

export type Cut = WordCut | PauseCut;

export interface TimelineInput {
  words: readonly TimelineWord[];
  duration_ms: number;
  cuts: readonly Cut[];
  padding_ms?: number;
}

export type Range = readonly [number, number];

export interface Timeline {
  readonly kept: readonly Range[];
  readonly offsets: readonly number[];
  readonly total_ms: number;
  sourceToEdited(t: number): number;
  editedToSource(x: number): number;
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function mid(a: number, b: number): number {
  return a + Math.floor((b - a) / 2);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Index of the last element of `sorted` that is <= x, or -1. */
function lastAtOrBefore(sorted: readonly number[], x: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if ((sorted[m] as number) <= x) lo = m + 1;
    else hi = m;
  }
  return lo - 1;
}

function validate(input: TimelineInput, padding: unknown): void {
  const { duration_ms: duration } = input;
  if (!isInt(duration) || duration < 0) {
    throw new TimelineError("invalid_duration", `duration_ms must be an integer >= 0, got ${String(duration)}`);
  }
  if (!isInt(padding) || padding < 0) {
    throw new TimelineError("invalid_padding", `padding_ms must be an integer >= 0, got ${String(padding)}`);
  }
  const words: unknown = input.words;
  if (!Array.isArray(words)) throw new TimelineError("invalid_words", "words must be a list");
  let prevEnd = 0;
  words.forEach((w: unknown, i: number) => {
    if (!isObject(w) || !isInt(w.index) || !isInt(w.start_ms) || !isInt(w.end_ms)) {
      throw new TimelineError("invalid_words", `word ${i} has non-integer fields`);
    }
    if (w.index !== i) throw new TimelineError("invalid_words", `word at position ${i} has index ${w.index}`);
    if (w.start_ms < 0 || w.end_ms < w.start_ms || w.end_ms > duration) {
      throw new TimelineError("invalid_words", `word ${i} has bad times [${w.start_ms}, ${w.end_ms})`);
    }
    if (i > 0 && w.start_ms < prevEnd) throw new TimelineError("invalid_words", `word ${i} overlaps word ${i - 1}`);
    prevEnd = w.end_ms;
  });
  const cuts: unknown = input.cuts;
  if (!Array.isArray(cuts)) throw new TimelineError("invalid_cut", "cuts must be a list");
  cuts.forEach((c: unknown, j: number) => {
    if (!isObject(c)) throw new TimelineError("invalid_cut", "cut must be an object");
    if (c.kind === "words") {
      if (!isInt(c.start_word) || !isInt(c.end_word)) throw new TimelineError("invalid_cut", `cut ${j} is malformed`);
    } else if (c.kind === "pause") {
      if (!isInt(c.gap) || !isInt(c.start_ms) || !isInt(c.end_ms)) {
        throw new TimelineError("invalid_cut", `cut ${j} is malformed`);
      }
    } else {
      throw new TimelineError("invalid_cut", `unknown cut kind ${String(c.kind)}`);
    }
  });
}

function mergeRanges(ranges: [number, number][]): [number, number][] {
  ranges.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out: [number, number][] = [];
  for (const [a, b] of ranges) {
    const last = out[out.length - 1];
    if (last !== undefined && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

export function computeTimeline(input: TimelineInput): Timeline {
  const padding = input.padding_ms === undefined ? DEFAULT_PADDING_MS : input.padding_ms;
  validate(input, padding);
  const { words, duration_ms: duration, cuts } = input;
  const n = words.length;
  const word = (i: number): TimelineWord => words[i] as TimelineWord;
  const gapStart = (g: number): number => (g === 0 ? 0 : word(g - 1).end_ms);
  const gapEnd = (g: number): number => (g === n ? duration : word(g).start_ms);

  const removed: [number, number][] = [];
  const spans: [number, number][] = [];

  for (const c of cuts) {
    if (c.kind === "words") {
      const s = Math.min(Math.max(c.start_word, 0), n);
      const e = Math.min(Math.max(c.end_word, 0), n);
      if (s < e) spans.push([s, e]);
    } else {
      const g = c.gap;
      if (g < 0 || g > n) continue;
      const lo = gapStart(g) + (g === 0 ? 0 : padding);
      const hi = gapEnd(g) - (g === n ? 0 : padding);
      const a = Math.max(c.start_ms, lo);
      const b = Math.min(c.end_ms, hi);
      if (a < b) removed.push([a, b]);
    }
  }

  for (const [s, e] of mergeRanges(spans)) {
    const left = s === 0 ? 0 : mid(word(s - 1).end_ms, word(s).start_ms);
    const right = e === n ? duration : mid(word(e - 1).end_ms, word(e).start_ms);
    removed.push([left, right]);
  }

  const kept: [number, number][] = [];
  let cursor = 0;
  for (const [a, b] of mergeRanges(removed)) {
    if (a > cursor) kept.push([cursor, a]);
    cursor = Math.max(cursor, b);
  }
  if (cursor < duration) kept.push([cursor, duration]);

  const offsets: number[] = [];
  let total = 0;
  for (const [s, e] of kept) {
    offsets.push(total);
    total += e - s;
  }
  const starts = kept.map(([s]) => s);

  const checkTime = (t: number): void => {
    if (!isInt(t)) throw new TimelineError("invalid_time", `time must be an integer, got ${String(t)}`);
  };

  return {
    kept,
    offsets,
    total_ms: total,
    sourceToEdited(t: number): number {
      checkTime(t);
      const tt = Math.max(t, 0);
      const k = lastAtOrBefore(starts, tt);
      if (k >= 0) {
        const [start, end] = kept[k] as [number, number];
        if (tt < end) return (offsets[k] as number) + (tt - start);
      }
      const next = k + 1;
      if (next < kept.length) return offsets[next] as number;
      return total;
    },
    editedToSource(x: number): number {
      checkTime(x);
      const xx = Math.min(Math.max(x, 0), total);
      if (kept.length === 0) return 0;
      if (xx === total) return (kept[kept.length - 1] as [number, number])[1];
      const k = lastAtOrBefore(offsets, xx);
      return (kept[k] as [number, number])[0] + (xx - (offsets[k] as number));
    },
  };
}
