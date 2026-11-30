// @vitest-environment jsdom
/**
 * The public share page against the MSW fake backend: no sign-in, the export file with
 * native controls and a captions track, the synced transcript (timeupdate highlights,
 * click seeks), the 404 for revoked or unknown links, and the refetch before expiry.
 */
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PublicShare } from "../api/client";
import type { FakeState } from "../api/testing/fakeBackend";
import { setupFakeBackend } from "../api/testing/server";
import { renderApp } from "../app/testing/renderApp";
import { MAX_TIMEOUT_MS, refetchDelayMs, wordAt } from "./transcriptSync";

const fake = setupFakeBackend();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const TOKEN = "share-token-0123456789abcdef";

function makeShare(overrides: Partial<PublicShare> = {}): PublicShare {
  return {
    title: "Launch talk",
    revision: 4,
    media: {
      playback_url: "https://storage.test/exports/e1/media.mp4?sig=1",
      mime: "video/mp4",
      duration_ms: 3000,
      has_video: true,
      width: 1080,
      height: 1920,
    },
    captions_url: "https://storage.test/exports/e1/edit.vtt?sig=1",
    words: [
      { text: "Welcome", start_ms: 0, end_ms: 400 },
      { text: "everyone", start_ms: 500, end_ms: 900 },
      { text: "goodbye", start_ms: 1200, end_ms: 1600 },
    ],
    expires_at: "2099-01-01T00:00:00Z",
    ...overrides,
  };
}

function openShare(share: PublicShare | null, setup?: (state: FakeState) => void) {
  const state = fake.reset({ signedIn: false });
  if (share !== null) state.publicShares.set(TOKEN, share);
  setup?.(state);
  const view = renderApp(`/s/${TOKEN}`);
  return { ...view, state };
}

/**
 * jsdom media elements don't load or play: give the element a settable clock, a loaded
 * state, `currentSrc` from its src attribute, and a play() that records the call.
 */
function mediaClock(el: HTMLMediaElement) {
  let t = 0;
  let paused = true;
  const play = vi.fn(() => {
    paused = false;
    return Promise.resolve();
  });
  const define = (name: string, get: () => unknown, set?: (v: number) => void) => {
    Object.defineProperty(el, name, { configurable: true, get, ...(set ? { set } : {}) });
  };
  define("currentTime", () => t, (v) => {
    t = v;
  });
  define("paused", () => paused);
  define("readyState", () => 4);
  define("currentSrc", () => el.getAttribute("src") ?? "");
  Object.defineProperty(el, "play", { configurable: true, value: play });
  return {
    at(seconds: number) {
      t = seconds;
      fireEvent.timeUpdate(el);
    },
    set(seconds: number) {
      t = seconds;
    },
    get: () => t,
    playing() {
      paused = false;
      fireEvent.play(el);
    },
    play,
  };
}

describe("transcriptSync", () => {
  const words = makeShare().words;
  it("finds the word that is playing", () => {
    expect(wordAt(words, -1)).toBe(-1);
    expect(wordAt(words, 0)).toBe(0);
    expect(wordAt(words, 450)).toBe(0); // in the gap: the last word stays lit
    expect(wordAt(words, 500)).toBe(1);
    expect(wordAt(words, 5000)).toBe(2);
    expect(wordAt([], 10)).toBe(-1);
  });

  it("refetches shortly before the URLs expire", () => {
    const now = Date.parse("2026-11-30T12:00:00Z");
    expect(refetchDelayMs("2026-11-30T18:00:00Z", now)).toBe(6 * 3600_000 - 5 * 60_000);
    expect(refetchDelayMs("2026-11-30T12:01:00Z", now)).toBe(50_000);
    expect(refetchDelayMs("2026-11-30T11:00:00Z", now)).toBe(1_000);
    // Beyond what setTimeout can wait (it would fire at once): clamped.
    expect(refetchDelayMs("2099-01-01T00:00:00Z", now)).toBe(MAX_TIMEOUT_MS);
  });
});

describe("SharePage", () => {
  it("plays the export with captions and a transcript, without signing in", async () => {
    // Checked at the fetch boundary: MSW rebuilds the Request and drops `credentials`.
    const original = globalThis.fetch;
    const sent: { url: string; credentials: RequestCredentials }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (input instanceof Request) sent.push({ url: input.url, credentials: input.credentials });
      return original(input, init);
    });
    const { state } = openShare(makeShare({ language: "de" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Launch talk" })).toBeTruthy();
    const video = screen.getByTestId("share-media");
    expect(video.tagName).toBe("VIDEO");
    expect(video.getAttribute("src")).toBe("https://storage.test/exports/e1/media.mp4?sig=1");
    expect(video.hasAttribute("controls")).toBe(true);
    const track = video.querySelector("track");
    expect(track?.getAttribute("kind")).toBe("captions");
    expect(track?.getAttribute("src")).toBe("https://storage.test/exports/e1/edit.vtt?sig=1");
    expect(track?.getAttribute("srclang")).toBe("de");
    const transcript = screen.getByRole("region", { name: "Transcript" });
    expect(within(transcript).getAllByRole("button").map((b) => b.textContent)).toEqual([
      "Welcome",
      "everyone",
      "goodbye",
    ]);
    expect(screen.getByText(/Made with/).closest("footer")).toBeTruthy();
    await waitFor(() => {
      expect(document.title).toBe("Launch talk · Cutline");
    });
    // Outside AuthProvider: no session probe, and the request carries no cookies.
    expect(state.calls.get("GET /v1/auth/me")).toBeUndefined();
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((r) => r.url.includes("/v1/public/share/") && r.credentials === "omit")).toBe(true);
  });

  it("falls back to English captions when the language is unknown", async () => {
    openShare(makeShare({ language: null }));
    const video = await screen.findByTestId("share-media");
    expect(video.querySelector("track")?.getAttribute("srclang")).toBe("en");
  });

  it("asks browsers to send no referrer while mounted", async () => {
    const view = openShare(makeShare());
    await screen.findByTestId("share-media");
    const meta = () => document.head.querySelectorAll('meta[name="referrer"][content="no-referrer"]');
    expect(meta()).toHaveLength(1);
    view.unmount();
    expect(meta()).toHaveLength(0);
  });

  it("treats an impossible token (422) like an unknown one", async () => {
    fake.reset({ signedIn: false });
    renderApp("/s/short");
    expect(await screen.findByRole("heading", { name: "This link doesn't work" })).toBeTruthy();
  });

  it("highlights the playing word on timeupdate and seeks on click", async () => {
    openShare(makeShare());
    const video = await screen.findByTestId<HTMLMediaElement>("share-media");
    const clock = mediaClock(video);
    const word = (name: string) => screen.getByRole("button", { name });

    clock.at(0.6);
    expect(word("everyone").getAttribute("aria-current")).toBe("true");
    expect(word("Welcome").hasAttribute("aria-current")).toBe(false);
    clock.at(1.3);
    expect(word("goodbye").getAttribute("aria-current")).toBe("true");
    expect(word("everyone").hasAttribute("aria-current")).toBe(false);

    fireEvent.click(word("Welcome"));
    expect(clock.get()).toBe(0);
    expect(word("Welcome").getAttribute("aria-current")).toBe("true");
    fireEvent.click(word("goodbye"));
    expect(clock.get()).toBeCloseTo(1.2);
  });

  it("moves between words with the arrow keys (one tab stop)", async () => {
    const { user } = openShare(makeShare());
    await screen.findByTestId("share-media");
    const buttons = within(screen.getByRole("group", { name: "Words" })).getAllByRole("button");
    expect(buttons.map((b) => b.tabIndex)).toEqual([0, -1, -1]);
    // The page moves focus to its heading on mount; on a slow machine that can land after
    // our own focus() below, so wait for it first.
    await waitFor(() => {
      expect(document.activeElement?.tagName).toBe("H1");
    });
    buttons[0]?.focus();
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(buttons[1]);
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(buttons[2]);
  });

  it("plays audio exports in an audio element", async () => {
    openShare(
      makeShare({
        media: { playback_url: "https://storage.test/a.m4a", mime: "audio/mp4", duration_ms: 1000, has_video: false },
      }),
    );
    const media = await screen.findByTestId("share-media");
    expect(media.tagName).toBe("AUDIO");
  });

  it("has no captions track or transcript when no words were kept", async () => {
    openShare(makeShare({ words: [], captions_url: null }));
    const video = await screen.findByTestId("share-media");
    expect(video.querySelector("track")).toBeNull();
    expect(screen.queryByRole("region", { name: "Transcript" })).toBeNull();
  });

  it("shows a 404 page for an unknown link", async () => {
    openShare(null);
    expect(await screen.findByRole("heading", { name: "This link doesn't work" })).toBeTruthy();
    expect(screen.queryByTestId("share-media")).toBeNull();
  });

  it("shows the same 404 page for a revoked link", async () => {
    openShare(makeShare(), (state) => {
      state.shareLinks.push({
        id: "l1",
        project_id: "p1",
        export_id: "e1",
        revision: 4,
        token: TOKEN,
        url: `https://cutline.test/s/${TOKEN}`,
        created_at: "2026-11-30T10:00:00Z",
        revoked_at: "2026-11-30T11:00:00Z",
      });
    });
    expect(await screen.findByRole("heading", { name: "This link doesn't work" })).toBeTruthy();
  });

  it("refetches the URLs before they expire and keeps the playback position", async () => {
    const soon = new Date(Date.now() + 11_000).toISOString(); // refetch after ~1 s
    const { state } = openShare(makeShare({ expires_at: soon }));
    const video = await screen.findByTestId<HTMLMediaElement>("share-media");
    const clock = mediaClock(video);
    fireEvent.loadedMetadata(video); // the first URL has loaded
    clock.playing();
    clock.at(1.3);
    state.publicShares.set(
      TOKEN,
      makeShare({
        media: { ...makeShare().media, playback_url: "https://storage.test/exports/e1/media.mp4?sig=2" },
      }),
    );
    await waitFor(
      () => {
        expect(video.getAttribute("src")).toBe("https://storage.test/exports/e1/media.mp4?sig=2");
      },
      { timeout: 4000 },
    );
    expect(state.calls.get("GET /v1/public/share/{token}")).toBeGreaterThanOrEqual(2);
    // A real element restarts at 0 on a new source; once it has loaded, the page puts it back.
    clock.set(0);
    fireEvent.loadedMetadata(video);
    expect(clock.get()).toBeCloseTo(1.3);
    expect(clock.play).toHaveBeenCalled();
  });
});
