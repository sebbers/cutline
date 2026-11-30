// @vitest-environment jsdom
/**
 * The public share page against the MSW fake backend: no sign-in, the export file with
 * native controls and a captions track, the synced transcript (timeupdate highlights,
 * click seeks), the 404 for revoked or unknown links, and the refetch before expiry.
 */
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { PublicShare } from "../api/client";
import type { FakeState } from "../api/testing/fakeBackend";
import { setupFakeBackend } from "../api/testing/server";
import { renderApp } from "../app/testing/renderApp";
import { refetchDelayMs, wordAt } from "./transcriptSync";

const fake = setupFakeBackend();
afterEach(cleanup);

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

/** jsdom media elements don't play; give the element a settable clock. */
function mediaClock(el: HTMLMediaElement) {
  let t = 0;
  Object.defineProperty(el, "currentTime", {
    configurable: true,
    get: () => t,
    set: (v: number) => {
      t = v;
    },
  });
  return {
    at(seconds: number) {
      t = seconds;
      fireEvent.timeUpdate(el);
    },
    get: () => t,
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
  });
});

describe("SharePage", () => {
  it("plays the export with captions and a transcript, without signing in", async () => {
    openShare(makeShare());
    expect(await screen.findByRole("heading", { level: 1, name: "Launch talk" })).toBeTruthy();
    const video = screen.getByTestId("share-media");
    expect(video.tagName).toBe("VIDEO");
    expect(video.getAttribute("src")).toBe("https://storage.test/exports/e1/media.mp4?sig=1");
    expect(video.hasAttribute("controls")).toBe(true);
    const track = video.querySelector("track");
    expect(track?.getAttribute("kind")).toBe("captions");
    expect(track?.getAttribute("src")).toBe("https://storage.test/exports/e1/edit.vtt?sig=1");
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

  it("refetches the URLs before they expire", async () => {
    const soon = new Date(Date.now() + 11_000).toISOString(); // refetch after ~1 s
    const { state } = openShare(makeShare({ expires_at: soon }));
    await screen.findByTestId("share-media");
    state.publicShares.set(
      TOKEN,
      makeShare({
        media: { ...makeShare().media, playback_url: "https://storage.test/exports/e1/media.mp4?sig=2" },
      }),
    );
    await waitFor(
      () => {
        expect(screen.getByTestId("share-media").getAttribute("src")).toBe(
          "https://storage.test/exports/e1/media.mp4?sig=2",
        );
      },
      { timeout: 4000 },
    );
    expect(state.calls.get("GET /v1/public/share/{token}")).toBeGreaterThanOrEqual(2);
  });
});
