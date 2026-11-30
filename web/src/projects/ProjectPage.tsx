import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router";

import type { UploadCompleteResponse } from "../api/client";
import { ApiError, describeError } from "../api/errors";
import type { Media, Project } from "../api/types";
import { focusOnMount } from "../app/focus";
import { FullPageMessage, Spinner } from "../app/FullPage";
import { useServices } from "../app/services";
import { UploadArea } from "../upload/UploadArea";
import { ProcessingStatus } from "./ProcessingStatus";
import styles from "./ProjectPage.module.css";

type PageState =
  | { status: "loading" }
  | { status: "notFound" }
  | { status: "error"; message: string }
  | { status: "ready"; project: Project; media: Media | null; jobId: string | null };

/**
 * /projects/:projectId: the upload area, the processing status, or (once the media is
 * ready) the editor, which ProcessingStatus renders in place of the processing panel.
 */
export function ProjectPage() {
  const { projectId = "" } = useParams();
  const { api, abortUpload } = useServices();
  const [state, setState] = useState<PageState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    (async () => {
      const project = await api.getProject(projectId, { signal });
      const media = project.media_id ? await api.getMedia(project.media_id, { signal }) : null;
      return { project, media };
    })().then(
      ({ project, media }) => {
        setState({ status: "ready", project, media, jobId: null });
      },
      (error: unknown) => {
        if (signal.aborted) return;
        if (error instanceof ApiError && (error.status === 404 || error.status === 422)) {
          setState({ status: "notFound" });
        } else {
          setState({ status: "error", message: describeError(error) });
        }
      },
    );
    return () => {
      controller.abort();
    };
  }, [api, projectId, attempt]);

  const onUploaded = useCallback((result: UploadCompleteResponse) => {
    setState((s) => (s.status === "ready" ? { ...s, media: result.media, jobId: result.job_id } : s));
  }, []);

  // An upload left unfinished (closed tab, crash): free the project, then show the picker.
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const startOver = async (mediaId: string) => {
    setResetting(true);
    setResetError(null);
    try {
      await abortUpload(mediaId);
      setState((s) => (s.status === "ready" ? { ...s, media: null, jobId: null } : s));
    } catch (error) {
      setResetError(`Couldn't reset the upload: ${describeError(error)}`);
    } finally {
      setResetting(false);
    }
  };

  if (state.status === "loading") {
    return (
      <div className={styles.loading}>
        <Spinner label="Loading project" />
      </div>
    );
  }
  if (state.status === "notFound") {
    return (
      <FullPageMessage title="Project not found">
        It may have been deleted. <Link to="/">Back to your projects</Link>
      </FullPageMessage>
    );
  }
  if (state.status === "error") {
    return (
      <FullPageMessage
        title="Couldn't load this project"
        action={{
          label: "Try again",
          onClick: () => {
            setState({ status: "loading" });
            setAttempt((n) => n + 1);
          },
        }}
      >
        {state.message}
      </FullPageMessage>
    );
  }

  /** An upload started but never completed: found on load, or reverted by the server's backstop. */
  const unfinished = (item: Media) => (
    <section className={`surface ${styles.status}`} aria-labelledby="unfinished-heading">
      <div className={styles.fileInfo}>
        <h2 id="unfinished-heading">Upload not finished</h2>
        <p className="muted">
          An upload of {item.original_filename} was started but never completed. Start over to upload a file again.
        </p>
      </div>
      {resetError !== null && (
        <p className="notice notice-error" role="alert">
          {resetError}
        </p>
      )}
      <div>
        <button type="button" className="btn btn-primary" disabled={resetting} onClick={() => void startOver(item.id)}>
          {resetting ? "Resetting…" : "Start over"}
        </button>
      </div>
    </section>
  );

  const { project, media, jobId } = state;
  // Once the media is ready the editor replaces this header with its own.
  const header = (
    <div className={styles.header}>
      <Link to="/" className={styles.back}>
        ← All projects
      </Link>
      <h1 ref={focusOnMount} tabIndex={-1}>
        {project.title}
      </h1>
    </div>
  );
  return (
    <div className={styles.page}>
      {media === null ? (
        <>
          {header}
          <UploadArea projectId={project.id} onUploaded={onUploaded} />
        </>
      ) : media.state === "uploading" ? (
        <>
          {header}
          {unfinished(media)}
        </>
      ) : (
        <ProcessingStatus
          key={media.id}
          project={project}
          initialMedia={media}
          jobId={jobId}
          header={header}
          renderUnfinished={unfinished}
        />
      )}
    </div>
  );
}
