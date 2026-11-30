import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SaveEditResult, SaveOptions } from "../../api/client";
import { ApiError, NetworkError } from "../../api/errors";
import type { Edit, EditSaveRequest } from "../../api/types";
import { createTestStore } from "../testing/storeFactory";
import { createAutosave, type PageEvents } from "./autosave";
import type { EditorStore } from "./store";
import type { Cut } from "./types";

const words = (start: number, end: number): Cut => ({ kind: "words", start_word: start, end_word: end });

/** A fake PUT /edit with the api's revision check, answering when the test says. */
function fakeServer(projectId: string, startRevision = 0) {
  let current: Edit = {
    project_id: projectId,
    revision: startRevision,
    cuts: [],
    base_transcript_version: startRevision === 0 ? null : 1,
  };
  const requests: { body: EditSaveRequest; opts: SaveOptions | undefined }[] = [];
  let failNext: unknown[] = [];
  let hold: Promise<void> | null = null;
  const save = vi.fn(async (_id: string, body: EditSaveRequest, opts?: SaveOptions): Promise<SaveEditResult> => {
    requests.push({ body, opts });
    if (hold) await hold;
    const failure = failNext.shift();
    if (failure !== undefined) throw failure;
    if (body.base_revision !== current.revision) return { status: "conflict", current };
    current = { ...current, revision: current.revision + 1, cuts: body.cuts, base_transcript_version: 1 };
    return { status: "saved", edit: current };
  });
  return {
    save,
    requests,
    get current() {
      return current;
    },
    /** Another tab saves. */
    saveElsewhere(cuts: Cut[]) {
      current = { ...current, revision: current.revision + 1, cuts, base_transcript_version: 1 };
    },
    failWith(...errors: unknown[]) {
      failNext = errors;
    },
    /** Hold every request until the returned function is called. */
    holdRequests() {
      let release = () => {};
      hold = new Promise<void>((resolve) => {
        release = () => {
          hold = null;
          resolve();
        };
      });
      return release;
    },
  };
}

function fakePage() {
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  const page: PageEvents = {
    window: win as unknown as PageEvents["window"],
    document: doc as unknown as PageEvents["document"],
  };
  return { page, win, doc };
}

function setup(options: { revision?: number; cuts?: Cut[] } = {}) {
  const { store, media } = createTestStore({
    ...(options.cuts ? { cuts: options.cuts } : {}),
    ...(options.revision === undefined ? {} : { revision: options.revision }),
  });
  const server = fakeServer(media.project_id, options.revision ?? 0);
  const { page, win, doc } = fakePage();
  const autosave = createAutosave({ store, projectId: media.project_id, save: server.save, page, retryBaseMs: 1000 });
  return { store, server, autosave, win, doc };
}

const status = (store: EditorStore) => store.getState().save.status;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("debounced autosave", () => {
  it("saves ~800 ms after the last change, once, with the base revision and transcript version", async () => {
    const { store, server } = setup();
    expect(status(store)).toBe("idle");
    store.cutWords({ start: 1, end: 2 });
    expect(status(store)).toBe("saving");
    await vi.advanceTimersByTimeAsync(500);
    store.cutWords({ start: 4, end: 5 });
    await vi.advanceTimersByTimeAsync(700);
    expect(server.save).not.toHaveBeenCalled(); // the second change restarted the debounce
    await vi.advanceTimersByTimeAsync(100);
    expect(server.requests.map((r) => r.body)).toEqual([
      { base_revision: 0, base_transcript_version: 1, cuts: [words(1, 2), words(4, 5)] },
    ]);
    expect(store.getState().save).toMatchObject({ status: "saved", dirty: false, revision: 1 });
  });

  it("bases each save on the revision the previous one created", async () => {
    const { store, server } = setup({ revision: 7, cuts: [words(0, 1)] });
    store.cutWords({ start: 3, end: 4 });
    await vi.advanceTimersByTimeAsync(800);
    store.undo();
    await vi.advanceTimersByTimeAsync(800);
    expect(server.requests.map((r) => r.body.base_revision)).toEqual([7, 8]);
    expect(server.current.cuts).toEqual([words(0, 1)]);
    expect(store.getState().save.revision).toBe(9);
  });

  it("does not save when an undo returns to the saved cuts before the debounce", async () => {
    const { store, server } = setup();
    store.cutWords({ start: 1, end: 2 });
    store.undo();
    expect(status(store)).toBe("idle");
    await vi.advanceTimersByTimeAsync(2000);
    expect(server.save).not.toHaveBeenCalled();
  });

  it("sends changes made during a save right after it, based on the new revision", async () => {
    const { store, server } = setup();
    const release = server.holdRequests();
    store.cutWords({ start: 1, end: 2 });
    await vi.advanceTimersByTimeAsync(800);
    expect(server.save).toHaveBeenCalledTimes(1);
    store.cutWords({ start: 5, end: 6 }); // while the first save is in flight
    await vi.advanceTimersByTimeAsync(800);
    expect(server.save).toHaveBeenCalledTimes(1); // one request at a time
    release();
    await vi.advanceTimersByTimeAsync(10);
    expect(server.requests.map((r) => r.body.base_revision)).toEqual([0, 1]);
    expect(server.current.cuts).toEqual([words(1, 2), words(5, 6)]);
    expect(store.getState().save).toMatchObject({ status: "saved", dirty: false, revision: 2 });
  });
});

describe("failures", () => {
  it("retries network and 5xx failures with backoff", async () => {
    const { store, server } = setup();
    server.failWith(new NetworkError("offline"), new ApiError(503, "unavailable", "Try again"));
    store.cutWords({ start: 1, end: 2 });
    await vi.advanceTimersByTimeAsync(800);
    expect(store.getState().save).toMatchObject({ status: "error", error: "offline", dirty: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(server.save).toHaveBeenCalledTimes(2);
    expect(status(store)).toBe("error");
    await vi.advanceTimersByTimeAsync(1999);
    expect(server.save).toHaveBeenCalledTimes(2); // second backoff is 2 s
    await vi.advanceTimersByTimeAsync(1);
    expect(store.getState().save).toMatchObject({ status: "saved", error: null, revision: 1 });
  });

  it("does not retry a 400 until the next change", async () => {
    const { store, server } = setup();
    server.failWith(new ApiError(400, "invalid_cut", "The cuts do not fit"));
    store.cutWords({ start: 1, end: 2 });
    await vi.advanceTimersByTimeAsync(800);
    expect(store.getState().save).toMatchObject({ status: "error", error: "The cuts do not fit" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.save).toHaveBeenCalledTimes(1);
    store.cutWords({ start: 3, end: 4 });
    await vi.advanceTimersByTimeAsync(800);
    expect(status(store)).toBe("saved");
  });
});

describe("409 conflict", () => {
  async function conflicted() {
    const ctx = setup({ revision: 1, cuts: [words(0, 1)] });
    ctx.server.saveElsewhere([words(10, 12)]); // another tab: revision 2
    ctx.store.cutWords({ start: 3, end: 4 });
    await vi.advanceTimersByTimeAsync(800);
    return ctx;
  }

  it("never overwrites: it stops in `conflict` with the server's edit", async () => {
    const { store, server } = await conflicted();
    expect(store.getState().save.status).toBe("conflict");
    expect(store.getState().save.conflict).toMatchObject({ revision: 2, cuts: [words(10, 12)] });
    // More changes don't save while the conflict is open.
    store.cutWords({ start: 6, end: 7 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(server.save).toHaveBeenCalledTimes(1);
    expect(server.current.cuts).toEqual([words(10, 12)]);
  });

  it("Load latest replaces the local cuts with the server's (and undo can bring them back)", async () => {
    const { store, server, autosave } = await conflicted();
    autosave.loadLatest();
    expect(store.getState().cuts).toEqual([words(10, 12)]);
    expect(store.getState().save).toMatchObject({ status: "saved", dirty: false, revision: 2, conflict: null });
    await vi.advanceTimersByTimeAsync(5000);
    expect(server.save).toHaveBeenCalledTimes(1);
    // Later edits save on top of revision 2.
    store.cutWords({ start: 20, end: 21 });
    await vi.advanceTimersByTimeAsync(800);
    expect(server.requests[1]?.body).toMatchObject({ base_revision: 2, cuts: [words(10, 12), words(20, 21)] });
    store.undo();
    store.undo();
    expect(store.getState().cuts).toEqual([words(0, 1), words(3, 4)]);
  });

  it("Keep mine re-saves the local cuts on top of the server revision", async () => {
    const { store, server, autosave } = await conflicted();
    await autosave.keepMine();
    expect(server.requests[1]?.body).toEqual({
      base_revision: 2,
      base_transcript_version: 1,
      cuts: [words(0, 1), words(3, 4)],
    });
    expect(server.current).toMatchObject({ revision: 3, cuts: [words(0, 1), words(3, 4)] });
    expect(store.getState().save).toMatchObject({ status: "saved", revision: 3, conflict: null, dirty: false });
  });
});

describe("leaving the page", () => {
  it("flushes at once with keepalive on pagehide and when the page is hidden", async () => {
    const { store, server, win, doc } = setup();
    store.cutWords({ start: 1, end: 2 });
    win.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(0);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.opts).toEqual({ keepalive: true });

    store.cutWords({ start: 3, end: 4 });
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(server.requests).toHaveLength(2);
    expect(server.requests[1]?.opts).toEqual({ keepalive: true });
    // The debounce timer was cancelled: no third request.
    await vi.advanceTimersByTimeAsync(2000);
    expect(server.requests).toHaveLength(2);
  });

  it("does nothing on hide when everything is saved", async () => {
    const { server, win } = setup();
    win.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(0);
    expect(server.save).not.toHaveBeenCalled();
  });

  it("warns before unload while dirty or saving, and not otherwise", async () => {
    const { store, server, win, autosave } = setup();
    const unload = () => {
      const event = new Event("beforeunload", { cancelable: true });
      win.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(unload()).toBe(false);
    const release = server.holdRequests();
    store.cutWords({ start: 1, end: 2 });
    expect(autosave.hasUnsaved()).toBe(true);
    expect(unload()).toBe(true); // dirty (and it starts the save)
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().save.dirty).toBe(true);
    expect(unload()).toBe(true); // in flight
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(autosave.hasUnsaved()).toBe(false);
    expect(unload()).toBe(false);
  });

  it("stops listening after dispose", async () => {
    const { store, server, win, autosave } = setup();
    autosave.dispose();
    store.cutWords({ start: 1, end: 2 });
    win.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(server.save).not.toHaveBeenCalled();
  });
});
