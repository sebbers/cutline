/**
 * Runs the player harness in headless Chrome and prints the measured join errors.
 *
 *   # with the dev server running (npx vite --port 5199) and playwright-core installed somewhere:
 *   PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core/index.mjs \
 *   CHROME_PATH=/path/to/chrome-headless-shell \
 *   node web/src/editor/player/dev/run-headless.mjs [harness URL] [preset] [signal] [rate]
 *
 * playwright-core is not a dependency of the app; point PLAYWRIGHT_CORE at an existing install
 * (don't add it to the app). Prints every join and any CUT AUDIO HEARD (gain > 0.01).
 */
const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const base = process.argv[2] || "http://127.0.0.1:5199/src/editor/player/dev/harness.html";
const preset = process.argv[3] ?? "mixed";
const signal = process.argv[4] ?? "measure";
const rate = process.argv[5] ?? "1";
const url = `${base}?auto=1&preset=${encodeURIComponent(preset)}&signal=${encodeURIComponent(signal)}&rate=${rate}`;

const browser = await chromium.launch({
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  args: ["--autoplay-policy=no-user-gesture-required", "--mute-audio"],
});
try {
  const page = await browser.newPage();
  page.on("pageerror", (e) => console.error("page error:", e.message));
  page.on("console", (m) => {
    if (m.type() === "error") console.error("console error:", m.text());
  });
  await page.goto(url);
  await page.waitForFunction(() => window.__playerHarness?.done === true, null, { timeout: 90_000 });
  const result = await page.evaluate(() => window.__playerHarness);
  const f = (x) => (x === null || x === undefined ? "   —  " : x.toFixed(2).padStart(6));
  console.log(`${result.userAgent}\nsample rate ${result.sampleRate}, output latency ${f(result.outputLatencyMs)} ms, preset "${preset}", signal ${signal}, rate ${rate}`);
  console.log(" #  kind               ranges   end→start        elemOut elemIn  grOut   grIn    gap   predicted cutHeard");
  for (const { index, event: e, audibleOutMs, audibleInMs, leakMs } of result.rows) {
    const kind = `${e.kind}${e.reason ? ` (${e.reason})` : ""}`.padEnd(18);
    const ranges = `${e.fromRange}→${e.toRange}`.padEnd(7);
    const join = `${e.plannedEndMs}→${e.plannedStartMs}`.padEnd(14);
    console.log(`${String(index).padStart(2)}  ${kind} ${ranges} ${join} ${f(e.outErrorMs)} ${f(e.inErrorMs)} ${f(audibleOutMs)} ${f(audibleInMs)} ${f(e.gapMs)} ${f(e.predictedErrorMs)} ${f(leakMs)}`);
  }
  const xf = result.rows.filter((r) => r.event.kind === "crossfade");
  const abs = (xs) => xs.filter((x) => x !== null && x !== undefined).map(Math.abs);
  const max = (xs) => (xs.length ? Math.max(...xs) : null);
  const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const elem = abs(xf.flatMap((r) => [r.event.outErrorMs, r.event.inErrorMs]));
  const aud = abs(xf.flatMap((r) => [r.audibleOutMs, r.audibleInMs]));
  const leaked = result.leaks.reduce((sum, l) => sum + (l.samples / (result.sampleRate ?? 48000)) * 1000, 0);
  console.log(`CUT AUDIO HEARD: ${result.leaks.length} runs, ${leaked.toFixed(2)} ms in all`);
  console.log(
    `crossfades ${xf.length}, jumps ${result.rows.filter((r) => r.event.kind === "jump").length}; |error| element clocks mean ${f(mean(elem))} max ${f(max(elem))} ms; at the graph mean ${f(mean(aud))} max ${f(max(aud))} ms`,
  );
} finally {
  await browser.close();
}
