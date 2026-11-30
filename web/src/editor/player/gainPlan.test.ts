import { describe, expect, it } from "vitest";

import { GainPlan } from "./gainPlan";
import { FakeParam } from "./testing/fakeEnv";

describe("cancelAndHoldAtTime with nothing in progress (as measured in Chrome)", () => {
  it("the fake inserts no event, so a following ramp starts from the previous event", () => {
    // Chrome, OfflineAudioContext: set(0, 0); cancelAndHold(0.5); ramp(1, 0.51) gives 0.196 at
    // 0.1 s, 0.490 at 0.25 s and 0.961 at 0.49 s: the ramp runs from t = 0, not from 0.5.
    const p = new FakeParam(() => 0, 0);
    p.setValueAtTime(0, 0);
    p.cancelAndHoldAtTime(0.5);
    p.linearRampToValueAtTime(1, 0.51);
    expect(p.valueAt(0.1)).toBeCloseTo(0.196, 3);
    expect(p.valueAt(0.25)).toBeCloseTo(0.49, 2);
    expect(p.valueAt(0.49)).toBeCloseTo(0.961, 3);
  });

  it("the fake truncates a ramp in progress at the cancel time, holding its value", () => {
    const p = new FakeParam(() => 0, 1);
    p.setValueAtTime(1, 0.2);
    p.linearRampToValueAtTime(0, 0.8);
    p.cancelAndHoldAtTime(0.5);
    p.setValueAtTime(0.5, 0.5);
    p.linearRampToValueAtTime(0, 0.51);
    // Chrome: 0.833 at 0.3, 0.517 at 0.49, 0.5 at 0.5, 0.25 at 0.505, 0 at 0.51.
    expect(p.valueAt(0.3)).toBeCloseTo(0.833, 3);
    expect(p.valueAt(0.49)).toBeCloseTo(0.517, 3);
    expect(p.valueAt(0.505)).toBeCloseTo(0.25, 3);
    expect(p.valueAt(0.52)).toBe(0);
  });

  it("GainPlan's fade-in stays silent until its start (no ramp across the preroll)", () => {
    let now = 0;
    const p = new FakeParam(() => now, 0);
    const plan = new GainPlan(p, () => now, 0); // silent from t = 0 (the preroll starts)
    now = 0.1;
    plan.fadeIn(0.5, 0.006);
    for (const t of [0.1, 0.25, 0.4, 0.499, 0.5]) expect(p.valueAt(t)).toBe(0);
    expect(p.valueAt(0.503)).toBeGreaterThan(0.5);
    expect(p.valueAt(0.507)).toBe(1);
  });

  it("GainPlan's fade-out stays at full level until its start", () => {
    let now = 0;
    const p = new FakeParam(() => now, 0);
    const plan = new GainPlan(p, () => now, 0);
    plan.fadeIn(0, 0.006);
    now = 0.1;
    plan.fadeOutBy(0.5, 0.006);
    for (const t of [0.1, 0.3, 0.493]) expect(p.valueAt(t)).toBe(1);
    expect(p.valueAt(0.5)).toBe(0);
  });
});
