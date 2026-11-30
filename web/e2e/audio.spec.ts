/**
 * (a) The whole path on audio: sign in, upload, live processing, cut a word, autosave,
 * play the edit, export m4a + VTT, share it, and revoke the link.
 */
import { expect, test, type Request } from "@playwright/test";

import { BUCKET, CUT_WORD, S3_ENDPOINT, SPEECH_CLIP } from "./env";
import {
  createProject,
  cutWord,
  expectSaved,
  indexOfWord,
  loadEdit,
  newEmail,
  normalizeWord,
  signIn,
  startExport,
  uploadAndWaitForEditor,
  waitForExportReady,
} from "./helpers";

/** Words tiny.en reliably hears in the clip, which the edit keeps. */
const KEPT_WORDS = ["quick", "brown", "lazy", "animals"];

test("audio: upload, cut, play, export and share only the edit", async ({ page, browser }) => {
  const ownerPaths: string[] = [];
  page.on("request", (r) => ownerPaths.push(new URL(r.url()).pathname));
  await signIn(page, newEmail("audio"));
  const projectId = await createProject(page, "E2E audio");

  // 1–2. Upload; the live status reaches ready, the transcript and the waveform appear.
  const editor = await uploadAndWaitForEditor(page, SPEECH_CLIP);
  const mediaId = (await editor.getAttribute("data-media-id")) as string;
  await expect(page.locator('[data-waveform="ready"]')).toBeVisible({ timeout: 60_000 });
  await expect
    .poll(
      () =>
        page.locator('[data-waveform="ready"] canvas').first().evaluate((c: HTMLCanvasElement) => {
          // Non-blank: at least two different colours among the drawn pixels.
          const ctx = c.getContext("2d");
          if (ctx === null || c.width === 0 || c.height === 0) return 0;
          const data = ctx.getImageData(0, 0, c.width, c.height).data;
          const seen = new Set<number>();
          for (let i = 0; i < data.length && seen.size < 3; i += 4 * 7) {
            seen.add(((data[i] ?? 0) << 24) | ((data[i + 1] ?? 0) << 16) | ((data[i + 2] ?? 0) << 8) | (data[i + 3] ?? 0));
          }
          return seen.size;
        }),
      { message: "the waveform canvas has something drawn on it" },
    )
    .toBeGreaterThan(1);

  const before = await loadEdit(page.request, projectId, mediaId);
  const cutIndex = indexOfWord(before.words, CUT_WORD);
  for (const kept of KEPT_WORDS) expect(before.words.map((w) => normalizeWord(w.text))).toContain(kept);

  // 3. Click the word, press Delete: it is struck through.
  await cutWord(page, cutIndex);

  // 4. The shortcuts: the clip has no fillers; pauses are shortened if any are long enough.
  const tools = page.getByRole("toolbar", { name: "Edit tools" });
  await tools.getByRole("button", { name: "Remove filler words" }).click();
  await expect(tools.locator("span[role=status]")).toHaveText("No filler words found.");
  await tools.getByRole("button", { name: "Shorten pauses" }).click();
  await expect(tools.locator("span[role=status]")).toHaveText(/shorter\.$|^No pauses longer than/);

  // 5. Autosave, then the cut survives a reload.
  await expectSaved(page);
  const saved = await loadEdit(page.request, projectId, mediaId);
  expect(saved.edit.revision).toBeGreaterThan(0);
  expect(saved.editedMs).toBeLessThan(before.editedMs);
  await page.reload();
  await expect(page.locator(`[data-word="${cutIndex}"]`)).toHaveAttribute("data-cut", "");
  await expect(page.locator(`[data-word="${cutIndex}"]`)).toHaveCSS("text-decoration-line", "line-through");

  // 6. Mute, play: the position advances and the highlight moves on; then pause.
  const bar = page.locator('[data-player="bar"]');
  const play = bar.locator('button[aria-keyshortcuts="Space"]');
  await expect(play).toBeEnabled({ timeout: 30_000 });
  const mute = bar.getByRole("button", { name: "Mute" });
  await mute.click();
  await expect(mute).toHaveAttribute("aria-pressed", "true");
  const position = bar.getByRole("slider", { name: "Position in the edit" });
  await play.click();
  await expect(play).toHaveText("Pause");
  const playingWord = () => page.locator("[data-playing]").first().getAttribute("data-word", { timeout: 1_000 }).catch(() => null);
  await expect.poll(playingWord, { message: "a word is highlighted while playing" }).not.toBeNull();
  const firstHighlighted = await playingWord();
  await expect.poll(async () => Number(await position.inputValue()), { message: "the playhead advances" }).toBeGreaterThan(1_500);
  await expect.poll(playingWord, { message: "the highlight moves to another word" }).not.toBe(firstHighlighted);
  await play.click();
  await expect(play).toHaveText("Play");

  // 7. Export m4a with a VTT sidecar; both downloads are served with the right type.
  const { id: exportId, dialog } = await startExport(page, projectId, { format: "M4A audio", captions: "VTT file" });
  const item = await waitForExportReady(dialog);
  const exported = (await (await page.request.get(`/v1/exports/${exportId}`)).json()) as { duration_ms: number };
  // The worker renders exactly the edit's kept timeline (C4: within 10 ms for audio).
  expect(Math.abs(exported.duration_ms - saved.editedMs)).toBeLessThanOrEqual(10);

  const mediaDownload = page.waitForEvent("download");
  await item.getByRole("button", { name: "Download", exact: true }).click();
  const mediaUrl = (await mediaDownload).url();
  const captionsDownload = page.waitForEvent("download");
  await item.getByRole("button", { name: "Download captions (.vtt)" }).click();
  const captionsUrl = (await captionsDownload).url();

  const mediaResponse = await page.request.get(mediaUrl);
  expect(mediaResponse.status()).toBe(200);
  expect(mediaResponse.headers()["content-type"]).toBe("audio/mp4");
  expect((await mediaResponse.body()).length).toBeGreaterThan(1_000);
  const captionsResponse = await page.request.get(captionsUrl);
  expect(captionsResponse.status()).toBe(200);
  expect(captionsResponse.headers()["content-type"]).toMatch(/^text\/vtt/);
  const vtt = await captionsResponse.text();
  expect(vtt.startsWith("WEBVTT")).toBe(true);
  const vttWords = vtt
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.includes("-->") && !line.startsWith("WEBVTT"))
    .flatMap((line) => line.split(/\s+/).map(normalizeWord));
  expect(vttWords).not.toContain(CUT_WORD);
  for (const kept of KEPT_WORDS) expect(vttWords).toContain(kept);

  // 8. A share link, opened by a stranger (a fresh context: no cookies).
  await item.getByRole("button", { name: "Create share link" }).click();
  const linkInput = item.getByRole("textbox", { name: "Share link" });
  await expect(linkInput).toBeVisible();
  const shareUrl = await linkInput.inputValue();
  expect(shareUrl).toMatch(/\/s\/[^/]+$/);

  const stranger = await browser.newContext();
  try {
    const requests: Request[] = [];
    stranger.on("request", (r) => requests.push(r));
    const viewer = await stranger.newPage();
    await viewer.goto(shareUrl);
    const words = viewer.getByRole("group", { name: "Words" }).getByRole("button");
    await expect(words.first()).toBeVisible();
    const shown = (await words.allTextContents()).map(normalizeWord);
    for (const kept of KEPT_WORDS) expect(shown).toContain(kept);
    expect(shown).not.toContain(CUT_WORD);
    expect(shown).toHaveLength(before.words.length - 1);

    const media = viewer.getByTestId("share-media");
    await expect.poll(() => media.evaluate((m: HTMLMediaElement) => m.readyState), { message: "the export loads" }).toBeGreaterThanOrEqual(1);
    const durationMs = await media.evaluate((m: HTMLMediaElement) => m.duration * 1000);
    // AAC priming and the last frame: within 50 ms of the export's own duration.
    expect(Math.abs(durationMs - exported.duration_ms)).toBeLessThan(50);

    // Nothing but the public share route, and nothing from the source media.
    const s3 = new URL(S3_ENDPOINT).origin;
    const urls = requests.map((r) => new URL(r.url()));
    const api = urls.filter((u) => u.pathname.startsWith("/v1/"));
    expect(api.length).toBeGreaterThan(0);
    expect(api.filter((u) => !u.pathname.startsWith("/v1/public/")).map((u) => u.pathname)).toEqual([]);
    const bucket = urls.filter((u) => u.origin === s3);
    expect(bucket.length).toBeGreaterThan(0);
    expect(bucket.filter((u) => !u.pathname.startsWith(`/${BUCKET}/exports/`)).map((u) => u.pathname)).toEqual([]);
    expect(urls.filter((u) => u.pathname.includes(`/${BUCKET}/media/`))).toEqual([]);
    // The check above can fail: the owner's editor did load the source from that prefix.
    expect(ownerPaths.some((p) => p.startsWith(`/${BUCKET}/media/`))).toBe(true);

    // 9. Revoke: the link stops working.
    await item.getByRole("button", { name: "Revoke" }).click();
    await expect(item.getByText("Revoked", { exact: true })).toBeVisible();
    await viewer.reload();
    await expect(viewer.getByRole("heading", { name: "This link doesn't work" })).toBeVisible();
  } finally {
    await stranger.close();
  }
});
