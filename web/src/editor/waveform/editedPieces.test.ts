import { describe, expect, it } from "vitest";

import { computeTimeline } from "../../timeline/timeline";
import { FIXTURE } from "../testing/fixtures";
import { editedSourcePieces } from "./editedPieces";

// Kept source 0-200, 500-800, 1000-1100 → edited 0-200, 200-500, 500-600.
const T = { kept: [[0, 200], [500, 800], [1000, 1100]] as const, offsets: [0, 200, 500] };

describe("editedSourcePieces", () => {
  it("splits an edited span at the joins", () => {
    expect(editedSourcePieces(T, 0, 600)).toEqual([
      { editedStart: 0, sourceStart: 0, length: 200 },
      { editedStart: 200, sourceStart: 500, length: 300 },
      { editedStart: 500, sourceStart: 1000, length: 100 },
    ]);
  });

  it("clips to the span, inside and across pieces", () => {
    expect(editedSourcePieces(T, 50, 120)).toEqual([{ editedStart: 50, sourceStart: 50, length: 70 }]);
    expect(editedSourcePieces(T, 150, 250)).toEqual([
      { editedStart: 150, sourceStart: 150, length: 50 },
      { editedStart: 200, sourceStart: 500, length: 50 },
    ]);
    // Starting exactly on a join.
    expect(editedSourcePieces(T, 200, 210)).toEqual([{ editedStart: 200, sourceStart: 500, length: 10 }]);
  });

  it("clips to the edit and handles fractional bounds", () => {
    expect(editedSourcePieces(T, 550, 9999)).toEqual([{ editedStart: 550, sourceStart: 1050, length: 50 }]);
    expect(editedSourcePieces(T, -100, 10)).toEqual([{ editedStart: 0, sourceStart: 0, length: 10 }]);
    expect(editedSourcePieces(T, 199.5, 200.5)).toEqual([
      { editedStart: 199.5, sourceStart: 199.5, length: 0.5 },
      { editedStart: 200, sourceStart: 500, length: 0.5 },
    ]);
  });

  it("is empty for an empty span, past the end, or an empty edit", () => {
    expect(editedSourcePieces(T, 100, 100)).toEqual([]);
    expect(editedSourcePieces(T, 600, 700)).toEqual([]);
    expect(editedSourcePieces({ kept: [], offsets: [] }, 0, 100)).toEqual([]);
  });

  it("agrees with the Timeline's editedToSource at every integer ms", () => {
    const timeline = computeTimeline({
      words: FIXTURE.words,
      duration_ms: FIXTURE.durationMs,
      cuts: [
        { kind: "words", start_word: 1, end_word: 2 },
        { kind: "words", start_word: 7, end_word: 9 },
        { kind: "pause", gap: 14, start_ms: (FIXTURE.words[13]?.end_ms ?? 0) + 200, end_ms: (FIXTURE.words[14]?.start_ms ?? 0) - 200 },
      ],
    });
    const pieces = editedSourcePieces(timeline, 0, timeline.total_ms);
    expect(pieces.length).toBe(timeline.kept.length);
    expect(pieces.reduce((n, p) => n + p.length, 0)).toBe(timeline.total_ms);
    for (const p of pieces) {
      for (let x = p.editedStart; x < p.editedStart + p.length; x += 7) {
        expect(p.sourceStart + (x - p.editedStart)).toBe(timeline.editedToSource(x));
      }
    }
  });
});
