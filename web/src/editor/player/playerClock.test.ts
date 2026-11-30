import { describe, expect, it, vi } from "vitest";

import { computeTimeline, type Timeline } from "../../timeline/timeline";
import { fixtureMedia } from "../testing/fixtures";
import { createPlayerClock } from "./createPlayerClock";
import { DEFAULT_PLAYER_CONFIG as C, type BoundaryEvent } from "./playerClock";
import { FakeEnv, type FakeEnvOptions, type FakeMedia } from "./testing/fakeEnv";

const D = 30_000;

/** A timeline over a word-less media with these source spans removed (pause cuts in gap 0). */
function timelineWithout(removed: readonly (readonly [number, number])[], duration = D): Timeline {
  return computeTimeline({
    words: [],
    duration_ms: duration,
    cuts: removed.map(([a, b]) => ({ kind: "pause" as const, gap: 0, start_ms: a, end_ms: b })),
  });
}

function setup(
  timeline: Timeline,
  envOptions: FakeEnvOptions = {},
  opts: { hasVideo?: boolean; url?: string | null; durationUnknown?: boolean; beforeLoad?: (clock: ReturnType<typeof createPlayerClock>) => void } = {},
) {
  const env = new FakeEnv({ durationMs: D, ...envOptions });
  const boundaries: BoundaryEvent[] = [];
  const getPlaybackUrl = vi.fn(() => Promise.resolve("https://media.test/fresh"));
  const url = opts.url === undefined ? "https://media.test/first" : opts.url;
  const clock = createPlayerClock({
    media: {
      ...fixtureMedia({ duration_ms: opts.durationUnknown === true ? null : D, has_video: opts.hasVideo ?? false }),
      playback_url: url,
    },
    timeline,
    getPlaybackUrl,
    env,
    onBoundary: (e) => boundaries.push(e),
  });
  opts.beforeLoad?.(clock);
  env.advance(30); // metadata
  const media = env.media as [FakeMedia, FakeMedia];
  return { env, clock, boundaries, getPlaybackUrl, media };
}

const flushPromises = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * Advance `ms`, checking every millisecond that no unpaused deck with gain > 0.01 is outside
 * `kept()` (the invariant; see playerInvariant.test.ts). Returns the violations.
 */
function advanceChecked(env: FakeEnv, ms: number, kept: () => Timeline): string[] {
  const bad: string[] = [];
  env.advance(ms, () => {
    const graph = env.graph;
    if (graph === null) return;
    env.media.forEach((m, i) => {
      const gain = graph.gains[i]?.valueAt(env.time / 1000) ?? 0;
      const pos = m.truePositionMs;
      if (!m.paused && gain > 0.01 && !kept().kept.some(([a, b]) => pos >= a && pos < b)) {
        bad.push(`t=${env.time} deck ${i} at ${pos.toFixed(2)} gain ${gain.toFixed(3)}`);
      }
    });
  });
  return bad;
}

/**
 * A clean join: the old deck went silent a guard before its range end, the new one began a
 * guard after its range start (both inside kept audio), with only the two guards between.
 */
function expectCleanJoin(join: BoundaryEvent | undefined, rate = 1, tolerance = 1) {
  expect(join?.kind).toBe("crossfade");
  const guard = C.guardMs * rate;
  expect(join?.outErrorMs).toBeLessThanOrEqual(0);
  expect(join?.outErrorMs).toBeGreaterThanOrEqual(-guard - tolerance);
  expect(join?.inErrorMs).toBeGreaterThanOrEqual(0);
  expect(join?.inErrorMs).toBeLessThanOrEqual(guard + tolerance);
  expect(join?.gapMs).toBeLessThanOrEqual(2 * C.guardMs + tolerance);
}

/** The deck that is playing audibly now (unpaused with gain > 0.5), or null. */
function audible(env: FakeEnv): number | null {
  const graph = env.graph;
  if (graph === null) return null;
  const now = env.time / 1000;
  for (let i = 0; i < 2; i += 1) {
    if (!(env.media[i] as FakeMedia).paused && (graph.gains[i]?.valueAt(now) ?? 0) > 0.5) return i;
  }
  return null;
}

describe("the player clock: loading and starting", () => {
  it("is ready once the media's metadata loads, at the start of the edit", () => {
    const timeline = timelineWithout([[0, 1250]]);
    const { clock, media } = setup(timeline);
    expect(clock.state).toMatchObject({ ready: true, playing: false, sourceMs: 1250, editedMs: 0, durationEditedMs: D - 1250 });
    expect(media[0].currentTime).toBe(1.25);
    expect(media[0].crossOrigin).toBe("anonymous");
    expect(media[0].kind).toBe("audio");
  });

  it("creates and resumes the audio graph on the first play (the user gesture), not before", () => {
    const { env, clock } = setup(timelineWithout([]));
    expect(env.graph).toBeNull();
    clock.play();
    expect(env.graph).not.toBeNull();
    expect(env.graph?.resumed).toBe(1);
    clock.pause();
    env.advance(50);
    clock.play();
    expect(env.graph?.resumed).toBe(2);
  });

  it("fades in once the element actually moves, and reports time from it", () => {
    const { env, clock, media } = setup(timelineWithout([]), { startLatencyMs: 30 });
    const frames: number[] = [];
    clock.onFrame((f) => frames.push(f.editedMs));
    clock.play();
    expect(clock.state.playing).toBe(true);
    env.advance(20);
    expect(env.graph?.gains[0]?.valueAt(env.time / 1000)).toBe(0); // not started yet: silent
    env.advance(500);
    expect(audible(env)).toBe(0);
    expect(media[0].currentTime * 1000).toBeGreaterThan(400);
    expect(frames.length).toBeGreaterThan(20);
    expect(frames.every((x, i) => i === 0 || x >= (frames[i - 1] ?? 0))).toBe(true);
  });

  it("asks for a URL when the media has none yet", async () => {
    const { env, clock, getPlaybackUrl, media } = setup(timelineWithout([]), {}, { url: null });
    expect(getPlaybackUrl).toHaveBeenCalledTimes(1);
    await flushPromises();
    env.advance(20);
    expect(media[0].src).toBe("https://media.test/fresh");
    expect(clock.state.ready).toBe(true);
  });
});

describe("the player clock: joins", () => {
  it("crossfades into the next range on time, without seeking the playing element", () => {
    const timeline = timelineWithout([[5000, 6000]]);
    const { env, clock, boundaries, media } = setup(timeline);
    clock.play();
    env.advance(4500);
    const seeksBefore = media[0].seeks.length;
    env.advance(1000);
    expect(boundaries).toHaveLength(1);
    const join = boundaries[0] as BoundaryEvent;
    expect(join).toMatchObject({ kind: "crossfade", fromRange: 0, toRange: 1, plannedEndMs: 5000, plannedStartMs: 6000 });
    expectCleanJoin(join, 1, 0.5);
    // The element that was playing was never seeked to make the join.
    expect(media[0].seeks.length).toBe(seeksBefore);
    expect(media[1].seeks.length).toBeGreaterThan(0);
    expect(audible(env)).toBe(1);
    expect(media[0].paused).toBe(true); // released after its fade-out
    expect(clock.state.editedMs).toBeGreaterThan(5000);
    expect(clock.state.sourceMs).toBe(clock.state.editedMs + 1000);
  });

  it("ends the fade-out before the cut and starts the fade-in after it, equal-power shaped, on the audio clock", () => {
    const { env, clock, boundaries } = setup(timelineWithout([[5000, 6000]]));
    clock.play();
    // Sample both gains every 0.25 ms of audio time, live (a released deck's automation is cleared).
    const samples: { t: number; a: number; b: number }[] = [];
    env.advance(5500, () => {
      const graph = env.graph;
      if (graph === null || env.time < 4900 || env.time > 5100) return;
      for (let q = 0; q < 4; q += 1) {
        const t = (env.time + q / 4) / 1000;
        samples.push({ t, a: graph.gains[0]?.valueAt(t) ?? 0, b: graph.gains[1]?.valueAt(t) ?? 0 });
      }
    });
    const join = boundaries[0];
    if (join?.outAt == null || join.inAt == null) throw new Error("no join");
    const { outAt, inAt } = join;
    const fade = C.fadeMs / 1000;
    const near = (t: number) => samples.reduce((best, s) => (Math.abs(s.t - t) < Math.abs(best.t - t) ? s : best));
    expect(near(outAt - fade - 0.001).a).toBeCloseTo(1, 2);
    expect(near(outAt - fade / 2).a).toBeCloseTo(Math.SQRT1_2, 1); // cos(π/4)
    expect(samples.filter((s) => s.t >= outAt).every((s) => s.a === 0)).toBe(true);
    expect(samples.filter((s) => s.t <= inAt).every((s) => s.b === 0)).toBe(true);
    expect(near(inAt + fade / 2).b).toBeCloseTo(Math.SQRT1_2, 1); // sin(π/4)
    expect(near(inAt + fade + 0.001).b).toBeCloseTo(1, 2);
    // Only ramps: no curve that a later re-plan could collide with.
    const graph = env.graph;
    expect([...(graph?.gains[0]?.log ?? []), ...(graph?.gains[1]?.log ?? [])].some((e) => e.type === "curve")).toBe(false);
  });

  it("plays many joins in order with warm crossfades, learning the start latency, across start and seek latencies", () => {
    for (const [startLatencyMs, seekLatencyMs] of [
      [5, 5],
      [30, 20],
      [70, 100],
    ] as const) {
      const removed: [number, number][] = [];
      // Kept ranges of 600..1500 ms, cuts of 100..900 ms.
      let t = 800;
      for (let i = 0; i < 12; i += 1) {
        const cut = 100 + ((i * 337) % 800);
        removed.push([t, t + cut]);
        t += cut + 600 + ((i * 251) % 900);
      }
      const timeline = timelineWithout(removed);
      const { env, clock, boundaries } = setup(timeline, { startLatencyMs, seekLatencyMs });
      clock.play();
      env.advance(timeline.total_ms + 2000);
      const joins = boundaries.filter((b) => b.kind !== "end");
      expect(joins.map((b) => b.toRange)).toEqual(timeline.kept.slice(1).map((_, i) => i + 1));
      // The first join may come late (a short silence, or a jump) while the start latency is
      // unknown; a slow first sample (> 40 ms) is ignored until a second confirms it, so a
      // consistently slow browser may take one more. Every later join is clean.
      const learning = startLatencyMs > 40 ? 2 : 1;
      for (const join of joins.slice(0, learning)) {
        if (join.kind === "crossfade") expect(join.gapMs).toBeLessThanOrEqual(startLatencyMs + 2 * C.guardMs);
        else expect(join).toMatchObject({ kind: "jump" });
      }
      for (const join of joins.slice(learning)) expectCleanJoin(join);
      expect(boundaries.at(-1)?.kind).toBe("end");
      expect(clock.state).toMatchObject({ playing: false, editedMs: timeline.total_ms });
      clock.dispose();
    }
  });

  it("gets through tiny ranges and adjacent cuts in order, with a fallback where a crossfade can't be prepared", () => {
    // Kept: [0,1000) [1100,1120) [1200,1240) [1300,1450) [1500,3000) [3010, 4000) ...
    const removed: [number, number][] = [
      [1000, 1100],
      [1120, 1200],
      [1240, 1300],
      [1450, 1500],
      [3000, 3010],
      [4000, D],
    ];
    const timeline = timelineWithout(removed);
    expect(timeline.kept).toHaveLength(6);
    const { env, clock, boundaries } = setup(timeline);
    clock.play();
    env.advance(6000);
    const joins = boundaries.filter((b) => b.kind !== "end");
    expect(joins.map((b) => [b.fromRange, b.toRange])).toEqual([
      [0, 1],
      [1, 2],
      [2, 3],
      [3, 4],
      [4, 5],
    ]);
    // Ranges too short to fade in and out inside (20 and 40 ms) are reached by a jump; the
    // last join (into a long range) is a crossfade. Every range is visited in order.
    expect(joins[0]).toMatchObject({ kind: "jump", reason: "short" });
    expect(joins[4]?.kind).toBe("crossfade");
    expect(boundaries.at(-1)?.kind).toBe("end");
    expect(clock.state).toMatchObject({ playing: false, editedMs: timeline.total_ms, sourceMs: 4000 });
  });

  it("keeps the joins accurate at other rates", () => {
    const timeline = timelineWithout([
      [3000, 4000],
      [8000, 9000],
    ]);
    const { env, clock, boundaries, media } = setup(timeline);
    clock.setRate(2);
    clock.play();
    expect(media[0].playbackRate).toBe(2);
    env.advance(2000);
    // While playing, a rate change is a jump to where playback is: the old rate holds until
    // the deck is silent, then the new one applies and the deck re-seeks to its own position.
    const before = clock.state.sourceMs;
    clock.setRate(0.75);
    expect(clock.controls.rate).toBe(0.75);
    expect(media[0].playbackRate).toBe(2);
    env.advance(60);
    expect(boundaries.at(-1)).toMatchObject({ kind: "jump", reason: "rate" });
    expect(media[0].playbackRate).toBe(0.75);
    expect(clock.state.sourceMs).toBeGreaterThanOrEqual(before);
    env.advance(12_000);
    const joins = boundaries.filter((b) => b.kind === "crossfade");
    expect(joins).toHaveLength(2);
    // Off 1×, the guards include the time-stretch margins: both fades inside kept audio.
    for (const join of joins) {
      expect(join.outErrorMs).toBeLessThanOrEqual(0);
      expect(join.inErrorMs).toBeGreaterThanOrEqual(0);
    }
  });

  it("stops at the end of the edit, and plays again from the start", () => {
    const timeline = timelineWithout([[2000, D]]);
    const { env, clock, boundaries } = setup(timeline);
    const coarse = vi.fn();
    clock.subscribe(coarse);
    clock.play();
    env.advance(2200);
    expect(boundaries.at(-1)?.kind).toBe("end");
    expect(clock.state).toMatchObject({ playing: false, editedMs: 2000, sourceMs: 2000 });
    expect(audible(env)).toBeNull();
    clock.play();
    expect(clock.state).toMatchObject({ playing: true, editedMs: 0 });
  });

  it("does nothing on play when everything is cut", () => {
    const { clock } = setup(timelineWithout([[0, D]]));
    expect(clock.state.durationEditedMs).toBe(0);
    clock.play();
    expect(clock.state.playing).toBe(false);
  });
});

describe("the player clock: pause, seek and edits during playback", () => {
  it("pauses with a fade, then pauses the element, and resumes from the same place", () => {
    const { env, clock, media } = setup(timelineWithout([]));
    clock.play();
    env.advance(1000);
    clock.pause();
    const at = clock.state.sourceMs;
    expect(clock.state.playing).toBe(false);
    expect(media[0].paused).toBe(false); // still fading out
    env.advance(50);
    expect(media[0].paused).toBe(true);
    expect(clock.state.sourceMs).toBe(at);
    clock.play();
    expect(media[0].seeks.at(-1)).toBe(at); // resynced to the frozen position
  });

  it("seeks in edited and source time while paused, snapping out of cuts", () => {
    const timeline = timelineWithout([[5000, 6000]]);
    const { clock, media } = setup(timeline);
    const frames = vi.fn();
    clock.onFrame(frames);
    clock.seekEdited(5500);
    expect(clock.state).toMatchObject({ editedMs: 5500, sourceMs: 6500 });
    expect(media[0].seeks.at(-1)).toBe(6500);
    expect(frames).toHaveBeenCalledTimes(1);
    clock.seekSource(5200);
    expect(clock.state).toMatchObject({ editedMs: 5000, sourceMs: 6000 });
    clock.seekEdited(-10);
    expect(clock.state.editedMs).toBe(0);
    clock.seekEdited(10 ** 9);
    expect(clock.state).toMatchObject({ editedMs: timeline.total_ms, sourceMs: D });
  });

  it("seeks while playing with a short dip, and keeps playing from there", () => {
    const timeline = timelineWithout([[5000, 6000]]);
    const { env, clock, boundaries } = setup(timeline);
    clock.play();
    env.advance(1000);
    clock.seekEdited(7000);
    expect(clock.state).toMatchObject({ playing: true, editedMs: 7000, sourceMs: 8000 });
    env.advance(200);
    expect(boundaries.at(-1)).toMatchObject({ kind: "jump", reason: "seek" });
    expect(clock.state.editedMs).toBeGreaterThan(7000);
    expect(clock.state.editedMs).toBeLessThan(7200);
    expect(audible(env)).not.toBeNull();
    // Seeking back to before the cut: the join is planned again.
    clock.seekSource(4000);
    env.advance(1500);
    expect(boundaries.at(-1)).toMatchObject({ kind: "crossfade", fromRange: 0, toRange: 1 });
  });

  it("re-plans the next join when an edit changes it during playback", () => {
    const { env, clock, boundaries, media } = setup(timelineWithout([[5000, 6000]]));
    clock.play();
    env.advance(4800); // the standby is prerolling for 6000 by now
    expect(media[1].paused).toBe(false);
    clock.setTimeline(timelineWithout([[5400, 7000]]));
    expect(clock.state.playing).toBe(true);
    env.advance(1500);
    const join = boundaries.at(-1);
    expect(join).toMatchObject({ kind: "crossfade", plannedEndMs: 5400, plannedStartMs: 7000 });
    expectCleanJoin(join);
  });

  it("still joins (within the early/late limits) when an edit moves the join to 100 ms away", () => {
    const { env, clock, boundaries } = setup(timelineWithout([[5000, 6000]]));
    clock.play();
    env.advance(4800);
    clock.setTimeline(timelineWithout([[4900, 7000]]));
    env.advance(500);
    const join = boundaries.at(-1);
    expect(join).toMatchObject({ plannedEndMs: 4900, plannedStartMs: 7000 });
    if (join?.kind === "crossfade") {
      // Never into a cut: the old deck stopped at or before 4900, the new one began at or after 7000.
      expect(join.outErrorMs).toBeLessThanOrEqual(0);
      expect(join.inErrorMs).toBeGreaterThanOrEqual(0);
    } else {
      expect(join?.kind).toBe("jump");
    }
  });

  it("jumps to the next kept range when the playing position becomes cut", () => {
    const { env, clock, boundaries } = setup(timelineWithout([]));
    clock.play();
    env.advance(2000);
    clock.setTimeline(timelineWithout([[1000, 4000]]));
    expect(clock.state).toMatchObject({ playing: true, sourceMs: 4000, editedMs: 1000, durationEditedMs: D - 3000 });
    env.advance(200);
    expect(boundaries.at(-1)).toMatchObject({ kind: "jump", reason: "timeline", toRange: 1 });
    expect(clock.state.sourceMs).toBeGreaterThan(4000);
  });

  it("ends when an edit cuts everything after the playing position", () => {
    const { env, clock } = setup(timelineWithout([]));
    clock.play();
    env.advance(2000);
    clock.setTimeline(timelineWithout([[1000, D]]));
    env.advance(100);
    expect(clock.state).toMatchObject({ playing: false, editedMs: 1000, sourceMs: 1000, durationEditedMs: 1000 });
  });

  it("keeps the source position across a timeline change while paused, snapping if it is now cut", () => {
    const { clock, media } = setup(timelineWithout([]));
    clock.seekSource(2200);
    clock.setTimeline(timelineWithout([[0, 1250]]));
    expect(clock.state).toMatchObject({ sourceMs: 2200, editedMs: 950 });
    clock.setTimeline(timelineWithout([[0, 2450]]));
    expect(clock.state).toMatchObject({ sourceMs: 2450, editedMs: 0 });
    expect(media[0].seeks.at(-1)).toBe(2450);
  });
});

describe("the player clock: Play original", () => {
  it("plays straight through the cuts, then snaps back into the edit", () => {
    const timeline = timelineWithout([[1000, 3000]]);
    const { env, clock, boundaries } = setup(timeline);
    clock.setOriginal(true);
    expect(clock.controls.original).toBe(true);
    clock.play();
    env.advance(2000);
    expect(boundaries).toHaveLength(0);
    expect(clock.state.sourceMs).toBeGreaterThan(1500);
    expect(clock.state.sourceMs).toBeLessThan(3000); // inside the cut, as heard
    expect(clock.state.editedMs).toBe(1000);
    clock.setOriginal(false);
    env.advance(100);
    expect(clock.state.sourceMs).toBeGreaterThanOrEqual(3000);
    expect(boundaries.at(-1)).toMatchObject({ kind: "jump", toRange: 1 });
  });
});

describe("the player clock: errors and expired URLs", () => {
  it("gets a fresh URL when the element fails, restores the position and keeps playing", async () => {
    const { env, clock, getPlaybackUrl, media } = setup(timelineWithout([[5000, 6000]]));
    clock.play();
    env.advance(2000);
    media[0].fail(2);
    const before = clock.state.sourceMs; // the position at the failure
    expect(before).toBeGreaterThan(1900);
    expect(getPlaybackUrl).toHaveBeenCalledTimes(1);
    expect(clock.state.playing).toBe(true);
    await flushPromises();
    expect(media.map((m) => m.src)).toEqual(["https://media.test/fresh", "https://media.test/fresh"]);
    env.advance(100);
    expect(media[0].seeks).toContain(Math.round(before));
    expect(clock.state).toMatchObject({ playing: true, error: null });
    env.advance(1000);
    expect(clock.state.sourceMs).toBeGreaterThan(before + 800);
    expect(audible(env)).toBe(0);
  });

  it("shows an error when no fresh URL can be had", async () => {
    const { clock, getPlaybackUrl, media } = setup(timelineWithout([]));
    getPlaybackUrl.mockImplementation(() => Promise.reject(new Error("offline")));
    clock.play();
    media[0].fail(2);
    await flushPromises();
    expect(clock.state.playing).toBe(false);
    expect(clock.state.error).toMatch(/expired/);
    clock.play();
    expect(clock.state.playing).toBe(false);
  });

  it("gives up when the fresh URL keeps failing", async () => {
    const { env, clock } = setup(timelineWithout([]));
    env.failing.add("https://media.test/fresh");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    clock.play();
    (env.media[0] as FakeMedia).fail(2);
    for (let i = 0; i < 12; i += 1) {
      await flushPromises();
      env.advance(500); // past the back-off between attempts (0, 1 s, 3 s)
    }
    expect(clock.state.error).toMatch(/couldn't be played/);
    // From the second failure on, a hint about bucket CORS goes to the console.
    expect(warn.mock.calls.some(([m]) => String(m).includes("CORS"))).toBe(true);
    warn.mockRestore();
    expect(clock.state.playing).toBe(false);
  });

  it("ignores an aborted load", () => {
    const { clock, getPlaybackUrl, media } = setup(timelineWithout([]));
    media[0].fail(1);
    expect(getPlaybackUrl).not.toHaveBeenCalled();
    expect(clock.state.error).toBeNull();
  });
});

describe("the player clock: listeners, controls and teardown", () => {
  it("fires onFrame every frame but coarse updates at most ~4 times a second", () => {
    const { env, clock } = setup(timelineWithout([]));
    const coarse = vi.fn();
    const frames = vi.fn();
    clock.subscribe(coarse);
    clock.onFrame(frames);
    clock.play();
    coarse.mockClear();
    env.advance(2000);
    expect(frames.mock.calls.length).toBeGreaterThan(100);
    expect(coarse.mock.calls.length).toBeLessThanOrEqual(9);
    expect(coarse.mock.calls.length).toBeGreaterThanOrEqual(6);
  });

  it("applies volume and mute to the master gain", () => {
    const { env, clock } = setup(timelineWithout([]));
    clock.play();
    clock.setVolume(0.5);
    env.advance(30);
    expect(env.graph?.master.valueAt(env.time / 1000)).toBeCloseTo(0.5);
    clock.setMuted(true);
    env.advance(30);
    expect(env.graph?.master.valueAt(env.time / 1000)).toBe(0);
    expect(clock.controls).toMatchObject({ volume: 0.5, muted: true });
  });

  it("swaps the visible video deck at the join", () => {
    const { env, clock, media } = setup(timelineWithout([[2000, 3000]]), {}, { hasVideo: true });
    expect(media[0].kind).toBe("video");
    const changes = vi.fn();
    clock.subscribeControls(changes);
    clock.play();
    env.advance(1900);
    expect(clock.controls.visibleDeck).toBe(0);
    env.advance(200);
    expect(clock.controls.visibleDeck).toBe(1);
  });

  it("plays and joins without Web Audio, through the element volume", () => {
    const { env, clock, boundaries, media } = setup(timelineWithout([[2000, 3000]]), { webAudio: false });
    clock.play();
    env.advance(2500);
    expect(boundaries[0]?.kind).toBe("crossfade");
    expect(media[1].volume).toBe(1);
    expect(media[0].volume).toBe(0);
  });

  it("releases everything on dispose", () => {
    const { env, clock, media } = setup(timelineWithout([[2000, 3000]]));
    const coarse = vi.fn();
    clock.subscribe(coarse);
    clock.play();
    env.advance(1000);
    coarse.mockClear();
    clock.dispose();
    expect(env.liveHandles()).toBe(0);
    expect(env.graph?.closed).toBe(true);
    for (const m of media) {
      expect(m.paused).toBe(true);
      expect(m.src).toBe("");
      expect(m.listenerCount()).toBe(0);
    }
    env.advance(1000);
    clock.play();
    clock.seekEdited(100);
    expect(coarse).not.toHaveBeenCalled();
  });
});

describe("the player clock: robustness", () => {
  it("a main-thread stall before a join gives a short silence, never cut audio", () => {
    const timeline = timelineWithout([[2000, 2003]]); // a 3 ms cut: word onsets either side
    const { env, clock, boundaries } = setup(timeline);
    clock.play();
    expect(advanceChecked(env, 1960, () => timeline)).toEqual([]);
    env.stall(90); // no tick from ~40 ms before the join until ~50 ms after it
    expect(advanceChecked(env, 1000, () => timeline)).toEqual([]);
    expect(boundaries.some((b) => b.toRange === 1)).toBe(true);
    expect(clock.state.playing).toBe(true);
    expect(clock.state.sourceMs).toBeGreaterThan(2800);
  });

  it("a rate change inside the commit window re-times every fade", () => {
    for (const [from, to] of [
      [1, 2],
      [2, 0.75],
      [0.75, 2],
    ] as const) {
      const timeline = timelineWithout([
        [2000, 2002],
        [4000, 4001],
      ]);
      const { env, clock } = setup(timeline);
      clock.setRate(from);
      clock.play();
      // Run up to ~12 content ms before the first join (inside the commit window), then change.
      const before = Math.round((2000 - 12) / from);
      expect(advanceChecked(env, before, () => timeline)).toEqual([]);
      clock.setRate(to);
      expect(advanceChecked(env, Math.round(4500 / to), () => timeline)).toEqual([]);
      clock.dispose();
    }
  });

  it("learns the start latency robustly: one slow first play() doesn't cause a chain of fallbacks", () => {
    let calls = 0;
    // play() calls: the standby is primed (1), the active deck starts (2), then prerolls (3...).
    const latency = () => (++calls === 3 ? 150 : 5);
    const removed: [number, number][] = Array.from({ length: 10 }, (_, i) => [1000 + i * 1000, 1000 + i * 1000 + 300] as [number, number]);
    const timeline = timelineWithout(removed);
    const { env, clock, boundaries } = setup(timeline, { startLatencyMs: latency });
    clock.play();
    expect(advanceChecked(env, 9000, () => timeline)).toEqual([]);
    const joins = boundaries.filter((b) => b.kind !== "end");
    expect(joins.length).toBeGreaterThanOrEqual(6);
    // At most the first join suffers; every later one is clean, with a sane estimate.
    for (const join of joins.slice(1)) {
      expectCleanJoin(join);
      expect(join.startLeadMs).toBeLessThanOrEqual(10);
    }
  });

  it("re-prepares a standby that started far too early instead of jumping", () => {
    // The estimate says 60 ms, the browser takes 2: every preroll starts ~58 ms early at first.
    const removed: [number, number][] = Array.from({ length: 6 }, (_, i) => [1000 + i * 1000, 1000 + i * 1000 + 300] as [number, number]);
    const timeline = timelineWithout(removed);
    const env = new FakeEnv({ durationMs: D, startLatencyMs: 2 });
    const boundaries: BoundaryEvent[] = [];
    const clock = createPlayerClock({
      media: { ...fixtureMedia({ duration_ms: D }), playback_url: "https://media.test/a" },
      timeline,
      getPlaybackUrl: () => Promise.resolve("https://media.test/b"),
      env,
      config: { startLeadMs: 60 },
      onBoundary: (e) => boundaries.push(e),
    });
    env.advance(30);
    clock.play();
    expect(advanceChecked(env, 6000, () => timeline)).toEqual([]);
    expect(boundaries.filter((b) => b.kind === "jump")).toEqual([]);
    for (const join of boundaries.filter((b) => b.kind === "crossfade")) expectCleanJoin(join);
  });

  it("a blocked play() (NotAllowedError) stops with a message, and the next play() resumes", async () => {
    const { env, clock, media } = setup(timelineWithout([]));
    env.rejectNextPlay("AbortError"); // the priming play() of the standby: ignored
    env.rejectNextPlay("NotAllowedError"); // the active deck's play()
    clock.play();
    await flushPromises();
    expect(clock.state.playing).toBe(false);
    expect(clock.state.error).toMatch(/blocked playback/);
    expect(media.every((m) => m.paused)).toBe(true);
    clock.play();
    expect(clock.state).toMatchObject({ playing: true, error: null });
    env.advance(500);
    expect(clock.state.sourceMs).toBeGreaterThan(300);
    expect(env.graph?.gains[0]?.valueAt(env.time / 1000)).toBe(1);
  });

  it("a play() rejection after dispose is ignored, and dispose leaves the clock paused", async () => {
    const { env, clock } = setup(timelineWithout([]));
    env.rejectNextPlay("AbortError");
    env.rejectNextPlay("NotAllowedError");
    clock.play();
    clock.dispose();
    await flushPromises();
    expect(clock.state.error).toBeNull();
    clock.play();
    env.advance(100);
    expect(env.liveHandles()).toBe(0);
  });

  it("stops when the AudioContext is interrupted, and starts once it runs again", () => {
    const { env, clock, media } = setup(timelineWithout([]));
    clock.play();
    env.advance(500);
    env.graph?.setState("interrupted");
    expect(clock.state.playing).toBe(false);
    expect(media.every((m) => m.paused)).toBe(true);
    const at = clock.state.sourceMs;
    clock.play(); // still interrupted: waits
    expect(clock.state.playing).toBe(true);
    expect(media[0].paused).toBe(true);
    env.graph?.setState("running");
    env.advance(300);
    expect(media[0].paused).toBe(false);
    expect(clock.state.sourceMs).toBeGreaterThan(at + 200);
  });

  it("shows buffering while the active deck waits for data, and lets the standby go meanwhile", () => {
    const timeline = timelineWithout([[2000, 2500]]);
    const { env, clock, media } = setup(timeline);
    clock.play();
    expect(advanceChecked(env, 1850, () => timeline)).toEqual([]);
    expect(media[1].paused).toBe(false); // prerolling for 2500
    media[0].starve(400);
    expect(clock.controls.buffering).toBe(true);
    expect(advanceChecked(env, 300, () => timeline)).toEqual([]);
    expect(media[1].paused).toBe(true);
    expect(advanceChecked(env, 1000, () => timeline)).toEqual([]);
    expect(clock.controls.buffering).toBe(false);
    expect(clock.state.sourceMs).toBeGreaterThan(2500);
  });

  it("stops at the media end on `ended` when the last range runs to it", () => {
    const { env, clock } = setup(timelineWithout([]), { durationMs: 1500 });
    clock.seekSource(1000);
    clock.play();
    env.advance(800);
    expect(clock.state.playing).toBe(false);
  });

  it("Play original before the duration is known waits for the metadata", () => {
    const timeline = timelineWithout([[1000, 3000]]);
    const { env, clock, boundaries } = setup(timeline, {}, { durationUnknown: true, beforeLoad: (c) => {
        c.setOriginal(true);
      },
    });
    expect(clock.controls).toMatchObject({ original: true, sourceDurationMs: D });
    clock.seekSource(1500); // inside the cut: allowed in original mode
    expect(clock.state.sourceMs).toBe(1500);
    clock.play();
    env.advance(1000);
    expect(boundaries).toHaveLength(0);
    expect(clock.state.sourceMs).toBeGreaterThan(2300);
  });
});
