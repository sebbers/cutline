import { describe, expect, it } from "vitest";

import { computeTimeline, normalizeCuts } from "../../timeline/timeline";
import { createTestStore } from "../testing/storeFactory";
import { FIXTURE, FIXTURE_FILLERS } from "../testing/fixtures";
import { findPauseCuts } from "./pauses";
import { selectionRange } from "./store";
import type { Cut } from "./types";

/*
 * Fixture timing (see testing/fixtures.ts): 500 ms lead, 300 ms words, 100 ms gaps.
 * Word i <= 13 starts at 500 + 400 i ("talk." ends at 6000); a 1500 ms pause; words 14..22
 * start at 7500 + 400 (i - 14) ("feels?" ends at 11000); a 900 ms pause; words 23..27 start
 * at 11900 + 400 (i - 23) ("now." ends at 13800); 1000 ms tail; duration 14800.
 */
const words = (start: number, end: number): Cut => ({ kind: "words", start_word: start, end_word: end });
const pause = (gap: number, start_ms: number, end_ms: number): Cut => ({ kind: "pause", gap, start_ms, end_ms });

describe("loading", () => {
  it("canonicalizes the saved cuts and derives the timeline and the cut mask", () => {
    const { store } = createTestStore({ cuts: [words(3, 5), words(1, 3), words(9, 9)], revision: 4 });
    const s = store.getState();
    expect(s.cuts).toEqual([words(1, 5)]);
    expect(s.timeline.kept).toEqual(
      computeTimeline({ words: FIXTURE.words, duration_ms: FIXTURE.durationMs, cuts: [words(1, 5)] }).kept,
    );
    expect([...s.cutMask.subarray(0, 6)]).toEqual([0, 1, 1, 1, 1, 0]);
    expect(s.save).toEqual({ status: "idle", dirty: false, revision: 4, error: null, conflict: null });
    expect(s.canUndo).toBe(false);
    expect(s.durationMs).toBe(FIXTURE.durationMs);
  });
});

describe("word commands", () => {
  it("cutWords and restoreWords keep the list canonical", () => {
    const { store } = createTestStore();
    expect(store.cutWords({ start: 2, end: 4 })).toBe(true);
    expect(store.cutWords({ start: 4, end: 6 })).toBe(true); // touches: merged
    expect(store.getState().cuts).toEqual([words(2, 6)]);
    expect(store.restoreWords({ start: 3, end: 5 })).toBe(true); // split in two
    expect(store.getState().cuts).toEqual([words(2, 3), words(5, 6)]);
    expect(store.cutWords({ start: 0, end: 99 })).toBe(true); // clamped
    expect(store.getState().cuts).toEqual([words(0, FIXTURE.words.length)]);
    expect(store.getState().timeline.total_ms).toBe(0);
  });

  it("returns false and adds no undo step when nothing changes", () => {
    const { store } = createTestStore({ cuts: [words(2, 6)] });
    expect(store.cutWords({ start: 3, end: 5 })).toBe(false); // already cut
    expect(store.cutWords({ start: 5, end: 5 })).toBe(false); // empty
    expect(store.restoreWords({ start: 10, end: 12 })).toBe(false); // nothing cut there
    expect(store.getState().canUndo).toBe(false);
  });

  it("restoreWords also drops the pause cuts between the restored words", () => {
    const { store } = createTestStore();
    store.cutPauses(700);
    const pauses = store.getState().cuts;
    expect(pauses.map((c) => (c.kind === "pause" ? c.gap : -1))).toEqual([14, 23, 28]);
    store.restoreWords({ start: 12, end: 16 }); // spans gap 14
    expect(store.getState().cuts.map((c) => (c.kind === "pause" ? c.gap : -1))).toEqual([23, 28]);
  });

  it("toggleCutSelection cuts a partly cut selection and restores a fully cut one", () => {
    const { store } = createTestStore({ cuts: [words(3, 4)] });
    expect(store.toggleCutSelection()).toBe(false); // no selection
    store.select(5, 2); // focus before anchor
    expect(selectionRange(store.getState().selection ?? { anchor: 0, focus: 0 })).toEqual({ start: 2, end: 6 });
    expect(store.toggleCutSelection()).toBe(true);
    expect(store.getState().cuts).toEqual([words(2, 6)]);
    expect(store.toggleCutSelection()).toBe(true);
    expect(store.getState().cuts).toEqual([]);
  });

  it("restoreAll clears every cut in one step", () => {
    const { store } = createTestStore();
    store.cutFillers();
    store.cutPauses(700);
    expect(store.restoreAll()).toBe(true);
    expect(store.getState().cuts).toEqual([]);
    expect(store.restoreAll()).toBe(false);
    store.undo();
    expect(store.getState().cuts.length).toBeGreaterThan(0);
  });
});

describe("cutFillers", () => {
  it("cuts every filler of the fixture, punctuation and multi-word phrases included, as one step", () => {
    const { store } = createTestStore();
    expect(store.cutFillers()).toBe(true);
    // [14,15) and [15,17) touch, so they merge.
    expect(store.getState().cuts).toEqual([words(1, 2), words(4, 5), words(7, 9), words(14, 17), words(23, 24)]);
    const mask = store.getState().cutMask;
    const cutIndices = [...mask].flatMap((v, i) => (v === 1 ? [i] : []));
    expect(cutIndices).toEqual(FIXTURE_FILLERS.flatMap(({ start, end }) => Array.from({ length: end - start }, (_, k) => start + k)));
    // "you know" in "do you know how" (18-19) and the verb "like" (25) stay.
    expect(mask[18]).toBe(0);
    expect(mask[25]).toBe(0);
    store.undo();
    expect(store.getState().cuts).toEqual([]);
    expect(store.cutFillers(["nonsense"])).toBe(false);
  });

  it("is a no-op when the fillers are already cut", () => {
    const { store } = createTestStore();
    store.cutFillers();
    expect(store.cutFillers()).toBe(false);
  });
});

describe("cutPauses", () => {
  it("shortens every gap longer than N to N, honoring padding, as one step", () => {
    const { store } = createTestStore();
    expect(store.cutPauses(700)).toBe(true);
    expect(store.getState().cuts).toEqual([
      pause(14, 6350, 7150), // 1500 ms → 350 + 350
      pause(23, 11350, 11550), // 900 ms → 350 + 350
      pause(28, 14150, FIXTURE.durationMs), // trailing 1000 ms → 350 after the last word
    ]);
    expect(store.getState().timeline.total_ms).toBe(FIXTURE.durationMs - 800 - 200 - 650);
  });

  it("cuts the leading silence down to N/2 before the first word", () => {
    const { store } = createTestStore();
    store.cutPauses(400);
    expect(store.getState().cuts[0]).toEqual(pause(0, 0, 300));
  });

  it("never cuts into the padding next to a word", () => {
    const { store } = createTestStore();
    store.cutPauses(50); // below 2 x 40 ms: each 100 ms gap keeps 40 ms on both sides
    const gap1 = store.getState().cuts.find((c) => c.kind === "pause" && c.gap === 1);
    expect(gap1).toEqual(pause(1, 840, 860));
  });

  it("replaces the previous pause cuts, keeps word cuts, and drops pauses inside cut words", () => {
    const { store } = createTestStore();
    store.cutWords({ start: 13, end: 15 }); // "talk." and "Uh,": gap 14 is inside the cut
    store.cutPauses(700);
    expect(store.getState().cuts).toEqual([words(13, 15), pause(23, 11350, 11550), pause(28, 14150, 14800)]);
    store.cutPauses(2000); // nothing that long: the pause cuts go, the word cut stays
    expect(store.getState().cuts).toEqual([words(13, 15)]);
  });

  it("findPauseCuts finds nothing without words", () => {
    expect(findPauseCuts([], 5000, 100)).toEqual([]);
  });
});

describe("cutPause and restorePause", () => {
  it("cutPause cuts one gap minus the padding next to each word, as one step", () => {
    const { store } = createTestStore();
    expect(store.cutPause(14)).toBe(true);
    expect(store.getState().cuts).toEqual([pause(14, 6040, 7460)]);
    expect(store.getState().timeline.total_ms).toBe(FIXTURE.durationMs - 1420);
    expect(store.cutPause(14)).toBe(false); // already cut that far: no step
    store.undo();
    expect(store.getState().cuts).toEqual([]);
    expect(store.getState().canUndo).toBe(false);
  });

  it("cuts the media-edge side of the lead and tail silence without padding", () => {
    const { store } = createTestStore();
    store.cutPause(0);
    store.cutPause(28);
    expect(store.getState().cuts).toEqual([pause(0, 0, 460), pause(28, 13840, FIXTURE.durationMs)]);
  });

  it("widens a shortened pause to the whole gap and stays canonical", () => {
    const { store } = createTestStore();
    store.cutPauses(700);
    expect(store.cutPause(14)).toBe(true);
    const cuts = store.getState().cuts;
    expect(cuts.filter((c) => c.kind === "pause" && c.gap === 14)).toEqual([pause(14, 6040, 7460)]);
    expect(normalizeCuts({ words: FIXTURE.words, duration_ms: FIXTURE.durationMs, cuts })).toEqual(cuts);
  });

  it("cuts a gap with no room past the padding to nothing, and ignores gaps that don't exist", () => {
    const { store } = createTestStore();
    expect(store.cutPause(1)).toBe(true); // 100 ms gap: 20 ms between the paddings
    expect(store.getState().cuts).toEqual([pause(1, 840, 860)]);
    expect(store.cutPause(-1)).toBe(false);
    expect(store.cutPause(29)).toBe(false);
    expect(store.cutPause(1.5)).toBe(false);
    const short = createTestStore({ script: ["a", { pause: 60 }, "b"] }).store;
    expect(short.cutPause(1)).toBe(false); // 60 ms < 2 x 40 ms padding
    expect(createTestStore({ script: [] }).store.cutPause(0)).toBe(false);
  });

  it("keeps a pause cut next to a cut word, and a pause inside cut words is dropped", () => {
    const { store } = createTestStore();
    store.cutWords({ start: 13, end: 14 });
    expect(store.cutPause(14)).toBe(true);
    expect(store.getState().cuts).toEqual([words(13, 14), pause(14, 6040, 7460)]);
    store.cutWords({ start: 14, end: 15 }); // now the gap is inside the word cut
    expect(store.getState().cuts).toEqual([words(13, 15)]);
  });

  it("restorePause removes only that gap's pause cut, even next to a cut word, as one step", () => {
    const { store } = createTestStore();
    store.cutPauses(700);
    store.cutWords({ start: 13, end: 14 });
    const before = store.getState().cuts;
    expect(store.restorePause(14)).toBe(true);
    expect(store.getState().cuts).toEqual(before.filter((c) => !(c.kind === "pause" && c.gap === 14)));
    expect(store.getState().cutMask[13]).toBe(1);
    expect(store.restorePause(14)).toBe(false);
    expect(store.restorePause(5)).toBe(false);
    store.undo();
    expect(store.getState().cuts).toEqual(before);
  });
});

describe("undo and redo", () => {
  it("each command is one step; undo/redo walk them and a new command clears redo", () => {
    const { store } = createTestStore();
    store.cutWords({ start: 0, end: 1 });
    store.cutFillers();
    store.cutPauses(700);
    const afterAll = store.getState().cuts;
    expect(store.undo()).toBe(true);
    expect(store.undo()).toBe(true);
    expect(store.getState().cuts).toEqual([words(0, 1)]);
    expect(store.redo()).toBe(true);
    expect(store.redo()).toBe(true);
    expect(store.getState().cuts).toBe(afterAll);
    expect(store.redo()).toBe(false);
    store.undo();
    store.cutWords({ start: 20, end: 21 });
    expect(store.getState().canRedo).toBe(false);
    expect(store.redo()).toBe(false);
    store.undo();
    store.undo();
    store.undo();
    expect(store.getState().cuts).toEqual([]);
    expect(store.undo()).toBe(false);
  });

  it("does not touch the selection", () => {
    const { store } = createTestStore();
    store.select(3);
    store.cutWords({ start: 3, end: 4 });
    store.select(10, 12);
    store.undo();
    expect(store.getState().selection).toEqual({ anchor: 10, focus: 12 });
    store.redo();
    expect(store.getState().selection).toEqual({ anchor: 10, focus: 12 });
  });

  it("tracks dirty against the saved cuts, including undo back to them", () => {
    const { store } = createTestStore({ cuts: [words(2, 3)] });
    store.cutWords({ start: 5, end: 6 });
    expect(store.getState().save.dirty).toBe(true);
    store.undo();
    expect(store.getState().save.dirty).toBe(false);
  });
});

describe("timeline and clock", () => {
  it("recomputes the timeline only when the cuts change, and pushes it to the clock", () => {
    const { store, clock } = createTestStore();
    const first = store.getState().timeline;
    expect(clock.callsOf("setTimeline")).toEqual([["setTimeline", first]]);
    store.select(4);
    expect(store.getState().timeline).toBe(first);
    store.cutWords({ start: 4, end: 5 });
    const second = store.getState().timeline;
    expect(second).not.toBe(first);
    expect(clock.callsOf("setTimeline")).toEqual([
      ["setTimeline", first],
      ["setTimeline", second],
    ]);
    expect(clock.state.durationEditedMs).toBe(second.total_ms);
  });

  it("a playhead inside a newly cut word snaps forward", () => {
    const { store, clock } = createTestStore();
    clock.seekSource(2150); // inside word 4 "like," [2100, 2400)
    store.cutWords({ start: 4, end: 5 });
    expect(clock.state.sourceMs).toBe(2450); // mid(2400, 2500): the next kept range
  });
});

describe("selection", () => {
  it("clamps, extends, moves by word and by sentence", () => {
    const { store } = createTestStore();
    store.moveSelection(1);
    expect(store.getState().selection).toEqual({ anchor: 0, focus: 0 });
    store.select(-5, 999);
    expect(store.getState().selection).toEqual({ anchor: 0, focus: 27 });
    store.select(3);
    store.moveSelection(2, true);
    expect(store.getState().selection).toEqual({ anchor: 3, focus: 5 });
    store.moveSelection(-1);
    expect(store.getState().selection).toEqual({ anchor: 4, focus: 4 });
    store.extendSelection(8);
    expect(store.getState().selection).toEqual({ anchor: 4, focus: 8 });
    store.moveSelectionBySentence(1);
    expect(store.getState().selection).toEqual({ anchor: 14, focus: 14 }); // after "talk."
    store.moveSelectionBySentence(1, true);
    expect(store.getState().selection).toEqual({ anchor: 14, focus: 23 }); // after "feels?"
    store.moveSelectionBySentence(-1);
    expect(store.getState().selection).toEqual({ anchor: 14, focus: 14 });
    store.moveSelectionBySentence(-1);
    expect(store.getState().selection).toEqual({ anchor: 7, focus: 7 }); // after "nervous."
    store.clearSelection();
    expect(store.getState().selection).toBeNull();
  });

  it("notifies only on real changes", () => {
    const { store } = createTestStore();
    let calls = 0;
    store.subscribe(() => (calls += 1));
    store.select(2);
    store.select(2);
    expect(calls).toBe(1);
  });

  it("does nothing on an empty transcript", () => {
    const { store } = createTestStore({ script: [] });
    store.select(0);
    store.moveSelection(1);
    expect(store.getState().selection).toBeNull();
    expect(store.cutFillers()).toBe(false);
    expect(store.cutPauses(100)).toBe(false);
  });
});

describe("setMedia", () => {
  it("swaps the media snapshot and refuses another media id", () => {
    const { store, media } = createTestStore();
    store.setMedia({ ...media, playback_url: "https://storage.test/new" });
    expect(store.getState().media.playback_url).toBe("https://storage.test/new");
    expect(() => {
      store.setMedia({ ...media, id: "other" });
    }).toThrow();
  });
});
