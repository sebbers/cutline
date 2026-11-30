/**
 * Ports, paths and settings of the end-to-end stack, shared by the Playwright config, the
 * global setup and the tests. Everything runs on its own ports and its own database and
 * bucket, so it never touches the dev stack (api 8000, Vite 5173, database `cutline`).
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

export const E2E_DIR = path.dirname(fileURLToPath(import.meta.url));
export const WEB_DIR = path.resolve(E2E_DIR, "..");
export const ROOT_DIR = path.resolve(WEB_DIR, "..");
/** Scratch space (git-ignored): the email outbox, generated fixtures, downloads. */
export const TMP_DIR = path.join(E2E_DIR, ".tmp");
export const OUTBOX_DIR = path.join(TMP_DIR, "outbox");

export const API_PORT = Number(process.env.E2E_API_PORT ?? 8100);
export const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 5180);
export const API_ORIGIN = `http://127.0.0.1:${API_PORT}`;
/** `localhost`, not 127.0.0.1: the session cookie is Secure, which browsers accept on http://localhost. */
export const WEB_ORIGIN = `http://localhost:${WEB_PORT}`;

export const DATABASE_URL = process.env.E2E_DATABASE_URL ?? "postgresql://cutline:cutline@localhost:5435/cutline_e2e";
export const S3_ENDPOINT = process.env.E2E_S3_ENDPOINT ?? "http://localhost:9010";
export const BUCKET = process.env.E2E_BUCKET ?? "cutline-e2e";

/** The committed speech clip: macOS `say` reading three sentences, 9.3 s, no fillers. */
export const SPEECH_CLIP = path.join(ROOT_DIR, "worker", "tests", "fixtures", "speech_9s.m4a");
/** Made by the global setup: testsrc2 at 1136x640 with the speech clip as its audio. */
export const VIDEO_CLIP = path.join(TMP_DIR, "fixtures", "speech_video.mp4");

/**
 * The word the tests cut. tiny.en transcribes it reliably in the speech clip (worker's
 * test_c_model checks it too), and it occurs once ("Everyone in the village laughs").
 */
export const CUT_WORD = "village";

/** Environment for the api and the worker. */
export const SERVER_ENV: Record<string, string> = {
  CUTLINE_ENV: "test",
  CUTLINE_DATABASE_URL: DATABASE_URL,
  CUTLINE_S3_ENDPOINT_URL: S3_ENDPOINT,
  CUTLINE_S3_BUCKET: BUCKET,
  CUTLINE_PUBLIC_BASE_URL: WEB_ORIGIN,
  CUTLINE_EMAIL_BACKEND: "outbox",
  CUTLINE_EMAIL_OUTBOX_DIR: OUTBOX_DIR,
  // Every test signs in a fresh user from the same address.
  CUTLINE_MAGIC_LINK_IP_RATE_LIMIT: "1000",
  CUTLINE_WHISPER_MODEL: "tiny.en",
  // Pick up jobs quickly and stop quickly when Playwright shuts the stack down.
  CUTLINE_WORKER_IDLE_POLL_MAX_SECONDS: "0.5",
  CUTLINE_WORKER_GRACE_SECONDS: "2",
  CUTLINE_WORKER_CANCEL_WAIT_SECONDS: "1",
  PYTHONUNBUFFERED: "1",
};
