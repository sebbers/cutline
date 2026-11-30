/**
 * The canvas colours come from the design tokens (styles/tokens.css), read from the
 * computed style, so the waveform follows light/dark like the rest of the page.
 */
import type { Colors } from "./draw";

const FALLBACK: Colors = {
  accent: "#1d6b57",
  cutWave: "#6b665e",
  cutBand: "#f8e4df",
  cutEdge: "#c8432b",
  selection: "#2563eb",
  rulerText: "#66615a",
  tick: "#c9c2b3",
  baseline: "#e2ddd2",
  playhead: "#1c1b18",
  fontFamily: "ui-monospace, monospace",
};

export function readColors(el: Element): Colors {
  const style = getComputedStyle(el);
  const v = (name: string, fallback: string): string => style.getPropertyValue(name).trim() || fallback;
  return {
    accent: v("--color-accent", FALLBACK.accent),
    cutWave: v("--color-text-subtle", FALLBACK.cutWave),
    cutBand: v("--color-cut-soft", FALLBACK.cutBand),
    cutEdge: v("--color-cut", FALLBACK.cutEdge),
    selection: v("--color-focus", FALLBACK.selection),
    rulerText: v("--color-text-muted", FALLBACK.rulerText),
    tick: v("--color-border-strong", FALLBACK.tick),
    baseline: v("--color-border", FALLBACK.baseline),
    playhead: v("--color-text", FALLBACK.playhead),
    fontFamily: v("--font-mono", FALLBACK.fontFamily),
  };
}

export function sameColors(a: Colors, b: Colors): boolean {
  return (Object.keys(a) as (keyof Colors)[]).every((k) => a[k] === b[k]);
}

/**
 * Call `onChange` when the theme may have changed: the OS scheme flips, or the page sets
 * `data-theme` / `class` / `style` on <html>. Returns a function that stops watching.
 */
export function watchTheme(onChange: () => void): () => void {
  const offs: (() => void)[] = [];
  if (typeof window.matchMedia === "function") {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    query.addEventListener("change", onChange);
    offs.push(() => {
      query.removeEventListener("change", onChange);
    });
  }
  if (typeof MutationObserver === "function") {
    const observer = new MutationObserver(onChange);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
    offs.push(() => {
      observer.disconnect();
    });
  }
  return () => {
    for (const off of offs) off();
  };
}
