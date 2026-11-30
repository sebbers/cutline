// @vitest-environment jsdom
/**
 * The export dialog inside the editor, against the MSW fake backend: the option rules,
 * flushing the edit before exporting, live progress (events, then polling), download,
 * share links and revoking.
 */
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { contractHttp, errorBody } from "../api/testing/contractHttp";
import { setExportState, exportMediaUrl } from "../api/testing/fakeExports";
import { setupFakeBackend } from "../api/testing/server";
import type { Export } from "../api/types";
import type { Services } from "../app/services";
import { renderApp } from "../app/testing/renderApp";
import { createFakeClock } from "../editor/testing/fakeClock";
import { seedEditorProject, type SeedOptions } from "../editor/testing/backend";
import { PRIVACY_NOTE, constrainOptions } from "./ExportDialog";

const fake = setupFakeBackend();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function open(seed: SeedOptions = {}, overrides: Partial<Services> = {}, debounceMs = 20) {
  const state = fake.reset();
  const seeded = seedEditorProject(state, seed);
  const editor: Services["editor"] = {
    autosaveDebounceMs: debounceMs,
    createClock: ({ timeline }) => createFakeClock({ timeline }),
  };
  const view = renderApp(`/projects/${seeded.project.id}`, {
    editor,
    feed: { pollMs: 25, reconnectMs: 60_000, staleMs: 60_000 },
    ...overrides,
  });
  return { ...view, ...seeded, state };
}

async function openDialog(user: ReturnType<typeof open>["user"]) {
  await screen.findByRole("region", { name: "Transcript" });
  await user.click(screen.getByRole("button", { name: "Export" }));
  return screen.getByRole("dialog", { name: "Export" });
}

const radio = (dialog: HTMLElement, name: string) => within(dialog).getByRole<HTMLInputElement>("radio", { name });

/** The export the fake backend created last. */
function lastExport(state: ReturnType<typeof open>["state"]): Export {
  const e = state.exports[0];
  if (e === undefined) throw new Error("no export");
  return e;
}

describe("constrainOptions", () => {
  it("drops burned-in captions and crops for audio, and forces audio without video", () => {
    expect(constrainOptions({ format: "m4a", captions: "burn_in", aspect: "9:16" }, true)).toEqual({
      format: "m4a",
      captions: "none",
      aspect: "source",
    });
    expect(constrainOptions({ format: "m4a", captions: "srt", aspect: "16:9" }, true)).toEqual({
      format: "m4a",
      captions: "srt",
      aspect: "source",
    });
    expect(constrainOptions({ format: "mp4", captions: "vtt", aspect: "16:9" }, false).format).toBe("m4a");
    expect(constrainOptions({ format: "mp4", captions: "burn_in", aspect: "9:16" }, true)).toEqual({
      format: "mp4",
      captions: "burn_in",
      aspect: "9:16",
    });
  });
});

describe("ExportDialog", () => {
  it("offers only audio for media without video", async () => {
    const { user } = open();
    const dialog = await openDialog(user);
    expect(radio(dialog, "MP4 video").disabled).toBe(true);
    expect(radio(dialog, "M4A audio").checked).toBe(true);
    expect(radio(dialog, "Burned in").disabled).toBe(true);
    expect(radio(dialog, "9:16").matches(":disabled")).toBe(true); // the Frame fieldset is disabled
    expect(within(dialog).getByText("This recording has no video, so it exports as audio.")).toBeTruthy();
    expect(within(dialog).getByText(PRIVACY_NOTE)).toBeTruthy();
  });

  it("resets the picture options when switching a video export to audio", async () => {
    const { user } = open({ media: { has_video: true, width: 1920, height: 1080 } });
    const dialog = await openDialog(user);
    expect(radio(dialog, "MP4 video").checked).toBe(true);
    await user.click(radio(dialog, "Burned in"));
    await user.click(radio(dialog, "9:16"));
    expect(radio(dialog, "Burned in").checked && radio(dialog, "9:16").checked).toBe(true);
    await user.click(radio(dialog, "M4A audio"));
    expect(radio(dialog, "No captions").checked).toBe(true);
    expect(radio(dialog, "Original").checked).toBe(true);
    expect(radio(dialog, "Burned in").disabled).toBe(true);
  });

  it("shows the edited length and revision, and closes with Escape", async () => {
    const { user } = open({ cuts: [{ kind: "words", start_word: 1, end_word: 2 }], revision: 3 });
    const dialog = await openDialog(user);
    const edited = screen.getByLabelText("Edited length versus original").textContent.split(" of ")[0] ?? "";
    expect(edited).toMatch(/^0:1\d$/);
    expect(within(dialog).getByText(edited)).toBeTruthy();
    expect(within(dialog).getByTestId("export-revision").textContent).toBe("revision 3");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("makes the editor inert while open, and pauses its shortcuts", async () => {
    const { user, container } = open();
    const dialog = await openDialog(user);
    expect(container.hasAttribute("inert")).toBe(true);
    expect(dialog.closest("[inert]")).toBeNull();
    // Space would toggle playback in the editor; behind the dialog it does nothing.
    await user.click(within(dialog).getByText("Format"));
    await user.keyboard(" ");
    expect(screen.getByRole("dialog", { name: "Export" })).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(container.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Export" }));
  });

  it("says why when the pending edit can't be saved", async () => {
    const { user, state } = open({}, {}, 60_000);
    fake.server.use(
      contractHttp("put", "/v1/projects/{project_id}/edit", ({ reply }) =>
        reply(400, errorBody("invalid_cut", "A cut does not fit the transcript")),
      ),
    );
    await screen.findByRole("region", { name: "Transcript" });
    await user.click(screen.getByRole("button", { name: "Remove filler words" }));
    const dialog = await openDialog(user);
    await user.click(within(dialog).getByRole("button", { name: "Export" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("couldn't be saved (A cut does not fit the transcript)");
    expect(alert.textContent).not.toContain("Try again in a moment");
    expect(state.exportRequests).toHaveLength(0);
  });

  it("saves pending edits before exporting, then exports the saved revision", async () => {
    // A long debounce: only the dialog's flush can have sent the save.
    const { user, state } = open({}, {}, 60_000);
    await screen.findByRole("region", { name: "Transcript" });
    await user.click(screen.getByRole("button", { name: "Remove filler words" }));
    expect(state.editSaves).toHaveLength(0);
    const dialog = await openDialog(user);
    expect(within(dialog).getByTestId("export-revision").textContent).toBe("your latest changes (saved first)");
    await user.click(within(dialog).getByRole("button", { name: "Export" }));
    await within(dialog).findByText("Waiting to render");
    expect(state.editSaves).toHaveLength(1);
    expect(state.exportRequests).toEqual([{ revision: 1, format: "m4a", captions: "none", aspect: "source" }]);
    expect(screen.getByText("All changes saved")).toBeTruthy();
  });

  it("saves the uncut edit as revision 1 when nothing was saved yet", async () => {
    const { user, state } = open();
    const dialog = await openDialog(user);
    await user.click(within(dialog).getByRole("button", { name: "Export" }));
    await within(dialog).findByText("Waiting to render");
    expect(state.editSaves).toEqual([{ base_revision: 0, base_transcript_version: 1, cuts: [] }]);
    expect(state.exportRequests[0]?.revision).toBe(1);
  });

  it("follows progress live, then downloads, shares, copies and revokes", async () => {
    const opened = vi.spyOn(window, "open").mockImplementation(() => null);
    const { user, state, sources } = open({
      media: { has_video: true, width: 1920, height: 1080 },
      cuts: [{ kind: "words", start_word: 1, end_word: 2 }],
    });
    const dialog = await openDialog(user);
    await user.click(radio(dialog, "SRT file"));
    await user.click(radio(dialog, "9:16"));
    await user.click(within(dialog).getByRole("button", { name: "Export" }));
    const item = (await within(dialog).findByText("Waiting to render")).closest("li");
    if (item === null) throw new Error("no export item");
    expect(within(item).getByText(/MP4 video · 9:16 · SRT captions/)).toBeTruthy();
    expect(state.exportRequests).toEqual([{ revision: 1, format: "mp4", captions: "srt", aspect: "9:16" }]);

    const created = lastExport(state);
    const source = sources.latest;
    expect(source.url).toBe("/v1/events");
    act(() => {
      source.open();
    });
    const rendering = setExportState(state, created.id, "rendering");
    act(() => {
      // As Track H's worker publishes it: without the job id.
      source.send({ type: "export", export: { ...rendering, job_id: null } });
      source.send({
        type: "job",
        job: {
          id: created.job_id ?? "",
          kind: "export",
          state: "running",
          attempts: 1,
          max_attempts: 3,
          progress: 0.42,
          project_id: created.project_id,
          created_at: created.created_at,
          updated_at: created.updated_at,
        },
      });
    });
    expect(within(item).getByText("Rendering 42%")).toBeTruthy();
    expect(within(item).getByRole<HTMLProgressElement>("progressbar").value).toBeCloseTo(0.42);

    const ready = setExportState(state, created.id, "ready");
    act(() => {
      source.send({ type: "export", export: ready });
    });
    expect(within(item).getByText("Ready · 1:01 · 1.9 MB")).toBeTruthy();
    expect(within(item).queryByRole("progressbar")).toBeNull();
    await waitFor(() => {
      expect(source.closed).toBe(true); // nothing in flight: the stream is closed
    });

    await user.click(within(item).getByRole("button", { name: "Download" }));
    await waitFor(() => {
      expect(opened).toHaveBeenCalledWith(exportMediaUrl(created.id, "mp4"), "_self");
    });
    await user.click(within(item).getByRole("button", { name: "Download captions (.srt)" }));
    await waitFor(() => {
      expect(opened).toHaveBeenLastCalledWith(expect.stringContaining("captions.srt"), "_self");
    });

    await user.click(within(item).getByRole("button", { name: "Create share link" }));
    const url = await within(item).findByRole<HTMLInputElement>("textbox", { name: "Share link" });
    const link = state.shareLinks[0];
    expect(url.value).toBe(link?.url);
    await user.click(within(item).getByRole("button", { name: "Copy" }));
    await waitFor(async () => {
      expect(await navigator.clipboard.readText()).toBe(link?.url);
    });
    await user.click(within(item).getByRole("button", { name: "Revoke" }));
    await within(item).findByText("Revoked");
    expect(state.shareLinks[0]?.revoked_at).not.toBeNull();
    expect(within(item).queryByRole("button", { name: "Copy" })).toBeNull();
  });

  it("polls the export when the event stream fails", async () => {
    const { user, state, sources } = open();
    const dialog = await openDialog(user);
    await user.click(within(dialog).getByRole("button", { name: "Export" }));
    await within(dialog).findByText("Waiting to render");
    act(() => {
      sources.latest.fail();
    });
    setExportState(state, lastExport(state).id, "ready");
    await within(dialog).findByText(/^Ready/);
    expect(state.calls.get("GET /v1/exports/{export_id}")).toBeGreaterThan(0);
  });

  it("lists past exports with their settings and state, and existing links", async () => {
    const { user, state, project } = open({ media: { has_video: true } });
    const base = { project_id: project.id, created_at: "2026-11-29T10:00:00Z", updated_at: "2026-11-29T10:00:00Z" };
    state.exports.push(
      { ...base, id: "e-new", revision: 2, format: "mp4", captions: "burn_in", aspect: "16:9", state: "ready",
        duration_ms: 5000, size_bytes: 300_000, created_at: "2026-11-29T11:00:00Z" },
      { ...base, id: "e-old", revision: 1, format: "m4a", captions: "vtt", aspect: "source", state: "failed",
        error: "ffmpeg exited with 1" },
    );
    state.shareLinks.push({
      id: "l-1", project_id: project.id, export_id: "e-new", revision: 2, token: "t".repeat(32),
      url: "https://cutline.test/s/tttt", created_at: base.created_at, revoked_at: null,
    });
    const dialog = await openDialog(user);
    const items = await within(dialog).findAllByRole("listitem", { name: /revision/ });
    expect(items.map((li) => li.querySelector("span")?.textContent)).toEqual([
      "MP4 video · 16:9 · burned-in captions · revision 2",
      "M4A audio · VTT captions · revision 1",
    ]);
    const [first, second] = items;
    if (first === undefined || second === undefined) throw new Error("missing items");
    expect(within(first).getByText("Ready · 0:05 · 293 KB")).toBeTruthy();
    expect(within(first).getByRole<HTMLInputElement>("textbox", { name: "Share link" }).value).toBe(
      "https://cutline.test/s/tttt",
    );
    expect(within(second).getByText("Failed")).toBeTruthy();
    expect(within(second).getByText("ffmpeg exited with 1")).toBeTruthy();
    expect(within(second).queryByRole("button", { name: "Download" })).toBeNull();
  });

  it("reuses an identical export instead of starting another", async () => {
    const { user, state } = open();
    const dialog = await openDialog(user);
    await user.click(within(dialog).getByRole("button", { name: "Export" }));
    await within(dialog).findByText("Waiting to render");
    await user.click(within(dialog).getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(state.exportRequests).toHaveLength(2);
    });
    expect(state.exports).toHaveLength(1);
    expect(within(dialog).getAllByText("Waiting to render")).toHaveLength(1);
  });

  it("shows the api's refusal", async () => {
    const { user } = open();
    fake.server.use(
      contractHttp("post", "/v1/projects/{project_id}/exports", ({ reply }) =>
        reply(409, errorBody("media_not_ready", "The media isn't ready to export yet")),
      ),
    );
    const dialog = await openDialog(user);
    await user.click(within(dialog).getByRole("button", { name: "Export" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("The media isn't ready to export yet");
  });
});
