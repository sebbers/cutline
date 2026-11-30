/**
 * (b) Video: upload an mp4, cut a word, export mp4 at 9:16 with burned-in captions, and
 * check the downloaded file with ffprobe.
 */
import { execFileSync } from "node:child_process";

import { expect, test } from "@playwright/test";

import { CUT_WORD, VIDEO_CLIP } from "./env";
import {
  createProject,
  cutWord,
  expectSaved,
  indexOfWord,
  loadEdit,
  newEmail,
  signIn,
  startExport,
  uploadAndWaitForEditor,
  waitForExportReady,
} from "./helpers";

interface Probe {
  streams: { codec_type: string; width?: number; height?: number }[];
  format: { duration: string };
}

test("video: export mp4 at 9:16 with burned-in captions", async ({ page }, testInfo) => {
  await signIn(page, newEmail("video"));
  const projectId = await createProject(page, "E2E video");
  const editor = await uploadAndWaitForEditor(page, VIDEO_CLIP);
  const mediaId = (await editor.getAttribute("data-media-id")) as string;
  await expect(page.locator("video").first()).toBeAttached();

  const { words } = await loadEdit(page.request, projectId, mediaId);
  await cutWord(page, indexOfWord(words, CUT_WORD));
  await expectSaved(page);
  const { editedMs, media } = await loadEdit(page.request, projectId, mediaId);
  expect(editedMs).toBeLessThan(media.duration_ms);

  const { dialog } = await startExport(page, projectId, { format: "MP4 video", captions: "Burned in", frame: "9:16" });
  const item = await waitForExportReady(dialog);
  await expect(item).toContainText("9:16");
  await expect(item).toContainText("burned-in captions");

  const download = page.waitForEvent("download");
  await item.getByRole("button", { name: "Download", exact: true }).click();
  const file = testInfo.outputPath("export.mp4");
  await (await download).saveAs(file);

  const probe = JSON.parse(
    execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file], {
      encoding: "utf8",
      timeout: 30_000,
    }),
  ) as Probe;
  const video = probe.streams.find((s) => s.codec_type === "video");
  expect(video, "a video stream").toBeDefined();
  expect(probe.streams.some((s) => s.codec_type === "audio"), "an audio stream").toBe(true);
  const { width = 0, height = 0 } = video ?? {};
  expect(width % 2, `even width (${width})`).toBe(0);
  expect(height % 2, `even height (${height})`).toBe(0);
  expect(Math.abs(width / height - 9 / 16), `${width}x${height} is 9:16`).toBeLessThan(0.005);
  // The source is 1136x640, so its centred 9:16 crop is exactly 360x640 (never upscaled).
  expect([width, height]).toEqual([360, 640]);
  // C4 allows one frame (40 ms at 25 fps); the container may add AAC's last frame on top.
  const durationMs = Number(probe.format.duration) * 1000;
  expect(Math.abs(durationMs - editedMs), `exported ${durationMs} ms vs edit ${editedMs} ms`).toBeLessThan(70);
});
