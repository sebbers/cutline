/**
 * One keyboard-shortcut registry for the whole editor.
 *
 * - Bindings are combos like "Space", "J", "Shift+Backspace", "Mod+Z", "Shift+Mod+Z", "?".
 *   `Mod` is Cmd on macOS and Ctrl elsewhere (either is accepted). Letters match
 *   case-insensitively; Shift is significant for letters and named keys, and ignored for
 *   symbols ("?" is Shift+/ on most layouts).
 * - Typing is never hijacked: a key event whose target is an input, textarea, select,
 *   contenteditable, or inside `[data-shortcuts="off"]` is ignored unless the binding sets
 *   `allowInInputs`. Space and Enter on a focused button or link are left to the browser, so
 *   keyboard users can still press buttons.
 * - Scopes: bindings belong to a scope ("editor" by default). Only the top scope of the
 *   stack is active, plus "global". A dialog calls `pushScope("help")` while it is open, so
 *   editor keys don't fire behind it.
 * - When several bindings match, the most recently registered runs first; returning `false`
 *   from `run` passes the event on. A handled event gets preventDefault().
 * - Tracks register their own bindings through `register` and show up in the `?` overlay.
 */
import type { Unsubscribe } from "./clock";

export const EDITOR_SCOPE = "editor";
export const GLOBAL_SCOPE = "global";

export interface Shortcut {
  /** Unique id, e.g. "playback.toggle". Registering an id again replaces the old binding. */
  id: string;
  keys: readonly string[];
  /** Shown in the help overlay. */
  description: string;
  /** Heading in the help overlay. */
  group: string;
  scope?: string;
  /** Return false to decline the event (it then goes to the next match, or the browser). */
  run: (event: KeyboardEvent) => boolean | undefined;
  allowInInputs?: boolean;
  /** Fire on auto-repeat (key held down). Default true. */
  repeat?: boolean;
}

export interface ShortcutRegistry {
  register: (shortcut: Shortcut) => Unsubscribe;
  /** Every binding, in registration order (for the help overlay). Same array until a change. */
  list: () => readonly Shortcut[];
  /** Make `scope` the active one until the returned function is called. */
  pushScope: (scope: string) => Unsubscribe;
  activeScope: () => string;
  /** Run the matching binding; true if one handled the event. */
  handle: (event: KeyboardEvent) => boolean;
  /** Listen for keydown on `target` (the window, in the app). */
  attach: (target: Pick<EventTarget, "addEventListener" | "removeEventListener">) => Unsubscribe;
  subscribe: (listener: () => void) => Unsubscribe;
}

interface Combo {
  key: string;
  shift: boolean;
  mod: boolean;
  alt: boolean;
  /** A symbol like "?": Shift is part of typing it, so it isn't compared. */
  symbol: boolean;
}

const NAMED: Record<string, string> = {
  " ": "Space",
  Spacebar: "Space",
  Esc: "Escape",
  Left: "ArrowLeft",
  Right: "ArrowRight",
  Up: "ArrowUp",
  Down: "ArrowDown",
  Del: "Delete",
};

function normalizeKey(key: string): string {
  const named = NAMED[key];
  if (named !== undefined) return named;
  return key.length === 1 ? key.toUpperCase() : key;
}

const isSymbol = (key: string) => key.length === 1 && !/[\p{L}\p{N}]/u.test(key);

export function parseCombo(combo: string): Combo {
  // "Shift++" would be odd; a trailing "+" key is written "Plus".
  const parts = combo.split("+").map((p) => p.trim()).filter((p) => p !== "");
  const last = parts.pop();
  if (last === undefined) throw new Error(`empty shortcut "${combo}"`);
  const key = normalizeKey(last === "Plus" ? "+" : last);
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  for (const m of mods) {
    if (!["shift", "mod", "alt"].includes(m)) throw new Error(`unknown modifier "${m}" in "${combo}"`);
  }
  return { key, shift: mods.has("shift"), mod: mods.has("mod"), alt: mods.has("alt"), symbol: isSymbol(key) };
}

export function matches(combo: Combo, event: KeyboardEvent): boolean {
  if (normalizeKey(event.key) !== combo.key) return false;
  if ((event.metaKey || event.ctrlKey) !== combo.mod) return false;
  if (event.altKey !== combo.alt) return false;
  return combo.symbol || event.shiftKey === combo.shift;
}

const TEXT_INPUT_TYPES = new Set(["button", "checkbox", "radio", "submit", "reset", "image", "color", "file"]);

/** True when key events on `target` belong to text entry (or a control that uses keys). */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest('[data-shortcuts="off"]')) return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  if (target.closest('[contenteditable=""], [contenteditable="true"]')) return true;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  // A range slider is an input too: its arrows belong to it.
  if (target instanceof HTMLInputElement) return !TEXT_INPUT_TYPES.has(target.type);
  return false;
}

const PRESSABLE = 'button, a[href], summary, [role="button"], [role="link"], [role="checkbox"], [role="switch"], [role="menuitem"], [role="tab"], [role="option"]';

function isPressable(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(PRESSABLE) !== null;
}

export function createShortcutRegistry(): ShortcutRegistry {
  let bindings: { shortcut: Shortcut; combos: Combo[] }[] = [];
  // A stable array between changes, so list() works as a useSyncExternalStore snapshot.
  let listed: readonly Shortcut[] = [];
  const scopes: string[] = [EDITOR_SCOPE];
  const listeners = new Set<() => void>();
  const emit = () => {
    listed = bindings.map((b) => b.shortcut);
    for (const l of [...listeners]) l();
  };
  const activeScope = () => scopes[scopes.length - 1] ?? EDITOR_SCOPE;

  function handle(event: KeyboardEvent): boolean {
    if (event.defaultPrevented || event.isComposing) return false;
    const typing = isTypingTarget(event.target);
    const key = normalizeKey(event.key);
    const pressing = (key === "Space" || key === "Enter") && isPressable(event.target);
    const scope = activeScope();
    for (let i = bindings.length - 1; i >= 0; i -= 1) {
      const { shortcut, combos } = bindings[i] as (typeof bindings)[number];
      const bindingScope = shortcut.scope ?? EDITOR_SCOPE;
      if (bindingScope !== scope && bindingScope !== GLOBAL_SCOPE) continue;
      if (typing && shortcut.allowInInputs !== true) continue;
      if (pressing) continue;
      if (event.repeat && shortcut.repeat === false) continue;
      if (!combos.some((c) => matches(c, event))) continue;
      if (shortcut.run(event) === false) continue;
      event.preventDefault();
      return true;
    }
    return false;
  }

  return {
    register(shortcut) {
      const entry = { shortcut, combos: shortcut.keys.map(parseCombo) };
      bindings = [...bindings.filter((b) => b.shortcut.id !== shortcut.id), entry];
      emit();
      return () => {
        const before = bindings.length;
        bindings = bindings.filter((b) => b !== entry);
        if (bindings.length !== before) emit();
      };
    },
    list: () => listed,
    pushScope(scope) {
      scopes.push(scope);
      emit();
      let popped = false;
      return () => {
        if (popped) return;
        popped = true;
        const at = scopes.lastIndexOf(scope);
        if (at > 0) scopes.splice(at, 1);
        emit();
      };
    },
    activeScope,
    handle,
    attach(target) {
      const onKeyDown = (event: Event) => {
        if (event instanceof KeyboardEvent) handle(event);
      };
      target.addEventListener("keydown", onKeyDown);
      return () => {
        target.removeEventListener("keydown", onKeyDown);
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function isMac(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad/.test(navigator.userAgent);
}

/** A combo as the help overlay shows it: "⌘ Z" on macOS, "Ctrl Z" elsewhere. */
export function formatCombo(combo: string, mac = isMac()): string {
  const { key, shift, mod, alt } = parseCombo(combo);
  const names: Record<string, string> = {
    ArrowLeft: "←",
    ArrowRight: "→",
    ArrowUp: "↑",
    ArrowDown: "↓",
    Backspace: mac ? "⌫" : "Backspace",
    Delete: mac ? "⌦" : "Delete",
    Escape: "Esc",
  };
  const parts: string[] = [];
  if (mod) parts.push(mac ? "⌘" : "Ctrl");
  if (alt) parts.push(mac ? "⌥" : "Alt");
  if (shift && !isSymbol(key)) parts.push(mac ? "⇧" : "Shift");
  parts.push(names[key] ?? key);
  return parts.join(mac ? "" : "+");
}
