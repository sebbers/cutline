import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UnauthorizedError } from "../../api/errors";
import { makeJob, makeMedia } from "../../api/testing/fakeBackend";
import type { Job, Media } from "../../api/types";
import { fakeEventSources } from "./fakeEventSource";
import { MediaFeed } from "./mediaFeed";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function setup(initial: Partial<Media> = { state: "uploaded" }) {
  const media = makeMedia(initial);
  const job = makeJob({ project_id: media.project_id });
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

describe("MediaFeed over SSE", () => {
  it("applies media and job events for this media and ignores others", () => {
    const { feed, sources, media, job } = setup();
    feed.start();
    expect(sources.latest.url).toBe("/v1/events");
    sources.latest.open();
    expect(feed.getSnapshot().mode).toBe("live");

    sources.latest.send({ type: "media", media: { ...media, state: "probing" } });
    sources.latest.send({ type: "media", media: makeMedia({ state: "ready" }) }); // someone else's
    sources.latest.send({ type: "job", job: { ...job, state: "running" } });
    expect(feed.getSnapshot().media?.state).toBe("probing");
    expect(feed.getSnapshot().job?.state).toBe("running");
  });

  it("follows a new job for the same project (probe → transcribe)", () => {
    const { feed, sources, media } = setup();
    feed.start();
    sources.latest.open();
    const transcribe = makeJob({ kind: "transcribe", state: "running", project_id: media.project_id });
    sources.latest.send({ type: "job", job: transcribe });
    expect(feed.getSnapshot().job?.kind).toBe("transcribe");
  });

  it("notifies subscribers and stops once the media is ready", () => {
    const { feed, sources, media } = setup();
    const listener = vi.fn();
    feed.subscribe(listener);
    feed.start();
    sources.latest.open();
    sources.latest.send({ type: "media", media: { ...media, state: "ready" } });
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

describe("MediaFeed fallback to polling", () => {
  it("polls when the stream errors, then resumes SSE and stops polling", async () => {
    const { feed, sources, server, fetchMedia, fetchJob } = setup();
    feed.start();
    sources.latest.open();
    server.media.state = "probing";
    sources.latest.fail();
    const first = sources.latest;
    expect(first.closed).toBe(true);
    expect(feed.getSnapshot().mode).toBe("polling");

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMedia).toHaveBeenCalledTimes(1);
    expect(fetchJob).toHaveBeenCalledTimes(1);
    expect(feed.getSnapshot().media?.state).toBe("probing");

    server.media.state = "transcribing";
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fetchMedia).toHaveBeenCalledTimes(2);
    expect(feed.getSnapshot().media?.state).toBe("transcribing");

    // After reconnectMs a new stream is tried; when it opens, polling stops after one catch-up.
    await vi.advanceTimersByTimeAsync(7_000);
    expect(sources.created).toHaveLength(2);
    const callsBeforeOpen = fetchMedia.mock.calls.length;
    sources.latest.open();
    expect(feed.getSnapshot().mode).toBe("live");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMedia.mock.calls.length).toBe(callsBeforeOpen + 1);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(fetchMedia.mock.calls.length).toBe(callsBeforeOpen + 1);
  });

  it("falls back when no event arrives for 30 s, and each event resets the clock", async () => {
    const { feed, sources, media, fetchMedia } = setup();
    feed.start();
    sources.latest.open();
    await vi.advanceTimersByTimeAsync(20_000);
    sources.latest.send({ type: "media", media: { ...media, state: "probing" } });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(feed.getSnapshot().mode).toBe("live");
    expect(fetchMedia).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(feed.getSnapshot().mode).toBe("polling");
    expect(sources.created[0]?.closed).toBe(true);
    expect(fetchMedia).toHaveBeenCalledTimes(1);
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

    server.media.state = "failed";
    server.media.error = "Not a media file";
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
