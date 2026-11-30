import type { Job, Media } from "../api/types";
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
  const index = STEPS.findIndex((s) => s.state === media.state);
  return STEPS.map((step, i) => {
    if (index < 0 || i > index) return "pending";
    if (i < index) return "done";
    return step.state === "uploaded" || step.state === "ready" ? "done" : "active";
  });
}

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

/** Phase 2: the editor (transcript, player, waveform) mounts in this slot once media is ready. */
export function EditorSlot({ media }: { media: Media }) {
  return (
    <section className={`surface ${styles.editorSlot}`} aria-label="Editor" data-slot="editor" data-media-id={media.id}>
      {/* PHASE 2 EDITOR SLOT: replace this placeholder with <Editor media={media} />. */}
      <h2>Ready to edit</h2>
      <p className="muted">The transcript editor arrives in the next phase. Your recording is transcribed and waiting.</p>
    </section>
  );
}

export function ProcessingStatus({ initialMedia, jobId }: { initialMedia: Media; jobId: string | null }) {
  const { media: liveMedia, job, mode, error } = useMediaFeed(initialMedia, jobId);
  const media = liveMedia ?? initialMedia;
  const statuses = stepStatuses(media, job);
  const connection = connectionText(mode);
  const failure = media.state === "failed" ? (media.error ?? job?.last_error ?? "Processing failed.") : null;

  return (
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
                <span className={styles.stepLabel}>{step.label}</span>
                <span className="visually-hidden">
                  {status === "done" ? "(done)" : status === "active" ? "(in progress)" : status === "failed" ? "(failed)" : ""}
                </span>
                {status === "active" && step.state === "transcribing" && (
                  <span className={styles.indeterminate} aria-hidden="true" />
                )}
              </li>
            );
          })}
        </ol>

        <p className="visually-hidden" role="status" aria-live="polite">
          {/* A failure is announced once, by the alert below. */}
          {media.state === "ready"
            ? "Ready to edit"
            : media.state === "failed"
              ? ""
              : (STEPS.find((s) => s.state === media.state)?.label ?? "")}
        </p>

        {failure !== null && (
          <p className="notice notice-error" role="alert">
            {failure}
          </p>
        )}
        {error !== null && mode === "polling" && <p className="notice notice-warning">{error}</p>}
      </section>

      {media.state === "ready" && <EditorSlot media={media} />}
    </div>
  );
}
