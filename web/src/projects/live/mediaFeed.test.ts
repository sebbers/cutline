import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UnauthorizedError } from "../../api/errors";
import { makeJob, makeMedia } from "../../api/testing/fakeBackend";
import type { Job, Media } from "../../api/types";
import { fakeEventSources } from "./fakeEventSource";
import { MediaFeed, isFresh } from "./mediaFeed";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const T0 = "2026-11-29T12:00:00Z";
const T1 = "2026-11-29T12:00:01Z";
const T2 = "2026-11-29T12:00:02Z";

function setup(initial: Partial<Media> = { state: "uploaded" }) {
  const media = makeMedia({ updated_at: T0, ...initial });
  const job = makeJob({ project_id: media.project_id, updated_at: T0 });
  const server = { media: { ...media }, job: { ...job } };
  const sources = fakeEventSources();
  const fetchMedia = vi.fn((): Promise<Media> => Promise.resolve({ ...server.media }));
  const fetchJob = vi.fn((): Promise<Job> => Promise.resolve({ ...server.job }));
  const feed = new MediaFeed({
    mediaId: media.id,
    jobId: job.id,
    initialMedia: media,
    createEventSource: sources.factory,
    fetchMedia,
    fetchJob,
    staleMs: 30_000,
    pollMs: 3_000,
    reconnectMs: 10_000,
  });
  return { media, job, server, sources, fetchMedia, fetchJob, feed };
}

describe("isFresh", () => {
  it("rejects only snapshots older than the current one", () => {
    expect(isFresh({ updated_at: T1 }, null)).toBe(true);
    expect(isFresh({ updated_at: T1 }, { updated_at: T1 })).toBe(true);
    expect(isFresh({ updated_at: T2 }, { updated_at: T1 })).toBe(true);
    expect(isFresh({ updated_at: T0 }, { updated_at: T1 })).toBe(false);
  });
});

describe("MediaFeed over SSE", () => {
  it("applies media and job events for this media and ignores others", () => {
    const { feed, sources, media, job } = setup();
    feed.start();
    expect(sources.latest.url).toBe("/v1/events");
    sources.latest.open();
    expect(feed.getSnapshot().mode).toBe("live");

    sources.latest.send({ type: "media", media: { ...media, state: "probing", updated_at: T1 } });
    sources.latest.send({ type: "media", media: makeMedia({ state: "ready", updated_at: T2 }) }); // someone else's
    sources.latest.send({ type: "job", job: { ...job, state: "running", updated_at: T1 } });
    expect(feed.getSnapshot().media?.state).toBe("probing");
    expect(feed.getSnapshot().job?.state).toBe("running");
  });

  it("runs one catch-up poll when the stream first opens", async () => {
    const { feed, sources, server, fetchMedia } = setup();
    feed.start();
    expect(fetchMedia).not.toHaveBeenCalled();
    server.media = { ...server.media, state: "probing", updated_at: T1 }; // changed before the stream existed
    sources.latest.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMedia).toHaveBeenCalledTimes(1);
    expect(feed.getSnapshot().media?.state).toBe("probing");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchMedia).toHaveBeenCalledTimes(1); // no polling while live
  });

  it("ignores a slow poll that answers with an older snapshot than an event already applied", async () => {
    const { feed, sources, media, server, fetchMedia } = setup();
    let answer: (m: Media) => void = () => undefined;
    fetchMedia.mockImplementationOnce(
      () =>
        new Promise<Media>((resolve) => {
          answer = resolve;
        }),
    );
    feed.start();
    sources.latest.open(); // the catch-up poll starts and hangs
    sources.latest.send({ type: "media", media: { ...media, state: "transcribing", updated_at: T2 } });
    answer({ ...server.media, state: "probing", updated_at: T1 }); // the poll read the row earlier
    await vi.advanceTimersByTimeAsync(0);
    expect(feed.getSnapshot().media?.state).toBe("transcribing");
  });

  it("ignores an older event that arrives after a newer one", () => {
    const { feed, sources, media, job } = setup();
    feed.start();
    sources.latest.open();
    sources.latest.send({ type: "media", media: { ...media, state: "transcribing", updated_at: T2 } });
    sources.latest.send({ type: "media", media: { ...media, state: "probing", updated_at: T1 } });
    sources.latest.send({ type: "job", job: { ...job, state: "succeeded", updated_at: T2 } });
    sources.latest.send({ type: "job", job: { ...job, state: "running", updated_at: T1 } });
    expect(feed.getSnapshot().media?.state).toBe("transcribing");
    expect(feed.getSnapshot().job?.state).toBe("succeeded");
  });

  it("follows probe and transcribe jobs for the project, and nothing else", () => {
    const { feed, sources, media } = setup();
    feed.start();
    sources.latest.open();
    const transcribe = makeJob({ kind: "transcribe", state: "running", project_id: media.project_id, updated_at: T1 });
    sources.latest.send({ type: "job", job: transcribe });
    const peaks = makeJob({ kind: "peaks", state: "dead", project_id: media.project_id, updated_at: T2 });
    sources.latest.send({ type: "job", job: peaks });
    expect(feed.getSnapshot().job?.kind).toBe("transcribe");
  });

  it("notifies subscribers and stops once the media is ready", () => {
    const { feed, sources, media } = setup();
    const listener = vi.fn();
    feed.subscribe(listener);
    feed.start();
    sources.latest.open();
    sources.latest.send({ type: "media", media: { ...media, state: "ready", updated_at: T1 } });
    expect(listener).toHaveBeenCalled();
    expect(feed.getSnapshot().mode).toBe("stopped");
    expect(sources.latest.closed).toBe(true);
  });

  it("does not connect at all for media that is already ready", () => {
    const { feed, sources } = setup({ state: "ready" });
    feed.start();
    expect(sources.created).toHaveLength(0);
    expect(feed.getSnapshot().mode).toBe("stopped");
  });
});

describe("MediaFeed liveness", () => {
  it("never falls back on a quiet but healthy stream that sends pings", async () => {
    const { feed, sources, fetchMedia } = setup();
    feed.start();
    sources.latest.open();
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 20; i += 1) {
      await vi.advanceTimersByTimeAsync(15_000);
      sources.latest.ping();
    }
    expect(feed.getSnapshot().mode).toBe("live");
    expect(sources.created).toHaveLength(1);
    expect(fetchMedia).toHaveBeenCalledTimes(1); // only the first-open catch-up
  });

  it("falls back when nothing at all (not even a ping) arrives for 30 s", async () => {
    const { feed, sources, fetchMedia } = setup();
    feed.start();
    sources.latest.open();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(20_000);
    sources.latest.ping();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(feed.getSnapshot().mode).toBe("live");

    await vi.advanceTimersByTimeAsync(1_000);
    expect(feed.getSnapshot().mode).toBe("polling");
    expect(sources.created[0]?.closed).toBe(true);
    expect(fetchMedia).toHaveBeenCalledTimes(2);
  });
});

describe("MediaFeed fallback to polling", () => {
  it("polls when the stream errors, then resumes SSE with one catch-up poll", async () => {
    const { feed, sources, server, fetchMedia, fetchJob } = setup();
    feed.start();
    sources.latest.fail();
    expect(sources.latest.closed).toBe(true);
    expect(feed.getSnapshot().mode).toBe("polling");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMedia).toHaveBeenCalledTimes(1);
    expect(fetchJob).toHaveBeenCalledTimes(1);

    server.media = { ...server.media, state: "transcribing", updated_at: T1 };
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fetchMedia).toHaveBeenCalledTimes(2);
    expect(feed.getSnapshot().media?.state).toBe("transcribing");

    await vi.advanceTimersByTimeAsync(7_000); // reconnectMs: a new stream is tried
    expect(sources.created).toHaveLength(2);
    const before = fetchMedia.mock.calls.length;
    sources.latest.open();
    expect(feed.getSnapshot().mode).toBe("live");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMedia.mock.calls.length).toBe(before + 1);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(fetchMedia.mock.calls.length).toBe(before + 1);
  });

  it("keeps the media update when the job fetch fails", async () => {
    const { feed, sources, server, fetchJob } = setup();
    fetchJob.mockRejectedValue(new Error("job endpoint down"));
    feed.start();
    server.media = { ...server.media, state: "transcribing", updated_at: T1 };
    sources.latest.fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(feed.getSnapshot().media?.state).toBe("transcribing");
    expect(feed.getSnapshot().error).not.toBeNull();
  });

  it("keeps polling while reconnect attempts fail, and stops at a terminal state", async () => {
    const { feed, sources, server, fetchMedia } = setup();
    feed.start();
    sources.latest.fail();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sources.created).toHaveLength(2);
    sources.latest.fail();
    expect(feed.getSnapshot().mode).toBe("polling");
    const calls = fetchMedia.mock.calls.length;
    expect(calls).toBeGreaterThanOrEqual(4);

    server.media = { ...server.media, state: "failed", error: "Not a media file", updated_at: T1 };
    await vi.advanceTimersByTimeAsync(3_000);
    expect(feed.getSnapshot().media?.error).toBe("Not a media file");
    expect(feed.getSnapshot().mode).toBe("stopped");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMedia.mock.calls.length).toBe(calls + 1);
    expect(sources.created).toHaveLength(2);
  });

  it("reports a polling error and clears it on the next success", async () => {
    const { feed, sources, fetchMedia } = setup();
    fetchMedia.mockRejectedValueOnce(new Error("boom"));
    feed.start();
    sources.latest.fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(feed.getSnapshot().error).not.toBeNull();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(feed.getSnapshot().error).toBeNull();
  });

  it("stops on a 401 while polling", async () => {
    const { feed, sources, fetchMedia } = setup();
    fetchMedia.mockRejectedValue(new UnauthorizedError(401, "unauthorized", "Sign in"));
    feed.start();
    sources.latest.fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(feed.getSnapshot().mode).toBe("stopped");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMedia).toHaveBeenCalledTimes(1);
  });

  it("stop() closes the stream and cancels every timer", async () => {
    const { feed, sources, fetchMedia } = setup();
    feed.start();
    sources.latest.fail();
    feed.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sources.created).toHaveLength(1);
    expect(fetchMedia.mock.calls.length).toBeLessThanOrEqual(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
