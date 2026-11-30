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

function setup(timeline: Timeline, envOptions: FakeEnvOptions = {}, opts: { hasVideo?: boolean; url?: string | null } = {}) {
  const env = new FakeEnv({ durationMs: D, ...envOptions });
  const boundaries: BoundaryEvent[] = [];
  const getPlaybackUrl = vi.fn(() => Promise.resolve("https://media.test/fresh"));
  const url = opts.url === undefined ? "https://media.test/first" : opts.url;
  const clock = createPlayerClock({
    media: { ...fixtureMedia({ duration_ms: D, has_video: opts.hasVideo ?? false }), playback_url: url },
    timeline,
    getPlaybackUrl,
    env,
    onBoundary: (e) => boundaries.push(e),
  });
  env.advance(30); // metadata
  const media = env.media as [FakeMedia, FakeMedia];
  return { env, clock, boundaries, getPlaybackUrl, media };
}

const flushPromises = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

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
    expect(join).toMatchObject({ kind: "crossfade", fromRange: 0, toRange: 1, plannedEndMs: 5000, plannedStartMs: 6000, gapMs: 0 });
    expect(Math.abs(join.outErrorMs ?? 99)).toBeLessThanOrEqual(1);
    expect(Math.abs(join.inErrorMs ?? 99)).toBeLessThanOrEqual(1);
    // The element that was playing was never seeked to make the join.
    expect(media[0].seeks.length).toBe(seeksBefore);
    expect(media[1].seeks.length).toBeGreaterThan(0);
    expect(audible(env)).toBe(1);
    expect(media[0].paused).toBe(true); // released after its fade-out
    expect(clock.state.editedMs).toBeGreaterThan(5000);
    expect(clock.state.sourceMs).toBe(clock.state.editedMs + 1000);
  });

  it("schedules an equal-power crossfade centred on the boundary on the audio clock", () => {
    const { env, clock, boundaries } = setup(timelineWithout([[5000, 6000]]));
    clock.play();
    env.advance(5500);
    expect(boundaries).toHaveLength(1);
    const graph = env.graph;
    if (graph === null) throw new Error("no graph");
    // Find the curve events on each gain.
    const out = graph.gains[0]?.log.find((e) => e.type === "curve" && (e.values[0] ?? 0) > 0.9 && (e.values.at(-1) ?? 1) < 0.1);
    const fadeIn = graph.gains[1]?.log.find((e) => e.type === "curve" && (e.values[0] ?? 1) < 0.1);
    if (out?.type !== "curve" || fadeIn?.type !== "curve") throw new Error("no crossfade curves");
    expect(out.duration).toBeCloseTo(C.fadeMs / 1000, 6);
    expect(out.time + out.duration / 2).toBeCloseTo(fadeIn.time + fadeIn.duration / 2, 3);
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
      // The first join may come late (a short gap, or a jump) while the start latency is
      // unknown; every later one is a warm crossfade on time.
      const [first, ...rest] = joins;
      if (first?.kind === "crossfade") expect(first.gapMs).toBeLessThanOrEqual(startLatencyMs);
      else expect(first).toMatchObject({ kind: "jump", reason: "too-late" });
      for (const join of rest) {
        expect(join.kind).toBe("crossfade");
        expect(join.gapMs).toBeLessThanOrEqual(2);
        expect(Math.abs(join.inErrorMs ?? 99)).toBeLessThanOrEqual(2);
        expect(Math.abs(join.outErrorMs ?? 99)).toBeLessThanOrEqual(2);
      }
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
    // The first join (a long range ahead of it) and the last two are warm crossfades.
    expect(joins[0]?.kind).toBe("crossfade");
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
    clock.setRate(0.75);
    expect(media.every((m) => m.playbackRate === 0.75 || m.paused)).toBe(true);
    env.advance(12_000);
    const joins = boundaries.filter((b) => b.kind === "crossfade");
    expect(joins).toHaveLength(2);
    for (const join of joins) expect(Math.abs(join.inErrorMs ?? 99)).toBeLessThanOrEqual(2.5);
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
    expect(Math.abs(join?.inErrorMs ?? 99)).toBeLessThanOrEqual(2);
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
      expect(Math.abs(join.inErrorMs ?? 99)).toBeLessThanOrEqual(C.maxEarlyMs / 2 + 1);
      expect(Math.abs(join.outErrorMs ?? 99)).toBeLessThanOrEqual(C.maxEarlyMs / 2 + 1);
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
    clock.play();
    (env.media[0] as FakeMedia).fail(2);
    for (let i = 0; i < 5; i += 1) {
      await flushPromises();
      env.advance(20);
    }
    expect(clock.state.error).toMatch(/couldn't be played/);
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
