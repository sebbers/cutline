// @vitest-environment jsdom
/**
 * A 60-minute transcript (~9,000 words): it renders, windows and edits within a generous
 * time budget in jsdom, and an edit re-renders only the block it touches.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createShortcutRegistry } from "../core/shortcuts";
import { createTestStore, type ScriptItem } from "../testing";
import { blockRenders } from "./renderStats";
import { TranscriptView } from "./TranscriptView";
import { INITIAL_BLOCKS } from "./useVisibleBlocks";

const WORDS = 9000;

/** Sentences of 12 words; every fifth sentence ends with a 2 s pause (a paragraph). */
function longScript(): ScriptItem[] {
  const script: ScriptItem[] = [];
  for (let i = 0; i < WORDS; i += 1) {
    const end = i % 12 === 11;
    script.push(end ? `word${i}.` : i % 37 === 5 ? "um," : `word${i}`);
    if (end && i % 60 === 59) script.push({ pause: 2000 });
  }
  return script;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mount() {
  const { store, clock } = createTestStore({ script: longScript() });
  const t0 = performance.now();
  render(<TranscriptView store={store} clock={clock} registry={createShortcutRegistry()} />);
  return { store, clock, renderMs: performance.now() - t0 };
}

describe("a 9,000-word transcript", () => {
  it("renders a window of blocks quickly", () => {
    const { renderMs, store } = mount();
    expect(store.getState().words).toHaveLength(WORDS);
    const blocks = document.querySelectorAll("[data-block]");
    expect(blocks).toHaveLength(WORDS / 60);
    expect(document.querySelectorAll("[data-block]:not([data-unmounted])")).toHaveLength(INITIAL_BLOCKS);
    expect(document.querySelectorAll("[data-word]")).toHaveLength(INITIAL_BLOCKS * 60);
    expect(renderMs).toBeLessThan(3000);
  });

  it("edits one word by re-rendering one block, quickly", () => {
    const { store } = mount();
    const before = blockRenders();
    const t0 = performance.now();
    act(() => {
      store.cutWords({ start: 70, end: 71 });
    });
    const editMs = performance.now() - t0;
    expect(document.querySelector('[data-word="70"]')?.hasAttribute("data-cut")).toBe(true);
    expect(blockRenders() - before).toBe(1);
    expect(editMs).toBeLessThan(500);

    const mid = blockRenders();
    act(() => {
      store.select(10);
    });
    act(() => {
      store.select(11);
    });
    expect(blockRenders() - mid).toBe(2); // block 0 twice; nothing else
  });

  it("mounts the block of a far-away selection, for keyboard moves", () => {
    const { store } = mount();
    expect(document.querySelector('[data-word="8000"]')).toBeNull();
    act(() => {
      store.select(8000);
    });
    expect(document.querySelector('[data-word="8000"]')?.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("listbox").getAttribute("aria-activedescendant")).toBe(
      document.querySelector('[data-word="8000"]')?.id,
    );
  });

  it("mounts and unmounts blocks as they enter and leave the viewport", () => {
    let callback: IntersectionObserverCallback | null = null;
    const observed: Element[] = [];
    class FakeIO {
      constructor(cb: IntersectionObserverCallback) {
        callback = cb;
      }
      observe(el: Element) {
        observed.push(el);
      }
      disconnect() {
        observed.length = 0;
      }
    }
    vi.stubGlobal("IntersectionObserver", FakeIO);
    mount();
    expect(observed).toHaveLength(WORDS / 60);
    const block = (k: number) => document.querySelector<HTMLElement>(`[data-block="${k}"]`) as HTMLElement;
    const entry = (k: number, isIntersecting: boolean, height = 240) =>
      ({ target: block(k), isIntersecting, boundingClientRect: { height } }) as unknown as IntersectionObserverEntry;
    act(() => {
      callback?.([entry(0, false), entry(100, true)], {} as IntersectionObserver);
    });
    expect(block(0).hasAttribute("data-unmounted")).toBe(true);
    expect(block(0).style.height).toBe("240px"); // keeps its measured height
    expect(block(100).hasAttribute("data-unmounted")).toBe(false);
    expect(document.querySelector('[data-word="6000"]')).not.toBeNull();
    // The hide-cut toggle changes every block's height: measured heights are dropped.
    fireEvent.click(screen.getByRole("button", { name: "Hide cut words" }));
    expect(block(0).style.height).toMatch(/em$/);
  });

  it("follows playback into a block that isn't mounted", () => {
    const { store, clock } = mount();
    const target = store.getState().words[7000];
    if (target === undefined) throw new Error("no word 7000");
    act(() => {
      clock.seekSource(target.start_ms);
      clock.play();
      clock.advance(1);
    });
    expect(document.querySelector('[data-word="7000"]')?.hasAttribute("data-playing")).toBe(true);
  });
});
