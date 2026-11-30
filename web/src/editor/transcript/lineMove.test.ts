// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import { lineTarget } from "./lineMove";

/** Words laid out on lines of `perLine`, 50 px wide and 20 px tall each. */
function laidOut(count: number, perLine: number): HTMLElement {
  const root = document.createElement("div");
  for (let i = 0; i < count; i += 1) {
    const el = document.createElement("span");
    el.dataset.word = String(i);
    const left = (i % perLine) * 50;
    const top = Math.floor(i / perLine) * 20;
    el.getBoundingClientRect = () => ({ left, right: left + 40, top, bottom: top + 18, width: 40, height: 18, x: left, y: top, toJSON: () => null });
    root.append(el);
  }
  return root;
}

const at = (root: HTMLElement, i: number) => root.querySelector<HTMLElement>(`[data-word="${i}"]`) as HTMLElement;

describe("lineTarget", () => {
  it("moves to the nearest word on the next and previous line", () => {
    const root = laidOut(30, 10);
    expect(lineTarget(root, at(root, 3), 1, 170)).toBe(13);
    expect(lineTarget(root, at(root, 13), -1, 170)).toBe(3);
    expect(lineTarget(root, at(root, 13), 1, 470)).toBe(29); // keeps the goal x
  });

  it("returns null on the first or last line, and without layout", () => {
    const root = laidOut(30, 10);
    expect(lineTarget(root, at(root, 25), 1, 270)).toBeNull();
    expect(lineTarget(root, at(root, 5), -1, 270)).toBeNull();
    const flat = document.createElement("div");
    flat.innerHTML = '<span data-word="0">a</span><span data-word="1">b</span>';
    expect(lineTarget(flat, at(flat, 0), 1, 0)).toBeNull();
  });
});
