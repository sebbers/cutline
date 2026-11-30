/**
 * PUT one part to its presigned URL. XMLHttpRequest rather than fetch, because only XHR
 * reports upload progress. The bucket's CORS rules must expose the ETag header.
 */
import { abortError } from "./plan";

export class PartUploadError extends Error {
  override readonly name = "PartUploadError";

  constructor(
    /** 0 when the request got no answer. */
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

export const xhrPutPart: PutPart = (url, body, { signal, onProgress }) =>
  new Promise<string>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const xhr = new XMLHttpRequest();
    const onAbort = () => {
      xhr.abort();
    };
    const done = () => {
      signal.removeEventListener("abort", onAbort);
    };

    xhr.open("PUT", url);
    xhr.upload.onprogress = (event) => {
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
    xhr.ontimeout = xhr.onerror;
    xhr.onabort = () => {
      done();
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    xhr.send(body);
  });
