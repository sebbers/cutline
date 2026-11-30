import { describe, expect, it, vi } from "vitest";

import { computeTimeline } from "../../timeline/timeline";
import { createFakeClock } from "../testing/fakeClock";
import { FIXTURE } from "../testing/fixtures";

// Words 0 and 1 cut: [0, 1250) removed (mid of the 1200..1300 gap), so edited 0 = source 1250.
const timeline = computeTimeline({
  words: FIXTURE.words,
  duration_ms: FIXTURE.durationMs,
  cuts: [{ kind: "words", start_word: 0, end_word: 2 }],
});

describe("the simulated clock (the fake clock's behaviour)", () => {
  it("snaps a source seek inside a cut forward, and clamps edited seeks", () => {
    const clock = createFakeClock({ timeline });
    clock.seekSource(300);
    expect(clock.state).toMatchObject({ sourceMs: 1250, editedMs: 0 });
    clock.seekSource(1500);
    expect(clock.state).toMatchObject({ sourceMs: 1500, editedMs: 250 });
    clock.seekEdited(-50);
    expect(clock.state.editedMs).toBe(0);
    clock.seekEdited(10 ** 9);
    expect(clock.state).toMatchObject({ editedMs: timeline.total_ms, sourceMs: FIXTURE.durationMs });
  });

  it("advances while playing, fires frames every time and coarse updates at most every 250 ms, and stops at the end", () => {
    const clock = createFakeClock({ timeline });
    const frames = vi.fn();
    const coarse = vi.fn();
    clock.onFrame(frames);
    clock.subscribe(coarse);
    clock.advance(100);
    expect(frames).not.toHaveBeenCalled(); // paused
    clock.play();
    expect(coarse).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 10; i += 1) clock.advance(50);
    expect(frames).toHaveBeenCalledTimes(10);
    expect(coarse).toHaveBeenCalledTimes(3); // play, 250, 500
    expect(clock.state.editedMs).toBe(500);
    clock.advance(10 ** 9);
    expect(clock.state).toMatchObject({ playing: false, editedMs: timeline.total_ms });
    clock.play(); // from the end: starts over
    expect(clock.state).toMatchObject({ playing: true, editedMs: 0 });
  });

  it("keeps the source position across setTimeline, snapping if it is now cut", () => {
    const clock = createFakeClock({ timeline: computeTimeline({ words: FIXTURE.words, duration_ms: FIXTURE.durationMs, cuts: [] }) });
    clock.seekSource(2200);
    clock.setTimeline(timeline);
    expect(clock.state).toMatchObject({ sourceMs: 2200, editedMs: 950, durationEditedMs: timeline.total_ms });
    const cutHere = computeTimeline({
      words: FIXTURE.words,
      duration_ms: FIXTURE.durationMs,
      cuts: [{ kind: "words", start_word: 0, end_word: 5 }],
    });
    clock.setTimeline(cutHere);
    expect(clock.state.sourceMs).toBe(2450);
  });

  it("does not play before it is ready, and an error stops it", () => {
    const clock = createFakeClock({ timeline, ready: false });
    clock.play();
    expect(clock.state.playing).toBe(false);
    clock.setReady(true);
    clock.toggle();
    expect(clock.state.playing).toBe(true);
    clock.fail("The media could not be loaded.");
    expect(clock.state).toMatchObject({ playing: false, error: "The media could not be loaded." });
    expect(clock.calls.map(([kind]) => kind)).toEqual(["play", "toggle"]);
  });

  it("returns the same state object until something changes", () => {
    const clock = createFakeClock({ timeline });
    const before = clock.state;
    clock.pause();
    clock.seekEdited(0);
    expect(clock.state).toBe(before);
  });
});
