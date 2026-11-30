// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";

import type { MediaLike } from "./env";
import { createTestStore } from "../testing/storeFactory";
import { createPlayerClock } from "./createPlayerClock";
import { PlayerBar } from "./PlayerBar";
import { PlayerVideo } from "./PlayerVideo";
import { FakeEnv } from "./testing/fakeEnv";

afterEach(cleanup);

function withFakeClock(options: Parameters<typeof createTestStore>[0] = {}) {
  const { store, clock } = createTestStore(options);
  const user = userEvent.setup();
  render(<PlayerBar store={store} clock={clock} />);
  return { store, clock, user };
}

function withPlayerClock() {
  const { store } = createTestStore({ cuts: [{ kind: "words", start_word: 0, end_word: 2 }] });
  const env = new FakeEnv({ durationMs: store.getState().durationMs });
  const clock = createPlayerClock({
    media: store.getState().media,
    timeline: store.getState().timeline,
    getPlaybackUrl: () => Promise.resolve("https://media.test/fresh"),
    env,
  });
  act(() => {
    env.advance(30);
  });
  const user = userEvent.setup();
  render(<PlayerBar store={store} clock={clock} />);
  return { store, clock, env, user };
}

const slider = () => screen.getByRole("slider", { name: "Position in the edit" });

describe("PlayerBar transport", () => {
  it("plays and pauses from the button", async () => {
    const { clock, user } = withFakeClock();
    await user.click(screen.getByRole("button", { name: "Play" }));
    expect(clock.state.playing).toBe(true);
    await user.click(screen.getByRole("button", { name: "Pause" }));
    expect(clock.state.playing).toBe(false);
    expect(screen.getByRole("button", { name: "Play" }).getAttribute("aria-keyshortcuts")).toBe("Space");
  });

  it("disables the transport until the clock is ready", () => {
    const { clock } = withFakeClock();
    act(() => {
      clock.setReady(false);
    });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Play" }).disabled).toBe(true);
    expect((slider() as HTMLInputElement).disabled).toBe(true);
  });

  it("jumps back and forward 5 s in edited time", async () => {
    const { clock, user } = withFakeClock();
    await user.click(screen.getByRole("button", { name: "Forward 5 s" }));
    expect(clock.callsOf("seekEdited")).toEqual([["seekEdited", 5000]]);
    await user.click(screen.getByRole("button", { name: "Back 5 s" }));
    expect(clock.state.editedMs).toBe(0);
    expect(screen.getByRole("button", { name: "Back 5 s" }).getAttribute("aria-keyshortcuts")).toBe("J");
  });

  it("shows the edited time and total, with an m:ss value text on the slider", () => {
    const { clock } = withFakeClock({ cuts: [{ kind: "words", start_word: 0, end_word: 2 }] });
    const total = clock.state.durationEditedMs;
    act(() => {
      clock.seekEdited(65_000 > total ? 2000 : 65_000);
    });
    expect(screen.getByLabelText("Playback position").textContent).toBe(`0:02 / 0:${String(Math.floor(total / 1000)).padStart(2, "0")}`);
    const s = slider();
    expect(s.getAttribute("aria-valuetext")).toMatch(/^0:02 of 0:\d\d$/);
    expect(s.getAttribute("max")).toBe(String(total));
  });

  it("seeks from the slider at once with the keyboard, and on release when dragging", () => {
    const { clock } = withFakeClock();
    fireEvent.change(slider(), { target: { value: "3000" } });
    expect(clock.callsOf("seekEdited")).toEqual([["seekEdited", 3000]]);
    fireEvent.pointerDown(slider());
    fireEvent.change(slider(), { target: { value: "6000" } });
    fireEvent.change(slider(), { target: { value: "7000" } });
    expect(clock.callsOf("seekEdited")).toHaveLength(1);
    fireEvent.pointerUp(slider());
    expect(clock.callsOf("seekEdited")).toEqual([
      ["seekEdited", 3000],
      ["seekEdited", 7000],
    ]);
  });

  it("follows the clock per frame by writing to the slider", () => {
    const { clock } = withFakeClock();
    act(() => {
      clock.play();
    });
    clock.advance(1234); // no act(): the slider updates without React
    expect((slider() as HTMLInputElement).value).toBe("1234");
    expect(slider().getAttribute("aria-valuetext")).toBe("0:01 of 0:14");
  });

  it("shows a playback error", () => {
    const { clock } = withFakeClock();
    act(() => {
      clock.fail("The media couldn't be played.");
    });
    expect(screen.getByRole("alert").textContent).toBe("The media couldn't be played.");
  });

  it("shows only the transport for a clock without player controls", () => {
    withFakeClock();
    expect(screen.queryByRole("combobox", { name: "Playback speed" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Play original" })).toBeNull();
  });
});

describe("PlayerBar with the player clock", () => {
  it("sets the playback rate", async () => {
    const { clock, env, user } = withPlayerClock();
    const select = screen.getByRole("combobox", { name: "Playback speed" });
    expect([...select.querySelectorAll("option")].map((o) => o.textContent)).toEqual(["0.75×", "1×", "1.25×", "1.5×", "2×"]);
    await user.selectOptions(select, "1.5");
    expect(clock.controls.rate).toBe(1.5);
    expect(env.media.every((m) => m.playbackRate === 1.5)).toBe(true);
  });

  it("mutes and sets the volume", async () => {
    const { clock, user } = withPlayerClock();
    const mute = screen.getByRole("button", { name: "Mute" });
    await user.click(mute);
    expect(clock.controls.muted).toBe(true);
    expect(mute.getAttribute("aria-pressed")).toBe("true");
    const volume = screen.getByRole("slider", { name: "Volume" });
    expect(volume.getAttribute("aria-valuetext")).toBe("Muted");
    fireEvent.change(volume, { target: { value: "40" } });
    expect(clock.controls).toMatchObject({ volume: 0.4, muted: false });
    expect(volume.getAttribute("aria-valuetext")).toBe("40%");
  });

  it("toggles Play original, which puts the scrubber on source time", async () => {
    const { clock, store, user } = withPlayerClock();
    const toggle = screen.getByRole("button", { name: "Play original" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    await user.click(toggle);
    expect(clock.controls.original).toBe(true);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    const s = screen.getByRole("slider", { name: "Position in the original" });
    expect(s.getAttribute("max")).toBe(String(store.getState().durationMs));
    fireEvent.change(s, { target: { value: "500" } });
    expect(clock.state.sourceMs).toBe(500); // inside the cut: allowed in original mode
    await user.click(toggle);
    expect(clock.state.sourceMs).toBe(store.getState().timeline.kept[0]?.[0]); // snapped back into the edit
  });
});

describe("PlayerBar accessibility and status", () => {
  it("gives every control an accessible name that contains its visible text", () => {
    withPlayerClock();
    for (const button of screen.getAllByRole("button")) {
      const text = button.textContent.trim();
      const label = button.getAttribute("aria-label");
      const name = label === null ? text : label;
      expect(name).toContain(text);
    }
    expect(screen.getByRole("timer", { name: "Playback position" })).toBeTruthy();
  });

  it("shows buffering while the media waits for data", () => {
    const { clock, env } = withPlayerClock();
    act(() => {
      clock.play();
      env.advance(300);
    });
    act(() => {
      env.media[0]?.starve(500);
    });
    expect(screen.getByRole("status").textContent).toBe("Buffering…");
    act(() => {
      env.advance(700);
    });
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("PlayerVideo", () => {
  function videoEnv() {
    const env = new FakeEnv();
    env.createMedia = (kind) => {
      const el: MediaLike = document.createElement(kind);
      return el;
    };
    return env;
  }

  it("adopts the player's two video elements, one visible, and gives them back on unmount", () => {
    const { store } = createTestStore({ media: { has_video: true } });
    const clock = createPlayerClock({
      media: store.getState().media,
      timeline: store.getState().timeline,
      getPlaybackUrl: () => Promise.resolve(""),
      env: videoEnv(),
    });
    const view = render(<PlayerVideo store={store} clock={clock} aspect="16:9" />);
    const frame = view.container.querySelector('[data-player="video"]');
    const videos = [...(frame?.querySelectorAll("video") ?? [])];
    expect(videos).toHaveLength(2);
    expect(videos.map((v) => v.dataset.visible)).toEqual(["true", "false"]);
    expect(videos[0]?.crossOrigin).toBe("anonymous");
    view.rerender(<PlayerVideo store={store} clock={clock} aspect="9:16" />);
    expect(frame?.getAttribute("data-aspect")).toBe("9:16");
    expect(screen.getByRole("img", { name: "Video preview, 9:16 centre crop" })).toBe(frame);
    view.unmount();
    expect(videos.every((v) => !v.isConnected)).toBe(true);
    clock.dispose();
  });

  it("shows a placeholder frame for a clock without video elements", () => {
    const { store, clock } = createTestStore({ media: { has_video: true } });
    render(<PlayerVideo store={store} clock={clock} aspect="16:9" />);
    expect(screen.getByText("Video preview (16:9)")).toBeTruthy();
  });
});
