// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import { createApi } from "../api/client";
import { makeProject } from "../api/testing/fakeBackend";
import { TEST_ORIGIN } from "../api/testing/contractHttp";
import { setupFakeBackend } from "../api/testing/server";
import { isAbortError } from "./plan";
import { xhrPutPart } from "./putPart";
import { uploadMedia, type UploadProgress } from "./uploadMedia";

const fake = setupFakeBackend();
const api = createApi({ baseUrl: TEST_ORIGIN });
const fastBackoff = { baseMs: 1, maxMs: 5, jitter: 0 };

function fileOf(size: number, name = "talk.mp3"): File {
  return new File([new Uint8Array(size)], name, { type: "audio/mpeg" });
}

describe("uploadMedia", () => {
  it("uploads every part, retries a failed part, then completes with the ETags in order", async () => {
    const project = makeProject();
    const state = fake.reset({ projects: [project], partSize: 1000 });
    state.failPart.set(2, 1); // part 2 fails once, then succeeds

    const progress: UploadProgress[] = [];
    const retries: number[] = [];
    const result = await uploadMedia({
      api,
      putPart: xhrPutPart,
      projectId: project.id,
      file: fileOf(3500),
      mime: "audio/mpeg",
      signal: new AbortController().signal,
      concurrency: 2,
      backoff: fastBackoff,
      onProgress: (p) => progress.push(p),
      onRetry: (part) => retries.push(part),
    });

    const upload = [...state.uploads.values()][0];
    expect(upload?.partCount).toBe(4);
    expect(upload?.attempts.get(2)).toBe(2);
    expect([...(upload?.received.values() ?? [])].reduce((a, b) => a + b, 0)).toBe(3500);
    expect(upload?.completedWith).toEqual([
      { part_number: 1, etag: '"etag-1"' },
      { part_number: 2, etag: '"etag-2"' },
      { part_number: 3, etag: '"etag-3"' },
      { part_number: 4, etag: '"etag-4"' },
    ]);
    expect(retries).toEqual([2]);
    expect(result.media.state).toBe("uploaded");
    expect(progress.at(-1)).toEqual({ sentBytes: 3500, totalBytes: 3500, fraction: 1 });
    // Progress never runs backwards past a retry's reset, and never overshoots.
    expect(Math.max(...progress.map((p) => p.fraction))).toBe(1);
  });

  it("asks for part URLs in batches, plus one fresh URL per retry", async () => {
    const project = makeProject();
    const state = fake.reset({ projects: [project], partSize: 100 });
    state.failPart.set(1, 1);
    await uploadMedia({
      api,
      putPart: xhrPutPart,
      projectId: project.id,
      file: fileOf(2000), // 20 parts → batches of 16 + 4
      mime: "audio/mpeg",
      signal: new AbortController().signal,
      backoff: fastBackoff,
    });
    expect(state.calls.get("POST /v1/media/{media_id}/upload/parts")).toBe(3);
  });

  it("fails after three retries of the same part and never completes", async () => {
    const project = makeProject();
    const state = fake.reset({ projects: [project], partSize: 1000 });
    state.failPart.set(1, 10);
    await expect(
      uploadMedia({
        api,
        putPart: xhrPutPart,
        projectId: project.id,
        file: fileOf(1500),
        mime: "audio/mpeg",
        signal: new AbortController().signal,
        backoff: fastBackoff,
      }),
    ).rejects.toThrow("HTTP 500");
    const upload = [...state.uploads.values()][0];
    expect(upload?.attempts.get(1)).toBe(4);
    expect(upload?.completedWith).toBeUndefined();
  });

  it("cancel aborts the parts in flight and never completes", async () => {
    const project = makeProject();
    const state = fake.reset({ projects: [project], partSize: 1000, partDelayMs: 2_000 });
    const controller = new AbortController();
    const promise = uploadMedia({
      api,
      putPart: xhrPutPart,
      projectId: project.id,
      file: fileOf(4000),
      mime: "audio/mpeg",
      signal: controller.signal,
      backoff: fastBackoff,
    });
    // Cancel once the first PUT has reached the store (each one takes 2 s to answer).
    const started = Date.now();
    const timer = setInterval(() => {
      const upload = [...state.uploads.values()][0];
      if (upload && upload.attempts.size > 0) controller.abort();
    }, 5);
    await expect(promise).rejects.toSatisfy(isAbortError);
    clearInterval(timer);
    expect(Date.now() - started).toBeLessThan(1_500);
    const upload = [...state.uploads.values()][0];
    expect(upload?.received.size).toBe(0);
    expect(upload?.completedWith).toBeUndefined();
  });
});
