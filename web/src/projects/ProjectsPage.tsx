import { useCallback, useEffect, useId, useRef, useState, type SubmitEvent } from "react";
import { useNavigate } from "react-router";

import { describeError } from "../api/errors";
import { focusOnMount } from "../app/focus";
import { ProjectRow } from "./ProjectRow";
import styles from "./ProjectsPage.module.css";
import { useProjects } from "./useProjects";

export const MAX_TITLE = 200;

export function ProjectsPage() {
  const { state, reload, loadMore, create, rename, remove } = useProjects();
  const navigate = useNavigate();
  const [title, setTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const createErrorId = useId();
  const listRef = useRef<HTMLUListElement>(null);
  // Where focus goes once a deleted row is gone: the next row's link, or the create field.
  const focusAfterDelete = useRef<string | null>(null);

  const items = state.status === "ready" ? state.items : null;
  useEffect(() => {
    const target = focusAfterDelete.current;
    if (target === null || items === null) return;
    focusAfterDelete.current = null;
    const link = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-project-link]") ?? [])].find(
      (el) => el.dataset.projectLink === target,
    );
    (link ?? inputRef.current)?.focus();
  }, [items]);

  const removeAndRefocus = useCallback(
    async (id: string) => {
      const list = items ?? [];
      const index = list.findIndex((p) => p.id === id);
      const next = list[index + 1] ?? list[index - 1];
      await remove(id);
      focusAfterDelete.current = next?.id ?? "create";
    },
    [items, remove],
  );

  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    const value = title.trim();
    if (value === "") {
      setCreateError("Give the project a title.");
      inputRef.current?.focus();
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const project = await create(value);
      void navigate(`/projects/${project.id}`);
    } catch (error) {
      setCreateError(describeError(error));
      setCreating(false);
      inputRef.current?.focus();
    }
  };

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <div className={styles.heading}>
          <h1 ref={focusOnMount} tabIndex={-1}>
            Projects
          </h1>
          <p className="muted">Each project holds one recording and its edit.</p>
        </div>
        <form className={styles.create} onSubmit={(e) => void submit(e)} noValidate>
          <label htmlFor={titleId} className="visually-hidden">
            New project title
          </label>
          <input
            ref={inputRef}
            id={titleId}
            className="input"
            placeholder="New project title"
            maxLength={MAX_TITLE}
            value={title}
            onChange={(e) => {
              setTitle(e.target.value);
            }}
            aria-invalid={createError !== null}
            aria-describedby={createError !== null ? createErrorId : undefined}
          />
          <button type="submit" className="btn btn-primary" disabled={creating}>
            {creating ? "Creating…" : "New project"}
          </button>
        </form>
      </div>
      {createError !== null && (
        <p id={createErrorId} className="notice notice-error" role="alert">
          {createError}
        </p>
      )}

      {state.status === "loading" && (
        <div className={styles.list} aria-busy="true">
          <p className="visually-hidden" role="status">
            Loading projects
          </p>
          {[0, 1, 2].map((i) => (
            <div key={i} className={styles.skeleton} aria-hidden="true" />
          ))}
        </div>
      )}

      {state.status === "error" && (
        <div className={`surface ${styles.empty}`} role="alert">
          <h2>Couldn't load your projects</h2>
          <p className="muted">{state.message}</p>
          <button type="button" className="btn" onClick={reload}>
            Try again
          </button>
        </div>
      )}

      {state.status === "ready" && state.items.length === 0 && (
        <div className={`surface ${styles.empty}`}>
          <div className={styles.emptyMark} aria-hidden="true" />
          <h2>No projects yet</h2>
          <p className="muted">Create a project, then upload an mp4, mov, m4a, mp3 or wav file to transcribe it.</p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              inputRef.current?.focus();
            }}
          >
            Create your first project
          </button>
        </div>
      )}

      {state.status === "ready" && state.items.length > 0 && (
        <>
          {listError !== null && (
            <p className="notice notice-error" role="alert">
              {listError}
            </p>
          )}
          <ul ref={listRef} className={styles.list} aria-label="Your projects">
            {state.items.map((project) => (
              <ProjectRow key={project.id} project={project} onRename={rename} onDelete={removeAndRefocus} />
            ))}
          </ul>
          {state.nextCursor !== null && (
            <div className={styles.more}>
              <button
                type="button"
                className="btn"
                disabled={state.loadingMore}
                onClick={() => {
                  setListError(null);
                  loadMore().catch((error: unknown) => {
                    setListError(describeError(error));
                  });
                }}
              >
                {state.loadingMore ? "Loading…" : "Show more"}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
