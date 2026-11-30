/**
 * The cost of a draw is counted, not timed: a counting pyramid records every element the
 * draw reads. A full-width draw must read about `columns × log2(buckets per column)`
 * elements, so 10× the buckets at the same width costs only a few more reads per column,
 * where an O(buckets) draw would cost 10× as many.
 */
import { describe, expect, it } from "vitest";

import { buildPeaksBuffer } from "../testing/peaks";
import { drawScene, type Colors } from "./draw";
import { parsePeaks } from "./peaks";
import { buildPyramid, type Pyramid } from "./pyramid";
import { RecordingContext } from "./testing/recordingContext";
import { fitView, type View } from "./view";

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

const WIDTH = 1000;
const BUCKET_MS = 10;

/** A pyramid whose levels count every indexed read. */
function counting(pyramid: Pyramid): { pyramid: Pyramid; reads: () => number; reset: () => void } {
  let reads = 0;
  const levels = pyramid.levels.map(
    (level) =>
      new Proxy(level, {
        get(target, prop) {
          if (typeof prop === "string" && /^\d+$/.test(prop)) {
            reads += 1;
            return target[Number(prop)];
          }
          // Getters such as length need the real array as `this`.
          return Reflect.get(target, prop, target) as unknown;
        },
      }),
  );
  return {
    pyramid: { ...pyramid, levels },
    reads: () => reads,
    reset: () => {
      reads = 0;
    },
  };
}

function pyramidOf(count: number): Pyramid {
  // A cheap body: the default generator is too slow for millions of buckets.
  return buildPyramid(parsePeaks(buildPeaksBuffer({ count, bucket: (i) => [-(i % 1000), i % 1000] })));
}

function readsFor(count: number, view: (durationMs: number) => View): number {
  const durationMs = count * BUCKET_MS;
  const c = counting(pyramidOf(count));
  const ctx = new RecordingContext();
  c.reset();
  drawScene(ctx, {
    widthPx: WIDTH,
    heightPx: 96,
    dpr: 1,
    view: view(durationMs),
    durationMs,
    pyramid: c.pyramid,
    removed: [[durationMs / 4, durationMs / 2]],
    selection: null,
    colors: COLORS,
  });
  expect(ctx.filledRects.length).toBe(WIDTH); // a full-width draw
  return c.reads();
}

describe("draw cost", () => {
  const fit = (d: number) => fitView(d, WIDTH);
  const counts = [36_000, 360_000, 3_600_000]; // 6 min, an hour (≈360k buckets), 10 hours

  it("at fit, grows with log(buckets per column), not with the bucket count", () => {
    const reads = counts.map((n) => readsFor(n, fit));
    reads.forEach((r, i) => {
      const n = counts[i] ?? 0;
      // At most 4 reads (two ends × min/max) per level walked, per column.
      expect(r).toBeLessThanOrEqual(WIDTH * 4 * (Math.log2(n / WIDTH) + 2));
      // An O(buckets) draw reads at least every bucket.
      expect(r).toBeLessThan(n / 4);
    });
    // 10× the buckets: about log2(10) ≈ 3.3 more levels per column, not 10× the reads.
    expect((reads[1] ?? 0) / (reads[0] ?? 1)).toBeLessThan(2);
    expect((reads[2] ?? 0) / (reads[1] ?? 1)).toBeLessThan(2);
  });

  it("zoomed in, costs the same whatever the length of the media", () => {
    const zoomed = (d: number) => ({ startMs: d / 2, msPerPx: 50 });
    const reads = counts.map((n) => readsFor(n, zoomed));
    expect(new Set(reads).size).toBe(1);
    expect(reads[0]).toBeLessThanOrEqual(WIDTH * 4 * (Math.log2(50 / BUCKET_MS) + 2));
  });

  it("builds the pyramid in linear time: each level reads its parent once", () => {
    const peaks = parsePeaks(buildPeaksBuffer({ count: 360_000, bucket: (i) => [-(i % 7), i % 7] }));
    const pyramid = buildPyramid(peaks);
    const total = pyramid.levels.reduce((n, l) => n + l.length, 0);
    // Level 0 plus the halvings: under 2× the file.
    expect(total).toBeLessThan(2 * peaks.pairs.length + 2 * pyramid.levels.length);
  });
});
