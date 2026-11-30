/**
 * Fast client-side checks on a picked file. The server re-checks everything with ffprobe
 * (C7); these only save the user an upload that would be rejected anyway.
 */
import type { UploadMime } from "../api/client";
import { MB } from "./plan";

export const MAX_UPLOAD_BYTES = 500 * MB;

/** The mimes the contract's UploadInitRequest accepts. */
const ALLOWED_MIMES: ReadonlySet<string> = new Set<UploadMime>([
  "video/mp4",
  "video/quicktime",
  "audio/mp4",
  "audio/x-m4a",
  "audio/mpeg",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
]);

/** Browsers often leave `type` empty or vague (e.g. for .m4a), so the extension decides then. */
const BY_EXTENSION: Record<string, UploadMime> = {
  mp4: "video/mp4",
  mov: "video/quicktime",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  wav: "audio/wav",
};

export const ACCEPT_ATTRIBUTE = ".mp4,.mov,.m4a,.mp3,.wav,video/mp4,video/quicktime,audio/mp4,audio/x-m4a,audio/mpeg,audio/wav";

export type FileCheck =
  | { ok: true; mime: UploadMime }
  | { ok: false; reason: string };

function isUploadMime(value: string): value is UploadMime {
  return ALLOWED_MIMES.has(value);
}

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MB) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * MB) return `${(bytes / MB).toFixed(bytes < 10 * MB ? 1 : 0)} MB`;
  return `${(bytes / (1024 * MB)).toFixed(1)} GB`;
}

export function checkFile(file: { name: string; size: number; type: string }, maxBytes = MAX_UPLOAD_BYTES): FileCheck {
  const fromExtension = BY_EXTENSION[extensionOf(file.name)];
  const mime = isUploadMime(file.type) ? file.type : fromExtension;
  if (mime === undefined) {
    return { ok: false, reason: "That file type isn't supported. Use an mp4, mov, m4a, mp3 or wav file." };
  }
  if (file.size === 0) {
    return { ok: false, reason: "That file is empty." };
  }
  if (file.size > maxBytes) {
    return {
      ok: false,
      reason: `That file is ${formatBytes(file.size)}. The limit is ${formatBytes(maxBytes)}.`,
    };
  }
  return { ok: true, mime };
}
