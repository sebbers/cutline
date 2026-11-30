/**
 * C9's hard invariant, checked every millisecond: no unpaused deck whose gain is above 0.01
 * is ever inside a cut (or past the end of the edit). A cut word must never be heard.
 *
 * The check reads only the fake's ground truth: each element's true position (what reaches
 * the audio graph) and each deck's automated gain at that instant. It never asks the clock.
 *
 * Randomised (seeded) scenarios: many joins (including 1–5 ms cuts and 40 ms kept ranges),
 * variable play() start latency, a quantised and drifting currentTime, rate changes, edits
 * during playback, seeks, and main-thread stalls.
 *
 * Exemption: when an edit cuts the audio playing right now, or so close ahead that no fade can
 * finish first (closer than the player's own protection lead: guard + clock step + fade, plus
 * the time-stretch guard off 1×), that audio is inside the new cut by the user's own edit.
 * The player then fades out within the lead time plus EDIT_GRACE_MS. That is the only
 * exemption.
 */
import { describe, expect, it } from "vitest";

import { computeTimeline, type Range, type Timeline } from "../../timeline/timeline";
import { fixtureMedia } from "../testing/fixtures";
import { createPlayerClock } from "./createPlayerClock";
import { DEFAULT_PLAYER_CONFIG as C } from "./playerClock";
import type { BoundaryEvent } from "./playerClock";
import { FakeEnv, seeded, type FakeMedia } from "./testing/fakeEnv";

const EPSILON = 0.01;
const EDIT_GRACE_MS = 4;

function timelineWithout(removed: readonly (readonly [number, number])[], duration: number): Timeline {
  return computeTimeline({
    words: [],
    duration_ms: duration,
    cuts: removed.map(([a, b]) => ({ kind: "pause" as const, gap: 0, start_ms: a, end_ms: b })),
  });
}

function inKept(kept: readonly Range[], pos: number): boolean {
  return kept.some(([s, e]) => pos >= s && pos < e);
}

/**
 * Random cuts: kept ranges of 2..8 ms (1 in 10), 40..160 ms (1 in 5) or 200..1500 ms; cuts of
 * 1..900 ms (a third of them under 6 ms).
 */
function randomCuts(rnd: () => number, duration: number, from = 300): [number, number][] {
  const removed: [number, number][] = [];
  let t = from + Math.floor(rnd() * 400);
  while (t < duration - 2000) {
    const cut = rnd() < 0.33 ? 1 + Math.floor(rnd() * 5) : 10 + Math.floor(rnd() * 890);
    removed.push([t, t + cut]);
    const r = rnd();
    const kept = r < 0.1 ? 2 + Math.floor(rnd() * 7) : r < 0.3 ? 40 + Math.floor(rnd() * 120) : 200 + Math.floor(rnd() * 1300);
    t += cut + kept;
  }
  removed.push([t, duration]); // a cut at the end
  return removed;
}

interface Violation {
  t: number;
  deck: number;
  pos: number;
  gain: number;
}

interface Run {
  violations: Violation[];
  boundaries: BoundaryEvent[];
  audibleMs: number;
  playingMs: number;
}

function scenario(
  seed: number,
  options: { edits?: boolean; rates?: boolean; stalls?: boolean; seeks?: boolean; joinStalls?: boolean } = {},
): Run {
  const rnd = seeded(seed);
  const D = 30_000;
  let timeline = timelineWithout(randomCuts(rnd, D), D);
  // The audio clock, as measured: macOS Chrome (2.67 or 5.33 ms steps, the graph audio up to
  // one step before currentTime), or Linux headless Chrome (~10 ms steps, the graph audio from
  // ~5 ms before to ~5 ms after currentTime).
  const clocks = [
    { audioStepMs: 2.667, audioLeadMs: 2.667 },
    { audioStepMs: 5.333, audioLeadMs: 5.333 },
    { audioStepMs: 10.16, audioLeadMs: 5 },
    { audioStepMs: 11.61, audioLeadMs: 5.8 },
  ];
  const clockModel = clocks[Math.floor(rnd() * clocks.length)] ?? { audioStepMs: 2.667, audioLeadMs: 2.667 };
  const audioStepMs = clockModel.audioStepMs;
  const env = new FakeEnv({
    durationMs: D,
    startLatencyMs: () => 1 + rnd() * 40,
    seekLatencyMs: 5 + Math.floor(rnd() * 40),
    quantumMs: 0.25 + rnd() * 0.75,
    drift: (rnd() - 0.5) * 0.001,
    // Chrome's currentTime runs up to one render block ahead of the audio entering the graph
    // (measured: 128 frames); sometimes a whole callback buffer.
    audioStepMs,
    audioLeadMs: clockModel.audioLeadMs,
    stretchLagMs: () => -42 + rnd() * 52,
  });
  const boundaries: BoundaryEvent[] = [];
  const clock = createPlayerClock({
    media: { ...fixtureMedia({ duration_ms: D }), playback_url: "https://media.test/a" },
    timeline,
    getPlaybackUrl: () => Promise.resolve("https://media.test/b"),
    env,
    onBoundary: (e) => boundaries.push(e),
  });
  env.advance(30);
  clock.play();

  const violations: Violation[] = [];
  let graceUntil = -1;
  let audibleMs = 0;
  let playingMs = 0;
  const check = () => {
    const graph = env.graph;
    if (graph === null) return;
    const now = env.time / 1000;
    if (clock.state.playing) playingMs += 1;
    for (let i = 0; i < 2; i += 1) {
      const m = env.media[i] as FakeMedia;
      if (m.paused) continue;
      const gain = graph.gains[i]?.valueAt(now) ?? 0;
      if (gain <= EPSILON) continue;
      const pos = m.truePositionMs;
      if (inKept(timeline.kept, pos)) {
        if (gain > 0.5) audibleMs += 1;
        continue;
      }
      if (env.time <= graceUntil) continue;
      violations.push({ t: env.time, deck: i, pos, gain });
    }
  };

  // Scripted disturbances at random times.
  const events: { at: number; run: () => void }[] = [];
  const at = (t: number, run: () => void) => events.push({ at: Math.floor(t), run });
  if (options.rates === true) {
    for (let k = 0; k < 6; k += 1) {
      const rates = [0.75, 1, 1.25, 1.5, 2];
      at(500 + rnd() * 12_000, () => {
        clock.setRate(rates[Math.floor(rnd() * rates.length)] ?? 1);
      });
    }
  }
  if (options.edits === true) {
    for (let k = 0; k < 5; k += 1) {
      at(800 + rnd() * 12_000, () => {
        // A new edit; sometimes one that cuts right where playback is.
        const pos = (env.media.find((m) => !m.paused) ?? env.media[0])?.truePositionMs ?? 0;
        const removed = randomCuts(rnd, D, Math.max(300, Math.round(pos) - 3000));
        if (rnd() < 0.4) removed.push([Math.max(0, Math.round(pos) - 50), Math.round(pos) + 300]);
        removed.sort((a, b) => a[0] - b[0]);
        const next = timelineWithout(removed, D);
        // Grace only for audio the edit cut inside the protection lead (wall ms).
        const rate = clock.controls.rate;
        const leadWall = C.guardMs + audioStepMs + C.fadeMs + (rate === 1 ? 0 : C.stretchGuardOutMs);
        for (const m of env.media) {
          if (m.paused) continue;
          const p = m.truePositionMs;
          const steps = Array.from({ length: 21 }, (_, k) => p + (k / 20) * leadWall * rate);
          if (steps.some((x) => !inKept(next.kept, x)) && inKept(timeline.kept, p)) {
            graceUntil = env.time + leadWall + EDIT_GRACE_MS;
          }
        }
        timeline = next;
        clock.setTimeline(next);
      });
    }
  }
  if (options.stalls === true) {
    for (let k = 0; k < 6; k += 1) {
      at(400 + rnd() * 12_000, () => {
        env.stall(80 + Math.floor(rnd() * 60));
      });
    }
  }
  if (options.joinStalls === true) {
    // Stall the main thread 0..20 ms after each commit: watch the clock's join events and
    // stall when a fade-in is planned but the swap hasn't happened. Approximated by stalling
    // shortly before each planned range end (the commit window is 25 ms).
    const ends = timeline.kept.map(([, e]) => e);
    for (const end of ends.slice(0, 12)) {
      at(end - 25 + rnd() * 20, () => {
        env.stall(80 + Math.floor(rnd() * 40));
      });
    }
  }
  if (options.seeks === true) {
    for (let k = 0; k < 4; k += 1) {
      at(600 + rnd() * 12_000, () => {
        clock.seekEdited(rnd() * timeline.total_ms * 0.8);
      });
    }
  }
  events.sort((a, b) => a.at - b.at);

  const limit = 40_000;
  for (let t = 0; t < limit; t += 1) {
    while (events.length > 0 && (events[0]?.at ?? Infinity) <= t) events.shift()?.run();
    env.advance(1, check);
    if (!clock.state.playing && events.length === 0 && t > 1000) break;
  }
  clock.dispose();
  if (process.env.INVARIANT_STATS === "1") {
    const kinds = boundaries.map((b) => (b.kind === "jump" ? `jump:${b.reason ?? ""}` : b.kind));
    const counts = Object.fromEntries([...new Set(kinds)].map((k) => [k, kinds.filter((x) => x === k).length]));
    const gaps = boundaries.filter((b) => b.kind === "crossfade").map((b) => b.gapMs);
    console.info(seed, JSON.stringify(counts), `audible ${audibleMs}/${playingMs}`, `gap max ${Math.max(...gaps).toFixed(1)} min ${Math.min(...gaps).toFixed(1)}`);
  }
  return { violations, boundaries, audibleMs, playingMs };
}

function describeRun(run: Run): string {
  return run.violations
    .slice(0, 5)
    .map((v) => `t=${v.t} deck ${v.deck} at ${v.pos.toFixed(2)} ms, gain ${v.gain.toFixed(3)}`)
    .join("; ");
}

describe("the no-cut-audio invariant", () => {
  const seeds = [1, 2, 3, 4, 5, 6];

  it.each(seeds)("plain playback with many joins (seed %i)", (seed) => {
    const run = scenario(seed);
    expect(describeRun(run)).toBe("");
    // Not vacuous: it really played, mostly audibly, across many joins.
    expect(run.boundaries.filter((b) => b.kind === "crossfade").length).toBeGreaterThan(5);
    expect(run.audibleMs).toBeGreaterThan(0.8 * run.playingMs);
  });

  it.each(seeds)("with rate changes (seed %i)", (seed) => {
    const run = scenario(100 + seed, { rates: true });
    expect(describeRun(run)).toBe("");
    expect(run.audibleMs).toBeGreaterThan(0.7 * run.playingMs);
  });

  it.each(seeds)("with edits during playback (seed %i)", (seed) => {
    const run = scenario(200 + seed, { edits: true });
    expect(describeRun(run)).toBe("");
    expect(run.audibleMs).toBeGreaterThan(0.6 * run.playingMs);
  });

  it.each(seeds)("with main-thread stalls of 80-140 ms (seed %i)", (seed) => {
    const run = scenario(300 + seed, { stalls: true });
    expect(describeRun(run)).toBe("");
    expect(run.audibleMs).toBeGreaterThan(0.6 * run.playingMs);
  });

  it.each(seeds)("with stalls right at the joins (seed %i)", (seed) => {
    const run = scenario(500 + seed, { joinStalls: true });
    expect(describeRun(run)).toBe("");
    expect(run.audibleMs).toBeGreaterThan(0.5 * run.playingMs);
  });

  it.each(seeds)("with everything at once, and seeks (seed %i)", (seed) => {
    const run = scenario(400 + seed, { edits: true, rates: true, stalls: true, seeks: true });
    expect(describeRun(run)).toBe("");
    expect(run.audibleMs).toBeGreaterThan(0.5 * run.playingMs);
  });
});
