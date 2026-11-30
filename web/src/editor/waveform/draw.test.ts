import { describe, expect, it } from "vitest";

import { buildPeaksBuffer } from "../testing/peaks";
import { columnPeaks, cutSpans, drawPlayhead, drawScene, msAtX, NO_PLAYHEAD, RULER_PX, spanPx, type Colors, type Scene } from "./draw";
import { parsePeaks } from "./peaks";
import { buildPyramid, type Pyramid } from "./pyramid";
import { RecordingContext } from "./testing/recordingContext";

const COLORS: Colors = {
  accent: "accent",
  cutWave: "cutWave",
  cutBand: "cutBand",
  cutEdge: "cutEdge",
  selection: "selection",
  rulerText: "rulerText",
  tick: "tick",
  baseline: "baseline",
  playhead: "playhead",
  fontFamily: "monospace",
};

function pyramid(spec: Parameters<typeof buildPeaksBuffer>[0]): Pyramid {
  return buildPyramid(parsePeaks(buildPeaksBuffer(spec)));
}

function scene(patch: Partial<Scene> = {}): Scene {
  return {
    widthPx: 1000,
    heightPx: 100,
    dpr: 1,
    view: { startMs: 0, msPerPx: 10 }, // 10 s on 1000 px
    durationMs: 10_000,
    pyramid: null,
    removed: [],
    selection: null,
    colors: COLORS,
    ...patch,
  };
}

describe("spans", () => {
  it("maps ms spans to px and clips them to the canvas", () => {
    const view = { startMs: 1000, msPerPx: 10 };
    expect(spanPx(view, 1000, 2000, 3000)).toEqual({ x: 100, w: 100 });
    expect(spanPx(view, 1000, 0, 1500)).toEqual({ x: 0, w: 50 });
    expect(spanPx(view, 1000, 10_500, 20_000)).toEqual({ x: 950, w: 50 });
    expect(spanPx(view, 1000, 0, 1000)).toBeNull();
    expect(spanPx(view, 1000, 11_000, 12_000)).toBeNull();
  });

  it("lists the visible cut bands", () => {
    const removed = [
      [0, 500],
      [2000, 2500],
      [9000, 10_000],
    ] as const;
    expect(cutSpans({ startMs: 1000, msPerPx: 10 }, 500, removed)).toEqual([{ x: 100, w: 50 }]);
  });

  it("maps a click x to a whole ms inside the media", () => {
    const view = { startMs: 1000, msPerPx: 10 };
    expect(msAtX(view, 12.34, 10_000)).toBe(1123);
    expect(msAtX(view, -500, 10_000)).toBe(0);
    expect(msAtX(view, 5000, 10_000)).toBe(10_000);
  });
});

describe("columnPeaks", () => {
  it("takes the min/max of the buckets under each column and marks cut columns", () => {
    // Bucket i = [-i, i]; 10 ms buckets.
    const p = pyramid({ count: 100, bucket: (i) => [-i, i] });
    const out = new Int16Array(20);
    const inCut = new Uint8Array(10);
    // 10 columns of 100 ms: column c covers buckets 10c … 10c + 9.
    const n = columnPeaks(p, 0, 100, 10, [[250, 450]], out, inCut);
    expect(n).toBe(10);
    expect([out[0], out[1]]).toEqual([-9, 9]);
    expect([out[6], out[7]]).toEqual([-39, 39]);
    // Column centres at 50, 150, …; 250 … 450 holds the centres 250, 350 (and not 450).
    expect([...inCut]).toEqual([0, 0, 1, 1, 0, 0, 0, 0, 0, 0]);
  });

  it("gives at least one bucket to a column narrower than a bucket, and nothing past the end", () => {
    const p = pyramid({ count: 3, bucket: (i) => [-(i + 1), i + 1] });
    const out = new Int16Array(16);
    const n = columnPeaks(p, 0, 4, 8, [], out, new Uint8Array(8)); // 4 ms columns
    expect(n).toBe(8);
    expect([...out.subarray(0, 8)]).toEqual([-1, 1, -1, 1, -1, 1, -2, 2]);
    const m = columnPeaks(p, 25, 10, 2, [], out, new Uint8Array(2));
    expect(m).toBe(1);
    expect([...out.subarray(0, 4)]).toEqual([-3, 3, 0, 0]);
  });
});

describe("drawScene", () => {
  it("shades the cut ranges at their pixels, under the waveform band", () => {
    const ctx = new RecordingContext();
    drawScene(ctx, scene({ removed: [[2000, 3000], [8000, 10_000]] }));
    expect(ctx.rectsIn("cutBand").map(({ x, y, w, h }) => [x, y, w, h])).toEqual([
      [200, RULER_PX, 100, 100 - RULER_PX],
      [800, RULER_PX, 200, 100 - RULER_PX],
    ]);
    // A hairline at each edge.
    expect(ctx.rectsIn("cutEdge").map((r) => r.x)).toEqual([200, 299, 800, 999]);
  });

  it("draws the selection band over the full height", () => {
    const ctx = new RecordingContext();
    drawScene(ctx, scene({ view: { startMs: 1000, msPerPx: 5 }, selection: [1500, 2250] }));
    const band = ctx.rectsIn("selection");
    expect(band[0]).toEqual({ x: 100, y: 0, w: 150, h: 100, globalAlpha: 0.16 });
    expect(band.slice(1).map((r) => r.x)).toEqual([100, 249]);
  });

  it("skips a selection out of view", () => {
    const ctx = new RecordingContext();
    drawScene(ctx, scene({ view: { startMs: 5000, msPerPx: 1 }, selection: [100, 200] }));
    expect(ctx.rectsIn("selection")).toEqual([]);
  });

  it("draws kept peaks in the accent and cut peaks desaturated, one rect per device column", () => {
    const p = pyramid({ count: 1000, bucket: () => [-16384, 16384] });
    const ctx = new RecordingContext();
    drawScene(ctx, scene({ pyramid: p, removed: [[2000, 3000]], dpr: 2 }));
    const kept = ctx.filledRects.filter((r) => r.fillStyle === "accent");
    const cut = ctx.filledRects.filter((r) => r.fillStyle === "cutWave");
    expect(kept.length + cut.length).toBe(2000); // 1000 CSS px at dpr 2
    expect(cut.length).toBe(200);
    expect(cut[0]?.x).toBe(400); // device px
    expect(cut[0]?.globalAlpha).toBeLessThan(1);
    // Half scale fills half of the half-height (the scale is the file's loudest peak, here 16384).
    const top = RULER_PX * 2;
    const height = (100 - RULER_PX) * 2;
    expect(kept[0]?.y).toBe(Math.floor(top + height / 2 - (height / 2 - 2)));
  });

  it("stops the peaks at the end of the decoded audio", () => {
    const p = pyramid({ count: 1000 });
    const ctx = new RecordingContext();
    drawScene(ctx, scene({ pyramid: p, view: { startMs: 9_500, msPerPx: 1 } }));
    // 500 ms of peaks left in view: 500 columns, the rest of the canvas is empty.
    expect(ctx.filledRects.length).toBe(500);
  });

  it("labels the ruler", () => {
    const ctx = new RecordingContext();
    drawScene(ctx, scene());
    expect(ctx.texts()).toEqual(["0:00", "0:01", "0:02", "0:03", "0:04", "0:05", "0:06", "0:07", "0:08", "0:09", "0:10"]);
  });

  it("clears the canvas in device pixels and scales for HiDPI", () => {
    const ctx = new RecordingContext();
    drawScene(ctx, scene({ dpr: 2 }));
    expect(ctx.calls[1]).toMatchObject({ op: "clearRect", args: [0, 0, 2000, 200] });
    expect(ctx.calls[2]).toMatchObject({ op: "setTransform", args: [2, 0, 0, 2, 0, 0] });
  });
});

describe("drawPlayhead", () => {
  it("clears the previous line and draws the new one", () => {
    const ctx = new RecordingContext();
    let x = drawPlayhead(ctx, NO_PLAYHEAD, 100.4, 1000, 100, 1, "playhead");
    expect(x).toBe(100);
    expect(ctx.calls.some((c) => c.op === "clearRect")).toBe(false);
    ctx.reset();
    x = drawPlayhead(ctx, x, 200, 1000, 100, 1, "playhead");
    expect(ctx.calls.find((c) => c.op === "clearRect")?.args).toEqual([96, 0, 8, 100]);
    expect(ctx.rectsIn("playhead")[0]).toMatchObject({ x: 199, w: 2, h: 100 });
    expect(x).toBe(200);
  });

  it("draws nothing out of view", () => {
    const ctx = new RecordingContext();
    expect(drawPlayhead(ctx, NO_PLAYHEAD, 2000, 1000, 100, 1, "playhead")).toBe(NO_PLAYHEAD);
    expect(ctx.rectsIn("playhead")).toEqual([]);
  });
});
