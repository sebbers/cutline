import { describe, expect, it } from "vitest";

import { FIXTURE } from "../testing/fixtures";
import { selectionSpan, wordsInDrag } from "./words";

// Three words with gaps: [100, 200) gap [300, 400) gap [600, 700)
const W = [
  { start_ms: 100, end_ms: 200 },
  { start_ms: 300, end_ms: 400 },
  { start_ms: 600, end_ms: 700 },
];

describe("wordsInDrag", () => {
  it("selects the words a drag overlaps", () => {
    expect(wordsInDrag(W, 150, 350)).toEqual({ anchor: 0, focus: 1 });
    expect(wordsInDrag(W, 120, 180)).toEqual({ anchor: 0, focus: 0 });
    expect(wordsInDrag(W, 0, 1000)).toEqual({ anchor: 0, focus: 2 });
  });

  it("keeps the drag direction: anchor where it started", () => {
    expect(wordsInDrag(W, 650, 150)).toEqual({ anchor: 2, focus: 0 });
  });

  it("handles drags that start or end in a gap", () => {
    expect(wordsInDrag(W, 250, 350)).toEqual({ anchor: 1, focus: 1 }); // starts in a gap
    expect(wordsInDrag(W, 350, 500)).toEqual({ anchor: 1, focus: 1 }); // ends in a gap
    expect(wordsInDrag(W, 250, 500)).toEqual({ anchor: 1, focus: 1 }); // both, around a word
    expect(wordsInDrag(W, 0, 650)).toEqual({ anchor: 0, focus: 2 }); // from the leading silence
    expect(wordsInDrag(W, 500, 250)).toEqual({ anchor: 1, focus: 1 }); // backwards
  });

  it("covers no words inside one gap, or with no length", () => {
    expect(wordsInDrag(W, 420, 580)).toBeNull();
    expect(wordsInDrag(W, 0, 90)).toBeNull();
    expect(wordsInDrag(W, 750, 900)).toBeNull();
    expect(wordsInDrag(W, 150, 150)).toBeNull();
    expect(wordsInDrag([], 0, 1000)).toBeNull();
  });

  it("treats word edges as half-open", () => {
    expect(wordsInDrag(W, 200, 300)).toBeNull(); // touches word 0's end and word 1's start only
    expect(wordsInDrag(W, 199, 300)).toEqual({ anchor: 0, focus: 0 });
    expect(wordsInDrag(W, 200, 300.5)).toEqual({ anchor: 1, focus: 1 });
  });

  it("works on the shared fixture", () => {
    const words = FIXTURE.words;
    const w14 = words[14];
    const w13 = words[13];
    if (!w14 || !w13) throw new Error("fixture");
    // A drag across the 1500 ms pause, from the middle of it, into "Uh,".
    expect(wordsInDrag(words, w13.end_ms + 200, w14.start_ms + 10)).toEqual({ anchor: 14, focus: 14 });
  });
});

describe("selectionSpan", () => {
  it("spans from the first word's start to the last word's end, either direction", () => {
    expect(selectionSpan(W, { anchor: 0, focus: 1 })).toEqual([100, 400]);
    expect(selectionSpan(W, { anchor: 2, focus: 1 })).toEqual([300, 700]);
    expect(selectionSpan(W, null)).toBeNull();
    expect(selectionSpan([], { anchor: 0, focus: 0 })).toBeNull();
  });
});
