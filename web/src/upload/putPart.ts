/**
 * PUT one part to its presigned URL. XMLHttpRequest rather than fetch, because only XHR
 * reports upload progress. The bucket's CORS rules must expose the ETag header.
 *
 * Two guards keep a dead connection from hanging the upload: a stall watchdog (no progress
 * for `stallMs` → abort, and the caller retries) and a generous overall `xhr.timeout`.
 */
import { abortError } from "./plan";

export class PartUploadError extends Error {
  override readonly name = "PartUploadError";

  constructor(
    /** 0 when the request got no answer (network error, stall or timeout). */
    readonly status: number,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export interface PutPartOptions {
  signal: AbortSignal;
  onProgress?: (loadedBytes: number) => void;
}

/** Resolves with the part's ETag. */
export type PutPart = (url: string, body: Blob, options: PutPartOptions) => Promise<string>;

/** 4xx means the request itself is wrong, except an expired signature (403), a timeout or throttling. */
export function isRetryableStatus(status: number): boolean {
  return status === 0 || status === 403 || status === 408 || status === 429 || status >= 500;
}

export const DEFAULT_STALL_MS = 30_000;
/** Hard ceiling per part: 8 MB in 10 minutes is ~14 kB/s, slower than any usable link. */
export const DEFAULT_PART_TIMEOUT_MS = 10 * 60_000;

export interface XhrPutPartOptions {
  stallMs?: number;
  timeoutMs?: number;
}

export function createXhrPutPart({
  stallMs = DEFAULT_STALL_MS,
  timeoutMs = DEFAULT_PART_TIMEOUT_MS,
}: XhrPutPartOptions = {}): PutPart {
  return (url, body, { signal, onProgress }) =>
    new Promise<string>((resolve, reject) => {
      if (signal.aborted) {
        reject(abortError());
        return;
      }
      const xhr = new XMLHttpRequest();
      let stalled = false;
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const armWatchdog = () => {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          stalled = true;
          xhr.abort();
        }, stallMs);
      };
      const onAbort = () => {
        xhr.abort();
      };
      const done = () => {
        clearTimeout(watchdog);
        signal.removeEventListener("abort", onAbort);
      };

      xhr.open("PUT", url);
      xhr.timeout = timeoutMs;
      xhr.upload.onprogress = (event) => {
        armWatchdog();
        if (event.lengthComputable) onProgress?.(event.loaded);
      };
      xhr.onload = () => {
        done();
        if (xhr.status >= 200 && xhr.status < 300) {
          const etag = xhr.getResponseHeader("ETag");
          if (etag === null || etag === "") {
            reject(new PartUploadError(xhr.status, "The storage server didn't return an ETag for a part.", false));
            return;
          }
          onProgress?.(body.size);
          resolve(etag);
          return;
        }
        reject(
          new PartUploadError(xhr.status, `A part failed to upload (HTTP ${xhr.status}).`, isRetryableStatus(xhr.status)),
        );
      };
      xhr.onerror = () => {
        done();
        reject(new PartUploadError(0, "A part failed to upload (network error).", true));
      };
      xhr.ontimeout = () => {
        done();
        reject(new PartUploadError(0, "A part took too long to upload.", true));
      };
      xhr.onabort = () => {
        done();
        reject(stalled ? new PartUploadError(0, "A part stopped making progress.", true) : abortError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      armWatchdog();
      xhr.send(body);
    });
}

export const xhrPutPart: PutPart = createXhrPutPart();
