import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router";

import type { UploadCompleteResponse } from "../api/client";
import { ApiError, describeError } from "../api/errors";
import type { Media, Project } from "../api/types";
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
 * /projects/:projectId. Phase 1 shows the upload area or the processing status; once the
 * media is ready, ProcessingStatus renders the EditorSlot that Phase 2 fills.
 */
export function ProjectPage() {
  const { projectId = "" } = useParams();
  const { api } = useServices();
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

  const { project, media, jobId } = state;
  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <Link to="/" className={styles.back}>
          ← All projects
        </Link>
        <h1>{project.title}</h1>
      </div>

      {media === null ? (
        <UploadArea projectId={project.id} onUploaded={onUploaded} />
      ) : media.state === "uploading" ? (
        <div className="notice notice-warning" role="status">
          An upload of {media.original_filename} was started but not finished. Unfinished uploads can't be resumed
          yet, so create a new project to upload again.
        </div>
      ) : (
        <ProcessingStatus key={media.id} initialMedia={media} jobId={jobId} />
      )}
    </div>
  );
}
