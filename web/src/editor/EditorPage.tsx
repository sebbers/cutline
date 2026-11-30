/**
 * The editor: loads the transcript and the edit, then wires the shared core (store,
 * autosave, media URL refresh, playback clock, shortcuts) to the three track slots.
 * ProcessingStatus renders it in place of the processing panel once the media is ready.
 *
 * Ownership: this file, the layout and the toolbar belong to the foundation. The slots
 * (transcript/, player/, waveform/) belong to Tracks E, F and G; this page imports only
 * their index.ts. See ./README.md.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Link } from "react-router";

import { describeError } from "../api/errors";
import type { Media, Project } from "../api/types";
import { focusOnMount } from "../app/focus";
import { ExportDialog } from "../export/ExportDialog";
import { Spinner } from "../app/FullPage";
import { useServices } from "../app/services";
import { createAutosave, type Autosave } from "./core/autosave";
import type { PlaybackClock } from "./core/clock";
import { registerEditorShortcuts } from "./core/editorShortcuts";
import { formatSeconds, formatTime } from "./core/format";
import { useEditorState } from "./core/hooks";
import { createMediaUrls } from "./core/mediaUrls";
import { createShortcutRegistry, type ShortcutRegistry } from "./core/shortcuts";
import { ShortcutHelp } from "./core/ShortcutHelp";
import { createEditorStore, type EditorDoc, type EditorStore, type SaveState } from "./core/store";
import styles from "./EditorPage.module.css";
import { createPlayerClock, PlayerBar, PlayerVideo, type PreviewAspect } from "./player";
import { TranscriptView } from "./transcript";
import { Waveform, WAVEFORM_SHORTCUTS } from "./waveform";

type LoadState = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; doc: EditorDoc };

export function EditorPage({ project, media }: { project: Project; media: Media }) {
  const { api } = useServices();
  const [load, setLoad] = useState<LoadState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  // Load once per media (and per retry); later media snapshots go to the store instead.
  const mediaRef = useRef(media);
  useEffect(() => {
    mediaRef.current = media;
  });

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    Promise.all([api.getTranscript(media.id, { signal }), api.getEdit(project.id, { signal })]).then(
      ([transcript, edit]) => {
        setLoad({ status: "ready", doc: { media: mediaRef.current, transcript, edit } });
      },
      (error: unknown) => {
        if (!signal.aborted) setLoad({ status: "error", message: describeError(error) });
      },
    );
    return () => {
      controller.abort();
    };
  }, [api, media.id, project.id, attempt]);

  return (
    <section className={styles.editor} aria-label="Editor" data-slot="editor" data-media-id={media.id}>
      {load.status === "loading" && (
        <>
          <EditorHeader project={project} />
          <div className={styles.loading}>
            <Spinner label="Loading the transcript" />
          </div>
        </>
      )}
      {load.status === "error" && (
        <>
          <EditorHeader project={project} />
          <div className={`surface ${styles.loadError}`}>
            <p className="notice notice-error" role="alert">
              Couldn't load the editor: {load.message}
            </p>
            <div>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setLoad({ status: "loading" });
                  setAttempt((n) => n + 1);
                }}
              >
                Try again
              </button>
            </div>
          </div>
        </>
      )}
      {load.status === "ready" && <EditorSession project={project} doc={load.doc} liveMedia={media} />}
    </section>
  );
}

function EditorHeader({ project, children }: { project: Project; children?: ReactNode }) {
  return (
    <header className={styles.header}>
      <div className={styles.titleBlock}>
        <Link to="/" className={styles.back}>
          ← All projects
        </Link>
        <h1 ref={focusOnMount} tabIndex={-1} className={styles.title}>
          {project.title}
        </h1>
      </div>
      {children}
    </header>
  );
}

interface Runtime {
  clock: PlaybackClock;
  autosave: Autosave;
}

/** A one-value external store: the effect publishes the runtime it started, React reads it. */
function createSlot<T>() {
  let value: T | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next: T | null) => {
      value = next;
      for (const l of [...listeners]) l();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function EditorSession({ project, doc, liveMedia }: { project: Project; doc: EditorDoc; liveMedia: Media }) {
  const { api, editor } = useServices();
  const [store] = useState(() => createEditorStore(doc));
  const [registry] = useState<ShortcutRegistry>(createShortcutRegistry);
  const [slot] = useState(createSlot<Runtime>);
  const runtime = useSyncExternalStore(slot.subscribe, slot.get, slot.get);
  const [helpOpen, setHelpOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const createClock = editor?.createClock ?? createPlayerClock;
  const debounceMs = editor?.autosaveDebounceMs;

  // Everything with timers, listeners or media lives here, so StrictMode's double mount
  // and a real unmount both tear it down; the store (and its undo history) survives.
  useEffect(() => {
    const urls = createMediaUrls({ store, fetchMedia: (id) => api.getMedia(id) });
    const clock = createClock({
      media: store.getState().media,
      timeline: store.getState().timeline,
      getPlaybackUrl: () => urls.getPlaybackUrl(),
    });
    const detachClock = store.attachClock(clock);
    const autosave = createAutosave({
      store,
      projectId: project.id,
      save: (id, body, opts) => api.saveEdit(id, body, opts),
      ...(debounceMs === undefined ? {} : { debounceMs }),
    });
    const detachKeys = registry.attach(window);
    const unregister = registerEditorShortcuts({
      store,
      clock,
      registry,
      openHelp: () => {
        setHelpOpen(true);
      },
    });
    slot.set({ clock, autosave });
    return () => {
      unregister();
      detachKeys();
      void autosave.flush(); // leaving the page within the app: send what's pending
      autosave.dispose();
      detachClock();
      clock.dispose();
      urls.dispose();
      slot.set(null);
    };
  }, [store, registry, slot, api, project.id, createClock, debounceMs]);

  // A strictly newer snapshot from the live feed goes into the store. (Equal timestamps
  // would be an older copy: refreshing the URLs doesn't change updated_at.)
  useEffect(() => {
    const current = store.getState().media;
    if (liveMedia.id !== current.id || liveMedia === current) return;
    if (Date.parse(liveMedia.updated_at) > Date.parse(current.updated_at)) store.setMedia(liveMedia);
  }, [store, liveMedia]);

  if (runtime === null) {
    return (
      <div className={styles.loading}>
        <Spinner label="Starting the editor" />
      </div>
    );
  }
  const { clock, autosave } = runtime;
  return (
    <>
      <EditorHeader project={project}>
        <HeaderStatus store={store} />
        <button
          type="button"
          className="btn btn-primary btn-sm"
          aria-haspopup="dialog"
          onClick={() => {
            setExportOpen(true);
          }}
        >
          Export
        </button>
      </EditorHeader>
      <SaveNotices store={store} autosave={autosave} />
      <Toolbar
        store={store}
        onHelp={() => {
          setHelpOpen(true);
        }}
      />
      <div className={`surface ${styles.waveform}`} aria-label="Waveform" role="region">
        <Waveform store={store} clock={clock} />
      </div>
      <Main store={store} clock={clock} registry={registry} />
      <div className={`surface ${styles.player}`} role="region" aria-label="Player">
        <PlayerBar store={store} clock={clock} />
      </div>
      {exportOpen && (
        <ExportDialog
          project={project}
          store={store}
          autosave={autosave}
          registry={registry}
          onClose={() => {
            setExportOpen(false);
          }}
        />
      )}
      {helpOpen && (
        <ShortcutHelp
          registry={registry}
          extra={WAVEFORM_SHORTCUTS}
          onClose={() => {
            setHelpOpen(false);
          }}
        />
      )}
    </>
  );
}

function Main({ store, clock, registry }: { store: EditorStore; clock: PlaybackClock; registry: ShortcutRegistry }) {
  const hasVideo = useEditorState(store, (s) => s.media.has_video === true);
  const [aspect, setAspect] = useState<PreviewAspect>("16:9");
  return (
    <div className={styles.main}>
      {hasVideo && (
        <div className={styles.video}>
          <PlayerVideo store={store} clock={clock} aspect={aspect} />
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-pressed={aspect === "9:16"}
            title="A preview of the 9:16 crop (Phase 3)"
            onClick={() => {
              setAspect((a) => (a === "16:9" ? "9:16" : "16:9"));
            }}
          >
            9:16 preview
          </button>
        </div>
      )}
      <div className={`surface ${styles.transcript}`} role="region" aria-label="Transcript">
        <TranscriptView store={store} clock={clock} registry={registry} />
      </div>
    </div>
  );
}

const SAVE_LABELS: Record<SaveState["status"], string> = {
  idle: "No changes yet",
  saving: "Saving…",
  saved: "All changes saved",
  error: "Not saved",
  conflict: "Changed in another tab",
};

function HeaderStatus({ store }: { store: EditorStore }) {
  const save = useEditorState(store, (s) => s.save);
  const canUndo = useEditorState(store, (s) => s.canUndo);
  const canRedo = useEditorState(store, (s) => s.canRedo);
  const editedMs = useEditorState(store, (s) => s.timeline.total_ms);
  const originalMs = useEditorState(store, (s) => s.durationMs);
  return (
    <div className={styles.status}>
      <span className={`mono ${styles.duration}`} aria-label="Edited length versus original">
        {formatTime(editedMs)} <span className="muted">of {formatTime(originalMs)}</span>
      </span>
      <span className={styles.save} data-status={save.status} role="status" aria-live="polite">
        {SAVE_LABELS[save.status]}
      </span>
      <div className={styles.history}>
        <button
          type="button"
          className="btn btn-sm"
          disabled={!canUndo}
          onClick={() => {
            store.undo();
          }}
        >
          Undo
        </button>
        <button
          type="button"
          className="btn btn-sm"
          disabled={!canRedo}
          onClick={() => {
            store.redo();
          }}
        >
          Redo
        </button>
      </div>
    </div>
  );
}

function SaveNotices({ store, autosave }: { store: EditorStore; autosave: Autosave }) {
  const save = useEditorState(store, (s) => s.save);
  if (save.status === "conflict" && save.conflict !== null) {
    return (
      <div className={`notice notice-warning ${styles.notice}`} role="alert">
        <span>
          This project was saved in another tab or window (revision {save.conflict.revision}). Your latest changes
          aren't saved.
        </span>
        <span className={styles.noticeActions}>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              autosave.loadLatest();
            }}
          >
            Load latest
          </button>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() => {
              void autosave.keepMine();
            }}
          >
            Keep mine
          </button>
        </span>
      </div>
    );
  }
  if (save.status === "error" && save.error !== null) {
    return (
      <div className={`notice notice-error ${styles.notice}`} role="alert">
        <span>Couldn't save: {save.error}</span>
        <span className={styles.noticeActions}>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              void autosave.flush();
            }}
          >
            Retry now
          </button>
        </span>
      </div>
    );
  }
  return null;
}

const PAUSE_DEFAULT_MS = 700;

function Toolbar({ store, onHelp }: { store: EditorStore; onHelp: () => void }) {
  const hasCuts = useEditorState(store, (s) => s.cuts.length > 0);
  const [threshold, setThreshold] = useState(PAUSE_DEFAULT_MS);
  const [message, setMessage] = useState("");

  /** Run a command and say what it did, in words and seconds. */
  const run = useCallback(
    (command: () => boolean, nothing: string) => {
      const before = store.getState();
      const changed = command();
      const after = store.getState();
      if (!changed) {
        setMessage(nothing);
        return;
      }
      const saved = before.timeline.total_ms - after.timeline.total_ms;
      const words = after.cutMask.reduce((n, v) => n + v, 0) - before.cutMask.reduce((n, v) => n + v, 0);
      const parts = [
        words > 0 ? `Cut ${words} word${words === 1 ? "" : "s"}` : words < 0 ? `Restored ${-words} words` : null,
        saved > 0 ? `${formatSeconds(saved)} shorter` : saved < 0 ? `${formatSeconds(-saved)} longer` : null,
      ].filter((p) => p !== null);
      setMessage(parts.length > 0 ? `${parts.join(", ")}.` : "Done.");
    },
    [store],
  );

  const thresholdLabel = useMemo(() => formatSeconds(threshold), [threshold]);

  return (
    <div className={styles.toolbar} role="toolbar" aria-label="Edit tools">
      <button
        type="button"
        className="btn btn-sm"
        onClick={() => {
          run(() => store.cutFillers(), "No filler words found.");
        }}
      >
        Remove filler words
      </button>
      <div className={styles.pauseGroup}>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            run(() => store.cutPauses(threshold), `No pauses longer than ${thresholdLabel}.`);
          }}
        >
          Shorten pauses
        </button>
        <label className={styles.threshold}>
          <span>Longer than</span>
          <input
            type="range"
            min={200}
            max={3000}
            step={100}
            value={threshold}
            onChange={(e) => {
              setThreshold(Number(e.target.value));
            }}
            aria-label="Shorten pauses longer than"
            aria-valuetext={thresholdLabel}
          />
          <output className="mono">{thresholdLabel}</output>
        </label>
      </div>
      <button
        type="button"
        className="btn btn-sm"
        disabled={!hasCuts}
        onClick={() => {
          run(() => store.restoreAll(), "Nothing to restore.");
        }}
      >
        Restore all
      </button>
      <span className={styles.spacer} />
      <span className={`muted ${styles.message}`} role="status" aria-live="polite">
        {message}
      </span>
      <button type="button" className="btn btn-ghost btn-sm" onClick={onHelp} aria-keyshortcuts="?">
        Shortcuts <kbd>?</kbd>
      </button>
    </div>
  );
}
