// @vitest-environment jsdom
/**
 * Behaviour that depends on the integrated contract: the real abort-upload call,
 * Job.progress while transcribing, and the "completing" media state.
 */
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { createApi } from "../api/client";
import { TEST_ORIGIN } from "../api/testing/contractHttp";
import { makeJob, makeMedia, makeProject } from "../api/testing/fakeBackend";
import { setupFakeBackend } from "../api/testing/server";
import { apiAbortUpload } from "../app/services";
import { renderApp } from "../app/testing/renderApp";
import { mediaStateLabel } from "../projects/mediaState";

const fake = setupFakeBackend();

afterEach(cleanup);

function file(size: number, name = "episode.mp3"): File {
  return new File([new Uint8Array(size)], name, { type: "audio/mpeg" });
}

function step(label: string): HTMLElement {
  const steps = screen.getByRole("list", { name: "Processing steps" });
  const item = within(steps).getByText(label, { exact: false }).closest("li");
  if (!item) throw new Error(`no step ${label}`);
  return item;
}

describe("abort through DELETE /v1/media/{id}/upload", () => {
  it("cancel, Start over, then a new upload's init succeeds", async () => {
    const project = makeProject({ title: "Episode 9" });
    const state = fake.reset({ projects: [project], partSize: 1000, partDelayMs: 5_000 });
    state.partDelay.set(1, 0);
    const api = createApi({ baseUrl: TEST_ORIGIN });
    const { user } = renderApp(`/projects/${project.id}`, { api, abortUpload: apiAbortUpload(api) });

    await user.upload(await screen.findByLabelText("Choose a file"), file(4000, "first.mp3"));
    await screen.findByRole("heading", { name: "Uploading" });
    const first = [...state.uploads.values()][0]?.mediaId;
    await user.click(screen.getByRole("button", { name: "Cancel upload" }));
    await screen.findByRole("heading", { name: "Upload cancelled" });
    // The cancel itself aborted the upload on the server: the project is free again.
    await waitFor(() => {
      expect(state.calls.get("DELETE /v1/media/{media_id}/upload")).toBe(1);
    });
    expect(first !== undefined && state.media.has(first)).toBe(false);
    expect(project.media_id).toBeNull();

    // Start over aborts again; the media is already gone (404), which counts as done.
    await user.click(screen.getByRole("button", { name: "Start over" }));
    const input = await screen.findByLabelText("Choose a file");
    expect(state.calls.get("DELETE /v1/media/{media_id}/upload")).toBe(2);

    state.partDelayMs = 0;
    await user.upload(input, file(2500, "second.mp3"));
    expect(await screen.findByRole("heading", { name: "second.mp3" })).toBeTruthy();
    const second = project.media_id;
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    expect(state.uploads.get(second ?? "")?.completedWith?.map((p) => p.part_number)).toEqual([1, 2, 3]);
  });

  it("reports media_has_edits from the server", async () => {
    const project = makeProject();
    const item = makeMedia({ project_id: project.id, state: "failed", original_filename: "old.mp3" });
    project.media_id = item.id;
    const state = fake.reset({ projects: [project], media: new Map([[item.id, item]]) });
    state.mediaWithEdits.add(item.id);
    const api = createApi({ baseUrl: TEST_ORIGIN });
    await expect(apiAbortUpload(api)(item.id)).rejects.toMatchObject({ status: 409, code: "media_has_edits" });
    expect(state.media.has(item.id)).toBe(true);
  });

  it("surfaces a refused abort instead of pretending the project is free", async () => {
    const project = makeProject();
    const item = makeMedia({ project_id: project.id, state: "uploading", original_filename: "old.mp3" });
    project.media_id = item.id;
    project.media_state = "uploading";
    fake.reset({ projects: [project], media: new Map([[item.id, item]]) });
    const api = createApi({ baseUrl: TEST_ORIGIN });
    const { user } = renderApp(`/projects/${project.id}`, { api, abortUpload: apiAbortUpload(api) });
    await screen.findByRole("heading", { name: "Upload not finished" });
    item.state = "uploaded"; // another tab finished it meanwhile: the server says 409
    await user.click(screen.getByRole("button", { name: "Start over" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Couldn't reset the upload");
    expect(screen.queryByLabelText("Choose a file")).toBeNull();
  });
});

describe("transcription progress", () => {
  it("shows Job.progress as a determinate bar, and the indeterminate bar while it is null", async () => {
    const project = makeProject();
    const item = makeMedia({ project_id: project.id, state: "transcribing", duration_ms: 60_000 });
    project.media_id = item.id;
    project.media_state = "transcribing";
    fake.reset({ projects: [project], media: new Map([[item.id, item]]) });
    const { sources, container } = renderApp(`/projects/${project.id}`);
    await screen.findByRole("heading", { name: item.original_filename });
    await waitFor(() => {
      expect(sources.created.length).toBeGreaterThan(0);
    });
    const job = makeJob({ kind: "transcribe", state: "running", project_id: project.id, progress: null });
    act(() => {
      sources.latest.open();
      sources.latest.send({ type: "job", job: { ...job, updated_at: "2026-11-29T12:00:01Z" } });
    });
    expect(screen.queryByRole("progressbar", { name: "Transcription progress" })).toBeNull();
    expect(container.querySelector('[class*="indeterminate"]')).not.toBeNull();

    act(() => {
      sources.latest.send({ type: "job", job: { ...job, progress: 0.42, updated_at: "2026-11-29T12:00:02Z" } });
    });
    const bar = screen.getByRole("progressbar", { name: "Transcription progress" });
    expect(bar.getAttribute("aria-valuenow")).toBe("42");
    expect(step("Transcribing").textContent).toContain("42%");
    expect(container.querySelector('[class*="indeterminate"]')).toBeNull();

    // A ping (`event: ping`, `data: {}`) keeps the stream live and changes nothing.
    act(() => {
      sources.latest.ping();
    });
    expect(screen.getByText("Live")).toBeTruthy();
    expect(bar.getAttribute("aria-valuenow")).toBe("42");
  });
});

describe("the completing state", () => {
  it("is labelled Finishing…", () => {
    expect(mediaStateLabel("completing")).toEqual({ label: "Finishing…", tone: "progress" });
  });

  it("shows Finishing… on the project page, then follows the media to uploaded", async () => {
    const project = makeProject();
    const item = makeMedia({ project_id: project.id, state: "completing", original_filename: "talk.mp3" });
    project.media_id = item.id;
    project.media_state = "completing";
    fake.reset({ projects: [project], media: new Map([[item.id, item]]) });
    const { sources } = renderApp(`/projects/${project.id}`);
    await screen.findByRole("heading", { name: "talk.mp3" });
    expect(screen.queryByRole("heading", { name: "Upload not finished" })).toBeNull();
    expect(step("Finishing…").getAttribute("aria-current")).toBe("step");
    expect(screen.getByRole("status").textContent).toBe("Finishing…");

    await waitFor(() => {
      expect(sources.created.length).toBeGreaterThan(0);
    });
    act(() => {
      sources.latest.open();
      sources.latest.send({ type: "media", media: { ...item, state: "uploaded", updated_at: "2026-11-29T12:00:05Z" } });
    });
    expect(step("Uploaded").textContent).toContain("(done)");
  });
});

describe("a completion claim reverted by the server", () => {
  it("goes from Finishing… to Start over when the media event says uploading", async () => {
    const project = makeProject();
    const item = makeMedia({ project_id: project.id, state: "completing", original_filename: "talk.mp3" });
    project.media_id = item.id;
    project.media_state = "completing";
    const state = fake.reset({ projects: [project], media: new Map([[item.id, item]]) });
    const api = createApi({ baseUrl: TEST_ORIGIN });
    const { user, sources } = renderApp(`/projects/${project.id}`, { api, abortUpload: apiAbortUpload(api) });
    await screen.findByRole("heading", { name: "talk.mp3" });
    expect(step("Finishing…").getAttribute("aria-current")).toBe("step");

    await waitFor(() => {
      expect(sources.created.length).toBeGreaterThan(0);
    });
    item.state = "uploading"; // what the worker's backstop did to the stale claim
    act(() => {
      sources.latest.open();
      sources.latest.send({ type: "media", media: { ...item, updated_at: "2026-11-29T12:10:00Z" } });
    });
    expect(await screen.findByRole("heading", { name: "Upload not finished" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Start over" }));
    expect(await screen.findByLabelText("Choose a file")).toBeTruthy();
    expect(state.media.has(item.id)).toBe(false);
    expect(project.media_id).toBeNull();
  });
});
