/**
 * Autosave: sends the cuts to PUT /v1/projects/{id}/edit about `debounceMs` after the last
 * change, with `base_revision` and `base_transcript_version` (C6).
 *
 * - One request at a time. Changes made while a save is in flight are sent right after it.
 * - A 409 means another tab saved first. Nothing is overwritten: the store goes to
 *   `conflict` with the server's edit until the user picks `loadLatest()` (take the
 *   server's cuts; undo brings the local ones back) or `keepMine()` (save the local cuts
 *   on top of the server's revision).
 * - Network and 5xx failures go to `error` and retry with backoff; any new change retries
 *   too. A 4xx other than 409 (the cuts don't fit the transcript, signed out) is not
 *   retried until the next change.
 * - `pagehide`, and `visibilitychange` to hidden, flush at once with `keepalive` so the
 *   request survives the page. `beforeunload` warns while there are unsaved changes.
 */
import type { SaveEditResult, SaveOptions } from "../../api/client";
import { ApiError, describeError, NetworkError } from "../../api/errors";
import type { EditSaveRequest } from "../../api/types";
import type { EditorState, EditorStore } from "./store";

export const AUTOSAVE_DEBOUNCE_MS = 800;
const RETRY_BASE_MS = 2000;
const RETRY_MAX_MS = 30_000;

export type SaveEdit = (projectId: string, body: EditSaveRequest, opts?: SaveOptions) => Promise<SaveEditResult>;

/** The page events autosave listens to; `window` and `document` in the browser. */
export interface PageEvents {
  window: Pick<Window, "addEventListener" | "removeEventListener">;
  document: Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState">;
}

export interface AutosaveOptions {
  store: EditorStore;
  projectId: string;
  save: SaveEdit;
  debounceMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  /** Defaults to the real window and document. Pass null to listen to nothing (tests). */
  page?: PageEvents | null;
}

export interface Autosave {
  /** Save now if there is anything to save; resolves when the server has answered. */
  flush: (opts?: { keepalive?: boolean }) => Promise<void>;
  /** Conflict: replace the local cuts with the server's edit. */
  loadLatest: () => void;
  /** Conflict: save the local cuts on top of the server's revision. */
  keepMine: () => Promise<void>;
  /** True while there are changes the server doesn't have, or a save is in flight. */
  hasUnsaved: () => boolean;
  /** Stop listening and cancel timers. An in-flight request still finishes. */
  dispose: () => void;
}

function retryable(error: unknown): boolean {
  if (error instanceof NetworkError) return true;
  if (error instanceof ApiError) return error.status >= 500 || error.status === 429;
  return true;
}

export function createAutosave(options: AutosaveOptions): Autosave {
  const { store, projectId, save } = options;
  const debounceMs = options.debounceMs ?? AUTOSAVE_DEBOUNCE_MS;
  const retryBaseMs = options.retryBaseMs ?? RETRY_BASE_MS;
  const retryMaxMs = options.retryMaxMs ?? RETRY_MAX_MS;
  const page: PageEvents | null =
    options.page === undefined ? (typeof window === "undefined" ? null : { window, document }) : options.page;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;
  let failures = 0;
  let disposed = false;
  let lastCuts = store.getState().cuts;
  /** Whether anything was ever saved or loaded at a revision, for idle vs saved. */
  const restingStatus = (s: EditorState) => (s.save.revision > 0 ? "saved" : "idle");

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const schedule = (ms: number) => {
    clearTimer();
    if (disposed) return;
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, ms);
  };

  async function send(keepalive: boolean): Promise<void> {
    const s = store.getState();
    if (!s.save.dirty || s.save.status === "conflict") return;
    const cuts = s.cuts;
    const body: EditSaveRequest = {
      base_revision: s.save.revision,
      base_transcript_version: s.transcript.version,
      cuts: [...cuts],
    };
    store.sync.setSave({ status: "saving", error: null });
    let result: SaveEditResult;
    try {
      result = await save(projectId, body, keepalive ? { keepalive: true } : {});
    } catch (error) {
      if (retryable(error)) {
        failures += 1;
        store.sync.setSave({ status: "error", error: describeError(error) });
        schedule(Math.min(retryMaxMs, retryBaseMs * 2 ** (failures - 1)));
      } else {
        store.sync.setSave({ status: "error", error: describeError(error) });
      }
      return;
    }
    failures = 0;
    if (result.status === "conflict") {
      clearTimer();
      store.sync.setSave({ status: "conflict", conflict: result.current, error: null });
      return;
    }
    store.sync.markSaved(result.edit, cuts);
  }

  function run(keepalive = false): Promise<void> {
    if (inFlight !== null) {
      // Send whatever changed once the current request is answered.
      return inFlight.then(() => run(keepalive));
    }
    clearTimer();
    const request = send(keepalive).finally(() => {
      inFlight = null;
      const s = store.getState();
      // Changes made during the request: their debounce may already have passed.
      if (!disposed && s.save.dirty && s.save.status === "saving" && timer === null) schedule(0);
    });
    inFlight = request;
    return request;
  }

  const unsubscribe = store.subscribe(() => {
    const s = store.getState();
    if (s.cuts === lastCuts) return;
    lastCuts = s.cuts;
    if (s.save.status === "conflict") return;
    if (s.save.dirty) {
      if (s.save.status !== "saving") store.sync.setSave({ status: "saving" });
      failures = 0;
      schedule(debounceMs);
    } else if (inFlight === null) {
      // Back to what the server has (undo to the saved state): nothing to send.
      clearTimer();
      if (s.save.status === "saving" || s.save.status === "error") {
        store.sync.setSave({ status: restingStatus(s), error: null });
      }
    }
  });

  const flushNow = () => {
    void run(true);
  };
  const onVisibility = () => {
    if (page?.document.visibilityState === "hidden") flushNow();
  };
  const onBeforeUnload = (event: BeforeUnloadEvent) => {
    if (!hasUnsaved()) return;
    // Starts the save too, in case the user stays.
    flushNow();
    // preventDefault is the standard way to ask the browser to confirm leaving.
    event.preventDefault();
  };
  page?.window.addEventListener("pagehide", flushNow);
  page?.window.addEventListener("beforeunload", onBeforeUnload);
  page?.document.addEventListener("visibilitychange", onVisibility);

  function hasUnsaved(): boolean {
    return inFlight !== null || store.getState().save.dirty;
  }

  return {
    flush: (opts) => run(opts?.keepalive === true),
    loadLatest() {
      const conflict = store.getState().save.conflict;
      if (conflict === null) return;
      clearTimer();
      store.sync.loadServerEdit(conflict);
      lastCuts = store.getState().cuts;
    },
    keepMine() {
      const conflict = store.getState().save.conflict;
      if (conflict === null) return Promise.resolve();
      store.sync.rebase(conflict.revision);
      return run();
    },
    hasUnsaved,
    dispose() {
      disposed = true;
      clearTimer();
      unsubscribe();
      page?.window.removeEventListener("pagehide", flushNow);
      page?.window.removeEventListener("beforeunload", onBeforeUnload);
      page?.document.removeEventListener("visibilitychange", onVisibility);
    },
  };
}
