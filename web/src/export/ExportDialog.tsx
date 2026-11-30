/**
 * The export dialog, opened from the editor header: choose format, captions and aspect,
 * export the current saved revision (flushing any unsaved edit first), follow the render
 * live, download it, and share it with a link that plays only the rendered file.
 *
 * Owned by Track I. EditorPage renders it with the session's store and autosave.
 */
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";

import { describeError } from "../api/errors";
import type { Export, Project, ShareLink } from "../api/types";
import { useServices } from "../app/services";
import type { Autosave } from "../editor/core/autosave";
import { formatTime } from "../editor/core/format";
import { useEditorState } from "../editor/core/hooks";
import type { ShortcutRegistry } from "../editor/core/shortcuts";
import type { EditorStore } from "../editor/core/store";
import styles from "./ExportDialog.module.css";
import { isActive } from "./exportFeed";
import {
  ASPECT_LABELS,
  CAPTION_LABELS,
  FORMAT_LABELS,
  describeSettings,
  describeState,
  type AspectRatio,
  type CaptionMode,
  type ExportFormat,
} from "./labels";
import { useExportFeed } from "./useExportFeed";

export const EXPORT_SCOPE = "export";
export const PRIVACY_NOTE =
  "Viewers see only the exported edit: never your original recording or the words you cut.";

export interface ExportOptions {
  format: ExportFormat;
  captions: CaptionMode;
  aspect: AspectRatio;
}

/** Keep the options valid: burned-in captions and crops need a picture (mp4). */
export function constrainOptions(next: ExportOptions, hasVideo: boolean): ExportOptions {
  const format: ExportFormat = hasVideo ? next.format : "m4a";
  if (format === "mp4") return { ...next, format };
  return { format, captions: next.captions === "burn_in" ? "none" : next.captions, aspect: "source" };
}

export interface ExportDialogProps {
  project: Project;
  store: EditorStore;
  autosave: Autosave;
  onClose: () => void;
  /** While open, editor shortcuts are paused (the dialog's scope is pushed). */
  registry?: ShortcutRegistry;
  /** Starts a download. Defaults to opening the URL in this tab: the file comes as an attachment, so the page stays. */
  openUrl?: (url: string) => void;
  /** Defaults to the Clipboard API. */
  copyText?: (text: string) => Promise<void>;
}

/** Why an export can't start yet; its message is shown as is. */
class ExportBlocked extends Error {
  override readonly name = "ExportBlocked";
}

const CHANGED_ELSEWHERE = "This project was changed in another tab. Choose Load latest or Keep mine, then export.";

function defaultOpenUrl(url: string): void {
  window.open(url, "_self");
}

function defaultCopyText(text: string): Promise<void> {
  return navigator.clipboard.writeText(text);
}

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]';

export function ExportDialog({
  project,
  store,
  autosave,
  onClose,
  registry,
  openUrl = defaultOpenUrl,
  copyText = defaultCopyText,
}: ExportDialogProps) {
  const { api } = useServices();
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const hasVideo = useEditorState(store, (s) => s.media.has_video === true);
  const editedMs = useEditorState(store, (s) => s.timeline.total_ms);
  const save = useEditorState(store, (s) => s.save);
  const { feed, snapshot } = useExportFeed(project.id);
  const [options, setOptions] = useState<ExportOptions>(() =>
    constrainOptions({ format: "mp4", captions: "none", aspect: "source" }, hasVideo),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [latestId, setLatestId] = useState<string | null>(null);
  const [links, setLinks] = useState<readonly ShareLink[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  // While open: editor shortcuts paused (Escape, on this scope, closes), everything behind
  // the dialog inert, focus inside; on close, focus goes back where it was.
  useEffect(() => {
    const returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const popScope = registry?.pushScope(EXPORT_SCOPE);
    const offEscape = registry?.register({
      id: "export.close",
      keys: ["Escape"],
      description: "Close the export dialog",
      group: "Export",
      scope: EXPORT_SCOPE,
      allowInInputs: true,
      run: () => {
        onCloseRef.current();
        return true;
      },
    });
    const layer = dialogRef.current?.closest("[data-export-layer]");
    const madeInert = [...document.body.children].filter(
      (el) => el !== layer && el.tagName !== "SCRIPT" && !el.hasAttribute("inert"),
    );
    for (const el of madeInert) el.setAttribute("inert", "");
    dialogRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    return () => {
      for (const el of madeInert) el.removeAttribute("inert");
      offEscape?.();
      popScope?.();
      returnTo?.focus();
    };
  }, [registry]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    Promise.all([api.listExports(project.id, { signal }), api.listShareLinks(project.id, { signal })]).then(
      ([exports, shareLinks]) => {
        feed.upsert(exports.items);
        setLinks(shareLinks.items);
      },
      (e: unknown) => {
        if (!signal.aborted) setLoadError(describeError(e));
      },
    );
    return () => {
      controller.abort();
    };
  }, [api, feed, project.id]);

  const change = (patch: Partial<ExportOptions>) => {
    setOptions((current) => constrainOptions({ ...current, ...patch }, hasVideo));
  };

  /** The revision to export: everything saved first. Revision 0 (never saved) saves the uncut edit. */
  const savedRevision = useCallback(async (): Promise<number> => {
    await autosave.flush();
    const s = store.getState();
    if (s.save.status === "conflict") {
      throw new ExportBlocked(CHANGED_ELSEWHERE);
    }
    if (s.save.status === "error") {
      // The flush itself failed: saying "try again" would be wrong if the save can't succeed.
      throw new ExportBlocked(
        `Your latest changes couldn't be saved (${s.save.error ?? "unknown error"}), so they can't be exported. ` +
          "Fix the save problem shown above the toolbar, then export.",
      );
    }
    if (s.save.dirty) throw new ExportBlocked("Your latest changes aren't saved yet. Try again in a moment.");
    if (s.save.revision > 0) return s.save.revision;
    const result = await api.saveEdit(project.id, {
      base_revision: 0,
      base_transcript_version: s.transcript.version,
      cuts: [],
    });
    if (result.status === "conflict") {
      store.sync.setSave({ status: "conflict", conflict: result.current, error: null });
      throw new ExportBlocked(CHANGED_ELSEWHERE);
    }
    store.sync.markSaved(result.edit, []);
    return result.edit.revision;
  }, [api, autosave, project.id, store]);

  const startExport = async () => {
    setBusy(true);
    setError(null);
    try {
      const revision = await savedRevision();
      const created = await api.createExport(project.id, { revision, ...options });
      feed.upsert([created]);
      setLatestId(created.id);
    } catch (e) {
      setError(e instanceof ExportBlocked ? e.message : describeError(e));
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // With a registry, Escape is the binding on the dialog's scope (registered above).
    if (event.key === "Escape" && registry === undefined) {
      event.stopPropagation();
      onCloseRef.current();
      return;
    }
    if (event.key !== "Tab") return;
    const focusable = [...(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
    const first = focusable[0];
    const last = focusable.at(-1);
    if (first === undefined || last === undefined) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const isMp4 = options.format === "mp4";
  const nextRevision = save.dirty ? "your latest changes (saved first)" : `revision ${String(Math.max(1, save.revision))}`;

  // In a layer of its own at the end of <body>, so everything else can be made inert.
  return createPortal(
    <div className={styles.backdrop} onClick={onClose} role="presentation" data-export-layer="">
      <div
        ref={dialogRef}
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => {
          e.stopPropagation();
        }}
        onKeyDown={onKeyDown}
      >
        <div className={styles.head}>
          <h2 id={titleId}>Export</h2>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
            Close
          </button>
        </div>

        <section className={styles.form} aria-label="New export">
          <fieldset className={styles.group}>
            <legend>Format</legend>
            {(["mp4", "m4a"] as const).map((format) => (
              <label key={format} className={styles.choice}>
                <input
                  type="radio"
                  name="export-format"
                  value={format}
                  checked={options.format === format}
                  disabled={format === "mp4" && !hasVideo}
                  onChange={() => {
                    change({ format });
                  }}
                />
                {FORMAT_LABELS[format]}
              </label>
            ))}
            {!hasVideo && <p className={`muted ${styles.hint}`}>This recording has no video, so it exports as audio.</p>}
          </fieldset>
          <fieldset className={styles.group}>
            <legend>Captions</legend>
            {(["none", "vtt", "srt", "burn_in"] as const).map((captions) => (
              <label key={captions} className={styles.choice}>
                <input
                  type="radio"
                  name="export-captions"
                  value={captions}
                  checked={options.captions === captions}
                  disabled={captions === "burn_in" && !isMp4}
                  onChange={() => {
                    change({ captions });
                  }}
                />
                {CAPTION_LABELS[captions]}
              </label>
            ))}
          </fieldset>
          <fieldset className={styles.group} disabled={!isMp4}>
            <legend>Frame</legend>
            {(["source", "16:9", "9:16"] as const).map((aspect) => (
              <label key={aspect} className={styles.choice}>
                <input
                  type="radio"
                  name="export-aspect"
                  value={aspect}
                  checked={options.aspect === aspect}
                  onChange={() => {
                    change({ aspect });
                  }}
                />
                {ASPECT_LABELS[aspect]}
              </label>
            ))}
            {!isMp4 && <p className={`muted ${styles.hint}`}>Only video can be cropped.</p>}
          </fieldset>
        </section>

        <div className={styles.summary}>
          <p>
            <span className="muted">Edited length</span> <span className="mono">{formatTime(editedMs)}</span>
            <span className="muted"> · Exports </span>
            <span data-testid="export-revision">{nextRevision}</span>
          </p>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => {
              void startExport();
            }}
          >
            {busy ? "Starting…" : "Export"}
          </button>
        </div>
        {error !== null && (
          <p className="notice notice-error" role="alert">
            {error}
          </p>
        )}

        <section aria-labelledby={`${titleId}-list`} className={styles.listSection}>
          <h3 id={`${titleId}-list`}>Exports</h3>
          <p className={`muted ${styles.hint}`}>{PRIVACY_NOTE}</p>
          {loadError !== null && (
            <p className="notice notice-error" role="alert">
              Couldn't load past exports: {loadError}
            </p>
          )}
          {snapshot.exports.length === 0 && loadError === null && <p className="muted">No exports yet.</p>}
          <ul className={styles.list}>
            {snapshot.exports.map((e) => (
              <ExportItem
                key={e.id}
                projectId={project.id}
                exportItem={e}
                latest={e.id === latestId}
                progress={snapshot.progress.get(e.id)}
                links={links.filter((l) => l.export_id === e.id)}
                onLinksChange={(update) => {
                  setLinks(update);
                }}
                openUrl={openUrl}
                copyText={copyText}
              />
            ))}
          </ul>
        </section>
      </div>
    </div>,
    document.body,
  );
}

interface ExportItemProps {
  projectId: string;
  exportItem: Export;
  latest: boolean;
  progress: number | undefined;
  links: readonly ShareLink[];
  onLinksChange: (update: (links: readonly ShareLink[]) => readonly ShareLink[]) => void;
  openUrl: (url: string) => void;
  copyText: (text: string) => Promise<void>;
}

function ExportItem({
  projectId,
  exportItem: e,
  latest,
  progress,
  links,
  onLinksChange,
  openUrl,
  copyText,
}: ExportItemProps) {
  const { api } = useServices();
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const labelId = useId();

  const act = async (name: string, run: () => Promise<void>) => {
    setBusy(name);
    setError(null);
    try {
      await run();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(null);
    }
  };

  const download = (which: "media" | "captions") =>
    act(which, async () => {
      const urls = await api.downloadExport(e.id);
      const url = which === "media" ? urls.media_url : urls.captions_url;
      if (url != null) openUrl(url);
    });

  const createLink = () =>
    act("share", async () => {
      const link = await api.createShareLink(projectId, e.id);
      onLinksChange((all) => [link, ...all]);
      setStatus("Share link created.");
    });

  const revoke = (link: ShareLink) =>
    act(`revoke-${link.id}`, async () => {
      const revoked = await api.revokeShareLink(link.id);
      onLinksChange((all) => all.map((l) => (l.id === revoked.id ? revoked : l)));
      setStatus("Link revoked. It no longer plays.");
    });

  const copy = (link: ShareLink) =>
    act(`copy-${link.id}`, async () => {
      await copyText(link.url);
      setStatus("Link copied.");
    });

  const sidecar = e.captions === "vtt" || e.captions === "srt" ? e.captions : null;
  return (
    <li className={styles.item} data-state={e.state} data-latest={latest || undefined} aria-labelledby={labelId}>
      <div className={styles.itemHead}>
        <span id={labelId} className={styles.itemTitle}>
          {describeSettings(e)} <span className="muted">· revision {e.revision}</span>
        </span>
        <span className={styles.state} data-state={e.state} role="status" aria-live="polite">
          {describeState(e, progress)}
        </span>
      </div>
      {isActive(e) && (
        <progress
          className={styles.progress}
          max={1}
          {...(progress === undefined ? {} : { value: progress })}
          aria-labelledby={labelId}
        />
      )}
      {e.state === "failed" && e.error != null && <p className={`muted ${styles.hint}`}>{e.error}</p>}
      {e.state === "ready" && (
        <div className={styles.actions}>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={busy !== null}
            onClick={() => void download("media")}
          >
            Download
          </button>
          {sidecar !== null && (
            <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => void download("captions")}>
              Download captions (.{sidecar})
            </button>
          )}
          <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => void createLink()}>
            Create share link
          </button>
        </div>
      )}
      {links.length > 0 && (
        <ul className={styles.links} aria-label="Share links">
          {links.map((link) => (
            <li key={link.id} className={styles.link} data-revoked={link.revoked_at != null || undefined}>
              <input
                className={`input mono ${styles.url}`}
                readOnly
                value={link.url}
                aria-label="Share link"
                onFocus={(ev) => {
                  ev.currentTarget.select();
                }}
              />
              {link.revoked_at == null ? (
                <>
                  <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => void copy(link)}>
                    Copy
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={busy !== null}
                    onClick={() => void revoke(link)}
                  >
                    Revoke
                  </button>
                </>
              ) : (
                <span className="muted">Revoked</span>
              )}
            </li>
          ))}
        </ul>
      )}
      <span className="visually-hidden" role="status" aria-live="polite">
        {status}
      </span>
      {error !== null && (
        <p className="notice notice-error" role="alert">
          {error}
        </p>
      )}
    </li>
  );
}
