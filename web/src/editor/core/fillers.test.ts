import { describe, expect, it } from "vitest";

import { FIXTURE, FIXTURE_FILLERS } from "../testing/fixtures";
import { DEFAULT_FILLERS, findFillers, normalizeWordText, type FillerSpec } from "./fillers";

const w = (...texts: string[]) => texts.map((text) => ({ text }));
const ranges = (texts: string[], fillers: readonly FillerSpec[] = DEFAULT_FILLERS) =>
  findFillers(w(...texts), fillers).map((m) => [m.start, m.end, m.phrase]);

describe("normalizeWordText", () => {
  it("lowercases and strips punctuation from both ends only", () => {
    expect(normalizeWordText("um,")).toBe("um");
    expect(normalizeWordText(" So,")).toBe("so");
    expect(normalizeWordText("“Um…”")).toBe("um");
    expect(normalizeWordText("don't.")).toBe("don't");
    expect(normalizeWordText("co-op?")).toBe("co-op");
    expect(normalizeWordText("...")).toBe("");
  });
});

describe("findFillers", () => {
  it("finds every filler in the shared fixture, and nothing else", () => {
    expect(findFillers(FIXTURE.words).map(({ start, end }) => ({ start, end }))).toEqual(FIXTURE_FILLERS);
  });

  it("matches single-word fillers with punctuation attached, in any case", () => {
    expect(ranges(["Um,", "so", "UH.", "erm", "hmm?"])).toEqual([
      [0, 1, "um"],
      [2, 3, "uh"],
      [3, 4, "erm"],
      [4, 5, "hmm"],
    ]);
  });

  it("matches elongated fillers", () => {
    expect(ranges(["ummm,", "uhh", "hmmmm.", "errm"])).toHaveLength(4);
  });

  it("does not match words that merely contain a filler", () => {
    expect(ranges(["umbrella", "hummus", "uh-huh", "huh"])).toEqual([]);
  });

  it("cuts 'like' only between commas", () => {
    expect(ranges(["it", "was,", "like,", "fine"])).toEqual([[2, 3, "like"]]);
    expect(ranges(["I", "like", "it"])).toEqual([]);
    expect(ranges(["it", "was", "like,", "fine"])).toEqual([]); // no comma before
    expect(ranges(["was,", "like", "fine"])).toEqual([]); // no comma after
    expect(ranges(["like,", "this"])).toEqual([]); // nothing before it
  });

  it("matches multi-word phrases only when set off by punctuation", () => {
    expect(ranges(["You", "know,", "it"])).toEqual([[0, 2, "you know"]]);
    expect(ranges(["fine,", "you", "know."])).toEqual([[1, 3, "you know"]]);
    expect(ranges(["I", "mean,", "really"])).toEqual([[0, 2, "i mean"]]);
    expect(ranges(["do", "you", "know", "him"])).toEqual([]);
    expect(ranges(["do", "you", "know?"])).toEqual([]);
    expect(ranges(["I", "mean", "it."])).toEqual([]);
  });

  it("does not overlap matches, and adjacent fillers are separate ranges", () => {
    expect(ranges(["Uh,", "I", "mean,", "um,", "yes"])).toEqual([
      [0, 1, "uh"],
      [1, 3, "i mean"],
      [3, 4, "um"],
    ]);
  });

  it("takes a custom list; plain strings match always", () => {
    expect(ranges(["So,", "basically", "yes"], ["so", { phrase: "basically" }])).toEqual([
      [0, 1, "so"],
      [1, 2, "basically"],
    ]);
    expect(ranges(["kind", "of", "fine"], ["kind of"])).toEqual([[0, 2, "kind of"]]);
    expect(ranges(["um"], [])).toEqual([]);
    expect(ranges(["um"], ["", "  "])).toEqual([]);
  });

  it("handles an empty transcript", () => {
    expect(findFillers([])).toEqual([]);
  });
});
