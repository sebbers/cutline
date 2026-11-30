// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { makeMedia, makeProject } from "../api/testing/fakeBackend";
import { setupFakeBackend } from "../api/testing/server";
import { renderApp } from "../app/testing/renderApp";

const fake = setupFakeBackend();

afterEach(cleanup);

function step(label: string): HTMLElement {
  const steps = screen.getByRole("list", { name: "Processing steps" });
  const item = within(steps).getByText(label).closest("li");
  if (!item) throw new Error(`no step ${label}`);
  return item;
}

/** The feed opens its EventSource in an effect, which can run just after the first paint. */
async function streamCreated(sources: { created: unknown[] }) {
  await waitFor(() => {
    expect(sources.created.length).toBeGreaterThan(0);
  });
}

function media(size: number, name = "episode.mp3", type = "audio/mpeg"): File {
  return new File([new Uint8Array(size)], name, { type });
}

describe("upload on the project page", () => {
  it("uploads in parts, retries a failed part, completes, then follows processing to ready", async () => {
    const project = makeProject({ title: "Episode 7" });
    const state = fake.reset({ projects: [project], partSize: 1000 });
    state.failPart.set(2, 1);
    const { user, sources } = renderApp(`/projects/${project.id}`);

    await user.upload(await screen.findByLabelText("Choose a file"), media(3500));

    // Upload done: the status panel takes over and listens for events.
    expect(await screen.findByRole("heading", { name: "episode.mp3" })).toBeTruthy();
    const upload = [...state.uploads.values()][0];
    expect(upload?.attempts.get(2)).toBe(2);
    expect(upload?.completedWith?.map((p) => p.part_number)).toEqual([1, 2, 3, 4]);
    expect(step("Uploaded").textContent).toContain("(done)");

    const current = state.media.get(upload?.mediaId ?? "");
    if (!current) throw new Error("no media");
    await streamCreated(sources);
    act(() => {
      sources.latest.open();
      sources.latest.send({ type: "media", media: { ...current, state: "probing" } });
    });
    expect(screen.getByText("Live")).toBeTruthy();
    expect(step("Checking the file").getAttribute("aria-current")).toBe("step");

    act(() => {
      sources.latest.send({ type: "media", media: { ...current, state: "transcribing", duration_ms: 754_000 } });
    });
    expect(step("Transcribing").getAttribute("aria-current")).toBe("step");
    expect(screen.getByText("12:34", { exact: false })).toBeTruthy();

    act(() => {
      sources.latest.send({ type: "media", media: { ...current, state: "ready", duration_ms: 754_000 } });
    });
    const slot = screen.getByRole("region", { name: "Editor" });
    expect(slot.getAttribute("data-slot")).toBe("editor");
    expect(sources.latest.closed).toBe(true);
  });

  it("shows total progress while parts are in flight, and cancel stops the upload", async () => {
    const project = makeProject();
    const state = fake.reset({ projects: [project], partSize: 1000, partDelayMs: 3_000 });
    const { user } = renderApp(`/projects/${project.id}`);

    await user.upload(await screen.findByLabelText("Choose a file"), media(4000, "long-talk.mp3"));
    const bar = await screen.findByRole("progressbar", { name: "Upload progress" });
    expect(bar.getAttribute("aria-valuemax")).toBe("100");
    await waitFor(() => {
      expect([...state.uploads.values()][0]?.attempts.size).toBeGreaterThan(0);
    });

    await user.click(screen.getByRole("button", { name: "Cancel upload" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Upload of long-talk.mp3 cancelled.");
    expect(screen.getByLabelText("Choose a file")).toBeTruthy();
    const upload = [...state.uploads.values()][0];
    expect(upload?.received.size).toBe(0);
    expect(upload?.completedWith).toBeUndefined();
  });

  it("rejects a dropped file of the wrong type before calling the api", async () => {
    const project = makeProject();
    const state = fake.reset({ projects: [project] });
    renderApp(`/projects/${project.id}`);
    const zone = await screen.findByTestId("dropzone");
    fireEvent.drop(zone, { dataTransfer: { files: [media(10, "notes.pdf", "application/pdf")] } });
    expect((await screen.findByRole("alert")).textContent).toContain("isn't supported");
    expect(state.uploads.size).toBe(0);
  });

  it("starts an upload from a dropped file with an empty type but a known extension", async () => {
    const project = makeProject();
    const state = fake.reset({ projects: [project], partSize: 1000 });
    renderApp(`/projects/${project.id}`);
    const zone = await screen.findByTestId("dropzone");
    fireEvent.drop(zone, { dataTransfer: { files: [media(1200, "voice memo.m4a", "")] } });
    expect(await screen.findByRole("heading", { name: "voice memo.m4a" })).toBeTruthy();
    expect(state.media.get([...state.uploads.keys()][0] ?? "")?.mime).toBe("audio/mp4");
  });

  it("rejects a file over the size limit", async () => {
    const project = makeProject();
    const state = fake.reset({ projects: [project] });
    renderApp(`/projects/${project.id}`);
    const big = media(1, "huge.mp4", "video/mp4");
    Object.defineProperty(big, "size", { value: 600 * 1024 * 1024 });
    fireEvent.drop(await screen.findByTestId("dropzone"), { dataTransfer: { files: [big] } });
    expect((await screen.findByRole("alert")).textContent).toContain("The limit is 500 MB");
    expect(state.uploads.size).toBe(0);
  });

  it("explains when the server already has media for the project", async () => {
    const project = makeProject();
    fake.reset({ projects: [project] });
    const { user } = renderApp(`/projects/${project.id}`);
    const input = await screen.findByLabelText("Choose a file");
    project.media_id = "00000000-0000-4000-8000-aaaaaaaaaaaa"; // another tab got there first
    await user.upload(input, media(100));
    expect((await screen.findByRole("alert")).textContent).toContain("already has media");
  });
});

describe("live status fallback on the project page", () => {
  it("falls back to polling when the stream fails, then resumes SSE", async () => {
    const project = makeProject({ title: "Talk" });
    const item = makeMedia({ project_id: project.id, state: "transcribing", original_filename: "talk.mov" });
    project.media_id = item.id;
    project.media_state = item.state;
    const state = fake.reset({ projects: [project], media: new Map([[item.id, item]]) });
    const { sources } = renderApp(`/projects/${project.id}`, {
      feed: { staleMs: 30_000, pollMs: 20, reconnectMs: 150 },
    });

    expect(await screen.findByRole("heading", { name: "talk.mov" })).toBeTruthy();
    await streamCreated(sources);
    act(() => {
      sources.latest.open();
    });
    expect(screen.getByText("Live")).toBeTruthy();

    act(() => {
      sources.latest.fail();
    });
    expect(screen.getByText("Live updates paused. Checking every few seconds.")).toBeTruthy();
    await waitFor(() => {
      expect(state.calls.get("GET /v1/media/{media_id}") ?? 0).toBeGreaterThanOrEqual(3);
    });

    // A reconnect attempt opens: back to live, polling stops.
    await waitFor(() => {
      expect(sources.created).toHaveLength(2);
    });
    act(() => {
      sources.latest.open();
    });
    expect(screen.getByText("Live")).toBeTruthy();

    // While the stream was down the media became ready; the catch-up poll or an event shows it.
    state.media.set(item.id, { ...item, state: "ready" });
    act(() => {
      sources.latest.fail();
    });
    expect(await screen.findByRole("region", { name: "Editor" })).toBeTruthy();
    const calls = state.calls.get("GET /v1/media/{media_id}") ?? 0;
    await new Promise((r) => setTimeout(r, 100));
    expect(state.calls.get("GET /v1/media/{media_id}")).toBe(calls); // stopped at ready
  });

  it("shows the failure reason when processing fails", async () => {
    const project = makeProject();
    const item = makeMedia({ project_id: project.id, state: "probing" });
    project.media_id = item.id;
    fake.reset({ projects: [project], media: new Map([[item.id, item]]) });
    const { sources } = renderApp(`/projects/${project.id}`);
    await screen.findByRole("heading", { name: item.original_filename });
    await streamCreated(sources);
    act(() => {
      sources.latest.open();
      sources.latest.send({
        type: "media",
        media: { ...item, state: "failed", error: "This file has no audio track." },
      });
    });
    expect(screen.getByRole("alert").textContent).toBe("This file has no audio track.");
    expect(step("Checking the file").textContent).toContain("(failed)");
  });
});
