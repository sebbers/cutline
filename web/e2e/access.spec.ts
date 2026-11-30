/** (d) Access control in the browser: another user's project, and an unknown share token. */
import { expect, test } from "@playwright/test";

import { createProject, newEmail, signIn } from "./helpers";

test("a second user can't open the first user's project", async ({ page, browser }) => {
  await signIn(page, newEmail("owner"));
  const projectId = await createProject(page, "E2E private");

  const other = await browser.newContext();
  try {
    const intruder = await other.newPage();
    await signIn(intruder, newEmail("intruder"));
    const answered = intruder.waitForResponse((r) => new URL(r.url()).pathname === `/v1/projects/${projectId}`);
    await intruder.goto(`/projects/${projectId}`);
    expect((await answered).status()).toBe(404);
    await expect(intruder.getByRole("heading", { name: "Project not found" })).toBeVisible();
    await expect(intruder.getByText("E2E private")).toHaveCount(0);
  } finally {
    await other.close();
  }

  // The owner still sees it.
  await page.reload();
  await expect(page.getByRole("heading", { name: "Add a recording" })).toBeVisible();
});

test("an unknown share token shows the not-found page", async ({ page }) => {
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname.startsWith("/v1/public/share/"));
  await page.goto("/s/not-a-real-token-0123456789abcdef");
  expect((await answered).status()).toBe(404);
  await expect(page.getByRole("heading", { name: "This link doesn't work" })).toBeVisible();
});
