import { describe, expect, it } from "vitest";

import { MIN_LABEL_SPACING_PX, rulerTicks, tickLabel, tickStep } from "./ruler";

describe("tickStep", () => {
  it("picks the smallest step that keeps labels apart", () => {
    expect(tickStep(1)).toEqual({ major: 100, minor: 20 }); // closest zoom
    expect(tickStep(10)).toEqual({ major: 1000, minor: 200 });
    expect(tickStep(100)).toEqual({ major: 10_000, minor: 2_000 });
    expect(tickStep(6000)).toEqual({ major: 600_000, minor: 120_000 }); // an hour on 600 px
  });

  it("always spaces labels at least the minimum apart", () => {
    for (let msPerPx = 1; msPerPx < 100_000; msPerPx *= 1.37) {
      expect(tickStep(msPerPx).major / msPerPx).toBeGreaterThanOrEqual(MIN_LABEL_SPACING_PX);
    }
  });

  it("falls back to whole hours beyond the table", () => {
    expect(tickStep(1e6).major % 3_600_000).toBe(0);
  });
});

describe("rulerTicks", () => {
  it("lays out major (labelled) and minor ticks in view", () => {
    const ticks = rulerTicks({ startMs: 0, msPerPx: 10 }, 300, 60_000);
    expect(ticks.filter((t) => t.label !== null).map((t) => [t.px, t.label])).toEqual([
      [0, "0:00"],
      [100, "0:01"],
      [200, "0:02"],
      [300, "0:03"],
    ]);
    expect(ticks.length).toBe(16); // every 200 ms
  });

  it("starts just left of a scrolled view and stops at the media's end", () => {
    const ticks = rulerTicks({ startMs: 1_050, msPerPx: 10 }, 1000, 3_000);
    expect(ticks[0]?.ms).toBe(1_000);
    expect(ticks[0]?.px).toBe(-5);
    expect(ticks[ticks.length - 1]?.ms).toBe(3_000);
  });

  it("labels sub-second steps with tenths", () => {
    expect(tickLabel(61_500, 500)).toBe("1:01.5");
    expect(tickLabel(61_000, 1000)).toBe("1:01");
    expect(tickLabel(3_723_000, 60_000)).toBe("1:02:03");
  });
});
