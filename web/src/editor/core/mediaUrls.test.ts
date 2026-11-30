import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Media } from "../../api/types";
import { presignedUrl } from "../testing/fixtures";
import { createTestStore } from "../testing/storeFactory";
import { createMediaUrls, MEDIA_REFRESH_MAX_MS, presignedWindow, refreshDelay } from "./mediaUrls";

const SIGNED = new Date("2026-11-30T12:00:00Z");
const T0 = SIGNED.getTime();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(SIGNED);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("presignedWindow", () => {
  it("reads X-Amz-Date and X-Amz-Expires", () => {
    expect(presignedWindow(presignedUrl("/m", SIGNED, 3600))).toEqual({ signedAt: T0, expiresAt: T0 + 3_600_000 });
  });

  it("returns null for URLs without a usable expiry", () => {
    expect(presignedWindow(null)).toBeNull();
    expect(presignedWindow("not a url")).toBeNull();
    expect(presignedWindow("https://x.test/m?X-Amz-Date=yesterday&X-Amz-Expires=60")).toBeNull();
    expect(presignedWindow("https://x.test/m?X-Amz-Date=20261130T120000Z&X-Amz-Expires=0")).toBeNull();
    expect(presignedWindow("https://x.test/m")).toBeNull();
  });
});

describe("refreshDelay", () => {
  const media = (overrides: Partial<Media>) => createTestStore({ media: overrides }).media;

  it("refreshes at 80% of the URL's lifetime, capped at the conservative interval", () => {
    const m = media({ playback_url: presignedUrl("/m", SIGNED, 600), peaks_url: presignedUrl("/p", SIGNED, 600) });
    expect(refreshDelay(m, T0)).toBe(MEDIA_REFRESH_MAX_MS); // 80% of 10 min is past the 5 min cap
    const short = media({ playback_url: presignedUrl("/m", SIGNED, 100), peaks_url: presignedUrl("/p", SIGNED, 100) });
    expect(refreshDelay(short, T0 + 10_000)).toBe(70_000);
  });

  it("uses the conservative interval without an expiry, and never less than the minimum", () => {
    const m = media({ playback_url: "https://storage.test/m", peaks_url: "https://storage.test/p" });
    expect(refreshDelay(m, T0)).toBe(MEDIA_REFRESH_MAX_MS);
    const expired = media({ playback_url: presignedUrl("/m", SIGNED, 60), peaks_url: "https://storage.test/p" });
    expect(refreshDelay(expired, T0 + 3_600_000)).toBe(5_000);
  });

  it("polls quickly while the peaks are missing", () => {
    expect(refreshDelay(media({ peaks_url: null }), T0)).toBe(5_000);
  });
});

describe("createMediaUrls", () => {
  function setup(lifetimeSeconds = 100) {
    const { store, media } = createTestStore({
      media: {
        playback_url: presignedUrl("/media/a", SIGNED, lifetimeSeconds),
        peaks_url: presignedUrl("/peaks/a", SIGNED, lifetimeSeconds),
      },
    });
    let n = 0;
    const fetchMedia = vi.fn((id: string): Promise<Media> => {
      n += 1;
      const now = new Date(Date.now());
      return Promise.resolve({
        ...media,
        id,
        playback_url: presignedUrl(`/media/a${n}`, now, lifetimeSeconds),
        peaks_url: presignedUrl(`/peaks/a${n}`, now, lifetimeSeconds),
      });
    });
    const urls = createMediaUrls({ store, fetchMedia });
    return { store, media, fetchMedia, urls };
  }

  it("refetches the media before the URLs expire and swaps them into the store", async () => {
    const { store, fetchMedia, urls } = setup(100);
    await vi.advanceTimersByTimeAsync(79_999);
    expect(fetchMedia).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMedia).toHaveBeenCalledTimes(1);
    expect(store.getState().media.playback_url).toContain("/media/a1?");
    expect(store.getState().media.peaks_url).toContain("/peaks/a1?");
    // And again, 80 s after the new signature.
    await vi.advanceTimersByTimeAsync(80_000);
    expect(fetchMedia).toHaveBeenCalledTimes(2);
    expect(store.getState().media.playback_url).toContain("/media/a2?");
    urls.dispose();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetchMedia).toHaveBeenCalledTimes(2);
  });

  it("getPlaybackUrl fetches a fresh URL now, sharing one request between callers", async () => {
    const { fetchMedia, urls } = setup(3600);
    const [a, b] = await Promise.all([urls.getPlaybackUrl(), urls.getPlaybackUrl()]);
    expect(fetchMedia).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    expect(a).toContain("/media/a1?");
    urls.dispose();
  });

  it("retries after a failed refresh", async () => {
    const { store, media } = createTestStore({ media: { playback_url: "https://storage.test/m" } });
    const fetchMedia = vi
      .fn<(id: string) => Promise<Media>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ ...media, playback_url: "https://storage.test/fresh" });
    const urls = createMediaUrls({ store, fetchMedia, errorRetryMs: 1000 });
    await expect(urls.refresh()).rejects.toThrow("offline");
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMedia).toHaveBeenCalledTimes(2);
    expect(store.getState().media.playback_url).toBe("https://storage.test/fresh");
    urls.dispose();
  });

  it("polls until the peaks arrive, then slows down", async () => {
    const { store, media } = createTestStore({ media: { peaks_url: null, playback_url: "https://storage.test/m" } });
    let calls = 0;
    const fetchMedia = vi.fn(() => {
      calls += 1;
      return Promise.resolve(calls < 2 ? media : { ...media, peaks_url: "https://storage.test/p" });
    });
    const urls = createMediaUrls({ store, fetchMedia });
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.getState().media.peaks_url).toBe("https://storage.test/p");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMedia).toHaveBeenCalledTimes(2);
    urls.dispose();
  });
});
