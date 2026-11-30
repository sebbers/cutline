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

interface Clamped {
  /** Word spans `[s, e)` after clamping, sorted and merged. */
  spans: [number, number][];
  /** Surviving pause cuts after clamping to the padded interior of their gap. */
  pauses: PauseCut[];
  /** The source span `[L, R)` each merged word span removes (same order as `spans`). */
  wordRemoved: [number, number][];
}

/** The normalization step of docs/timeline.md, shared by computeTimeline and normalizeCuts. */
function clampCuts(input: TimelineInput, padding: number): Clamped {
  const { words, duration_ms: duration, cuts } = input;
  const n = words.length;
  const word = (i: number): TimelineWord => words[i] as TimelineWord;
  const gapStart = (g: number): number => (g === 0 ? 0 : word(g - 1).end_ms);
  const gapEnd = (g: number): number => (g === n ? duration : word(g).start_ms);

  const rawSpans: [number, number][] = [];
  const pauses: PauseCut[] = [];

  for (const c of cuts) {
    if (c.kind === "words") {
      const s = Math.min(Math.max(c.start_word, 0), n);
      const e = Math.min(Math.max(c.end_word, 0), n);
      if (s < e) rawSpans.push([s, e]);
    } else {
      const g = c.gap;
      if (g < 0 || g > n) continue;
      const lo = gapStart(g) + (g === 0 ? 0 : padding);
      const hi = gapEnd(g) - (g === n ? 0 : padding);
      const a = Math.max(c.start_ms, lo);
      const b = Math.min(c.end_ms, hi);
      if (a < b) pauses.push({ kind: "pause", gap: g, start_ms: a, end_ms: b });
    }
  }

  const spans = mergeRanges(rawSpans);
  const wordRemoved = spans.map(([s, e]): [number, number] => [
    s === 0 ? 0 : mid(word(s - 1).end_ms, word(s).start_ms),
    e === n ? duration : mid(word(e - 1).end_ms, word(e).start_ms),
  ]);
  return { spans, pauses, wordRemoved };
}

export function computeTimeline(input: TimelineInput): Timeline {
  const padding = input.padding_ms === undefined ? DEFAULT_PADDING_MS : input.padding_ms;
  validate(input, padding);
  const { duration_ms: duration } = input;
  const { pauses, wordRemoved } = clampCuts(input, padding);
  const removed: [number, number][] = [
    ...pauses.map((p): [number, number] => [p.start_ms, p.end_ms]),
    ...wordRemoved,
  ];

  const kept: [number, number][] = [];
  const keep = (a: number, b: number): void => {
    // Touching kept ranges merge: an empty removed span (a cut zero-length word with no
    // gap around it) removes nothing, so it must not split a kept range.
    const last = kept[kept.length - 1];
    if (last !== undefined && last[1] === a) last[1] = b;
    else kept.push([a, b]);
  };
  let cursor = 0;
  for (const [a, b] of mergeRanges(removed)) {
    if (a > cursor) keep(cursor, a);
    cursor = Math.max(cursor, b);
  }
  if (cursor < duration) keep(cursor, duration);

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

/**
 * The canonical form of an edit's cuts: the smallest list that gives the same timeline.
 * TypeScript only (the editor stores cuts in this form); it is not part of the C3 contract,
 * and computeTimeline gives the same kept ranges for the input and the output.
 *
 * It applies the normalization above (clamp, drop empty, merge touching or overlapping word
 * spans), then also drops pause cuts that lie entirely inside a word cut's removed span and
 * merges overlapping or touching pause cuts within one gap. The output lists the word cuts
 * by start word, then the pause cuts by gap and start. Structurally invalid input throws
 * TimelineError exactly as computeTimeline does.
 */
export function normalizeCuts(input: TimelineInput): Cut[] {
  const padding = input.padding_ms === undefined ? DEFAULT_PADDING_MS : input.padding_ms;
  validate(input, padding);
  const { spans, pauses, wordRemoved } = clampCuts(input, padding);

  // wordRemoved is sorted and non-overlapping, because spans are merged and words are ordered.
  const starts = wordRemoved.map(([l]) => l);
  const covered = (a: number, b: number): boolean => {
    const k = lastAtOrBefore(starts, a);
    if (k < 0) return false;
    return b <= (wordRemoved[k] as [number, number])[1];
  };

  pauses.sort((x, y) => x.gap - y.gap || x.start_ms - y.start_ms || x.end_ms - y.end_ms);
  const merged: PauseCut[] = [];
  for (const p of pauses) {
    if (covered(p.start_ms, p.end_ms)) continue;
    const last = merged[merged.length - 1];
    if (last !== undefined && last.gap === p.gap && p.start_ms <= last.end_ms) {
      last.end_ms = Math.max(last.end_ms, p.end_ms);
    } else {
      merged.push({ ...p });
    }
  }
  return [...spans.map(([s, e]): WordCut => ({ kind: "words", start_word: s, end_word: e })), ...merged];
}

/**
 * The source span of gap `g` (the silence before word `g`; gap `n` is the trailing silence),
 * as docs/timeline.md defines it. Throws TimelineError("invalid_cut") for a gap outside `0..n`.
 */
export function gapBounds(words: readonly TimelineWord[], durationMs: number, g: number): Range {
  const n = words.length;
  if (!isInt(g) || g < 0 || g > n) throw new TimelineError("invalid_cut", `gap ${String(g)} is outside 0..${n}`);
  const start = g === 0 ? 0 : (words[g - 1] as TimelineWord).end_ms;
  const end = g === n ? durationMs : (words[g] as TimelineWord).start_ms;
  return [start, end];
}

/**
 * The removed source spans: the complement of `timeline.kept` within `[0, durationMs)`,
 * sorted. For drawing cut regions (waveform); it never touches the cuts themselves.
 */
export function removedRanges(timeline: Timeline, durationMs: number): Range[] {
  const out: Range[] = [];
  let cursor = 0;
  for (const [s, e] of timeline.kept) {
    if (s > cursor) out.push([cursor, s]);
    cursor = e;
  }
  if (cursor < durationMs) out.push([cursor, durationMs]);
  return out;
}

/*
 * Edited time → source time, as pieces (TypeScript only; see docs/timeline.md). Moved
 * verbatim from the waveform (Track G) at the Phase 2 merge.
 */

/** A stretch of the edit that plays one continuous stretch of the source. */
export interface EditedSourcePiece {
  /** Where it starts in edited time. */
  readonly editedStart: number;
  /** Where it starts in source time. */
  readonly sourceStart: number;
  /** Its length in ms (the same in both). */
  readonly length: number;
}

/**
 * The pieces of edited time `[editedStartMs, editedEndMs)`, clipped to it and to the edit,
 * in order. Consecutive pieces meet at a join (a cut between them in the source). The
 * bounds may be fractional (pixel columns); the pieces are then fractional too.
 */
export function editedSourcePieces(
  timeline: Pick<Timeline, "kept" | "offsets">,
  editedStartMs: number,
  editedEndMs: number,
): EditedSourcePiece[] {
  const { kept, offsets } = timeline;
  const out: EditedSourcePiece[] = [];
  if (!(editedEndMs > editedStartMs)) return out;
  // The last kept range starting at or before editedStartMs (binary search over offsets).
  let lo = 0;
  let hi = offsets.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if ((offsets[m] as number) <= editedStartMs) lo = m + 1;
    else hi = m;
  }
  for (let k = Math.max(0, lo - 1); k < kept.length; k += 1) {
    const off = offsets[k] as number;
    if (off >= editedEndMs) break;
    const [s, e] = kept[k] as readonly [number, number];
    const from = Math.max(editedStartMs, off);
    const to = Math.min(editedEndMs, off + (e - s));
    if (to > from) out.push({ editedStart: from, sourceStart: s + (from - off), length: to - from });
  }
  return out;
}
