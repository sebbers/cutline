/**
 * normalizeCuts (TypeScript only): the canonical cut list gives the same timeline as the
 * input on every shared fixture, and is a fixed point.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  computeTimeline,
  gapBounds,
  normalizeCuts,
  removedRanges,
  TimelineError,
  type Cut,
  type TimelineInput,
} from "./timeline";

const FIXTURE_DIR = fileURLToPath(new URL("../../../contracts/fixtures/timeline", import.meta.url));

interface Fixture {
  input: TimelineInput;
  expected: { error?: string };
}

const fixtures = readdirSync(FIXTURE_DIR)
  .filter((f) => f.endsWith(".json"))
  .sort()
  .map((f) => [f, JSON.parse(readFileSync(join(FIXTURE_DIR, f), "utf8")) as Fixture] as const)
  .filter(([, fx]) => fx.expected.error === undefined);

const words = [
  { index: 0, start_ms: 1000, end_ms: 1400 },
  { index: 1, start_ms: 1600, end_ms: 2000 },
  { index: 2, start_ms: 3000, end_ms: 3400 },
  { index: 3, start_ms: 3500, end_ms: 3900 },
];
const base = { words, duration_ms: 5000 };

describe("normalizeCuts", () => {
  it.each(fixtures)("keeps the timeline and is idempotent: %s", (_name, fx) => {
    const canonical = normalizeCuts(fx.input);
    const before = computeTimeline(fx.input);
    const after = computeTimeline({ ...fx.input, cuts: canonical });
    expect(after.kept).toEqual(before.kept);
    expect(after.total_ms).toBe(before.total_ms);
    expect(normalizeCuts({ ...fx.input, cuts: canonical })).toEqual(canonical);
  });

  it("merges touching and overlapping word spans, clamps, and drops empty ones", () => {
    const cuts: Cut[] = [
      { kind: "words", start_word: 2, end_word: 9 },
      { kind: "words", start_word: 0, end_word: 1 },
      { kind: "words", start_word: 1, end_word: 2 },
      { kind: "words", start_word: 3, end_word: 3 },
      { kind: "words", start_word: -4, end_word: 0 },
    ];
    expect(normalizeCuts({ ...base, cuts })).toEqual([{ kind: "words", start_word: 0, end_word: 4 }]);
  });

  it("clamps pause cuts to the padded gap, merges them per gap, and orders words before pauses", () => {
    const cuts: Cut[] = [
      { kind: "pause", gap: 2, start_ms: 2100, end_ms: 2500 },
      { kind: "pause", gap: 2, start_ms: 0, end_ms: 2200 },
      { kind: "pause", gap: 2, start_ms: 2500, end_ms: 9000 },
      { kind: "pause", gap: 3, start_ms: 3400, end_ms: 3500 }, // a 100 ms gap keeps 2 x 40 ms
      { kind: "pause", gap: 9, start_ms: 0, end_ms: 10 }, // no such gap
      { kind: "words", start_word: 0, end_word: 1 },
    ];
    expect(normalizeCuts({ ...base, cuts })).toEqual([
      { kind: "words", start_word: 0, end_word: 1 },
      { kind: "pause", gap: 2, start_ms: 2040, end_ms: 2960 },
      { kind: "pause", gap: 3, start_ms: 3440, end_ms: 3460 },
    ]);
  });

  it("drops a pause cut that a word cut already removes", () => {
    // Words 1 and 2 cut: gap 2 (between them) lies inside the removed span.
    const cuts: Cut[] = [
      { kind: "words", start_word: 1, end_word: 3 },
      { kind: "pause", gap: 2, start_ms: 2100, end_ms: 2900 },
      { kind: "pause", gap: 1, start_ms: 1440, end_ms: 1560 }, // half inside: kept
    ];
    expect(normalizeCuts({ ...base, cuts })).toEqual([
      { kind: "words", start_word: 1, end_word: 3 },
      { kind: "pause", gap: 1, start_ms: 1440, end_ms: 1560 },
    ]);
  });

  it("strips extra fields and rejects malformed input like computeTimeline", () => {
    const sloppy = [{ kind: "words", start_word: 0, end_word: 1, note: "x" }] as unknown as Cut[];
    expect(normalizeCuts({ ...base, cuts: sloppy })).toEqual([{ kind: "words", start_word: 0, end_word: 1 }]);
    const bad = [{ kind: "words", start_word: 0.5, end_word: 1 }] as unknown as Cut[];
    expect(() => normalizeCuts({ ...base, cuts: bad })).toThrow(TimelineError);
  });
});

describe("gapBounds", () => {
  it("gives the leading, inner and trailing silences", () => {
    expect(gapBounds(words, 5000, 0)).toEqual([0, 1000]);
    expect(gapBounds(words, 5000, 2)).toEqual([2000, 3000]);
    expect(gapBounds(words, 5000, 4)).toEqual([3900, 5000]);
    expect(gapBounds([], 5000, 0)).toEqual([0, 5000]);
    expect(() => gapBounds(words, 5000, 5)).toThrow(TimelineError);
  });
});

describe("removedRanges", () => {
  it("is the complement of the kept ranges", () => {
    const tl = computeTimeline({ ...base, cuts: [{ kind: "words", start_word: 0, end_word: 1 }] });
    expect(removedRanges(tl, 5000)).toEqual([[0, 1500]]);
    const all = computeTimeline({ ...base, cuts: [{ kind: "words", start_word: 0, end_word: 4 }] });
    expect(removedRanges(all, 5000)).toEqual([[0, 5000]]);
    expect(removedRanges(computeTimeline({ ...base, cuts: [] }), 5000)).toEqual([]);
  });
});
