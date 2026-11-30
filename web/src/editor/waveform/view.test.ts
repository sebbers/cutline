import { describe, expect, it } from "vitest";

import {
  clampView,
  fitMsPerPx,
  fitView,
  isFit,
  MIN_MS_PER_PX,
  msAtPx,
  pxAtMs,
  revealMs,
  scrollBy,
  zoomAt,
  zoomFactor,
} from "./view";

const D = 60_000; // 1 minute
const W = 600; // px

describe("px ↔ ms", () => {
  it("maps both ways at a zoom and scroll", () => {
    const view = { startMs: 10_000, msPerPx: 5 };
    expect(msAtPx(view, 0)).toBe(10_000);
    expect(msAtPx(view, 100)).toBe(10_500);
    expect(pxAtMs(view, 10_500)).toBe(100);
    expect(pxAtMs(view, 9_000)).toBe(-200);
    for (const px of [0, 1, 37.5, 599]) expect(pxAtMs(view, msAtPx(view, px))).toBeCloseTo(px, 9);
  });

  it("fits the media to the width", () => {
    expect(fitView(D, W)).toEqual({ startMs: 0, msPerPx: 100 });
    expect(fitMsPerPx(0, W)).toBe(MIN_MS_PER_PX);
    expect(fitMsPerPx(D, 0)).toBe(MIN_MS_PER_PX);
    // Short media never zooms in past the closest zoom.
    expect(fitMsPerPx(300, W)).toBe(MIN_MS_PER_PX);
    expect(isFit(fitView(D, W), D, W)).toBe(true);
    expect(isFit({ startMs: 0, msPerPx: 50 }, D, W)).toBe(false);
  });
});

describe("clampView", () => {
  it("keeps the zoom in range and the window in the media", () => {
    expect(clampView({ startMs: 0, msPerPx: 1000 }, D, W)).toEqual({ startMs: 0, msPerPx: 100 });
    expect(clampView({ startMs: 0, msPerPx: 0.1 }, D, W)).toEqual({ startMs: 0, msPerPx: MIN_MS_PER_PX });
    expect(clampView({ startMs: -50, msPerPx: 10 }, D, W)).toEqual({ startMs: 0, msPerPx: 10 });
    expect(clampView({ startMs: 59_000, msPerPx: 10 }, D, W)).toEqual({ startMs: 54_000, msPerPx: 10 });
  });

  it("returns the same object when nothing changes", () => {
    const view = { startMs: 100, msPerPx: 10 };
    expect(clampView(view, D, W)).toBe(view);
  });
});

describe("zoomAt", () => {
  it("keeps the time under the cursor in place", () => {
    const view = fitView(D, W);
    const anchor = 450;
    const before = msAtPx(view, anchor);
    const zoomed = zoomAt(view, 4, anchor, D, W);
    expect(zoomed.msPerPx).toBe(25);
    expect(msAtPx(zoomed, anchor)).toBeCloseTo(before, 9);
    const back = zoomAt(zoomed, 1 / 4, anchor, D, W);
    expect(back).toEqual(fitView(D, W));
  });

  it("anchors in the middle of a zoomed, scrolled view", () => {
    const view = { startMs: 20_000, msPerPx: 10 };
    const z = zoomAt(view, 2, 300, D, W);
    expect(z).toEqual({ startMs: 21_500, msPerPx: 5 });
    expect(msAtPx(z, 300)).toBe(msAtPx(view, 300));
  });

  it("stops at the closest zoom and at fit, clamping the scroll", () => {
    expect(zoomAt(fitView(D, W), 1e9, 0, D, W).msPerPx).toBe(MIN_MS_PER_PX);
    expect(zoomAt({ startMs: 50_000, msPerPx: 10 }, 0.001, 600, D, W)).toEqual(fitView(D, W));
    // Zooming out near the end can't leave empty space past the media.
    const z = zoomAt({ startMs: 54_000, msPerPx: 10 }, 0.5, 600, D, W);
    expect(z.startMs + W * z.msPerPx).toBeLessThanOrEqual(D);
  });

  it("ignores a non-positive factor", () => {
    const view = fitView(D, W);
    expect(zoomAt(view, 0, 0, D, W)).toBe(view);
    expect(zoomAt(view, Number.NaN, 0, D, W)).toBe(view);
  });

  it("reports the zoom factor", () => {
    expect(zoomFactor({ startMs: 0, msPerPx: 25 }, D, W)).toBe(4);
  });
});

describe("scrollBy and revealMs", () => {
  it("scrolls by pixels at the current zoom, within the media", () => {
    const view = { startMs: 10_000, msPerPx: 10 };
    expect(scrollBy(view, 100, D, W)).toEqual({ startMs: 11_000, msPerPx: 10 });
    expect(scrollBy(view, -5_000, D, W)).toEqual({ startMs: 0, msPerPx: 10 });
    expect(scrollBy(view, 1e6, D, W)).toEqual({ startMs: 54_000, msPerPx: 10 });
  });

  it("turns the page only when the time is out of view", () => {
    const view = { startMs: 10_000, msPerPx: 10 }; // shows 10 s … 16 s
    expect(revealMs(view, 12_000, D, W)).toBe(view);
    expect(revealMs(view, 16_000, D, W)).toEqual({ startMs: 16_000 - 0.05 * 6_000, msPerPx: 10 });
    expect(revealMs(view, 2_000, D, W)).toEqual({ startMs: 2_000 - 300, msPerPx: 10 });
    expect(revealMs(view, 59_999, D, W)).toEqual({ startMs: 54_000, msPerPx: 10 });
  });
});
