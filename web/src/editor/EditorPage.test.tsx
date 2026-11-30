// @vitest-environment jsdom
/**
 * The editor page end to end against the MSW fake backend, with the fake clock in place of
 * the player (Track F) and the placeholder transcript and waveform.
 */
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { contractHttp, errorBody } from "../api/testing/contractHttp";
import { setupFakeBackend } from "../api/testing/server";
import { renderApp } from "../app/testing/renderApp";
import type { Services } from "../app/services";
import { createFakeClock, type FakeClock } from "./testing/fakeClock";
import { seedEditorProject, type SeedOptions } from "./testing/backend";
import { FIXTURE } from "./testing/fixtures";
import { createPlayerClock } from "./player";
import { FakeEnv } from "./player/testing/fakeEnv";
import type { PlaybackClock } from "./core/clock";
import { WAVEFORM_SHORTCUTS } from "./waveform";

const fake = setupFakeBackend();

afterEach(cleanup);

function open(seed: SeedOptions = {}, beforeRender?: (seeded: ReturnType<typeof seedEditorProject>) => void) {
  const state = fake.reset();
  const seeded = seedEditorProject(state, seed);
  beforeRender?.(seeded);
  const clocks: FakeClock[] = [];
  const editor: Services["editor"] = {
    autosaveDebounceMs: 20,
    createClock: ({ timeline }) => {
      const clock = createFakeClock({ timeline });
      clocks.push(clock);
      return clock;
    },
  };
  const view = renderApp(`/projects/${seeded.project.id}`, { editor });
  /** The clock of the mounted editor (StrictMode mounts twice; the last one is live). */
  const clock = () => {
    const c = clocks[clocks.length - 1];
    if (!c) throw new Error("no clock yet");
    return c;
  };
  return { ...view, ...seeded, state, clock };
}

/** The editor on Track F's real player clock, over its fake media and Web Audio. */
function openWithPlayer() {
  const state = fake.reset();
  const seeded = seedEditorProject(state, {});
  const envs: FakeEnv[] = [];
  const clocks: PlaybackClock[] = [];
  const editor: Services["editor"] = {
    autosaveDebounceMs: 20,
    createClock: (options) => {
      const env = new FakeEnv({ durationMs: FIXTURE.durationMs });
      envs.push(env);
      const clock = createPlayerClock({ ...options, env });
      clocks.push(clock);
      return clock;
    },
  };
  const view = renderApp(`/projects/${seeded.project.id}`, { editor });
  const last = <T,>(xs: T[]): T => {
    const x = xs[xs.length - 1];
    if (x === undefined) throw new Error("no clock yet");
    return x;
  };
  /** Advance the live player's fake media time (StrictMode mounts twice; the last one is live). */
  const advance = (ms: number) => {
    act(() => {
      last(envs).advance(ms);
    });
  };
  return { ...view, ...seeded, clock: () => last(clocks), advance };
}

const word = (i: number) => document.querySelector(`[data-word="${i}"]`) as HTMLElement;
const saveStatus = () => screen.getByText(/No changes yet|Saving…|All changes saved|Not saved|Changed in another tab/);

async function ready() {
  return screen.findByRole("region", { name: "Transcript" });
}

describe("EditorPage", () => {
  it("lays out the header, toolbar, waveform, transcript and player once the media is ready", async () => {
    open();
    const transcript = await ready();
    expect(screen.getByRole("heading", { level: 1, name: "Conference talk" })).toBeTruthy();
    expect(within(transcript).getByText("nervous.")).toBeTruthy();
    expect(screen.getByRole("toolbar", { name: "Edit tools" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Waveform" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Player" })).toBeTruthy();
    expect(screen.getByLabelText("Edited length versus original").textContent).toBe("0:14 of 0:14");
    expect(saveStatus().textContent).toBe("No changes yet");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Undo" }).disabled).toBe(true);
    // No video for audio media.
    expect(screen.queryByRole("button", { name: "9:16 preview" })).toBeNull();
  });

  it("removes filler words, autosaves the canonical cuts, and undoes", async () => {
    const { user, state, project } = open();
    await ready();
    await user.click(screen.getByRole("button", { name: "Remove filler words" }));
    expect(screen.getByText("Cut 8 words, 4.3 s shorter.")).toBeTruthy();
    expect(word(1).hasAttribute("data-cut")).toBe(true);
    expect(word(25).hasAttribute("data-cut")).toBe(false); // "like" the verb stays
    await waitFor(() => {
      expect(saveStatus().textContent).toBe("All changes saved");
    });
    expect(state.editSaves).toEqual([
      {
        base_revision: 0,
        base_transcript_version: 1,
        cuts: [
          { kind: "words", start_word: 1, end_word: 2 },
          { kind: "words", start_word: 4, end_word: 5 },
          { kind: "words", start_word: 7, end_word: 9 },
          { kind: "words", start_word: 14, end_word: 17 },
          { kind: "words", start_word: 23, end_word: 24 },
        ],
      },
    ]);
    expect(state.edits.get(project.id)?.revision).toBe(1);

    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(word(1).hasAttribute("data-cut")).toBe(false);
    await waitFor(() => {
      expect(state.edits.get(project.id)?.revision).toBe(2);
    });
    expect(state.editSaves[1]).toMatchObject({ base_revision: 1, cuts: [] });
    await user.click(screen.getByRole("button", { name: "Redo" }));
    expect(word(1).hasAttribute("data-cut")).toBe(true);
  });

  it("shortens pauses with the threshold control, and restores all", async () => {
    const { user, clock } = open();
    await ready();
    await user.click(screen.getByRole("button", { name: "Shorten pauses" }));
    // 700 ms default: the 1500 and 900 ms pauses and the 1000 ms tail shrink.
    expect(screen.getByText("1.6 s shorter.")).toBeTruthy();
    expect(clock().state.durationEditedMs).toBe(FIXTURE.durationMs - 1650);
    expect(screen.getByLabelText("Edited length versus original").textContent).toBe("0:13 of 0:14");
    await user.click(screen.getByRole("button", { name: "Restore all" }));
    expect(screen.getByText("1.6 s longer.")).toBeTruthy();
    expect(clock().state.durationEditedMs).toBe(FIXTURE.durationMs);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Restore all" }).disabled).toBe(true);
  });

  it("drives selection, cuts and playback from the keyboard, but not while typing", async () => {
    const { user, clock } = open();
    await ready();
    await user.click(word(5));
    expect(clock().callsOf("seekSource")).toEqual([["seekSource", FIXTURE.words[5]?.start_ms]]);
    await user.keyboard("{Shift>}{ArrowRight}{/Shift}");
    await user.keyboard("{Backspace}");
    expect(word(5).hasAttribute("data-cut")).toBe(true);
    expect(word(6).hasAttribute("data-cut")).toBe(true);
    await user.keyboard("{Shift>}{Backspace}{/Shift}");
    expect(word(5).hasAttribute("data-cut")).toBe(false);
    await user.keyboard("{Meta>}z{/Meta}");
    expect(word(5).hasAttribute("data-cut")).toBe(true);

    await user.keyboard(" ");
    expect(clock().state.playing).toBe(true);
    await user.keyboard("k");
    expect(clock().state.playing).toBe(false);

    // The threshold slider is an input: arrows and space belong to it.
    const slider = screen.getByRole("slider", { name: "Shorten pauses longer than" });
    slider.focus();
    await user.keyboard(" {Backspace}");
    expect(clock().state.playing).toBe(false);
  });

  it("opens the shortcut help with ? and closes it with Escape", async () => {
    const { user, clock } = open();
    await ready();
    await user.keyboard("?");
    const dialog = await screen.findByRole("dialog", { name: "Keyboard shortcuts" });
    expect(within(dialog).getByText("Play or pause")).toBeTruthy();
    expect(within(dialog).getByText("Cut the selected words")).toBeTruthy();
    // The waveform's own keys, in their own section.
    const waveformKeys = within(dialog).getByRole("region", { name: "Waveform (when focused)" });
    for (const s of WAVEFORM_SHORTCUTS) expect(within(waveformKeys).getByText(s.description)).toBeTruthy();
    expect(within(waveformKeys).getByText("+")).toBeTruthy();
    // Editor keys are off behind the dialog.
    await user.keyboard("l");
    expect(clock().state.editedMs).toBe(0);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.keyboard("l");
    expect(clock().state.editedMs).toBe(5000);
  });

  it("on a 409 shows the conflict; Keep mine saves on top of the other tab's revision", async () => {
    const { user, state, project } = open({ cuts: [{ kind: "words", start_word: 0, end_word: 1 }] });
    await ready();
    fake.saveAsAnotherTab(project.id, [{ kind: "words", start_word: 20, end_word: 22 }]); // revision 2
    await user.click(word(10));
    await user.keyboard("{Backspace}");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("saved in another tab");
    expect(saveStatus().textContent).toBe("Changed in another tab");
    expect(state.edits.get(project.id)?.cuts).toEqual([{ kind: "words", start_word: 20, end_word: 22 }]);

    await user.click(within(alert).getByRole("button", { name: "Keep mine" }));
    await waitFor(() => {
      expect(saveStatus().textContent).toBe("All changes saved");
    });
    expect(state.edits.get(project.id)).toMatchObject({
      revision: 3,
      cuts: [
        { kind: "words", start_word: 0, end_word: 1 },
        { kind: "words", start_word: 10, end_word: 11 },
      ],
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("on a 409, Load latest takes the other tab's cuts", async () => {
    const { user, project, state } = open();
    await ready();
    fake.saveAsAnotherTab(project.id, [{ kind: "words", start_word: 20, end_word: 22 }]);
    await user.click(word(3));
    await user.keyboard("{Delete}");
    const alert = await screen.findByRole("alert");
    await user.click(within(alert).getByRole("button", { name: "Load latest" }));
    expect(word(3).hasAttribute("data-cut")).toBe(false);
    expect(word(20).hasAttribute("data-cut")).toBe(true);
    expect(saveStatus().textContent).toBe("All changes saved");
    expect(state.editSaves).toHaveLength(1); // nothing was overwritten
  });

  it("shows a save error and recovers", async () => {
    const { user, state } = open();
    await ready();
    state.failSaves = 1;
    await user.click(word(2));
    await user.keyboard("{Backspace}");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Database unavailable");
    await user.click(within(alert).getByRole("button", { name: "Retry now" }));
    await waitFor(() => {
      expect(saveStatus().textContent).toBe("All changes saved");
    });
  });

  it("shows the video frame and the 9:16 preview toggle for video", async () => {
    const { user } = open({ media: { has_video: true, mime: "video/mp4", width: 1920, height: 1080 } });
    await ready();
    const toggle = screen.getByRole("button", { name: "9:16 preview" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    await user.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector('[data-placeholder="video"]')?.getAttribute("data-aspect")).toBe("9:16");
  });

  it("offers a retry when the transcript can't be loaded", async () => {
    let failing = true;
    const { user } = open({}, ({ transcript }) => {
      fake.server.use(
        contractHttp("get", "/v1/media/{media_id}/transcript", ({ reply }) =>
          failing ? reply(404, errorBody("no_transcript", "This media has no transcript yet")) : reply(200, transcript),
        ),
      );
    });
    expect((await screen.findByRole("alert")).textContent).toContain("This media has no transcript yet");
    failing = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await ready()).toBeTruthy();
  });

  it("follows the fake clock: the playhead word is highlighted as time advances", async () => {
    const { clock } = open();
    await ready();
    act(() => {
      clock().seekSource(FIXTURE.words[3]?.start_ms ?? 0);
    });
    expect(word(3).hasAttribute("data-playing")).toBe(true);
    act(() => {
      clock().play();
      clock().advance(400);
    });
    expect(word(3).hasAttribute("data-playing")).toBe(false);
    expect(word(4).hasAttribute("data-playing")).toBe(true);
    expect(screen.getByLabelText("Playback position").textContent).toMatch(/^0:02 \/ 0:14$/);
  });
});

describe("EditorPage with the real player", () => {
  it("defaults to createPlayerClock, mounts the player's own controls, and keys drive it once", async () => {
    const { user, clock, advance } = openWithPlayer();
    await ready();
    advance(50);
    expect(clock().state.ready).toBe(true);
    // getPlayerControls(clock) found the real player: its extra controls are shown.
    const player = screen.getByRole("region", { name: "Player" });
    expect(within(player).getByRole("combobox", { name: "Playback speed" })).toBeTruthy();
    expect(within(player).getByRole("slider", { name: "Volume" })).toBeTruthy();
    expect(within(player).getByRole("button", { name: "Play original" })).toBeTruthy();

    // Space and J/K/L from the page go through the registry to the real clock.
    await user.keyboard(" ");
    expect(clock().state.playing).toBe(true);
    await user.keyboard("k");
    expect(clock().state.playing).toBe(false);
    await user.keyboard("l");
    advance(50);
    expect(clock().state.editedMs).toBe(5000);
    await user.keyboard("j");
    advance(50);
    expect(clock().state.editedMs).toBe(0);

    // Space on the focused Play button presses it once: the registry leaves it to the button.
    const play = within(player).getByRole("button", { name: "Play" });
    play.focus();
    await user.keyboard(" ");
    expect(clock().state.playing).toBe(true);
    await user.keyboard(" ");
    expect(clock().state.playing).toBe(false);

    // The player's position slider owns its arrows and Space: no editor key fires behind it.
    const position = within(player).getByRole("slider", { name: "Position in the edit" });
    position.focus();
    await user.keyboard(" l");
    expect(clock().state.playing).toBe(false);
    expect(clock().state.editedMs).toBe(0);

    // The waveform handles its arrows itself (no selection move); Space still reaches play/pause once.
    const strip = screen.getByRole("slider", { name: "Waveform" });
    strip.focus();
    await user.keyboard("{ArrowRight}");
    advance(50);
    expect(clock().state.editedMs).toBe(1000);
    expect(word(0).getAttribute("aria-selected")).toBe("false");
    await user.keyboard(" ");
    expect(clock().state.playing).toBe(true);
    await user.keyboard("k");
    expect(clock().state.playing).toBe(false);
  });
});
