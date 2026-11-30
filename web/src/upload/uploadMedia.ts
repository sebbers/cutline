/**
 * The whole presigned multipart upload: init → part URLs (fetched lazily, in batches) →
 * parallel part PUTs with retry → complete. Cancelling aborts every request in flight.
 */
import type { Api, CompletedPart, UploadCompleteResponse, UploadInitResponse, UploadMime } from "../api/client";
import { ApiError } from "../api/errors";
import {
  type BackoffOptions,
  DEFAULT_BACKOFF,
  DEFAULT_CONCURRENCY,
  DEFAULT_RETRIES,
  ProgressTracker,
  abortError,
  planParts,
  runPool,
  withRetry,
} from "./plan";
import { PartUploadError, type PutPart } from "./putPart";

/** How many part URLs to ask for at once. */
export const URL_BATCH = 16;

export interface UploadProgress {
  sentBytes: number;
  totalBytes: number;
  fraction: number;
}

export interface UploadMediaOptions {
  api: Pick<Api, "initUpload" | "partUrls" | "completeUpload">;
  putPart: PutPart;
  projectId: string;
  file: Blob & { name: string };
  mime: UploadMime;
  signal: AbortSignal;
  concurrency?: number;
  retries?: number;
  backoff?: BackoffOptions;
  onInit?: (init: UploadInitResponse) => void;
  onProgress?: (progress: UploadProgress) => void;
  onRetry?: (partNumber: number, retry: number, error: unknown) => void;
}

function shouldRetry(error: unknown): boolean {
  if (error instanceof PartUploadError) return error.retryable;
  // Failing to fetch a fresh part URL: retry server errors only.
  if (error instanceof ApiError) return error.status >= 500;
  return true;
}

export async function uploadMedia(options: UploadMediaOptions): Promise<UploadCompleteResponse> {
  const { api, file, signal } = options;
  if (signal.aborted) throw abortError();

  const init = await api.initUpload(
    options.projectId,
    { filename: file.name, mime: options.mime, size_bytes: file.size },
    { signal },
  );
  options.onInit?.(init);
  const mediaId = init.media_id;

  const parts = planParts(file.size, init.part_size_bytes);
  if (parts.length !== init.part_count) {
    throw new Error(`The server planned ${init.part_count} parts but the file splits into ${parts.length}.`);
  }

  // Part URLs: asked for in batches as the pool reaches them, so none sit around expiring.
  const urls = new Map<number, Promise<string>>();
  const requestUrls = (numbers: number[]) => {
    const batch = api.partUrls(mediaId, numbers, { signal });
    for (const n of numbers) {
      const url = batch.then((response) => {
        const found = response.parts.find((p) => p.part_number === n);
        if (!found) throw new Error(`The server sent no URL for part ${n}.`);
        return found.url;
      });
      // Stop unhandled-rejection noise for batch members nobody awaits after a cancel.
      url.catch(() => undefined);
      urls.set(n, url);
    }
  };
  const urlFor = (partNumber: number, fresh: boolean): Promise<string> => {
    if (fresh) urls.delete(partNumber);
    if (!urls.has(partNumber)) {
      const numbers = fresh
        ? [partNumber]
        : parts
            .map((p) => p.partNumber)
            .filter((n) => n >= partNumber && !urls.has(n))
            .slice(0, URL_BATCH);
      requestUrls(numbers);
    }
    return urls.get(partNumber) as Promise<string>;
  };

  const tracker = new ProgressTracker(file.size);
  const report = () => {
    options.onProgress?.({ sentBytes: tracker.bytes, totalBytes: tracker.total, fraction: tracker.fraction });
  };
  report();

  const completed = await runPool(
    parts,
    options.concurrency ?? DEFAULT_CONCURRENCY,
    (part, poolSignal) =>
      withRetry<CompletedPart>(
        async (attempt) => {
          // A retry gets a fresh URL: the old one may have expired (S3 answers 403).
          const url = await urlFor(part.partNumber, attempt > 0);
          tracker.set(part.partNumber, 0);
          report();
          const etag = await options.putPart(url, file.slice(part.start, part.end), {
            signal: poolSignal,
            onProgress: (loaded) => {
              tracker.set(part.partNumber, Math.min(loaded, part.end - part.start));
              report();
            },
          });
          tracker.set(part.partNumber, part.end - part.start);
          report();
          return { part_number: part.partNumber, etag };
        },
        {
          retries: options.retries ?? DEFAULT_RETRIES,
          backoff: options.backoff ?? DEFAULT_BACKOFF,
          signal: poolSignal,
          shouldRetry,
          onRetry: (retry, error) => {
            tracker.set(part.partNumber, 0);
            report();
            options.onRetry?.(part.partNumber, retry, error);
          },
        },
      ),
    signal,
  );

  completed.sort((a, b) => a.part_number - b.part_number);
  return api.completeUpload(mediaId, completed, { signal });
}
