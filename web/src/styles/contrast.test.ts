/**
 * WCAG contrast of the design tokens, read straight from tokens.css so a color change that
 * breaks legibility fails here. 4.5:1 for text, 3:1 for control borders.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const css = readFileSync(fileURLToPath(new URL("./tokens.css", import.meta.url)), "utf8");

function block(selector: string): Record<string, string> {
  const start = css.indexOf(selector);
  if (start < 0) throw new Error(`no ${selector} block`);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  const tokens: Record<string, string> = {};
  for (const m of css.slice(open + 1, close).matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\b/g)) {
    tokens[m[1] ?? ""] = m[2] ?? "";
  }
  return tokens;
}

const light = block(":root {");
const darkMedia = block(':root:not([data-theme="light"]) {');
const darkForced = block(':root[data-theme="dark"] {');
const themes = { light, dark: { ...light, ...darkForced } };

function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** [foreground, background, minimum] by token name (without the leading --). */
const PAIRS: [string, string, number][] = [
  // Body and secondary text on every surface it sits on.
  ...["bg", "surface", "surface-raised", "surface-sunken"].flatMap((bg): [string, string, number][] => [
    ["color-text", `color-${bg}`, 4.5],
    ["color-text-muted", `color-${bg}`, 4.5],
    ["color-text-subtle", `color-${bg}`, 4.5],
  ]),
  // Buttons.
  ["color-accent-text", "color-accent", 4.5],
  ["color-accent-text", "color-accent-hover", 4.5],
  ["color-cut-text", "color-cut", 4.5],
  ["color-cut-text", "color-cut-hover", 4.5],
  // Links, badges and notices.
  ["color-accent", "color-surface", 4.5],
  ["color-accent", "color-bg", 4.5],
  ["color-accent", "color-accent-soft", 4.5],
  ["color-danger", "color-danger-soft", 4.5],
  ["color-warning", "color-warning-soft", 4.5],
  ["color-success", "color-surface", 4.5],
  // Form control borders (non-text, 3:1).
  ["color-border-input", "color-surface-raised", 3],
  ["color-border-input", "color-surface", 3],
];

describe("design token contrast", () => {
  for (const [theme, tokens] of Object.entries(themes)) {
    it.each(PAIRS)(`${theme}: %s on %s ≥ %s:1`, (fg, bg, min) => {
      const a = tokens[fg];
      const b = tokens[bg];
      expect(a, `--${fg} missing`).toBeDefined();
      expect(b, `--${bg} missing`).toBeDefined();
      expect(contrast(a ?? "", b ?? "")).toBeGreaterThanOrEqual(min);
    });
  }

  it("keeps the OS-dark and forced-dark palettes identical", () => {
    expect(darkMedia).toEqual(darkForced);
  });

  it("computes known ratios", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
  });
});
