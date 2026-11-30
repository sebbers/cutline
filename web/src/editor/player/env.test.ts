import { describe, expect, it } from "vitest";

import { clockStepFrom } from "./env";

const q = 128 / 48_000;

describe("clockStepFrom (the audio clock's update step, from increments between reads)", () => {
  it("finds a 128-frame step from ~10 ms reads that land on different blocks", () => {
    expect(clockStepFrom([4, 3, 4, 5, 4, 3, 4, 4, 5].map((k) => k * q), 48_000)).toBeCloseTo(q, 9);
  });

  it("finds a whole callback buffer when the clock only moves in those", () => {
    expect(clockStepFrom([4, 4, 8, 4, 4, 4, 4, 8].map((k) => k * q), 48_000)).toBeCloseTo(4 * q, 9);
  });

  it("is conservative until it has seen enough", () => {
    expect(clockStepFrom([q, q], 48_000)).toBeCloseTo(8 * q, 9);
  });
});
