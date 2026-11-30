import { useEffect, useId, useRef, useState, type DragEvent } from "react";

import type { UploadCompleteResponse } from "../api/client";
import { focusOnMount } from "../app/focus";
import { ACCEPT_ATTRIBUTE, formatBytes } from "./fileCheck";
import styles from "./UploadArea.module.css";
import { useUpload } from "./useUpload";

interface Props {
  projectId: string;
  onUploaded: (result: UploadCompleteResponse) => void;
}

/** Pick or drop one media file and upload it, with total progress and cancel. */
export function UploadArea({ projectId, onUploaded }: Props) {
  const { state, start, cancel, startOver, clearError } = useUpload(projectId, onUploaded);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const cameBack = useRef(false);
  const inputId = useId();
  const hintId = useId();
  const headingId = useId();

  // After "Start over", put the keyboard back on the file picker.
  useEffect(() => {
    if (state.phase === "idle" && cameBack.current) {
      cameBack.current = false;
      inputRef.current?.focus();
    }
  }, [state.phase]);

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    if (state.phase !== "idle") return;
    const file = event.dataTransfer.files[0];
    if (file) start(file);
  };

  if (state.phase === "uploading") {
    const percent = Math.floor(state.progress.fraction * 100);
    return (
      <section className={`surface ${styles.panel}`} aria-labelledby={headingId}>
        <div className={styles.uploadHeader}>
          <div className={styles.fileInfo}>
            <h2 id={headingId} ref={focusOnMount} tabIndex={-1}>
              Uploading
            </h2>
            <p className={`muted ${styles.fileName}`}>{state.fileName}</p>
          </div>
          {!state.completing && (
            <button type="button" className="btn" onClick={cancel}>
              Cancel upload
            </button>
          )}
        </div>
        <div
          className={styles.track}
          role="progressbar"
          aria-label="Upload progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={`${percent}%, ${formatBytes(state.progress.sentBytes)} of ${formatBytes(state.progress.totalBytes)}`}
        >
          <div className={styles.fill} style={{ transform: `scaleX(${state.progress.fraction})` }} />
        </div>
        <div className={styles.progressMeta}>
          <span className="mono">
            {formatBytes(state.progress.sentBytes)} of {formatBytes(state.progress.totalBytes)}
          </span>
          <span className="mono">{state.completing ? "Finishing…" : `${percent}%`}</span>
        </div>
        {state.retries > 0 && (
          <p className="muted" role="status">
            The connection dropped a part, so it was sent again.
          </p>
        )}
      </section>
    );
  }

  if (state.phase === "stopped") {
    return (
      <section className={`surface ${styles.panel}`} aria-labelledby={headingId}>
        <div className={styles.fileInfo}>
          <h2 id={headingId} ref={focusOnMount} tabIndex={-1}>
            {state.cancelled ? "Upload cancelled" : "Upload failed"}
          </h2>
          <p className={`muted ${styles.fileName}`}>{state.fileName}</p>
        </div>
        <p
          className={state.cancelled ? "notice notice-warning" : "notice notice-error"}
          role={state.cancelled ? "status" : "alert"}
        >
          {state.message}
        </p>
        <div>
          <button
            type="button"
            className="btn btn-primary"
            disabled={state.startingOver}
            onClick={() => {
              cameBack.current = true;
              void startOver();
            }}
          >
            {state.startingOver ? "Resetting…" : "Start over"}
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className={styles.wrap} aria-label="Upload media">
      <div
        className={`${styles.zone} ${dragging ? styles.dragging : ""}`}
        onDragEnter={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={onDrop}
        data-testid="dropzone"
      >
        <div className={styles.waveIcon} aria-hidden="true">
          {[40, 70, 100, 55, 85, 30, 65].map((h, i) => (
            <span key={i} style={{ height: `${h}%` }} />
          ))}
        </div>
        <h2>Add a recording</h2>
        <p id={hintId} className="muted">
          Drop a file here, or choose one. mp4, mov, m4a, mp3 or wav, up to 500 MB and 60 minutes.
        </p>
        <input
          ref={inputRef}
          id={inputId}
          className="visually-hidden"
          type="file"
          accept={ACCEPT_ATTRIBUTE}
          aria-describedby={hintId}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) {
              clearError();
              start(file);
            }
          }}
        />
        <label htmlFor={inputId} className={`btn btn-primary ${styles.choose}`}>
          Choose a file
        </label>
      </div>
      {state.error !== null && (
        <p className="notice notice-error" role="alert">
          {state.error}
        </p>
      )}
    </section>
  );
}
