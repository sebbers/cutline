// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerEditorShortcuts } from "../core/editorShortcuts";
import { findPauseCuts } from "../core/pauses";
import { createShortcutRegistry } from "../core/shortcuts";
import type { EditorStore } from "../core/store";
import { createTestStore, FIXTURE, type TestStoreOptions } from "../testing";
import type { PauseCommands } from "./pauseCommands";
import { blockRenders } from "./renderStats";
import { ANNOUNCE_DELAY_MS, TranscriptView } from "./TranscriptView";

const start = (i: number) => FIXTURE.words[i]?.start_ms ?? -1;
const word = (i: number) => document.querySelector<HTMLElement>(`[data-word="${i}"]`);
const w = (i: number) => {
  const el = word(i);
  if (el === null) throw new Error(`word ${i} is not rendered`);
  return el;
};
const pause = (gap: number) => document.querySelector<HTMLElement>(`[data-pause="${gap}"]`);
/** The fixture's pause cuts at the 500 ms threshold: gaps 14 (1.5 s), 23 (0.9 s) and the tail. */
const fixturePauseCuts = () => findPauseCuts(FIXTURE.words, FIXTURE.durationMs, 500);

let offs: (() => void)[] = [];
afterEach(() => {
  cleanup();
  for (const off of offs) off();
  offs = [];
  vi.restoreAllMocks();
});

function setup(options: TestStoreOptions & { wrap?: (store: EditorStore) => EditorStore } = {}) {
  const made = createTestStore(options);
  const store = options.wrap ? options.wrap(made.store) : made.store;
  const { clock } = made;
  const registry = createShortcutRegistry();
  offs.push(registerEditorShortcuts({ store, clock, registry, openHelp: () => undefined }));
  offs.push(registry.attach(window));
  const user = userEvent.setup();
  const onRender = vi.fn();
  const view = render(
    <Profiler id="transcript" onRender={onRender}>
      <TranscriptView store={store} clock={clock} registry={registry} />
    </Profiler>,
  );
  const list = () => screen.getByRole("listbox", { name: "Transcript" });
  return { store, clock, registry, user, onRender, view, list };
}

describe("rendering", () => {
  it("flows the words as paragraphs, breaking on the long pause", () => {
    setup();
    const blocks = document.querySelectorAll("[data-block]");
    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.contains(w(13))).toBe(true);
    expect(blocks[1]?.contains(w(14))).toBe(true);
    expect(w(6).textContent).toBe("nervous.");
  });

  it("marks cut words, and tells screen readers", () => {
    setup({ cuts: [{ kind: "words", start_word: 5, end_word: 7 }] });
    expect(w(5).hasAttribute("data-cut")).toBe(true);
    expect(w(6).hasAttribute("data-cut")).toBe(true);
    expect(w(7).hasAttribute("data-cut")).toBe(false);
    expect(screen.getByRole("option", { name: "really (cut)" })).toBe(w(5));
    expect(screen.getByRole("option", { name: "nervous. (cut)" })).toBe(w(6));
    expect(screen.getByRole("option", { name: "You (filler)" }).hasAttribute("data-cut")).toBe(false);
  });

  it("hides cut words behind a ⋯ marker that expands on click", async () => {
    const { user, store } = setup({ cuts: [{ kind: "words", start_word: 5, end_word: 7 }] });
    const toggle = screen.getByRole("button", { name: "Hide cut words" });
    await user.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(word(5)).toBeNull();
    expect(word(6)).toBeNull();
    const run = document.querySelector<HTMLElement>('[data-run="5"]');
    expect(run?.title).toBe("2 cut words: click to show");
    if (run === null) throw new Error("no run marker");
    await user.click(run);
    expect(w(5).hasAttribute("data-cut")).toBe(true);
    expect(document.querySelector("[data-run]")).toBeNull();
    // Cutting the word just before the open run keeps it open.
    act(() => {
      store.cutWords({ start: 4, end: 5 });
    });
    expect(w(4).hasAttribute("data-cut")).toBe(true);
    expect(w(5).hasAttribute("data-cut")).toBe(true);
    // Turning it off and on collapses again.
    await user.click(toggle);
    await user.click(toggle);
    expect(word(5)).toBeNull();
  });

  it("shows a hidden cut word again when the selection reaches it", () => {
    const { store } = setup({ cuts: [{ kind: "words", start_word: 5, end_word: 7 }] });
    fireEvent.click(screen.getByRole("button", { name: "Hide cut words" }));
    expect(word(5)).toBeNull();
    act(() => {
      store.select(6);
    });
    expect(w(6).getAttribute("aria-selected")).toBe("true");
  });

  it("shows pause markers with their length for gaps of 0.5 s and more", () => {
    setup();
    const markers = [...document.querySelectorAll<HTMLElement>("[data-pause]")];
    expect(markers.map((m) => [m.dataset.pause, m.textContent])).toEqual([
      ["14", "1.5s"],
      ["23", "0.9s"],
    ]);
    expect(markers.every((m) => !m.hasAttribute("data-cut"))).toBe(true);
    // The word after a pause says so to screen readers.
    expect(screen.getByRole("option", { name: "Hmm. (filler, after a 0.9 s pause)" })).toBe(w(23));
  });

  it("marks cut pauses as cut", () => {
    setup({ cuts: fixturePauseCuts() });
    expect(pause(14)?.hasAttribute("data-cut")).toBe(true);
    expect(pause(23)?.hasAttribute("data-cut")).toBe(true);
    expect(screen.getByRole("option", { name: "Uh, (filler, after a 1.5 s pause, cut)" })).toBe(w(14));
  });

  it("highlights the filler words found by findFillers", () => {
    setup();
    const fillers = [...document.querySelectorAll<HTMLElement>("[data-filler]")].map((el) => Number(el.dataset.word));
    expect(fillers).toEqual([1, 4, 7, 8, 14, 15, 16, 23]);
    expect(word(18)?.hasAttribute("data-filler")).toBe(false); // "do you know how"
    expect(word(25)?.hasAttribute("data-filler")).toBe(false); // "like" the verb
  });

  it("says so when there are no words", () => {
    setup({ script: [] });
    expect(screen.getByText("This recording has no words in its transcript.")).toBeTruthy();
  });
});

describe("pause markers", () => {
  it("disables a cut pause next to a cut word, and P says why", async () => {
    const { store, user } = setup({ cuts: [...fixturePauseCuts(), { kind: "words", start_word: 13, end_word: 14 }] });
    const marker = pause(14) as HTMLElement;
    expect(store.getState().cuts.some((c) => c.kind === "pause" && c.gap === 14)).toBe(true);
    expect(marker.hasAttribute("data-cut")).toBe(true);
    expect(marker.hasAttribute("data-disabled")).toBe(true);
    expect(marker.title).toBe("Restore the neighbouring word first to restore this pause");
    const cuts = store.getState().cuts;
    await user.click(marker);
    expect(store.getState().cuts).toBe(cuts);
    await user.click(w(13));
    await user.keyboard("p");
    expect(store.getState().cuts).toBe(cuts);
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toBe("Restore the neighbouring word first to restore this pause");
    });
  });

  it("cutting the word before a block re-renders that block's pause marker", () => {
    const { store } = setup({ cuts: fixturePauseCuts() });
    expect(pause(14)?.hasAttribute("data-disabled")).toBe(false);
    const before = blockRenders();
    act(() => {
      store.cutWords({ start: 13, end: 14 });
    });
    expect(pause(14)?.hasAttribute("data-disabled")).toBe(true);
    expect(blockRenders() - before).toBe(2); // block 0 (word 13) and block 1 (gap 14)
  });

  it("restores a cut pause on click (one undo step)", async () => {
    const { store, user } = setup({ cuts: fixturePauseCuts() });
    await user.click(pause(14) as HTMLElement);
    expect(pause(14)?.hasAttribute("data-cut")).toBe(false);
    expect(store.getState().cuts.some((c) => c.kind === "pause" && c.gap === 14)).toBe(false);
    expect(store.getState().cuts.some((c) => c.kind === "pause" && c.gap === 23)).toBe(true);
    act(() => {
      store.undo();
    });
    expect(pause(14)?.hasAttribute("data-cut")).toBe(true);
  });

  it("cuts and restores single pauses through cutPause/restorePause when the store has them", async () => {
    const cutPause = vi.fn<(gap: number) => boolean>(() => true);
    const restorePause = vi.fn<(gap: number) => boolean>(() => true);
    const { user } = setup({
      cuts: fixturePauseCuts().filter((c) => c.gap === 14),
      wrap: (store): EditorStore & PauseCommands => ({ ...store, cutPause, restorePause }),
    });
    expect(pause(23)?.hasAttribute("data-disabled")).toBe(false);
    await user.click(pause(23) as HTMLElement);
    expect(cutPause).toHaveBeenCalledWith(23);
    await user.click(pause(14) as HTMLElement);
    expect(restorePause).toHaveBeenCalledWith(14);
  });

  it("with the core commands, a cut pause next to a cut word can be restored", async () => {
    const restorePause = vi.fn<(gap: number) => boolean>(() => true);
    const { user } = setup({
      cuts: [...fixturePauseCuts(), { kind: "words", start_word: 13, end_word: 14 }],
      wrap: (store): EditorStore & PauseCommands => ({ ...store, cutPause: () => true, restorePause }),
    });
    expect(pause(14)?.hasAttribute("data-disabled")).toBe(false);
    await user.click(pause(14) as HTMLElement);
    expect(restorePause).toHaveBeenCalledWith(14);
  });

  it("can't cut a single kept pause until the core has the command, and says so", async () => {
    const { store, user } = setup();
    const marker = pause(23) as HTMLElement;
    expect(marker.hasAttribute("data-disabled")).toBe(true);
    expect(marker.title).toMatch(/Remove pauses/);
    await user.click(marker);
    expect(store.getState().cuts).toEqual([]);
  });

  it("P toggles the pause after the selected word", async () => {
    const { store, user } = setup({ cuts: fixturePauseCuts() });
    await user.click(w(13));
    await user.keyboard("p");
    expect(pause(14)?.hasAttribute("data-cut")).toBe(false);
    expect(store.getState().cuts.some((c) => c.kind === "pause" && c.gap === 14)).toBe(false);
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toBe("Pause restored");
    });
    // No pause after word 12: P changes nothing and says so.
    await user.click(w(12));
    const cuts = store.getState().cuts;
    await user.keyboard("p");
    expect(store.getState().cuts).toBe(cuts);
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toBe("No pause after the selection");
    });
  });
});

describe("mouse selection", () => {
  it("click selects the word and seeks to it", async () => {
    const { store, clock, user, list } = setup();
    await user.click(w(5));
    expect(store.getState().selection).toEqual({ anchor: 5, focus: 5 });
    expect(clock.callsOf("seekSource")).toEqual([["seekSource", start(5)]]);
    expect(document.activeElement).toBe(list());
  });

  it("drag selects a range without seeking", () => {
    const { store, clock } = setup();
    fireEvent.mouseDown(w(2), { button: 0, buttons: 1, detail: 1 });
    fireEvent.mouseMove(w(4), { buttons: 1 });
    fireEvent.mouseMove(w(6), { buttons: 1 });
    expect(screen.queryByRole("toolbar", { name: "Selection" })).toBeNull(); // hidden while dragging
    fireEvent.mouseUp(w(6));
    fireEvent.click(w(6));
    expect(store.getState().selection).toEqual({ anchor: 2, focus: 6 });
    expect(clock.callsOf("seekSource")).toEqual([]);
    for (let i = 2; i <= 6; i += 1) expect(w(i).getAttribute("aria-selected")).toBe("true");
    expect(w(7).getAttribute("aria-selected")).toBe("false");
    expect(screen.getByRole("toolbar", { name: "Selection" })).toBeTruthy();
  });

  it("shift-click extends the selection", async () => {
    const { store, clock, user } = setup();
    await user.click(w(3));
    await user.keyboard("{Shift>}");
    await user.click(w(7));
    await user.keyboard("{/Shift}");
    expect(store.getState().selection).toEqual({ anchor: 3, focus: 7 });
    expect(clock.callsOf("seekSource")).toEqual([["seekSource", start(3)]]);
  });

  it("double-click selects the sentence", async () => {
    const { store, clock, user } = setup();
    await user.dblClick(w(10));
    // "You know, it was my first talk."
    expect(store.getState().selection).toEqual({ anchor: 7, focus: 13 });
    // The first click seeks; the second click of the double-click doesn't.
    expect(clock.callsOf("seekSource")).toEqual([["seekSource", start(10)]]);
  });
});

describe("keyboard", () => {
  it("cuts and restores the selection round trip", async () => {
    const { store, user, list } = setup();
    list().focus();
    await user.keyboard("{ArrowRight}");
    expect(store.getState().selection).toEqual({ anchor: 0, focus: 0 });
    await user.keyboard("{ArrowRight}{ArrowRight}{Shift>}{ArrowRight}{ArrowRight}{/Shift}");
    expect(store.getState().selection).toEqual({ anchor: 2, focus: 4 });
    await user.keyboard("{Backspace}");
    expect([2, 3, 4].every((i) => w(i).hasAttribute("data-cut"))).toBe(true);
    await user.keyboard("{Shift>}{Backspace}{/Shift}");
    expect([2, 3, 4].some((i) => w(i).hasAttribute("data-cut"))).toBe(false);
    expect(store.getState().cuts).toEqual([]);
  });

  it("↑/↓ fall back to sentence moves without layout, and Alt+↑/↓ always move by sentence", async () => {
    const { store, user, list } = setup();
    list().focus();
    await user.keyboard("{ArrowRight}{ArrowDown}");
    expect(store.getState().selection?.focus).toBe(7);
    await user.keyboard("{Alt>}{ArrowDown}{/Alt}");
    expect(store.getState().selection?.focus).toBe(14);
    await user.keyboard("{ArrowUp}");
    expect(store.getState().selection?.focus).toBe(7);
  });

  it("Enter plays from the selection", async () => {
    const { clock, user } = setup();
    await user.click(w(9));
    await user.keyboard("{Shift>}{ArrowRight}{/Shift}{Enter}");
    expect(clock.calls.slice(-2)).toEqual([["seekSource", start(9)], ["play"]]);
    expect(clock.state.playing).toBe(true);
  });

  it("aria-activedescendant follows the selection focus", async () => {
    const { user, list } = setup();
    list().focus();
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(list().getAttribute("aria-activedescendant")).toBe(w(1).id);
  });
});

describe("mini-toolbar", () => {
  it("cuts, restores and plays from the selection", async () => {
    const { store, clock, user } = setup();
    expect(screen.queryByRole("toolbar", { name: "Selection" })).toBeNull();
    await user.click(w(5));
    let bar = screen.getByRole("toolbar", { name: "Selection" });
    expect(within(bar).queryByRole("button", { name: "Restore" })).toBeNull();
    await user.click(within(bar).getByRole("button", { name: "Cut" }));
    expect(w(5).hasAttribute("data-cut")).toBe(true);
    bar = screen.getByRole("toolbar", { name: "Selection" });
    expect(within(bar).queryByRole("button", { name: "Cut" })).toBeNull();
    await user.click(within(bar).getByRole("button", { name: "Restore" }));
    expect(w(5).hasAttribute("data-cut")).toBe(false);
    expect(store.getState().canUndo).toBe(true);
    await user.click(within(bar).getByRole("button", { name: "Play from here" }));
    expect(clock.calls.slice(-2)).toEqual([["seekSource", start(5)], ["play"]]);
  });

  it("shows both Cut and Restore for a mixed selection, and goes away on Escape", async () => {
    const { store, user } = setup({ cuts: [{ kind: "words", start_word: 5, end_word: 6 }] });
    act(() => {
      store.select(4, 6);
    });
    const bar = screen.getByRole("toolbar", { name: "Selection" });
    expect(within(bar).getAllByRole("button").map((b) => b.textContent)).toEqual(["Cut", "Restore", "Play from here"]);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("toolbar", { name: "Selection" })).toBeNull();
  });
});

describe("playback", () => {
  it("the playhead highlight follows onFrame without re-rendering React", () => {
    const { clock, onRender } = setup();
    act(() => {
      clock.seekSource(start(3));
    });
    expect(w(3).hasAttribute("data-playing")).toBe(true);
    act(() => {
      clock.play();
    });
    const commits = onRender.mock.calls.length;
    const blocks = blockRenders();
    for (let k = 0; k < 20; k += 1) {
      act(() => {
        clock.advance(100); // two seconds: several words, frames every call
      });
    }
    const playingNow = [...document.querySelectorAll("[data-playing]")].map((el) => (el as HTMLElement).dataset.word);
    expect(playingNow).toHaveLength(1);
    expect(Number(playingNow[0])).toBeGreaterThan(5);
    expect(onRender.mock.calls.length).toBe(commits);
    expect(blockRenders()).toBe(blocks);
  });

  it("keeps the highlight when its block re-renders", () => {
    const { clock, store } = setup();
    act(() => {
      clock.seekSource(start(3));
    });
    act(() => {
      store.cutWords({ start: 2, end: 3 });
      store.select(3);
    });
    expect(w(3).hasAttribute("data-playing")).toBe(true);
  });
});

describe("auto-scroll", () => {
  let now = 0;
  let scrolls: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    scrolls = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", { value: scrolls, configurable: true, writable: true });
  });
  afterEach(() => {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  });

  it("follows the playing word, stops when the user scrolls, and comes back with Follow playback", async () => {
    const { clock, user } = setup();
    act(() => {
      clock.seekSource(start(0));
    });
    expect(scrolls).not.toHaveBeenCalled(); // paused: no following
    act(() => {
      clock.play();
      clock.advance(400); // word 1
    });
    expect(scrolls).toHaveBeenCalled();
    expect(scrolls.mock.contexts.at(-1)).toBe(w(1));

    // Our own scroll events are ignored.
    fireEvent.scroll(window);
    expect(screen.queryByRole("button", { name: "Follow playback" })).toBeNull();

    now += 1000;
    fireEvent.scroll(window);
    const follow = await screen.findByRole("button", { name: "Follow playback" });
    const before = scrolls.mock.calls.length;
    act(() => {
      clock.advance(800); // two more words
    });
    expect(scrolls.mock.calls.length).toBe(before);
    expect(w(3).hasAttribute("data-playing")).toBe(true); // the highlight still moves

    await user.click(follow);
    expect(scrolls.mock.contexts.at(-1)).toBe(w(3));
    expect(screen.queryByRole("button", { name: "Follow playback" })).toBeNull();
    act(() => {
      clock.advance(400);
    });
    expect(scrolls.mock.contexts.at(-1)).toBe(w(4));
  });

  it("a scroll of something outside the transcript doesn't stop following", () => {
    const { clock } = setup();
    act(() => {
      clock.play();
    });
    const other = document.createElement("div");
    document.body.append(other);
    now += 1000;
    fireEvent.scroll(other);
    expect(screen.queryByRole("button", { name: "Follow playback" })).toBeNull();
    other.remove();
  });

  it("scrolling while paused doesn't stop following", () => {
    setup();
    now += 1000;
    fireEvent.scroll(window);
    expect(screen.queryByRole("button", { name: "Follow playback" })).toBeNull();
  });

  it("selecting with the keyboard while playing stops following; a click keeps it", async () => {
    const { clock, user, list } = setup();
    act(() => {
      clock.play();
    });
    now += 1000;
    await user.click(w(5));
    expect(screen.queryByRole("button", { name: "Follow playback" })).toBeNull();
    list().focus();
    await user.keyboard("{Shift>}{ArrowRight}{/Shift}");
    expect(screen.getByRole("button", { name: "Follow playback" })).toBeTruthy();
  });
});

describe("accessibility", () => {
  it("doesn't announce a range the user has already moved away from", async () => {
    const { user, list } = setup();
    list().focus();
    await user.keyboard("{ArrowRight}{Shift>}{ArrowRight}{ArrowRight}{/Shift}{ArrowRight}");
    await new Promise((resolve) => setTimeout(resolve, ANNOUNCE_DELAY_MS + 150));
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("shows the focus ring when keys follow a mouse focus", async () => {
    const { user, list } = setup();
    await user.click(w(3));
    expect(list().hasAttribute("data-keyboard")).toBe(false);
    await user.keyboard("{ArrowRight}");
    expect(list().hasAttribute("data-keyboard")).toBe(true);
    await user.click(w(6));
    expect(list().hasAttribute("data-keyboard")).toBe(false);
  });

  it("is a labelled, focusable, multi-select listbox of words with a polite status", () => {
    const { list } = setup();
    const box = list();
    expect(box.tabIndex).toBe(0);
    expect(box.getAttribute("aria-multiselectable")).toBe("true");
    expect(box.getAttribute("aria-activedescendant")).toBeNull();
    expect(box.getAttribute("aria-describedby")).toBeTruthy();
    const options = within(box).getAllByRole("option");
    expect(options).toHaveLength(FIXTURE.words.length);
    expect(options[0]?.getAttribute("aria-setsize")).toBe(String(FIXTURE.words.length));
    expect(options[3]?.getAttribute("aria-posinset")).toBe("4");
    expect(screen.getByRole("status").getAttribute("aria-live")).toBe("polite");
    // Pause and ⋯ markers are mouse affordances; their keyboard path is P and the selection.
    expect(pause(14)?.getAttribute("aria-hidden")).toBe("true");
  });

  it("announces range selections and edits once, after a pause", async () => {
    const { user, list } = setup();
    list().focus();
    await user.keyboard("{ArrowRight}{Shift>}{ArrowRight}{ArrowRight}{/Shift}");
    const status = screen.getByRole("status");
    await waitFor(() => {
      expect(status.textContent).toBe("3 words selected");
    });
    await user.keyboard("{Backspace}");
    await waitFor(() => {
      expect(status.textContent).toBe("3 words cut");
    });
    await user.keyboard("{Shift>}{Backspace}{/Shift}");
    await waitFor(() => {
      expect(status.textContent).toBe("3 words restored");
    });
  });
});
