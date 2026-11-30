import { useEffect, useId, useRef, useState, type SubmitEvent, type KeyboardEvent } from "react";
import { Link } from "react-router";

import { describeError } from "../api/errors";
import type { Project } from "../api/types";
import { badgeClass, mediaStateLabel } from "./mediaState";
import styles from "./ProjectsPage.module.css";

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

export function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : dateFormat.format(date);
}

type Mode = "view" | "rename" | "confirmDelete";

interface Props {
  project: Project;
  onRename: (id: string, title: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}

export function ProjectRow({ project, onRename, onDelete }: Props) {
  const [mode, setMode] = useState<Mode>("view");
  const [draft, setDraft] = useState(project.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const renameButton = useRef<HTMLButtonElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const restoreFocus = useRef<"rename" | "delete" | null>(null);
  const inputId = useId();
  const confirmId = useId();
  const errorId = useId();
  const state = mediaStateLabel(project.media_state);

  // Move focus with the mode so keyboard users never lose their place.
  useEffect(() => {
    if (mode === "rename") inputRef.current?.select();
    if (mode === "confirmDelete") confirmButton.current?.focus();
    if (mode === "view") {
      if (restoreFocus.current === "rename") renameButton.current?.focus();
      if (restoreFocus.current === "delete") deleteButton.current?.focus();
      restoreFocus.current = null;
    }
  }, [mode]);

  const back = (focus: "rename" | "delete") => {
    restoreFocus.current = focus;
    setError(null);
    setMode("view");
  };

  const saveRename = async (event: SubmitEvent) => {
    event.preventDefault();
    const title = draft.trim();
    if (title === "") {
      setError("A title can't be empty.");
      return;
    }
    if (title === project.title) {
      back("rename");
      return;
    }
    setBusy(true);
    try {
      await onRename(project.id, title);
      back("rename");
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  const confirmDelete = async () => {
    setBusy(true);
    try {
      await onDelete(project.id);
    } catch (e) {
      setError(describeError(e));
      setBusy(false);
    }
  };

  const onEscape = (event: KeyboardEvent, focus: "rename" | "delete") => {
    if (event.key === "Escape") {
      event.preventDefault();
      back(focus);
    }
  };

  return (
    <li className={styles.row}>
      {mode === "rename" ? (
        <form className={styles.renameForm} onSubmit={(e) => void saveRename(e)} onKeyDown={(e) => {
            onEscape(e, "rename");
          }}>
          <label htmlFor={inputId} className="visually-hidden">
            Project title
          </label>
          <input
            ref={inputRef}
            id={inputId}
            className="input"
            value={draft}
            maxLength={200}
            onChange={(e) => {
              setDraft(e.target.value);
            }}
            aria-invalid={error !== null}
            aria-describedby={error !== null ? errorId : undefined}
          />
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
            Save
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              back("rename");
            }}
          >
            Cancel
          </button>
        </form>
      ) : (
        <>
          <div className={styles.rowMain}>
            <Link to={`/projects/${project.id}`} className={styles.title} data-project-link={project.id}>
              {project.title}
            </Link>
            <div className={styles.meta}>
              <span className={badgeClass(state.tone)}>{state.label}</span>
              <span className="muted">{formatDate(project.created_at)}</span>
            </div>
          </div>
          {mode === "view" ? (
            <div className={styles.actions}>
              <button
                ref={renameButton}
                type="button"
                className="btn btn-ghost btn-sm"
                aria-label={`Rename ${project.title}`}
                onClick={() => {
                  setDraft(project.title);
                  setMode("rename");
                }}
              >
                Rename
              </button>
              <button
                ref={deleteButton}
                type="button"
                className="btn btn-ghost btn-sm"
                aria-label={`Delete ${project.title}`}
                onClick={() => {
                  setMode("confirmDelete");
                }}
              >
                Delete
              </button>
            </div>
          ) : (
            <div className={styles.confirm} role="group" aria-labelledby={confirmId} onKeyDown={(e) => {
                onEscape(e, "delete");
              }}>
              <span id={confirmId} className={styles.confirmText}>
                Delete “{project.title}” and its media?
              </span>
              <button
                ref={confirmButton}
                type="button"
                className="btn btn-danger btn-sm"
                disabled={busy}
                onClick={() => void confirmDelete()}
              >
                {busy ? "Deleting…" : "Delete"}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  back("delete");
                }}
              >
                Keep
              </button>
            </div>
          )}
        </>
      )}
      {error !== null && (
        <p id={errorId} className={`notice notice-error ${styles.rowError}`} role="alert">
          {error}
        </p>
      )}
    </li>
  );
}
