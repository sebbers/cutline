import type { MediaState } from "../api/client";

export interface StateLabel {
  label: string;
  tone: "neutral" | "progress" | "accent" | "danger";
}

export function mediaStateLabel(state: MediaState | null | undefined): StateLabel {
  switch (state) {
    case null:
    case undefined:
      return { label: "No media", tone: "neutral" };
    case "uploading":
      return { label: "Uploading", tone: "progress" };
    case "completing":
      return { label: "Finishing…", tone: "progress" };
    case "uploaded":
      return { label: "Uploaded", tone: "progress" };
    case "probing":
      return { label: "Checking file", tone: "progress" };
    case "transcribing":
      return { label: "Transcribing", tone: "progress" };
    case "ready":
      return { label: "Ready", tone: "accent" };
    case "failed":
      return { label: "Failed", tone: "danger" };
  }
}

export function badgeClass(tone: StateLabel["tone"]): string {
  switch (tone) {
    case "neutral":
      return "badge";
    case "progress":
      return "badge badge-progress";
    case "accent":
      return "badge badge-accent";
    case "danger":
      return "badge badge-danger";
  }
}
