/** Shared steps for the end-to-end tests: sign-in through the outbox, projects, uploads. */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";

import { computeTimeline, type Cut } from "../src/timeline/timeline";
import { OUTBOX_DIR } from "./env";

/** Probing, peaks and tiny.en transcription on CPU (the first job also loads the model). */
export const PROCESSING_TIMEOUT = 4 * 60_000;
/** An ffmpeg render of a 9 s clip (burn-in and the 9:16 crop included). */
export const EXPORT_TIMEOUT = 3 * 60_000;

/** A fresh address per test, so every test has its own user. `@example.com`: reserved, and accepted. */
export function newEmail(tag: string): string {
  return `e2e-${tag}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}@example.com`;
}

/** Lower case letters only: "Village," and "village." are both "village". */
export function normalizeWord(text: string): string {
  return text.toLowerCase().replace(/[^a-z]/g, "");
}

interface OutboxMessage {
  to: string;
  link: string;
}

/** The newest magic link the api wrote to the outbox for `email`, or null. */
function newestLinkTo(email: string): string | null {
  let names: string[];
  try {
    names = readdirSync(OUTBOX_DIR).filter((n) => n.endsWith(".json"));
  } catch {
    return null;
  }
  // File names start with the send time in nanoseconds, so the last one is the newest.
  for (const name of names.sort().reverse()) {
    const msg = JSON.parse(readFileSync(path.join(OUTBOX_DIR, name), "utf8")) as OutboxMessage;
    if (msg.to === email) return msg.link;
  }
  return null;
}

/** Signs in through the real form and the emailed link; ends on the projects page. */
export async function signIn(page: Page, email: string): Promise<void> {
  await page.goto("/signin");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Email me a sign-in link" }).click();
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
  await expect
    .poll(() => newestLinkTo(email), { message: `a magic link for ${email} in the outbox`, timeout: 15_000 })
    .not.toBeNull();
  const link = newestLinkTo(email);
  if (link === null) throw new Error(`no magic link for ${email}`);
  await page.goto(link);
  await expect(page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
}

/** Creates a project from the projects page and returns its id (from the URL it opens). */
export async function createProject(page: Page, title: string): Promise<string> {
  await page.getByLabel("New project title").fill(title);
  await page.getByRole("button", { name: "New project" }).click();
  await page.waitForURL(/\/projects\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { name: "Add a recording" })).toBeVisible();
  return new URL(page.url()).pathname.split("/").pop() as string;
}

/** Uploads through the file input, then waits until the editor replaces the processing panel. */
export async function uploadAndWaitForEditor(page: Page, file: string): Promise<Locator> {
  // The processing panel follows the media over server-sent events.
  const events = page.waitForRequest((r) => new URL(r.url()).pathname === "/v1/events");
  await page.locator('section[aria-label="Upload media"] input[type="file"]').setInputFiles(file);
  const editor = page.locator('section[aria-label="Editor"]');
  // Live status: the steps (or, if processing already finished, the editor).
  await expect(page.getByRole("list", { name: "Processing steps" }).or(editor)).toBeVisible({ timeout: 60_000 });
  await events;
  await expect(editor).toBeVisible({ timeout: PROCESSING_TIMEOUT });
  await expect(page.locator("[data-word]").first()).toBeVisible();
  return editor;
}

interface Word {
  index: number;
  text: string;
  start_ms: number;
  end_ms: number;
}

/** The project's media, transcript and saved edit, read from the api as the signed-in user. */
export async function loadEdit(request: APIRequestContext, projectId: string, mediaId: string) {
  const get = async <T>(url: string): Promise<T> => {
    const r = await request.get(url);
    expect(r.status(), url).toBe(200);
    return (await r.json()) as T;
  };
  const media = await get<{ duration_ms: number }>(`/v1/media/${mediaId}`);
  const transcript = await get<{ words: Word[] }>(`/v1/media/${mediaId}/transcript`);
  const edit = await get<{ revision: number; cuts: Cut[] }>(`/v1/projects/${projectId}/edit`);
  const timeline = computeTimeline({ words: transcript.words, duration_ms: media.duration_ms, cuts: edit.cuts });
  return { media, words: transcript.words, edit, editedMs: timeline.total_ms };
}

/** The index of the only word that normalizes to `text`. */
export function indexOfWord(words: readonly Word[], text: string): number {
  const found = words.filter((w) => normalizeWord(w.text) === text);
  expect(found.map((w) => w.text), `exactly one "${text}" in the transcript`).toHaveLength(1);
  return (found[0] as Word).index;
}

/** Selects a word by clicking it, presses Delete, and checks it is struck through. */
export async function cutWord(page: Page, index: number): Promise<void> {
  const word = page.locator(`[data-word="${index}"]`);
  await word.click();
  await expect(word).toHaveAttribute("data-selected", "");
  await page.keyboard.press("Delete");
  await expect(word).toHaveAttribute("data-cut", "");
  await expect(word).toHaveCSS("text-decoration-line", "line-through");
}

/** Waits until autosave reports every change saved. */
export async function expectSaved(page: Page): Promise<void> {
  await expect(page.locator('[data-status="saved"][role="status"]')).toHaveText("All changes saved", { timeout: 30_000 });
}

/** Opens the export dialog, picks the options by their labels, starts the export, returns its id. */
export async function startExport(
  page: Page,
  projectId: string,
  options: { format: string; captions: string; frame?: string },
): Promise<{ id: string; dialog: Locator }> {
  await page.locator('section[aria-label="Editor"]').getByRole("button", { name: "Export", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("radio", { name: options.format }).check();
  await dialog.getByRole("radio", { name: options.captions }).check();
  if (options.frame !== undefined) await dialog.getByRole("radio", { name: options.frame, exact: true }).check();
  const created = page.waitForResponse(
    (r) => r.request().method() === "POST" && new URL(r.url()).pathname === `/v1/projects/${projectId}/exports`,
  );
  await dialog.getByRole("button", { name: "Export", exact: true }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  const { id } = (await response.json()) as { id: string };
  return { id, dialog };
}

/** Waits for the newest export in the dialog to be ready (it updates live), and returns its row. */
export async function waitForExportReady(dialog: Locator): Promise<Locator> {
  const item = dialog.locator("li[data-latest]");
  await expect(item).toHaveAttribute("data-state", "ready", { timeout: EXPORT_TIMEOUT });
  return item;
}
