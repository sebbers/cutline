/**
 * The whole presigned multipart upload: init → part URLs (fetched lazily, in batches) →
 * parallel part PUTs with retry → complete. Cancelling aborts every request in flight.
 *
 * If the upload is cancelled or fails before complete is sent, `abortUpload(mediaId)` is
 * called so the server can drop the multipart upload and free the project for a new one.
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
/** A URL that expires sooner than this is replaced before use. */
export const URL_EXPIRY_MARGIN_MS = 60_000;

export interface UploadProgress {
  sentBytes: number;
  totalBytes: number;
  fraction: number;
}

export type AbortUpload = (mediaId: string) => Promise<void>;

export interface UploadMediaOptions {
  api: Pick<Api, "initUpload" | "partUrls" | "completeUpload">;
  putPart: PutPart;
  projectId: string;
  file: Blob & { name: string };
  mime: UploadMime;
  signal: AbortSignal;
  /** Called (best effort, errors ignored) when the upload ends early. */
  abortUpload?: AbortUpload;
  concurrency?: number;
  retries?: number;
  backoff?: BackoffOptions;
  now?: () => number;
  onInit?: (init: UploadInitResponse) => void;
  onProgress?: (progress: UploadProgress) => void;
  onRetry?: (partNumber: number, retry: number, error: unknown) => void;
  /** Every part is stored and complete is about to be sent; cancelling is no longer offered. */
  onCompleting?: () => void;
}

function shouldRetry(error: unknown): boolean {
  if (error instanceof PartUploadError) return error.retryable;
  // Failing to fetch part URLs: retry server errors only.
  if (error instanceof ApiError) return error.status >= 500;
  return true;
}

interface PartUrlEntry {
  url: string;
  expiresAt: number;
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
  let completeSent = false;

  try {
    const parts = planParts(file.size, init.part_size_bytes);
    if (parts.length !== init.part_count) {
      throw new Error(`The server planned ${init.part_count} parts but the file splits into ${parts.length}.`);
    }
    const backoff = options.backoff ?? DEFAULT_BACKOFF;
    const now = options.now ?? Date.now;

    // Part URLs: asked for in batches as the pool reaches them. A failed batch is asked for
    // again once, and a failure never sticks: the next caller fetches afresh.
    const urls = new Map<number, Promise<PartUrlEntry>>();
    const requestUrls = (numbers: number[]) => {
      const batch = withRetry(() => api.partUrls(mediaId, numbers, { signal }), {
        retries: 1,
        backoff,
        signal,
        shouldRetry,
      });
      for (const n of numbers) {
        const entry = batch.then((response) => {
          const found = response.parts.find((p) => p.part_number === n);
          if (!found) throw new Error(`The server sent no URL for part ${n}.`);
          const expiresAt = Date.parse(response.expires_at);
          return { url: found.url, expiresAt: Number.isNaN(expiresAt) ? Infinity : expiresAt };
        });
        entry.catch(() => {
          if (urls.get(n) === entry) urls.delete(n);
        });
        urls.set(n, entry);
      }
    };
    const usable = (entry: PartUrlEntry | null): entry is PartUrlEntry =>
      entry !== null && entry.expiresAt - now() > URL_EXPIRY_MARGIN_MS;

    const urlFor = async (partNumber: number, fresh: boolean): Promise<string> => {
      if (!fresh) {
        const cached = urls.get(partNumber);
        if (cached) {
          const entry = await cached.catch(() => null);
          if (usable(entry)) return entry.url;
        }
      }
      urls.delete(partNumber);
      const numbers = fresh
        ? [partNumber]
        : parts
            .map((p) => p.partNumber)
            .filter((n) => n === partNumber || (n > partNumber && !urls.has(n)))
            .slice(0, URL_BATCH);
      requestUrls(numbers);
      const entry = urls.get(partNumber);
      if (!entry) throw new Error(`No URL request for part ${partNumber}.`);
      return (await entry).url;
    };

    // Progress shown to the user never runs backwards, even when a part restarts.
    const tracker = new ProgressTracker(file.size);
    let shown = 0;
    const report = () => {
      shown = Math.max(shown, tracker.bytes);
      options.onProgress?.({
        sentBytes: shown,
        totalBytes: tracker.total,
        fraction: tracker.total > 0 ? Math.min(1, shown / tracker.total) : 1,
      });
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
            backoff,
            signal: poolSignal,
            shouldRetry,
            onRetry: (retry, error) => {
              tracker.set(part.partNumber, 0);
              options.onRetry?.(part.partNumber, retry, error);
            },
          },
        ),
      signal,
    );

    completed.sort((a, b) => a.part_number - b.part_number);
    options.onCompleting?.();
    completeSent = true;
    return await api.completeUpload(mediaId, completed);
  } catch (error) {
    // Once complete is sent its outcome is unknown, so only the user's "Start over" aborts.
    if (!completeSent && options.abortUpload) {
      await options.abortUpload(mediaId).catch(() => undefined);
    }
    throw error;
  }
}
