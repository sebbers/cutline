// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import { createTestStore } from "../testing/storeFactory";
import { registerEditorShortcuts } from "./editorShortcuts";
import {
  createShortcutRegistry as createRegistry,
  formatCombo,
  isTypingTarget,
  parseCombo,
  type ShortcutRegistry,
} from "./shortcuts";

const detach: (() => void)[] = [];
/** A registry whose window listener is removed after each test. */
function createShortcutRegistry(): ShortcutRegistry {
  const registry = createRegistry();
  return {
    ...registry,
    attach: (target: Parameters<ShortcutRegistry["attach"]>[0]) => {
      const off = registry.attach(target);
      detach.push(off);
      return off;
    },
  };
}

afterEach(() => {
  for (const off of detach.splice(0)) off();
  document.body.innerHTML = "";
});

function press(target: EventTarget, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  document.body.append(node);
  return node;
}

describe("the registry", () => {
  it("matches combos: letters case-insensitively, Mod as Cmd or Ctrl, Shift only where it matters", () => {
    const registry = createShortcutRegistry();
    const run = vi.fn(() => true);
    registry.register({ id: "j", keys: ["J"], description: "", group: "g", run });
    registry.register({ id: "undo", keys: ["Mod+Z"], description: "", group: "g", run });
    registry.register({ id: "help", keys: ["?"], description: "", group: "g", run });
    const off = registry.attach(window);

    expect(press(document.body, "j").defaultPrevented).toBe(true);
    expect(press(document.body, "J", { shiftKey: true }).defaultPrevented).toBe(false); // Shift+J is not J
    expect(press(document.body, "j", { metaKey: true }).defaultPrevented).toBe(false); // Cmd+J is not J
    expect(press(document.body, "z", { metaKey: true }).defaultPrevented).toBe(true);
    expect(press(document.body, "z", { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(press(document.body, "z").defaultPrevented).toBe(false);
    expect(press(document.body, "?", { shiftKey: true }).defaultPrevented).toBe(true); // symbol: Shift ignored
    expect(run).toHaveBeenCalledTimes(4);
    off();
    expect(press(document.body, "j").defaultPrevented).toBe(false);
  });

  it("never fires while typing in an input, textarea, select, contenteditable or opted-out region", () => {
    const registry = createShortcutRegistry();
    const run = vi.fn(() => true);
    registry.register({ id: "space", keys: ["Space", "Backspace", "J"], description: "", group: "g", run });
    registry.attach(window);
    const targets = [
      el("input", { type: "text" }),
      el("input", { type: "range" }),
      el("textarea"),
      el("select"),
      el("div", { contenteditable: "true" }),
    ];
    const optOut = el("div", { "data-shortcuts": "off" });
    const inner = document.createElement("span");
    optOut.append(inner);
    for (const target of [...targets, inner]) {
      expect(isTypingTarget(target)).toBe(true);
      for (const key of [" ", "Backspace", "j"]) expect(press(target, key).defaultPrevented).toBe(false);
    }
    expect(run).not.toHaveBeenCalled();
    // A checkbox is not a typing target.
    expect(isTypingTarget(el("input", { type: "checkbox" }))).toBe(false);
  });

  it("lets a binding opt in to inputs", () => {
    const registry = createShortcutRegistry();
    const run = vi.fn(() => true);
    registry.register({ id: "esc", keys: ["Escape"], description: "", group: "g", allowInInputs: true, run });
    registry.attach(window);
    expect(press(el("input"), "Escape").defaultPrevented).toBe(true);
  });

  it("leaves Space and Enter on a focused button to the browser", () => {
    const registry = createShortcutRegistry();
    const run = vi.fn(() => true);
    registry.register({ id: "space", keys: ["Space", "J"], description: "", group: "g", run });
    registry.attach(window);
    const button = el("button");
    expect(press(button, " ").defaultPrevented).toBe(false);
    expect(press(button, "j").defaultPrevented).toBe(true); // other keys still work
  });

  it("runs only the active scope (plus global), newest binding first, and passes on declined events", () => {
    const registry = createShortcutRegistry();
    const calls: string[] = [];
    registry.register({ id: "a", keys: ["X"], description: "", group: "g", run: () => (calls.push("a"), true) });
    registry.register({ id: "b", keys: ["X"], description: "", group: "g", run: () => (calls.push("b"), false) });
    registry.register({ id: "g", keys: ["G"], description: "", group: "g", scope: "global", run: () => (calls.push("g"), true) });
    registry.register({ id: "h", keys: ["X"], description: "", group: "g", scope: "help", run: () => (calls.push("h"), true) });
    registry.attach(window);
    press(document.body, "x");
    expect(calls).toEqual(["b", "a"]);
    const pop = registry.pushScope("help");
    expect(registry.activeScope()).toBe("help");
    press(document.body, "x");
    press(document.body, "g");
    expect(calls).toEqual(["b", "a", "h", "g"]);
    pop();
    pop(); // idempotent
    expect(registry.activeScope()).toBe("editor");
  });

  it("replaces a binding registered again under the same id, and skips repeats when asked", () => {
    const registry = createShortcutRegistry();
    const first = vi.fn(() => true);
    const second = vi.fn(() => true);
    registry.register({ id: "x", keys: ["X"], description: "", group: "g", run: first });
    registry.register({ id: "x", keys: ["X"], description: "", group: "g", repeat: false, run: second });
    expect(registry.list()).toHaveLength(1);
    registry.attach(window);
    press(document.body, "x");
    press(document.body, "x", { repeat: true });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("keeps list() stable between changes", () => {
    const registry = createShortcutRegistry();
    expect(registry.list()).toBe(registry.list());
  });

  it("parses and formats combos", () => {
    expect(parseCombo("Shift+Mod+Z")).toEqual({ key: "Z", shift: true, mod: true, alt: false, symbol: false });
    expect(() => parseCombo("Hyper+Z")).toThrow();
    expect(formatCombo("Shift+Mod+Z", true)).toBe("⌘⇧Z");
    expect(formatCombo("Shift+Mod+Z", false)).toBe("Ctrl+Shift+Z");
    expect(formatCombo("Space", false)).toBe("Space");
    expect(formatCombo("?", true)).toBe("?");
  });
});

describe("the editor shortcuts", () => {
  function setup() {
    const { store, clock } = createTestStore();
    const registry = createShortcutRegistry();
    const openHelp = vi.fn();
    registerEditorShortcuts({ store, clock, registry, openHelp });
    registry.attach(window);
    return { store, clock, openHelp };
  }

  it("Space plays and pauses; J/K/L jump back, pause and jump forward 5 s in edited time", () => {
    const { clock } = setup();
    press(document.body, " ");
    expect(clock.state.playing).toBe(true);
    press(document.body, " ");
    expect(clock.state.playing).toBe(false);
    press(document.body, "l");
    expect(clock.state.editedMs).toBe(5000);
    press(document.body, "j");
    press(document.body, "j");
    expect(clock.state.editedMs).toBe(0);
    clock.play();
    press(document.body, "k");
    expect(clock.state.playing).toBe(false);
    expect(clock.callsOf("seekEdited")).toEqual([
      ["seekEdited", 5000],
      ["seekEdited", 0],
      ["seekEdited", -5000],
    ]);
  });

  it("Backspace/Delete cut the selection, Shift+Backspace restores it, Mod+Z / Shift+Mod+Z undo and redo", () => {
    const { store } = setup();
    expect(press(document.body, "Backspace").defaultPrevented).toBe(false); // nothing selected
    store.select(2, 4);
    press(document.body, "Backspace");
    expect(store.getState().cuts).toEqual([{ kind: "words", start_word: 2, end_word: 5 }]);
    store.select(3);
    press(document.body, "Backspace", { shiftKey: true });
    expect(store.getState().cuts).toEqual([
      { kind: "words", start_word: 2, end_word: 3 },
      { kind: "words", start_word: 4, end_word: 5 },
    ]);
    press(document.body, "z", { metaKey: true });
    expect(store.getState().cuts).toEqual([{ kind: "words", start_word: 2, end_word: 5 }]);
    press(document.body, "Z", { metaKey: true, shiftKey: true });
    expect(store.getState().cuts).toHaveLength(2);
    store.select(10);
    press(document.body, "Delete");
    expect(store.getState().cutMask[10]).toBe(1);
  });

  it("arrows move the selection; Shift extends it; Escape clears it", () => {
    const { store } = setup();
    press(document.body, "ArrowRight");
    expect(store.getState().selection).toEqual({ anchor: 0, focus: 0 });
    press(document.body, "ArrowRight", { shiftKey: true });
    press(document.body, "ArrowRight", { shiftKey: true });
    expect(store.getState().selection).toEqual({ anchor: 0, focus: 2 });
    press(document.body, "ArrowDown");
    expect(store.getState().selection).toEqual({ anchor: 7, focus: 7 });
    press(document.body, "ArrowUp");
    expect(store.getState().selection).toEqual({ anchor: 0, focus: 0 });
    press(document.body, "ArrowLeft");
    expect(store.getState().selection).toEqual({ anchor: 0, focus: 0 });
    press(document.body, "Escape");
    expect(store.getState().selection).toBeNull();
    expect(press(document.body, "Escape").defaultPrevented).toBe(false);
  });

  it("? opens the help, and typing in a field triggers nothing", () => {
    const { store, clock, openHelp } = setup();
    press(document.body, "?", { shiftKey: true });
    expect(openHelp).toHaveBeenCalledTimes(1);
    store.select(3);
    const input = el("input");
    for (const key of [" ", "Backspace", "j", "l", "ArrowRight", "?"]) press(input, key);
    press(input, "z", { metaKey: true });
    expect(clock.calls.filter(([kind]) => kind !== "setTimeline")).toEqual([]);
    expect(store.getState().cuts).toEqual([]);
    expect(store.getState().selection).toEqual({ anchor: 3, focus: 3 });
    expect(openHelp).toHaveBeenCalledTimes(1);
  });
});
