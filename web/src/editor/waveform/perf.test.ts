/**
 * An hour of peaks (360k buckets): building the pyramid and drawing a full-width frame at
 * any zoom stay well within an interactive budget. The budgets are generous (jsdom-free,
 * but CI machines vary); the point is to catch an O(buckets) draw.
 */
import { describe, expect, it } from "vitest";

import { buildPeaksBuffer } from "../testing/peaks";
import { drawScene, type Colors } from "./draw";
import { parsePeaks } from "./peaks";
import { buildPyramid } from "./pyramid";
import { RecordingContext } from "./testing/recordingContext";
import { fitView } from "./view";

const COLORS: Colors = {
  accent: "a",
  cutWave: "b",
  cutBand: "c",
  cutEdge: "d",
  selection: "e",
  rulerText: "f",
  tick: "g",
  baseline: "h",
  playhead: "i",
  fontFamily: "monospace",
};

const HOUR_MS = 3_600_000;

describe("an hour of peaks", () => {
  const buf = buildPeaksBuffer({ durationMs: HOUR_MS });

  it("parses, builds the pyramid and draws at full width quickly", () => {
    const t0 = performance.now();
    const pyramid = buildPyramid(parsePeaks(buf));
    const built = performance.now() - t0;
    expect(pyramid.count).toBe(360_000);
    expect(built).toBeLessThan(500);

    const width = 2560;
    const removed = Array.from({ length: 2000 }, (_, i) => [i * 1800, i * 1800 + 300] as const);
    const ctx = new RecordingContext();
    const draws: number[] = [];
    for (const view of [fitView(HOUR_MS, width), { startMs: 1_000_000, msPerPx: 50 }, { startMs: 2_000_000, msPerPx: 1 }]) {
      ctx.reset();
      const t1 = performance.now();
      drawScene(ctx, {
        widthPx: width,
        heightPx: 96,
        dpr: 2,
        view,
        durationMs: HOUR_MS,
        pyramid,
        removed,
        selection: [1_000_000, 1_100_000],
        colors: COLORS,
      });
      draws.push(performance.now() - t1);
      expect(ctx.filledRects.length).toBe(width * 2);
    }
    // A full-width draw at fit touches ~70 buckets per column via a few pyramid levels.
    expect(Math.max(...draws)).toBeLessThan(250);
  });
});
