/**
 * (c) The player's cut-leak guard (C9) in real Chrome, through the dev-only harness at
 * /__dev/player (web/src/editor/player/README.md). The measure signal carries its own
 * source position, and an AudioWorklet taps every deck after its gain, so "Cut audio
 * heard: none" means no sample from inside a cut reached the output above 0.01 gain.
 * Muting zeroes only the master gain, after the taps, so it doesn't hide a leak.
 */
import { expect, test } from "@playwright/test";

interface HarnessResult {
  done: boolean;
  leaks: { fromMs: number; toMs: number; maxGain: number; samples: number; deck: number }[];
  sampleRate: number | null;
  outputLatencyMs: number | null;
  userAgent: string;
  rows: {
    audibleOutMs: number | null;
    audibleInMs: number | null;
    leakMs: number;
    event: {
      kind: string;
      reason?: string;
      plannedEndMs: number;
      plannedStartMs: number;
      gapMs: number;
      outGuardMs?: number;
      inGuardMs?: number;
      clockStepMs?: number;
      clockSpreadMs?: number;
    };
  }[];
}

/** One line per join, for the CI log: where each fade really ended / began at the graph. */
function joinTable(preset: string, result: HarnessResult): string {
  const f = (x: number | null | undefined) => (x === null || x === undefined ? "  —  " : x.toFixed(2).padStart(6));
  const head = `[${preset}] ${result.userAgent} | ${String(result.sampleRate)} Hz, output latency ${f(result.outputLatencyMs)} ms`;
  const rows = result.rows.map(
    ({ event: e, audibleOutMs, audibleInMs, leakMs }) =>
      `  ${`${e.kind}${e.reason === undefined ? "" : `:${e.reason}`}`.padEnd(18)} ${`${e.plannedEndMs}->${e.plannedStartMs}`.padEnd(13)}` +
      ` graph out ${f(audibleOutMs)} in ${f(audibleInMs)} | gap ${f(e.gapMs)} | guards out ${f(e.outGuardMs)} in ${f(e.inGuardMs)} step ${f(e.clockStepMs)} spread ${f(e.clockSpreadMs)} | cut heard ${f(leakMs)}`,
  );
  const leaks = result.leaks.map((l) => `  LEAK deck ${l.deck} ${l.fromMs.toFixed(2)}-${l.toMs.toFixed(2)} ms gain ${l.maxGain.toFixed(3)} (${l.samples} samples)`);
  return [head, ...rows, ...leaks].join("\n");
}

/**
 * How many joins must be crossfades (the rest fall back to jumps). Measured in headless
 * Chrome on macOS: all 7 joins of "mixed" and all 30 of "many short" are crossfades; the
 * floor leaves room for a loaded CI machine, where a late standby becomes a jump.
 */
const PRESETS = [
  { preset: "mixed", minCrossfades: 5 },
  { preset: "many short", minCrossfades: 24 },
];

for (const { preset, minCrossfades } of PRESETS) {
  test(`player harness: no cut audio heard ("${preset}" at 1x)`, async ({ page }) => {
    const warnings: string[] = [];
    page.on("console", (m) => {
      if (m.text().includes("CUT AUDIO HEARD")) warnings.push(m.text());
    });
    await page.goto("/__dev/player");
    await expect(page.getByRole("heading", { name: "Player harness (dev only)" })).toBeVisible();
    await page.getByLabel("Signal").selectOption("measure");
    await page.getByLabel("Cuts").selectOption(preset);

    const bar = page.locator('[data-player="bar"]');
    const play = bar.locator('button[aria-keyshortcuts="Space"]');
    await expect(play).toBeEnabled();
    await expect(bar.getByRole("combobox", { name: "Playback speed" })).toHaveValue("1");
    const mute = bar.getByRole("button", { name: "Mute" });
    await mute.click();
    await expect(mute).toHaveAttribute("aria-pressed", "true");
    await play.click();
    await expect(play).toHaveText("Pause");

    // The harness publishes its result once the edit has played to the end (about 9–13 s).
    await page.waitForFunction(
      () => (window as unknown as { __playerHarness?: HarnessResult }).__playerHarness?.done === true,
      null,
      { timeout: 60_000 },
    );
    const result = await page.evaluate(() => (window as unknown as { __playerHarness: HarnessResult }).__playerHarness);
    console.log(joinTable(preset, result));
    const crossfades = result.rows.filter((r) => r.event.kind === "crossfade").length;

    await expect(page.getByRole("status").filter({ hasText: "Cut audio heard" })).toHaveText(
      "Cut audio heard (gain > 0.01): none",
    );
    expect(result.leaks).toEqual([]);
    expect(warnings).toEqual([]);
    expect(crossfades, `crossfades in "${preset}" (rows: ${result.rows.map((r) => r.event.kind).join(", ")})`).toBeGreaterThanOrEqual(
      minCrossfades,
    );
    await expect(page.getByText(new RegExp(`^${crossfades} crossfades,`))).toBeVisible();
  });
}
