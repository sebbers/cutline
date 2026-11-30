/**
 * Browser end-to-end tests (ROADMAP Track J). `make e2e` runs them; see the README,
 * "End-to-end tests".
 *
 * Playwright starts the whole stack on its own ports, one after the other:
 * 1. the api on 8100, after migrating the `cutline_e2e` database;
 * 2. the worker (tiny.en Whisper), ready once it logs its lanes;
 * 3. the Vite dev server on 5180, proxying `/v1` to the api.
 * Postgres (5435) and MinIO (9010, bucket `cutline-e2e`) must already run.
 */
import { defineConfig } from "@playwright/test";

import { API_ORIGIN, E2E_DIR, ROOT_DIR, SERVER_ENV, TMP_DIR, WEB_DIR, WEB_ORIGIN } from "./env";

const CI = !!process.env.CI;

export default defineConfig({
  testDir: E2E_DIR,
  testMatch: "*.spec.ts",
  outputDir: `${TMP_DIR}/test-results`,
  globalSetup: "./global-setup.ts",
  // Transcription and export are real (CPU Whisper, ffmpeg), so the long tests get minutes.
  timeout: 6 * 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: true,
  // The worker runs heavy jobs one at a time, so more browsers would only wait on it.
  workers: CI ? 2 : 3,
  retries: CI ? 1 : 0,
  forbidOnly: CI,
  reporter: [["list"], ["html", { open: "never", outputFolder: `${TMP_DIR}/report` }]],
  use: {
    baseURL: WEB_ORIGIN,
    channel: "chrome",
    headless: true,
    trace: "retain-on-failure",
    // Video recording needs a Playwright-downloaded ffmpeg; we use the installed Chrome and
    // download no Playwright binaries, so rely on traces (which include screenshots) instead.
    video: "off",
    screenshot: "only-on-failure",
    launchOptions: {
      // The player tests play audio without a click first in some paths; never let
      // autoplay rules decide a result. Playwright already mutes Chrome's output.
      args: ["--autoplay-policy=no-user-gesture-required"],
    },
  },
  webServer: [
    {
      name: "api",
      cwd: ROOT_DIR,
      command:
        "uv run alembic -c api/alembic.ini upgrade head && " +
        `exec uv run uvicorn cutline_api.app:app --host 127.0.0.1 --port ${new URL(API_ORIGIN).port} --no-access-log --log-level warning`,
      url: `${API_ORIGIN}/healthz`,
      env: SERVER_ENV,
      reuseExistingServer: false,
      timeout: 120_000,
      stdout: "pipe",
      stderr: "pipe",
      gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
    },
    {
      name: "worker",
      cwd: ROOT_DIR,
      command: "exec uv run python -m cutline_worker",
      // Logged once the job loop runs: "worker <name>: light lane peaks,probe x2; heavy lane ...".
      wait: { stderr: /cutline_worker: worker \S+: .*lane/ },
      env: SERVER_ENV,
      reuseExistingServer: false,
      timeout: 120_000,
      stderr: "pipe",
      gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
    },
    {
      name: "web",
      cwd: WEB_DIR,
      command: "exec npx vite --config e2e/vite.config.ts",
      url: WEB_ORIGIN,
      reuseExistingServer: false,
      timeout: 60_000,
      stdout: "ignore",
      stderr: "pipe",
      gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
    },
  ],
});
