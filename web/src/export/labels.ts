/** Words for export settings and states, shared by the dialog and its tests. */
import type { Export } from "../api/types";
import { formatTime } from "../editor/core/format";

export type ExportFormat = Export["format"];
export type CaptionMode = Export["captions"];
export type AspectRatio = Export["aspect"];

export const FORMAT_LABELS: Record<ExportFormat, string> = { mp4: "MP4 video", m4a: "M4A audio" };
export const CAPTION_LABELS: Record<CaptionMode, string> = {
  none: "No captions",
  vtt: "VTT file",
  srt: "SRT file",
  burn_in: "Burned in",
};
export const ASPECT_LABELS: Record<AspectRatio, string> = { source: "Original", "16:9": "16:9", "9:16": "9:16" };

/** "MP4 video · 9:16 · SRT captions" */
export function describeSettings(e: Pick<Export, "format" | "captions" | "aspect">): string {
  const parts: string[] = [FORMAT_LABELS[e.format]];
  if (e.format === "mp4" && e.aspect !== "source") parts.push(e.aspect);
  if (e.captions === "vtt" || e.captions === "srt") parts.push(`${e.captions.toUpperCase()} captions`);
  if (e.captions === "burn_in") parts.push("burned-in captions");
  return parts.join(" · ");
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** "Ready · 1:01 · 1.9 MB", "Rendering 42%", ... */
export function describeState(e: Export, progress: number | undefined): string {
  switch (e.state) {
    case "queued":
      return "Waiting to render";
    case "rendering":
      return progress === undefined ? "Rendering" : `Rendering ${Math.round(progress * 100)}%`;
    case "ready": {
      const facts = [
        e.duration_ms != null ? formatTime(e.duration_ms) : null,
        e.size_bytes != null ? formatBytes(e.size_bytes) : null,
      ].filter((f) => f !== null);
      return ["Ready", ...facts].join(" · ");
    }
    case "failed":
      return "Failed";
  }
}
