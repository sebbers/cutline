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

// TEMPORARY diagnostic (fix/linux-player-guard): where a media element's audio enters the Web
// Audio graph relative to AudioContext.currentTime on this platform.
test("diagnostic: element time vs audio clock", async ({ page }) => {
  await page.goto("/__dev/player");
  await expect(page.getByRole("heading", { name: "Player harness (dev only)" })).toBeVisible();
  const report = await page.evaluate(async () => {
    // A path the dev server serves; kept in a variable so TypeScript doesn't resolve it.
    const signalsModule = "/src/editor/player/dev/signals.ts";
    const { synthesizeWav, rampToMs } = (await import(/* @vite-ignore */ signalsModule)) as unknown as {
      synthesizeWav: (kind: string, s: number) => Blob;
      rampToMs: (v: number, d: number) => number;
    };
    const D = 20_000;
    const ctx = new AudioContext({ latencyHint: "interactive" });
    await ctx.resume();
    const src = `class T extends AudioWorkletProcessor { process(i){ const c = i[0] && (i[0][1]||i[0][0]); if (c && c.length) this.port.postMessage([currentTime, c[0], c[c.length-1], c.length]); return true; } } registerProcessor("diag-tap", T);`;
    await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
    const el = document.createElement("audio");
    el.src = URL.createObjectURL(synthesizeWav("measure", D / 1000));
    await new Promise((r) => {
      el.addEventListener("canplaythrough", r, { once: true });
    });
    const node = new AudioWorkletNode(ctx, "diag-tap");
    const sink = ctx.createGain();
    sink.gain.value = 0;
    ctx.createMediaElementSource(el).connect(node);
    node.connect(sink);
    sink.connect(ctx.destination);
    const blocks: number[][] = [];
    node.port.onmessage = (e: MessageEvent<number[]>) => {
      blocks.push(e.data);
    };
    await el.play();
    await new Promise((r) => setTimeout(r, 1000));
    // currentTime increments seen by back-to-back reads (the true step), and by ~10 ms reads.
    const tight: number[] = [];
    let last = ctx.currentTime;
    const t0 = performance.now();
    while (performance.now() - t0 < 200) {
      const t = ctx.currentTime;
      if (t !== last) {
        tight.push((t - last) * 1000);
        last = t;
      }
      await new Promise((r) => setTimeout(r, 0));
    }
    const samples: { ct: number; e: number }[] = [];
    const t1 = performance.now();
    while (performance.now() - t1 < 2000) {
      samples.push({ ct: ctx.currentTime, e: el.currentTime * 1000 });
      await new Promise((r) => setTimeout(r, 3));
    }
    await new Promise((r) => setTimeout(r, 400));
    el.pause();
    const sr = ctx.sampleRate;
    const timeOf = (m: number) => {
      for (const [bt, f, l, n] of blocks as [number, number, number, number][]) {
        const a = rampToMs(f, D);
        const b = rampToMs(l, D);
        if (m >= a && m <= b && b > a) return bt + ((m - a) / (b - a)) * ((n - 1) / sr);
      }
      return null;
    };
    const d: number[] = [];
    for (const s of samples) {
      const tx = timeOf(s.e);
      if (tx !== null) d.push((tx - s.ct) * 1000);
    }
    const blockLens = [...new Set(blocks.map((b) => b[3]))];
    const blockTimes = blocks.slice(-50).map((b, i, a) => (i === 0 ? 0 : ((b[0] as number) - (a[i - 1]?.[0] as number)) * 1000)).slice(1);
    const q = (xs: number[], p: number) => {
      const s = [...xs].sort((a, b) => a - b);
      return s.length ? Number((s[Math.floor(p * (s.length - 1))] as number).toFixed(2)) : null;
    };
    const out = {
      sampleRate: sr,
      baseLatencyMs: ctx.baseLatency * 1000,
      outputLatencyMs: ("outputLatency" in ctx ? ctx.outputLatency : 0) * 1000,
      blockLens,
      workletBlockSpacingMs: { min: q(blockTimes, 0), max: q(blockTimes, 1) },
      currentTimeIncrementsMs: { n: tight.length, min: q(tight, 0), p50: q(tight, 0.5), max: q(tight, 1) },
      graphMinusCurrentTimeMs: { n: d.length, min: q(d, 0), p01: q(d, 0.01), p50: q(d, 0.5), p99: q(d, 0.99), max: q(d, 1) },
    };
    await ctx.close();
    return out;
  });
  console.log(`[diagnostic] ${JSON.stringify(report)}`);
});
