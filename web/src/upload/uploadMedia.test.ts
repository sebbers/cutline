// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

import { createApi } from "../api/client";
import { TEST_ORIGIN } from "../api/testing/contractHttp";
import { makeProject } from "../api/testing/fakeBackend";
import { setupFakeBackend } from "../api/testing/server";
import { isAbortError } from "./plan";
import { createXhrPutPart, xhrPutPart } from "./putPart";
import { uploadMedia, type UploadProgress } from "./uploadMedia";

const fake = setupFakeBackend();
const api = createApi({ baseUrl: TEST_ORIGIN });
const fastBackoff = { baseMs: 1, maxMs: 5, jitter: 0 };

function fileOf(size: number, name = "talk.mp3"): File {
  return new File([new Uint8Array(size)], name, { type: "audio/mpeg" });
}

function firstUpload(state: ReturnType<typeof fake.reset>) {
  const upload = [...state.uploads.values()][0];
  if (!upload) throw new Error("no upload started");
  return upload;
}

function expectMonotonic(progress: UploadProgress[]) {
  for (let i = 1; i < progress.length; i += 1) {
    expect(progress[i]?.sentBytes ?? 0).toBeGreaterThanOrEqual(progress[i - 1]?.sentBytes ?? 0);
  }
}

describe("uploadMedia", () => {
  it("uploads every part, retries a failed part, then completes with the ETags in order", async () => {
    const project = makeProject();
    const state = fake.reset({ projects: [project], partSize: 1000 });
    state.failPart.set(2, 1); // part 2 fails once, then succeeds

    const progress: UploadProgress[] = [];
    const retries: number[] = [];
    const abortUpload = vi.fn(() => Promise.resolve());
    const completing = vi.fn();
    const result = await uploadMedia({
      api,
      putPart: xhrPutPart,
      abortUpload,
      projectId: project.id,
      file: fileOf(3500),
      mime: "audio/mpeg",
      signal: new AbortController().signal,
      concurrency: 2,
      backoff: fastBackoff,
      onProgress: (p) => progress.push(p),
      onRetry: (part) => retries.push(part),
      onCompleting: completing,
    });

    const upload = firstUpload(state);
    expect(upload.partCount).toBe(4);
    expect(upload.attempts.get(2)).toBe(2);
    expect([...upload.received.values()].reduce((a, b) => a + b, 0)).toBe(3500);
    expect(upload.completedWith).toEqual([1, 2, 3, 4].map((n) => ({ part_number: n, etag: `"etag-${n}"` })));
    expect(retries).toEqual([2]);
    expect(completing).toHaveBeenCalledTimes(1);
    expect(abortUpload).not.toHaveBeenCalled();
    expect(result.media.state).toBe("uploaded");
    expectMonotonic(progress);
    expect(progress.at(-1)).toEqual({ sentBytes: 3500, totalBytes: 3500, fraction: 1 });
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

  it("retries a 403 (expired signature) with a NEW URL", async () => {
    const project = makeProject();
    const state = fake.reset({ projects: [project], partSize: 1000 });
    state.failPart.set(1, 1);
    state.failStatus.set(1, 403);
    await uploadMedia({
      api,
      putPart: xhrPutPart,
      projectId: project.id,
      file: fileOf(1500),
      mime: "audio/mpeg",
      signal: new AbortController().signal,
      backoff: fastBackoff,
    });
    const urls = firstUpload(state).putUrls.get(1) ?? [];
    expect(urls).toHaveLength(2);
    expect(urls[1]).not.toBe(urls[0]);
  });

  it("asks a failed URL batch again once, without spending any part's retries", async () => {
    const project = makeProject();
    const state = fake.reset({ projects: [project], partSize: 1000 });
    state.failUrls.set(1, 1); // the first batch (parts 1–3) fails once
    const retries: number[] = [];
    await uploadMedia({
      api,
      putPart: xhrPutPart,
      projectId: project.id,
      file: fileOf(3000),
      mime: "audio/mpeg",
      signal: new AbortController().signal,
      backoff: fastBackoff,
      onRetry: (part) => retries.push(part),
    });
    expect(retries).toEqual([]);
    expect(state.calls.get("POST /v1/media/{media_id}/upload/parts")).toBe(2);
    expect(firstUpload(state).completedWith).toHaveLength(3);
  });

  it("replaces a cached URL that expires within 60 s before using it", async () => {
    const project = makeProject();
    const state = fake.reset({ projects: [project], partSize: 1000 });
    const now = Date.parse("2026-11-29T12:00:00Z");
    state.urlExpiresAt = "2026-11-29T12:00:30Z"; // only 30 s left
    const ask = vi.fn();
    state.onPut = (part) => {
      ask(part);
      state.urlExpiresAt = "2026-11-29T13:00:00Z"; // later batches are good for an hour
    };
    await uploadMedia({
      api,
      putPart: xhrPutPart,
      projectId: project.id,
      file: fileOf(2000),
      mime: "audio/mpeg",
      signal: new AbortController().signal,
      concurrency: 1,
      backoff: fastBackoff,
      now: () => now,
    });
    // Batch 1 brought parts 1–2 with 30 s left. Part 1 used its URL straight away (it was
    // just issued); part 2's cached URL was replaced rather than used. Without the expiry
    // rule this would be a single request.
    expect(ask.mock.calls.map((c) => c[0] as number)).toEqual([1, 2]);
    expect(state.calls.get("POST /v1/media/{media_id}/upload/parts")).toBe(2);
    expect(firstUpload(state).completedWith).toHaveLength(2);
  });

  it("gives up after three retries of a part, aborts the upload and never completes", async () => {
    const project = makeProject();
    const state = fake.reset({ projects: [project], partSize: 1000 });
    state.failPart.set(1, 10);
    const abortUpload = vi.fn(() => Promise.resolve());
    await expect(
      uploadMedia({
        api,
        putPart: xhrPutPart,
        abortUpload,
        projectId: project.id,
        file: fileOf(1500),
        mime: "audio/mpeg",
        signal: new AbortController().signal,
        backoff: fastBackoff,
      }),
    ).rejects.toThrow("HTTP 500");
    const upload = firstUpload(state);
    expect(upload.attempts.get(1)).toBe(4);
    expect(upload.completedWith).toBeUndefined();
    expect(abortUpload).toHaveBeenCalledWith(upload.mediaId);
  });

  it("aborts and retries a part that stops making progress", async () => {
    const project = makeProject();
    const state = fake.reset({ projects: [project], partSize: 1000 });
    state.hangPart.set(1, 1); // the first PUT of part 1 never answers
    const retries: number[] = [];
    await uploadMedia({
      api,
      putPart: createXhrPutPart({ stallMs: 50 }),
      projectId: project.id,
      file: fileOf(1500),
      mime: "audio/mpeg",
      signal: new AbortController().signal,
      backoff: fastBackoff,
      onRetry: (part) => retries.push(part),
    });
    expect(retries).toEqual([1]);
    expect(firstUpload(state).attempts.get(1)).toBe(2);
    expect(firstUpload(state).completedWith).toHaveLength(2);
  });

  it("cancel aborts the parts in flight, aborts the upload and never completes", async () => {
    const project = makeProject();
    const controller = new AbortController();
    const state = fake.reset({
      projects: [project],
      partSize: 1000,
      partDelayMs: 5_000,
      // Cancel the moment the first PUT reaches the store.
      onPut: () => {
        controller.abort();
      },
    });
    const abortUpload = vi.fn(() => Promise.resolve());
    await expect(
      uploadMedia({
        api,
        putPart: xhrPutPart,
        abortUpload,
        projectId: project.id,
        file: fileOf(4000),
        mime: "audio/mpeg",
        signal: controller.signal,
        backoff: fastBackoff,
      }),
    ).rejects.toSatisfy(isAbortError);
    const upload = firstUpload(state);
    expect(upload.received.size).toBe(0);
    expect(upload.completedWith).toBeUndefined();
    expect(abortUpload).toHaveBeenCalledWith(upload.mediaId);
  });
});
