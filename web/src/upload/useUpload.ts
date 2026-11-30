import { useCallback, useEffect, useRef, useState } from "react";

import type { UploadCompleteResponse } from "../api/client";
import { ApiError, describeError } from "../api/errors";
import { useServices } from "../app/services";
import { checkFile } from "./fileCheck";
import { isAbortError } from "./plan";
import { PartUploadError } from "./putPart";
import { uploadMedia, type UploadProgress } from "./uploadMedia";

export type UploadState =
  | { phase: "idle"; error: string | null }
  | { phase: "uploading"; fileName: string; progress: UploadProgress; retries: number; completing: boolean }
  /** Cancelled or failed. The only way on is "Start over", which frees the project first. */
  | {
      phase: "stopped";
      fileName: string;
      mediaId: string | null;
      cancelled: boolean;
      message: string;
      startingOver: boolean;
    };

function uploadErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.status === 409) {
    return "This project already has media, or its upload is no longer open. Reload the page to see its state.";
  }
  if (error instanceof PartUploadError) {
    return error.retryable
      ? "The upload kept failing. Check your connection and try again."
      : "The storage server rejected the upload.";
  }
  return describeError(error);
}

export function useUpload(projectId: string, onUploaded: (result: UploadCompleteResponse) => void) {
  const services = useServices();
  const [state, setState] = useState<UploadState>({ phase: "idle", error: null });
  const controller = useRef<AbortController | null>(null);

  // Cancel on unmount, and warn before closing the tab mid-upload.
  useEffect(
    () => () => {
      controller.current?.abort();
    },
    [],
  );
  const uploading = state.phase === "uploading";
  useEffect(() => {
    if (!uploading) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
    };
  }, [uploading]);

  const start = useCallback(
    (file: File) => {
      if (controller.current !== null) return;
      const check = checkFile(file);
      if (!check.ok) {
        setState({ phase: "idle", error: check.reason });
        return;
      }
      const abort = new AbortController();
      controller.current = abort;
      const fileName = file.name;
      let mediaId: string | null = null;
      setState({
        phase: "uploading",
        fileName,
        progress: { sentBytes: 0, totalBytes: file.size, fraction: 0 },
        retries: 0,
        completing: false,
      });
      const patch = (next: Partial<Extract<UploadState, { phase: "uploading" }>>) => {
        setState((s) => (s.phase === "uploading" ? { ...s, ...next } : s));
      };

      uploadMedia({
        api: services.api,
        putPart: services.putPart,
        abortUpload: services.abortUpload,
        projectId,
        file,
        mime: check.mime,
        signal: abort.signal,
        ...services.upload,
        onInit: (init) => {
          mediaId = init.media_id;
        },
        onProgress: (progress) => {
          patch({ progress });
        },
        onRetry: () => {
          setState((s) => (s.phase === "uploading" ? { ...s, retries: s.retries + 1 } : s));
        },
        onCompleting: () => {
          patch({ completing: true });
        },
      }).then(
        (result) => {
          controller.current = null;
          onUploaded(result);
        },
        (error: unknown) => {
          controller.current = null;
          const cancelled = isAbortError(error);
          setState({
            phase: "stopped",
            fileName,
            mediaId,
            cancelled,
            message: cancelled ? `Upload of ${fileName} cancelled.` : uploadErrorMessage(error),
            startingOver: false,
          });
        },
      );
    },
    [services, projectId, onUploaded],
  );

  const cancel = useCallback(() => {
    controller.current?.abort();
  }, []);

  /** Free the project on the server (if an upload was started), then show the picker. */
  const startOver = useCallback(async () => {
    if (state.phase !== "stopped" || state.startingOver) return;
    const { mediaId } = state;
    setState({ ...state, startingOver: true });
    try {
      if (mediaId !== null) await services.abortUpload(mediaId);
      setState({ phase: "idle", error: null });
    } catch (error) {
      setState({
        ...state,
        startingOver: false,
        message: `Couldn't reset the upload: ${describeError(error)}`,
      });
    }
  }, [services, state]);

  const clearError = useCallback(() => {
    setState((s) => (s.phase === "idle" ? { phase: "idle", error: null } : s));
  }, []);

  return { state, start, cancel, startOver, clearError };
}
