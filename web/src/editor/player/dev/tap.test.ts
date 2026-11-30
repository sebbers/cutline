/**
 * The dev harness's leak detector (the function its AudioWorklet runs): it must flag cut
 * audio heard above 0.01 gain, and nothing else.
 */
import { describe, expect, it } from "vitest";

import { RAMP_FLOOR, rampToMs, synthesizeWav } from "./signals";
import { processQuantum, type LeakRun, type TapMessage, type TapState } from "./tap";

const D = 10_000;
const toRamp = (ms: number) => RAMP_FLOOR + (1 - RAMP_FLOOR) * (ms / D);

function tap(kept: [number, number][]) {
  const state: TapState = { kept, durationMs: D, floor: RAMP_FLOOR, epsilon: 0.01, run: null, blocks: [] };
  const leaks: LeakRun[] = [];
  const emit = (m: TapMessage) => {
    if ("leak" in m) leaks.push(m.leak);
  };
  /** One render quantum of a deck playing from `fromMs` at `gain`. */
  const quantum = (time: number, fromMs: number, gain: number) => {
    const pre = new Float32Array(128);
    const post = new Float32Array(128);
    for (let i = 0; i < 128; i += 1) {
      pre[i] = toRamp(fromMs + (i / 48_000) * 1000);
      post[i] = (pre[i] ?? 0) * gain;
    }
    processQuantum(state, pre, post, time, 48_000, emit);
  };
  return { state, leaks, emit, quantum };
}

describe("the harness's cut-leak tap", () => {
  it("flags samples from a cut heard above 0.01 gain, and only those", () => {
    const { leaks, quantum } = tap([[0, 1000]]);
    quantum(0, 500, 1); // inside kept audio at full gain: nothing
    quantum(0.1, 999, 0.5); // crosses into the cut at 1000 ms at gain 0.5: a leak
    quantum(0.2, 1100, 0.005); // inside the cut but below 0.01: not a leak (ends the run)
    expect(leaks).toHaveLength(1);
    const leak = leaks[0];
    expect(leak?.maxGain).toBeCloseTo(0.5, 3);
    expect(leak?.fromMs).toBeGreaterThanOrEqual(999.99);
    expect(leak?.fromMs).toBeLessThan(1000.03);
    // 999 ms + 128 samples at 48 kHz reaches 1001.65 ms: about 1.65 ms of it in the cut.
    expect(leak?.samples).toBeGreaterThan(70);
    expect(leak?.samples).toBeLessThan(85);
  });

  it("ignores a paused deck (silence)", () => {
    const { state, leaks, emit } = tap([[0, 1000]]);
    processQuantum(state, new Float32Array(128), new Float32Array(128), 0, 48_000, emit);
    expect(leaks).toEqual([]);
  });
});

describe("the measure signal", () => {
  it("encodes the source position on the right channel as float32, never near zero", async () => {
    const blob = synthesizeWav("measure", 1);
    const view = new DataView(await blob.arrayBuffer());
    expect(view.getUint16(20, true)).toBe(3); // IEEE float
    const frame = 24_000; // 500 ms
    expect(rampToMs(view.getFloat32(44 + frame * 8 + 4, true), 1000)).toBeCloseTo(500, 2);
    expect(view.getFloat32(44 + 4, true)).toBeCloseTo(RAMP_FLOOR, 6);
  });
});
