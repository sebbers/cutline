/**
 * C3, TypeScript side: every shared fixture, exactly as written by hand.
 * The Python side is core/tests/test_timeline_fixtures.py; both read the same files.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { computeTimeline, TimelineError, type Timeline, type TimelineInput } from "./timeline";

const FIXTURE_DIR = fileURLToPath(new URL("../../../contracts/fixtures/timeline", import.meta.url));

type Pair = [number, number];
interface Fixture {
  description: string;
  input: Record<string, unknown>;
  expected: { kept: Pair[]; total_ms: number } | { error: string };
  source_to_edited?: Pair[];
  edited_to_source?: Pair[];
}

const files = readdirSync(FIXTURE_DIR)
  .filter((f) => f.endsWith(".json"))
  .sort();

function load(file: string): Fixture {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, file), "utf8")) as Fixture;
}

function checkInvariants(tl: Timeline, duration: number): void {
  let prevEnd = -1;
  for (const [s, e] of tl.kept) {
    expect(Number.isSafeInteger(s) && Number.isSafeInteger(e)).toBe(true);
    expect(0 <= s && s < e && e <= duration).toBe(true);
    expect(s).toBeGreaterThan(prevEnd);
    prevEnd = e;
  }
  expect(tl.total_ms).toBe(tl.kept.reduce((acc, [s, e]) => acc + (e - s), 0));
  for (const [s, e] of tl.kept) {
    for (const t of new Set([s, Math.floor((s + e) / 2), e - 1])) {
      expect(tl.editedToSource(tl.sourceToEdited(t))).toBe(t);
    }
  }
  const step = Math.max(1, Math.floor(tl.total_ms / 50));
  const xs: number[] = [];
  for (let x = 0; x <= tl.total_ms; x += step) xs.push(x);
  xs.push(tl.total_ms);
  for (const x of xs) expect(tl.sourceToEdited(tl.editedToSource(x))).toBe(x);
  let last = 0;
  for (let t = -10; t < duration + 10; t += Math.max(1, Math.floor(duration / 200))) {
    const cur = tl.sourceToEdited(t);
    expect(cur).toBeGreaterThanOrEqual(last);
    last = cur;
  }
}

describe("timeline fixtures (C3)", () => {
  it("has the required coverage", () => {
    const names = new Set(files.map((f) => f.replace(/\.json$/, "")));
    expect(names.size).toBeGreaterThanOrEqual(15);
    for (const required of [
      "empty_edit",
      "everything_cut",
      "single_word_cut",
      "first_word_cut",
      "last_word_cut",
      "adjacent_cuts",
      "overlapping_cuts",
      "duplicate_cuts",
      "pause_cut_alone",
      "pause_cut_adjacent_to_word_cut",
      "tiny_gap_below_2p_word_cut",
      "zero_gap_touching_words",
      "long_leading_trailing_silence_first_cut",
      "long_leading_trailing_silence_last_cut",
      "mapping_round_trips",
    ]) {
      expect(names.has(required), required).toBe(true);
    }
  });

  it.each(files)("%s", (file) => {
    const fx = load(file);
    const input = fx.input as unknown as TimelineInput;
    if ("error" in fx.expected) {
      let caught: unknown;
      try {
        computeTimeline(input);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(TimelineError);
      expect((caught as TimelineError).code).toBe(fx.expected.error);
      expect(fx.source_to_edited).toBeUndefined();
      expect(fx.edited_to_source).toBeUndefined();
      return;
    }
    const tl = computeTimeline(input);
    expect({ kept: tl.kept.map(([s, e]) => [s, e]), total_ms: tl.total_ms }).toEqual(fx.expected);
    for (const [t, want] of fx.source_to_edited ?? []) {
      expect(tl.sourceToEdited(t), `sourceToEdited(${t})`).toBe(want);
    }
    for (const [x, want] of fx.edited_to_source ?? []) {
      expect(tl.editedToSource(x), `editedToSource(${x})`).toBe(want);
    }
    checkInvariants(tl, fx.input.duration_ms as number);
  });

  it("rejects non-integer times in the mapping functions", () => {
    const tl = computeTimeline({ words: [], duration_ms: 100, cuts: [] });
    for (const bad of [1.5, Number.NaN, Infinity, true, "3", null]) {
      expect(() => tl.sourceToEdited(bad as number)).toThrow(TimelineError);
      expect(() => tl.editedToSource(bad as number)).toThrow(TimelineError);
    }
  });
});
