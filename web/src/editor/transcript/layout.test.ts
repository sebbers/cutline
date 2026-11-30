import { describe, expect, it } from "vitest";

import { buildWords, FIXTURE, type ScriptItem } from "../testing";
import { buildLayout, PARAGRAPH_MAX_WORDS, PARAGRAPH_SOFT_WORDS, sentenceAt } from "./layout";

const ranges = (script: readonly ScriptItem[]) => {
  const { words, durationMs } = buildWords(script);
  return buildLayout(words, durationMs).blocks.map((b) => [b.start, b.end]);
};

describe("buildLayout", () => {
  it("breaks paragraphs on a pause of 1.5 s or more, not on shorter ones", () => {
    expect(ranges(FIXTURE_LIKE)).toEqual([
      [0, 3],
      [3, 5],
    ]);
  });

  it("breaks at a sentence end once a paragraph is long enough", () => {
    const sentence = (k: number): string[] => [...Array.from({ length: 9 }, (_, j) => `w${k}.${j}`), `end${k}.`];
    const script = Array.from({ length: 10 }, (_, k) => sentence(k)).flat();
    const blocks = ranges(script);
    expect(blocks[0]).toEqual([0, PARAGRAPH_SOFT_WORDS]);
    expect(blocks.every(([a, b]) => (b as number) - (a as number) <= PARAGRAPH_SOFT_WORDS)).toBe(true);
  });

  it("caps unpunctuated paragraphs", () => {
    const script = Array.from({ length: PARAGRAPH_MAX_WORDS * 2 + 5 }, (_, i) => `w${i}`);
    expect(ranges(script)).toEqual([
      [0, PARAGRAPH_MAX_WORDS],
      [PARAGRAPH_MAX_WORDS, PARAGRAPH_MAX_WORDS * 2],
      [PARAGRAPH_MAX_WORDS * 2, PARAGRAPH_MAX_WORDS * 2 + 5],
    ]);
  });

  it("breaks when the speaker changes", () => {
    const { words, durationMs } = buildWords(["a", "b", "c", "d"]);
    const spoken = words.map((w, i) => ({ ...w, speaker: i < 2 ? "A" : "B" }));
    expect(buildLayout(spoken, durationMs).blocks.map((b) => [b.start, b.end])).toEqual([
      [0, 2],
      [2, 4],
    ]);
  });

  it("records pause markers for interior gaps of 0.5 s and more, and the fillers", () => {
    const layout = buildLayout(FIXTURE.words, FIXTURE.durationMs);
    const marked = [...layout.pauseMs.entries()].filter(([, ms]) => ms > 0);
    expect(marked).toEqual([
      [14, 1500],
      [23, 900],
    ]);
    expect(layout.blockOf[13]).toBe(0);
    expect(layout.blockOf[14]).toBe(1);
    expect([...layout.fillerMask.keys()].filter((i) => layout.fillerMask[i] === 1)).toEqual([1, 4, 7, 8, 14, 15, 16, 23]);
  });

  it("handles an empty transcript", () => {
    expect(buildLayout([], 1000).blocks).toEqual([]);
  });
});

const FIXTURE_LIKE: ScriptItem[] = ["One", "two", "three.", { pause: 1500 }, "Four", { pause: 1400 }, "five."];

describe("sentenceAt", () => {
  it("finds the sentence around a word", () => {
    const words = FIXTURE.words;
    expect(sentenceAt(words, 0)).toEqual({ start: 0, end: 7 });
    expect(sentenceAt(words, 6)).toEqual({ start: 0, end: 7 });
    expect(sentenceAt(words, 7)).toEqual({ start: 7, end: 14 });
    expect(sentenceAt(words, 27)).toEqual({ start: 24, end: 28 });
  });
});
