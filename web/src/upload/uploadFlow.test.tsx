// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { contractHttp } from "../api/testing/contractHttp";
import { makeJob, makeMedia, makeProject } from "../api/testing/fakeBackend";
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
    const { user, sources, abortUpload } = renderApp(`/projects/${project.id}`);

    await user.upload(await screen.findByLabelText("Choose a file"), media(3500));

    // Upload done: the status panel takes over and listens for events.
    expect(await screen.findByRole("heading", { name: "episode.mp3" })).toBeTruthy();
    const upload = [...state.uploads.values()][0];
    expect(upload?.attempts.get(2)).toBe(2);
    expect(upload?.completedWith?.map((p) => p.part_number)).toEqual([1, 2, 3, 4]);
    expect(abortUpload).not.toHaveBeenCalled();
    expect(step("Uploaded").textContent).toContain("(done)");

    const current = state.media.get(upload?.mediaId ?? "");
    if (!current) throw new Error("no media");
    await streamCreated(sources);
    act(() => {
      sources.latest.open();
      sources.latest.send({ type: "media", media: { ...current, state: "probing", updated_at: "2026-11-29T12:00:01Z" } });
    });
    expect(screen.getByText("Live")).toBeTruthy();
    expect(step("Checking the file").getAttribute("aria-current")).toBe("step");

    act(() => {
      sources.latest.send({
        type: "media",
        media: { ...current, state: "transcribing", duration_ms: 754_000, updated_at: "2026-11-29T12:00:02Z" },
      });
    });
    expect(step("Transcribing").getAttribute("aria-current")).toBe("step");
    expect(screen.getByText("12:34", { exact: false })).toBeTruthy();

    act(() => {
      sources.latest.send({
        type: "media",
        media: { ...current, state: "ready", duration_ms: 754_000, updated_at: "2026-11-29T12:00:03Z" },
      });
    });
    const slot = screen.getByRole("region", { name: "Editor" });
    expect(slot.getAttribute("data-slot")).toBe("editor");
    expect(sources.latest.closed).toBe(true);
  });

  it("shows intermediate progress, and cancel leads to Start over instead of a dead-end picker", async () => {
    const project = makeProject();
    const state = fake.reset({ projects: [project], partSize: 1000, partDelayMs: 5_000 });
    state.partDelay.set(1, 0); // part 1 lands at once; parts 2–4 stay in flight
    const { user, abortUpload } = renderApp(`/projects/${project.id}`);

    await user.upload(await screen.findByLabelText("Choose a file"), media(4000, "long-talk.mp3"));
    const heading = await screen.findByRole("heading", { name: "Uploading" });
    expect(document.activeElement).toBe(heading);
    const bar = screen.getByRole("progressbar", { name: "Upload progress" });
    await waitFor(() => {
      expect(bar.getAttribute("aria-valuenow")).toBe("25");
    });
    expect(bar.getAttribute("aria-valuetext")).toBe("25%, 1000 B of 4 KB");

    await user.click(screen.getByRole("button", { name: "Cancel upload" }));
    const stopped = await screen.findByRole("heading", { name: "Upload cancelled" });
    expect(document.activeElement).toBe(stopped);
    expect(screen.getByRole("status").textContent).toBe("Upload of long-talk.mp3 cancelled.");
    expect(screen.queryByLabelText("Choose a file")).toBeNull(); // no picker that would 409
    const upload = [...state.uploads.values()][0];
    expect(upload?.completedWith).toBeUndefined();
    expect(abortUpload).toHaveBeenCalledWith(upload?.mediaId);

    await user.click(screen.getByRole("button", { name: "Start over" }));
    const input = await screen.findByLabelText("Choose a file");
    expect(abortUpload).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(input);
  });

  it("hides Cancel once complete has been sent", async () => {
    const project = makeProject();
    const state = fake.reset({ projects: [project], partSize: 1000 });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.server.use(
      contractHttp("post", "/v1/media/{media_id}/upload/complete", async ({ params, reply }) => {
        await held;
        const item = state.media.get(params.media_id);
        if (!item) return reply(404, { error: { code: "not_found", message: "x" } });
        return reply(200, { job_id: makeJob().id, media: { ...item, state: "uploaded" } });
      }),
    );
    const { user } = renderApp(`/projects/${project.id}`);
    await user.upload(await screen.findByLabelText("Choose a file"), media(1500));
    expect(await screen.findByText("Finishing…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel upload" })).toBeNull();
    release();
    expect(await screen.findByRole("heading", { name: "episode.mp3" })).toBeTruthy();
  });

  it("announces a failed upload once and offers Start over", async () => {
    const project = makeProject();
    const state = fake.reset({ projects: [project], partSize: 1000 });
    state.failPart.set(1, 10);
    const { user, abortUpload } = renderApp(`/projects/${project.id}`);
    await user.upload(await screen.findByLabelText("Choose a file"), media(1500));
    expect(await screen.findByRole("heading", { name: "Upload failed" })).toBeTruthy();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert").textContent).toContain("kept failing");
    expect(abortUpload).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Start over" })).toBeTruthy();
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
    const { user, abortUpload } = renderApp(`/projects/${project.id}`);
    const input = await screen.findByLabelText("Choose a file");
    project.media_id = "00000000-0000-4000-8000-aaaaaaaaaaaa"; // another tab got there first
    await user.upload(input, media(100));
    expect((await screen.findByRole("alert")).textContent).toContain("already has media");
    expect(abortUpload).not.toHaveBeenCalled(); // init failed: nothing of ours to abort
  });

  it("offers Start over for an upload left unfinished before a reload", async () => {
    const project = makeProject();
    const item = makeMedia({ project_id: project.id, state: "uploading", original_filename: "old.mp3" });
    project.media_id = item.id;
    project.media_state = "uploading";
    fake.reset({ projects: [project], media: new Map([[item.id, item]]) });
    const { user, abortUpload } = renderApp(`/projects/${project.id}`);
    expect(await screen.findByRole("heading", { name: "Upload not finished" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Start over" }));
    expect(await screen.findByLabelText("Choose a file")).toBeTruthy();
    expect(abortUpload).toHaveBeenCalledWith(item.id);
  });
});

describe("live status on the project page", () => {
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
    const afterOpen = state.calls.get("GET /v1/media/{media_id}") ?? 0;

    act(() => {
      sources.latest.fail();
    });
    expect(screen.getByText("Live updates paused. Checking every few seconds.")).toBeTruthy();
    await waitFor(() => {
      expect(state.calls.get("GET /v1/media/{media_id}") ?? 0).toBeGreaterThanOrEqual(afterOpen + 3);
    });

    // A reconnect attempt opens: back to live.
    const before = sources.created.length;
    await waitFor(() => {
      expect(sources.created.length).toBe(before + 1);
    });
    act(() => {
      sources.latest.open();
    });
    expect(screen.getByText("Live")).toBeTruthy();

    // The media became ready while nobody was listening; the open's catch-up poll shows it.
    state.media.set(item.id, { ...item, state: "ready", updated_at: "2026-11-29T12:00:05Z" });
    act(() => {
      sources.latest.fail();
    });
    expect(await screen.findByRole("region", { name: "Editor" })).toBeTruthy();
    expect(sources.latest.closed).toBe(true);
  });

  it("shows the failure reason without blaming a step when the failing job is unknown", async () => {
    const project = makeProject();
    const item = makeMedia({ project_id: project.id, state: "failed", error: "This file has no audio track." });
    project.media_id = item.id;
    fake.reset({ projects: [project], media: new Map([[item.id, item]]) });
    renderApp(`/projects/${project.id}`);
    await screen.findByRole("heading", { name: item.original_filename });
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert").textContent).toBe("This file has no audio track.");
    expect(step("Checking the file").textContent).not.toContain("(failed)");
    expect(step("Transcribing").textContent).not.toContain("(failed)");
  });

  it("marks the step whose job failed when it is known", async () => {
    const project = makeProject();
    const item = makeMedia({ project_id: project.id, state: "transcribing" });
    project.media_id = item.id;
    fake.reset({ projects: [project], media: new Map([[item.id, item]]) });
    const { sources } = renderApp(`/projects/${project.id}`);
    await screen.findByRole("heading", { name: item.original_filename });
    await streamCreated(sources);
    act(() => {
      sources.latest.open();
      sources.latest.send({
        type: "job",
        job: makeJob({ kind: "transcribe", state: "dead", project_id: project.id, updated_at: "2026-11-29T12:00:01Z" }),
      });
      sources.latest.send({
        type: "media",
        media: { ...item, state: "failed", error: "Transcription ran out of memory.", updated_at: "2026-11-29T12:00:01Z" },
      });
    });
    expect(screen.getByRole("alert").textContent).toBe("Transcription ran out of memory.");
    expect(step("Transcribing").textContent).toContain("(failed)");
  });
});
