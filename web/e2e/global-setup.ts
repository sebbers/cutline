/**
 * Runs once, after Playwright has started the stack: empties the email outbox and makes
 * the video fixture (testsrc2 with the committed speech clip as its audio) with ffmpeg,
 * so nothing depends on macOS `say` and CI (Ubuntu) builds the same file.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";

import { OUTBOX_DIR, SPEECH_CLIP, VIDEO_CLIP } from "./env";

export default function globalSetup(): void {
  rmSync(OUTBOX_DIR, { recursive: true, force: true });
  mkdirSync(OUTBOX_DIR, { recursive: true });

  if (existsSync(VIDEO_CLIP)) return;
  mkdirSync(path.dirname(VIDEO_CLIP), { recursive: true });
  const partial = `${VIDEO_CLIP}.part.mp4`;
  // 1136x640: its centred 9:16 crop is exactly 360x640, so the 9:16 export has an exact size.
  execFileSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=1136x640:rate=25",
      "-i",
      SPEECH_CLIP,
      "-map",
      "0:v",
      "-map",
      "1:a",
      "-shortest",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "96k",
      "-movflags",
      "+faststart",
      partial,
    ],
    { stdio: "inherit", timeout: 60_000 },
  );
  renameSync(partial, VIDEO_CLIP);
}
