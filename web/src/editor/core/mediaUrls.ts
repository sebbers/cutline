/**
 * Keeps the presigned `playback_url` and `peaks_url` fresh.
 *
 * Both URLs are SigV4 presigned GETs that expire. The refresher reads the expiry from the
 * playback URL (`X-Amz-Date` + `X-Amz-Expires`) and refetches GET /v1/media/{id} at 80% of
 * the URL's lifetime (at least `minDelayMs`, and at most `maxDelayMs`, the conservative
 * interval used when the URL carries no expiry). Each new snapshot goes into the store with
 * `store.setMedia`, which swaps the URLs without touching playback: the player must only
 * load a new URL when its current one fails (see `getPlaybackUrl`), never on every refresh.
 *
 * While `peaks_url` is still null (the peaks job may finish after "ready", and the live
 * feed stops at ready) it also polls every `peaksPollMs` until the peaks arrive.
 */
import type { Media } from "../../api/types";
import type { EditorStore } from "./store";

export const MEDIA_REFRESH_MAX_MS = 5 * 60_000;
const MIN_DELAY_MS = 5_000;
const PEAKS_POLL_MS = 5_000;
const ERROR_RETRY_MS = 15_000;

export interface MediaUrlsOptions {
  store: EditorStore;
  fetchMedia: (mediaId: string) => Promise<Media>;
  /** Wall clock, for the expiry maths. */
  now?: () => number;
  minDelayMs?: number;
  maxDelayMs?: number;
  peaksPollMs?: number;
  errorRetryMs?: number;
}

export interface MediaUrls {
  /**
   * A freshly signed playback URL, for a player whose current URL failed (403 after expiry,
   * network error). Refetches the media now; concurrent calls share one request.
   */
  getPlaybackUrl: () => Promise<string>;
  /** Refetch the media now (and reschedule). */
  refresh: () => Promise<Media>;
  dispose: () => void;
}

/**
 * When a SigV4 presigned URL was signed and when it expires (epoch ms), or null if it
 * doesn't say. `X-Amz-Date` is `YYYYMMDDTHHMMSSZ`; `X-Amz-Expires` is seconds.
 */
export function presignedWindow(url: string | null | undefined): { signedAt: number; expiresAt: number } | null {
  if (!url) return null;
  let params: URLSearchParams;
  try {
    params = new URL(url).searchParams;
  } catch {
    return null;
  }
  const date = params.get("X-Amz-Date") ?? params.get("x-amz-date");
  const expires = params.get("X-Amz-Expires") ?? params.get("x-amz-expires");
  if (date === null || expires === null) return null;
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(date);
  const seconds = Number(expires);
  if (m === null || !Number.isFinite(seconds) || seconds <= 0) return null;
  const [, y, mo, d, h, mi, s] = m.map(Number) as [number, number, number, number, number, number, number];
  const signedAt = Date.UTC(y, mo - 1, d, h, mi, s);
  return { signedAt, expiresAt: signedAt + seconds * 1000 };
}

/** How long to wait before refreshing `media`'s URLs. */
export function refreshDelay(
  media: Media,
  now: number,
  opts: { minDelayMs?: number; maxDelayMs?: number; peaksPollMs?: number } = {},
): number {
  const min = opts.minDelayMs ?? MIN_DELAY_MS;
  const max = opts.maxDelayMs ?? MEDIA_REFRESH_MAX_MS;
  let delay = max;
  const signed = presignedWindow(media.playback_url ?? media.peaks_url);
  if (signed !== null) {
    // Refresh at 80% of the URL's lifetime.
    const at = signed.signedAt + 0.8 * (signed.expiresAt - signed.signedAt);
    delay = Math.min(delay, at - now);
  }
  if (media.peaks_url == null) delay = Math.min(delay, opts.peaksPollMs ?? PEAKS_POLL_MS);
  return Math.max(min, Math.min(max, Math.round(delay)));
}

export function createMediaUrls(options: MediaUrlsOptions): MediaUrls {
  const { store, fetchMedia } = options;
  const now = options.now ?? (() => Date.now());
  const errorRetryMs = options.errorRetryMs ?? ERROR_RETRY_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: Promise<Media> | null = null;
  let disposed = false;

  const schedule = (ms: number) => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (disposed) return;
    timer = setTimeout(() => {
      timer = null;
      refresh().catch(() => undefined);
    }, ms);
  };

  const scheduleFor = (media: Media) => {
    schedule(refreshDelay(media, now(), options));
  };

  function refresh(): Promise<Media> {
    if (pending !== null) return pending;
    const mediaId = store.getState().media.id;
    const request = fetchMedia(mediaId).then(
      (media) => {
        pending = null;
        if (!disposed) {
          store.setMedia(media);
          scheduleFor(media);
        }
        return media;
      },
      (error: unknown) => {
        pending = null;
        schedule(errorRetryMs);
        throw error;
      },
    );
    pending = request;
    return request;
  }

  scheduleFor(store.getState().media);

  return {
    async getPlaybackUrl() {
      const media = await refresh();
      if (!media.playback_url) throw new Error("This media has no playback URL");
      return media.playback_url;
    },
    refresh,
    dispose() {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
