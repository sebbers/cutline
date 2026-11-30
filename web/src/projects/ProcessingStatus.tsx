import type { ReactNode } from "react";

import type { Job, Media, Project } from "../api/types";
import { EditorPage } from "../editor/EditorPage";
import type { FeedMode } from "./live/mediaFeed";
import { useMediaFeed } from "./live/useMediaFeed";
import styles from "./ProjectPage.module.css";

type StepStatus = "done" | "active" | "pending" | "failed";

const STEPS = [
  { state: "uploaded", label: "Uploaded" },
  { state: "probing", label: "Checking the file" },
  { state: "transcribing", label: "Transcribing" },
  { state: "ready", label: "Ready to edit" },
] as const;

export function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
}

function stepStatuses(media: Media, job: Job | null): StepStatus[] {
  if (media.state === "failed") {
    // Blame a step only when we know which job failed (after a reload we may not);
    // the reason itself always comes from media.error.
    const failedAt = job?.kind === "transcribe" ? 2 : job?.kind === "probe" ? 1 : null;
    return STEPS.map((_, i) =>
      i === 0 ? "done" : failedAt === null ? "pending" : i < failedAt ? "done" : i === failedAt ? "failed" : "pending",
    );
  }
  // "completing": the server is still assembling the uploaded parts (step 0, not done yet).
  if (media.state === "completing") return STEPS.map((_, i) => (i === 0 ? "active" : "pending"));
  const index = STEPS.findIndex((s) => s.state === media.state);
  return STEPS.map((step, i) => {
    if (index < 0 || i > index) return "pending";
    if (i < index) return "done";
    return step.state === "uploaded" || step.state === "ready" ? "done" : "active";
  });
}

/** Transcription progress (0..1) when the server reports it, else null (unknown). */
export function transcribeProgress(job: Job | null): number | null {
  if (job?.kind !== "transcribe" || job.state !== "running") return null;
  const p = job.progress;
  return typeof p === "number" && Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : null;
}

const FINISHING = "Finishing…";

function connectionText(mode: FeedMode): string | null {
  switch (mode) {
    case "connecting":
      return "Connecting for live updates…";
    case "live":
      return "Live";
    case "polling":
      return "Live updates paused. Checking every few seconds.";
    case "stopped":
      return null;
  }
}

/**
 * The processing panel while the media is being probed and transcribed; once it is ready,
 * the editor takes the whole page (it has its own header, so `header` is not shown then).
 */
export function ProcessingStatus({
  project,
  initialMedia,
  jobId,
  header,
  renderUnfinished,
}: {
  project: Project;
  initialMedia: Media;
  jobId: string | null;
  /** The page header, shown above the panel until the editor (with its own header) takes over. */
  header?: ReactNode;
  /** Shown instead when the media goes back to "uploading" (a dead completion claim reverted). */
  renderUnfinished?: (media: Media) => ReactNode;
}) {
  const { media: liveMedia, job, mode, error } = useMediaFeed(initialMedia, jobId);
  const media = liveMedia ?? initialMedia;
  if (media.state === "uploading" && renderUnfinished) {
    return (
      <>
        {header}
        {renderUnfinished(media)}
      </>
    );
  }
  if (media.state === "ready") return <EditorPage project={project} media={media} />;
  const statuses = stepStatuses(media, job);
  const connection = connectionText(mode);
  const failure = media.state === "failed" ? (media.error ?? job?.last_error ?? "Processing failed.") : null;
  const progress = transcribeProgress(job);
  const percent = progress === null ? null : Math.floor(progress * 100);

  return (
    <>
      {header}
      <div className={styles.stack}>
        <section className={`surface ${styles.status}`} aria-labelledby="processing-heading">
          <div className={styles.statusHeader}>
            <div className={styles.fileInfo}>
              <h2 id="processing-heading">{media.original_filename}</h2>
              <p className="muted">
                {[
                  media.duration_ms != null ? formatDuration(media.duration_ms) : null,
                  media.has_video === true
                    ? media.width != null && media.height != null
                      ? `Video ${media.width}×${media.height}`
                      : "Video"
                    : media.has_video === false
                      ? "Audio"
                      : null,
                ]
                  .filter((x) => x !== null)
                  .join(" · ") || "Processing your upload"}
              </p>
            </div>
            {connection !== null && (
              <span className={`${styles.connection} ${mode === "live" ? styles.connectionLive : ""}`}>
                {connection}
              </span>
            )}
          </div>

          <ol className={styles.steps} aria-label="Processing steps">
            {STEPS.map((step, i) => {
              const status = statuses[i] ?? "pending";
              return (
                <li
                  key={step.state}
                  className={`${styles.step} ${styles[status] ?? ""}`}
                  aria-current={status === "active" ? "step" : undefined}
                >
                  <span className={styles.dot} aria-hidden="true" />
                  <span className={styles.stepLabel}>
                    {i === 0 && media.state === "completing" ? FINISHING : step.label}
                    {status === "active" && step.state === "transcribing" && percent !== null && (
                      <span className={`mono ${styles.stepPercent}`}> {percent}%</span>
                    )}
                  </span>
                  <span className="visually-hidden">
                    {status === "done" ? "(done)" : status === "active" ? "(in progress)" : status === "failed" ? "(failed)" : ""}
                  </span>
                  {status === "active" && step.state === "transcribing" &&
                    (progress === null ? (
                      <span className={styles.indeterminate} aria-hidden="true" />
                    ) : (
                      <span
                        className={styles.determinate}
                        role="progressbar"
                        aria-label="Transcription progress"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={percent ?? 0}
                      >
                        <span className={styles.determinateFill} style={{ transform: `scaleX(${progress})` }} />
                      </span>
                    ))}
                </li>
              );
            })}
          </ol>

          <p className="visually-hidden" role="status" aria-live="polite">
            {/* A failure is announced once, by the alert below. */}
            {media.state === "failed"
              ? ""
              : media.state === "completing"
                ? FINISHING
                : (STEPS.find((s) => s.state === media.state)?.label ?? "")}
          </p>

          {failure !== null && (
            <p className="notice notice-error" role="alert">
              {failure}
            </p>
          )}
          {error !== null && mode === "polling" && <p className="notice notice-warning">{error}</p>}
        </section>
      </div>
    </>
  );
}
