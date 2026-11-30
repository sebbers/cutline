import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UnauthorizedError } from "../api/errors";
import type { Export, Job } from "../api/types";
import { fakeEventSources } from "../projects/live/fakeEventSource";
import { ExportFeed } from "./exportFeed";

const P = "project-1";

function exp(overrides: Partial<Export> = {}): Export {
  return {
    id: "e1",
    project_id: P,
    revision: 1,
    format: "mp4",
    captions: "none",
    aspect: "source",
    state: "queued",
    job_id: "j1",
    created_at: "2026-11-30T10:00:00Z",
    updated_at: "2026-11-30T10:00:00Z",
    ...overrides,
  };
}

function job(overrides: Partial<Job> = {}): Job {
  return {
    id: "j1",
    kind: "export",
    state: "running",
    attempts: 1,
    max_attempts: 3,
    project_id: P,
    created_at: "2026-11-30T10:00:00Z",
    updated_at: "2026-11-30T10:00:01Z",
    ...overrides,
  };
}

/** By default a fetch never answers, so only the events drive the feed. */
function setup(
  fetchExport = vi.fn<(id: string, signal: AbortSignal) => Promise<Export>>(() => new Promise<Export>(() => undefined)),
) {
  const sources = fakeEventSources();
  const feed = new ExportFeed({
    projectId: P,
    createEventSource: sources.factory,
    fetchExport,
    pollMs: 100,
    reconnectMs: 1000,
    staleMs: 5000,
  });
  feed.start();
  return { feed, sources, fetchExport };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("ExportFeed", () => {
  it("opens the stream only while something renders, and closes it when done", () => {
    const { feed, sources } = setup();
    feed.upsert([exp({ state: "ready" })]);
    expect(sources.created).toHaveLength(0);
    expect(feed.getSnapshot().mode).toBe("idle");

    feed.upsert([exp({ id: "e2", job_id: "j2", created_at: "2026-11-30T11:00:00Z" })]);
    expect(sources.created).toHaveLength(1);
    sources.latest.open();
    expect(feed.getSnapshot().mode).toBe("live");
    expect(feed.getSnapshot().exports.map((e) => e.id)).toEqual(["e2", "e1"]); // newest first

    sources.latest.send({
      type: "export",
      export: exp({ id: "e2", job_id: "j2", state: "ready", updated_at: "2026-11-30T11:00:05Z" }),
    });
    expect(sources.latest.closed).toBe(true);
    expect(feed.getSnapshot().mode).toBe("idle");
  });

  it("tracks the render job's progress and ignores stale or foreign updates", () => {
    const { feed, sources } = setup();
    feed.upsert([exp()]);
    sources.latest.open();
    sources.latest.send({ type: "job", job: job({ progress: 0.5 }) });
    sources.latest.send({ type: "job", job: job({ id: "other", progress: 0.9 }) });
    expect(feed.getSnapshot().progress.get("e1")).toBe(0.5);

    sources.latest.send({ type: "export", export: exp({ state: "rendering", updated_at: "2026-11-30T10:00:05Z" }) });
    sources.latest.send({ type: "export", export: exp({ state: "queued", updated_at: "2026-11-30T10:00:01Z" }) });
    sources.latest.send({ type: "export", export: exp({ id: "x", project_id: "elsewhere" }) });
    expect(feed.getSnapshot().exports.map((e) => [e.id, e.state])).toEqual([["e1", "rendering"]]);

    sources.latest.send({ type: "export", export: exp({ state: "ready", updated_at: "2026-11-30T10:00:09Z" }) });
    expect(feed.getSnapshot().progress.has("e1")).toBe(false);
  });

  it("keeps the known job_id when an export event has none, so progress still shows", () => {
    const { feed, sources } = setup();
    feed.upsert([exp()]);
    sources.latest.open();
    sources.latest.send({
      type: "export",
      export: exp({ state: "rendering", job_id: null, updated_at: "2026-11-30T10:00:05Z" }),
    });
    expect(feed.getSnapshot().exports[0]?.job_id).toBe("j1");
    sources.latest.send({ type: "job", job: job({ progress: 0.25 }) });
    expect(feed.getSnapshot().progress.get("e1")).toBe(0.25);
  });

  it("polls until the stream opens, and when it fails, then reconnects", async () => {
    const fetchExport = vi.fn((id: string) => Promise.resolve(exp({ id, state: "rendering", updated_at: "2026-11-30T10:00:02Z" })));
    const { feed, sources } = setup(fetchExport);
    feed.upsert([exp()]);
    expect(feed.getSnapshot().mode).toBe("polling");
    await vi.advanceTimersByTimeAsync(100);
    expect(fetchExport).toHaveBeenCalledTimes(1);
    expect(feed.getSnapshot().exports[0]?.state).toBe("rendering");

    sources.latest.open();
    expect(feed.getSnapshot().mode).toBe("live");
    await vi.advanceTimersByTimeAsync(0); // the catch-up poll on open
    const calls = fetchExport.mock.calls.length;
    await vi.advanceTimersByTimeAsync(500);
    expect(fetchExport.mock.calls.length).toBe(calls); // no polling while live

    sources.latest.fail();
    expect(feed.getSnapshot().mode).toBe("polling");
    await vi.advanceTimersByTimeAsync(300);
    expect(fetchExport.mock.calls.length).toBeGreaterThan(calls);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sources.created).toHaveLength(2); // reconnected
  });

  it("refetches the export when its job finishes", async () => {
    const fetchExport = vi
      .fn<(id: string, signal: AbortSignal) => Promise<Export>>()
      .mockResolvedValueOnce(exp({ state: "rendering" }))
      .mockResolvedValue(exp({ state: "failed", error: "boom", updated_at: "2026-11-30T10:01:00Z" }));
    const { feed, sources } = setup(fetchExport);
    feed.upsert([exp({ state: "rendering" })]);
    sources.latest.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(feed.getSnapshot().exports[0]?.state).toBe("rendering");
    sources.latest.send({ type: "job", job: job({ state: "dead" }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(feed.getSnapshot().exports[0]?.state).toBe("failed");
  });

  it("stops on a 401 while polling", async () => {
    const fetchExport = vi.fn(() => Promise.reject(new UnauthorizedError(401, "unauthorized", "Signed out")));
    const { feed, sources } = setup(fetchExport);
    feed.upsert([exp()]);
    await vi.advanceTimersByTimeAsync(100);
    expect(feed.getSnapshot().mode).toBe("idle");
    expect(sources.latest.closed).toBe(true);
  });
});
