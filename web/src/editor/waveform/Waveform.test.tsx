// @vitest-environment jsdom
/**
 * The Waveform component against the MSW fake backend (peaks at media.peaks_url), the
 * fake clock, and recording canvas contexts. jsdom has no layout, PointerEvent or canvas,
 * so the strip's size, PointerEvent and getContext are stubbed.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Profiler, StrictMode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { STORAGE_ORIGIN } from "../../api/testing/fakeBackend";
import { setupFakeBackend } from "../../api/testing/server";
import type { Media } from "../../api/types";
import { buildPeaksBuffer, createTestStore, FIXTURE, presignedUrl } from "../testing";
import { WaveformController } from "./controller";
import { RULER_PX } from "./draw";
import { RecordingContext } from "./testing/recordingContext";
import { WAVEFORM_SHORTCUTS } from "./shortcuts";
import { Waveform } from "./Waveform";

const fake = setupFakeBackend();
const WIDTH = 1000;
const HEIGHT = 96;
const D = FIXTURE.durationMs;
const xOf = (ms: number) => (ms / D) * WIDTH;

class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
    this.pointerType = init.pointerType ?? "mouse";
  }
}

/** The strip's (stubbed) layout width. */
const size = { width: WIDTH };

const contexts = new WeakMap<HTMLCanvasElement, RecordingContext>();

beforeAll(() => {
  vi.stubGlobal("PointerEvent", TestPointerEvent);
});

beforeEach(() => {
  size.width = WIDTH;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    width: size.width,
    height: HEIGHT,
    right: size.width,
    bottom: HEIGHT,
    toJSON: () => ({}),
  }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    let ctx = contexts.get(this);
    if (!ctx) {
      ctx = new RecordingContext();
      contexts.set(this, ctx);
    }
    return ctx as unknown as CanvasRenderingContext2D;
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.documentElement.removeAttribute("data-theme");
});

function setup(options: { peaks?: ArrayBuffer | null; media?: Partial<Media>; strict?: boolean } = {}) {
  const state = fake.reset();
  const made = createTestStore(options.media ? { media: options.media } : {});
  if (options.peaks !== null) state.peaks.set(made.media.id, options.peaks ?? buildPeaksBuffer({ durationMs: D }));
  let renders = 0;
  const tree = (
    <Profiler
      id="waveform"
      onRender={() => {
        renders += 1;
      }}
    >
      <Waveform store={made.store} clock={made.clock} />
    </Profiler>
  );
  const view = render(options.strict ? <StrictMode>{tree}</StrictMode> : tree);
  const strip = screen.getByRole("slider", { name: "Waveform" });
  const [base, overlay] = Array.from(strip.querySelectorAll("canvas"));
  if (!base || !overlay) throw new Error("no canvases");
  const ctx = () => contexts.get(base) ?? new RecordingContext();
  const octx = () => contexts.get(overlay) ?? new RecordingContext();
  return { ...made, ...view, state, strip, ctx, octx, renders: () => renders };
}

const urlOf = (u: string | URL | Request): string => (typeof u === "string" ? u : u instanceof URL ? u.href : u.url);

const status = () => document.querySelector("[data-waveform]")?.getAttribute("data-waveform");

async function loaded() {
  await waitFor(() => {
    expect(status()).toBe("ready");
  });
}

/** Run `action`, then wait for the next redraw of the base canvas and return what it drew. */
async function redraw(ctx: () => RecordingContext, action: () => void): Promise<RecordingContext> {
  ctx().reset();
  act(action);
  await waitFor(() => {
    expect(ctx().calls.some((c) => c.op === "clearRect")).toBe(true);
  });
  return ctx();
}

/** Wait for the scheduled draws (one animation frame) to run. */
async function settled() {
  await act(() => new Promise((r) => setTimeout(r, 40)));
}

/** The calls of the last full draw of the waveform canvas, as their own context. */
function lastFrame(ctx: RecordingContext): RecordingContext {
  let start = -1;
  ctx.calls.forEach((c, i) => {
    if (c.op === "clearRect" && c.args[0] === 0 && c.args[1] === 0) start = i;
  });
  const frame = new RecordingContext();
  frame.calls.push(...ctx.calls.slice(Math.max(0, start)));
  return frame;
}

function pointer(el: Element, type: "pointerDown" | "pointerMove" | "pointerUp", clientX: number, init: PointerEventInit = {}) {
  fireEvent[type](el, { clientX, button: 0, pointerId: 1, pointerType: "mouse", ...init });
}

describe("Waveform", () => {
  it("shows a pending state while peaks_url is null, then loads when it arrives", async () => {
    const { store, media, ctx } = setup({ media: { peaks_url: null } });
    expect(status()).toBe("pending");
    expect(screen.getByText("Preparing the waveform…")).toBeTruthy();
    expect(screen.getByRole("slider", { name: "Waveform" }).hasAttribute("data-pending")).toBe(true);
    // The strip is usable meanwhile: ruler drawn, no peaks.
    await waitFor(() => {
      expect(ctx().texts()).toContain("0:00");
    });
    expect(ctx().filledRects).toEqual([]);

    const url = presignedUrl(`/peaks/${media.id}`);
    act(() => {
      store.setMedia({ ...store.getState().media, peaks_url: url });
    });
    await loaded();
    expect(screen.queryByText("Preparing the waveform…")).toBeNull();
    expect(screen.getByRole("slider", { name: "Waveform" }).hasAttribute("data-pending")).toBe(false);
    await waitFor(() => {
      expect(ctx().filledRects.some((r) => r.fillStyle !== "")).toBe(true);
    });
    expect(ctx().filledRects.length).toBe(WIDTH); // one bar per column at dpr 1
  });

  it("draws after StrictMode's unmount and remount", async () => {
    const attach = vi.spyOn(WaveformController.prototype, "attach");
    const { ctx, clock, octx } = setup({ strict: true });
    expect(attach).toHaveBeenCalledTimes(2);
    await loaded();
    await settled();
    expect(lastFrame(ctx()).texts()).toContain("0:00");
    expect(ctx().filledRects.length).toBeGreaterThan(0);
    expect(screen.getByRole("slider", { name: "Waveform" }).getAttribute("aria-valuetext")).toBe("Playhead at 0:00 of 0:14");
    octx().reset();
    act(() => {
      clock.seekSource(3000);
    });
    expect(octx().calls.some((c) => c.op === "fillRect")).toBe(true);
  });

  it("shows a clear error for a bad file", async () => {
    setup({ peaks: buildPeaksBuffer({ magic: "NOPE" }) });
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", expect.stringContaining("isn't a peaks file"));
    expect(status()).toBe("error");
  });

  it("after a failed fetch (expired URL), uses the next URL the store gets", async () => {
    const { store, state, media } = setup({ peaks: null });
    expect((await screen.findByRole("alert")).textContent).toMatch(/Couldn't load the waveform \(the server answered 404\)/);
    state.peaks.set(media.id, buildPeaksBuffer({ durationMs: D }));
    act(() => {
      store.setMedia({ ...store.getState().media, peaks_url: presignedUrl(`/peaks/${media.id}`, new Date("2026-11-30T13:00:00Z")) });
    });
    await loaded();
  });

  it("retries the current URL on Retry", async () => {
    const { state, media } = setup({ peaks: null });
    await screen.findByRole("alert");
    state.peaks.set(media.id, buildPeaksBuffer({ durationMs: D }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await loaded();
  });

  it("doesn't refetch when only the URL's signature is refreshed", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { store, media } = setup();
    await loaded();
    const peaksFetches = () => fetchSpy.mock.calls.filter(([u]) => urlOf(u).startsWith(`${STORAGE_ORIGIN}/peaks/`)).length;
    expect(peaksFetches()).toBe(1);
    act(() => {
      store.setMedia({ ...store.getState().media, peaks_url: presignedUrl(`/peaks/${media.id}`, new Date("2026-11-30T12:45:00Z")) });
    });
    expect(status()).toBe("ready");
    await settled();
    expect(peaksFetches()).toBe(1);
  });

  it("seeks the clock on click, without touching the selection", async () => {
    const { strip, clock, store } = setup();
    await loaded();
    act(() => {
      store.select(3, 4);
    });
    pointer(strip, "pointerDown", 500);
    pointer(strip, "pointerMove", 502); // under the drag threshold
    pointer(strip, "pointerUp", 502);
    expect(clock.callsOf("seekSource")).toEqual([["seekSource", Math.round((502 / WIDTH) * D)]]);
    expect(store.getState().selection).toEqual({ anchor: 3, focus: 4 });
    expect(document.activeElement).toBe(strip);
  });

  it("selects the words a drag covers, live, and doesn't seek", async () => {
    const { strip, clock, store } = setup();
    await loaded();
    const w = FIXTURE.words;
    // From the gap before word 2 to the middle of word 5.
    pointer(strip, "pointerDown", xOf((w[1]?.end_ms ?? 0) + 50));
    pointer(strip, "pointerMove", xOf((w[3]?.start_ms ?? 0) + 100));
    expect(store.getState().selection).toEqual({ anchor: 2, focus: 3 });
    pointer(strip, "pointerMove", xOf((w[5]?.start_ms ?? 0) + 150));
    pointer(strip, "pointerUp", xOf((w[5]?.start_ms ?? 0) + 150));
    expect(store.getState().selection).toEqual({ anchor: 2, focus: 5 });
    expect(clock.callsOf("seekSource")).toEqual([]);
  });

  it("draws cut ranges and the selection band at their pixels, and redraws when they change", async () => {
    const { store, ctx } = setup();
    await loaded();
    const w = FIXTURE.words;
    const drawn = await redraw(ctx, () => {
      store.cutWords({ start: 14, end: 15 });
    });
    const band = drawn.rectsIn(getComputedStyle(document.documentElement).getPropertyValue("--color-cut-soft").trim() || "#f8e4df");
    expect(band.length).toBe(1);
    expect(band[0]?.x).toBeGreaterThanOrEqual(xOf(w[13]?.end_ms ?? 0));
    expect(band[0]?.x).toBeLessThanOrEqual(xOf(w[14]?.start_ms ?? 0));
    expect(band[0]?.y).toBe(RULER_PX);

    const withSelection = await redraw(ctx, () => {
      store.select(5, 7);
    });
    const sel = withSelection.calls.find((c) => c.op === "fillRect" && c.globalAlpha === 0.16);
    expect(sel?.args[0]).toBeCloseTo(xOf(w[5]?.start_ms ?? 0), 6);
    expect(sel?.args[2]).toBeCloseTo(xOf((w[7]?.end_ms ?? 0) - (w[5]?.start_ms ?? 0)), 6);
  });

  it("moves the playhead on every frame without re-rendering React or the waveform", async () => {
    const { clock, ctx, octx, renders } = setup();
    await loaded();
    await settled(); // let the first draws settle
    const before = renders();
    ctx().reset();
    octx().reset();
    act(() => {
      clock.play();
    });
    for (let i = 0; i < 60; i += 1) {
      act(() => {
        clock.advance(100);
      });
    }
    const heads = octx().rectsIn(octx().calls.find((c) => c.op === "fillRect")?.fillStyle ?? "");
    const xs = [...new Set(heads.filter((r) => r.w === 2).map((r) => r.x))];
    expect(xs.length).toBeGreaterThan(30);
    expect(xs[xs.length - 1]).toBeGreaterThan(xs[0] ?? 0);
    await settled();
    expect(ctx().calls.length).toBe(0); // the waveform canvas was not redrawn
    expect(renders()).toBe(before);
  });

  it("is a slider over the playhead, in seconds, for assistive tech", async () => {
    const { clock, strip, store } = setup();
    await loaded();
    const value = () => ({
      min: strip.getAttribute("aria-valuemin"),
      max: strip.getAttribute("aria-valuemax"),
      now: strip.getAttribute("aria-valuenow"),
      text: strip.getAttribute("aria-valuetext"),
    });
    const hint = () => (strip.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
    expect(strip.getAttribute("aria-orientation")).toBe("horizontal");
    expect(value()).toEqual({ min: "0", max: "14", now: "0", text: "Playhead at 0:00 of 0:14" });
    act(() => {
      clock.seekSource(5_400);
    });
    expect(value()).toEqual({ min: "0", max: "14", now: "5", text: "Playhead at 0:05 of 0:14" });
    expect(strip.tabIndex).toBe(0);
    // Every key the strip handles is in the hint, as the shortcut overlay names them.
    expect(hint()).toMatch(/^Click to move the playhead/);
    for (const s of WAVEFORM_SHORTCUTS) expect(hint()).toContain(s.description);
    expect(hint()).toContain("Home: Playhead to the start.");
    expect(hint()).toContain("End: Playhead to the end.");

    // In the edit view, the maximum follows the edit's length as cuts change it.
    fireEvent.click(screen.getByRole("button", { name: "Show edit" }));
    expect(value().text).toMatch(/^Playhead at \d:\d\d of 0:14 \(showing the edit\)$/);
    act(() => {
      store.cutWords({ start: 0, end: 14 });
    });
    const total = Math.floor(store.getState().timeline.total_ms / 1000);
    expect(value().max).toBe(String(total));
    expect(value().text).toContain(`of 0:0${total} (showing the edit)`);
  });

  it("zooms with the buttons", async () => {
    const { store, ctx } = setup();
    await loaded();
    const zoomIn = screen.getByRole("button", { name: "Zoom in" });
    const zoomOut = screen.getByRole<HTMLButtonElement>("button", { name: "Zoom out" });
    const fit = screen.getByRole<HTMLButtonElement>("button", { name: "Fit" });
    await waitFor(() => {
      expect(zoomOut.disabled).toBe(true);
    });
    expect(fit.disabled).toBe(true);
    const cutAt = (c: RecordingContext) => c.rectsIn(c.calls.find((x) => x.op === "fillRect" && x.args[1] === RULER_PX && (x.args[2] as number) > 2)?.fillStyle ?? "")[0];

    await redraw(ctx, () => {
      store.cutWords({ start: 1, end: 2 }); // "um," at 900 … 1200 ms
    });
    const atFit = cutAt(ctx());
    // Zoom in around the playhead (at 0): everything doubles.
    const zoomed = await redraw(ctx, () => {
      fireEvent.click(zoomIn);
    });
    expect(cutAt(zoomed)?.x).toBeCloseTo(2 * (atFit?.x ?? 0), 6);
    await waitFor(() => {
      expect(zoomOut.disabled).toBe(false);
    });
    const back = await redraw(ctx, () => {
      fireEvent.click(fit);
    });
    expect(cutAt(back)?.x).toBeCloseTo(atFit?.x ?? 0, 6);
  });

  it("recovers when pointer capture is lost without a pointerup", async () => {
    const { strip, clock, store } = setup();
    await loaded();
    pointer(strip, "pointerDown", 100);
    pointer(strip, "pointerMove", 300); // a drag in progress
    fireEvent(strip, new TestPointerEvent("lostpointercapture", { pointerId: 1 }));
    const selection = store.getState().selection;
    // The next click is a click: it seeks and doesn't extend the old drag.
    pointer(strip, "pointerDown", 500, { pointerId: 2 });
    pointer(strip, "pointerUp", 500, { pointerId: 2 });
    expect(clock.callsOf("seekSource")).toEqual([["seekSource", Math.round((500 / WIDTH) * D)]]);
    expect(store.getState().selection).toBe(selection);
  });

  it("redraws in the same task when the strip is resized (no blank frame)", async () => {
    const { ctx, strip } = setup();
    await loaded();
    await settled();
    ctx().reset();
    size.width = 600;
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    // Drawn already, at the new size, before any animation frame.
    expect(ctx().calls.find((c) => c.op === "clearRect")?.args).toEqual([0, 0, 600, HEIGHT]);
    expect(strip.querySelector("canvas")?.width).toBe(600);
    expect(ctx().filledRects.length).toBe(600);
    // The draw scheduled before the resize doesn't run again.
    const count = ctx().calls.length;
    await settled();
    expect(ctx().calls.length).toBe(count);
  });

  it("re-measures when devicePixelRatio changes without a resize", async () => {
    const listeners: (() => void)[] = [];
    vi.stubGlobal("matchMedia", (query: string) => ({
      media: query,
      matches: true,
      addEventListener: (_: string, l: () => void) => listeners.push(l),
      removeEventListener: () => undefined,
    }));
    const { strip } = setup();
    await loaded();
    expect(strip.querySelector("canvas")?.width).toBe(WIDTH);
    vi.stubGlobal("devicePixelRatio", 2);
    act(() => {
      for (const l of [...listeners]) l();
    });
    expect(strip.querySelector("canvas")?.width).toBe(2 * WIDTH);
    vi.stubGlobal("devicePixelRatio", 1);
  });

  it("handles keys while focused: the four arrows nudge the playhead, +/- zoom, and the editor shortcuts don't see them", async () => {
    const { strip, clock, ctx } = setup();
    await loaded();
    strip.focus();
    const right = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
    act(() => {
      strip.dispatchEvent(right);
    });
    expect(right.defaultPrevented).toBe(true);
    expect(clock.callsOf("seekEdited")).toEqual([["seekEdited", 1000]]);
    act(() => {
      fireEvent.keyDown(strip, { key: "ArrowLeft", shiftKey: true });
    });
    expect(clock.callsOf("seekEdited")[1]).toEqual(["seekEdited", -4000]);
    // Up and Down step like Right and Left (the slider pattern), and don't move the selection.
    const at = clock.state.editedMs;
    const up = new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true });
    act(() => {
      strip.dispatchEvent(up);
    });
    expect(up.defaultPrevented).toBe(true);
    expect(clock.callsOf("seekEdited")[2]).toEqual(["seekEdited", at + 1000]);
    act(() => {
      fireEvent.keyDown(strip, { key: "ArrowDown" });
    });
    expect(clock.callsOf("seekEdited")[3]).toEqual(["seekEdited", at]);

    const labels = (c: RecordingContext) => c.texts();
    await settled();
    const atFit = lastFrame(ctx()).texts();
    expect(atFit.length).toBeGreaterThan(0);
    const zoomed = await redraw(ctx, () => {
      fireEvent.keyDown(strip, { key: "+" });
    });
    expect(labels(zoomed)).not.toEqual(atFit);
    const out = await redraw(ctx, () => {
      fireEvent.keyDown(strip, { key: "-" });
    });
    expect(labels(out)).toEqual(atFit);
    // Space isn't ours: it reaches the editor's play/pause shortcut.
    const space = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    strip.dispatchEvent(space);
    expect(space.defaultPrevented).toBe(false);
  });

  it("zooms at the cursor with Ctrl + wheel, and scrolls with the wheel only while zoomed", async () => {
    const { strip, ctx } = setup();
    await loaded();
    // At fit, a plain wheel scrolls the page.
    const plain = new WheelEvent("wheel", { deltaY: 100, bubbles: true, cancelable: true });
    strip.dispatchEvent(plain);
    expect(plain.defaultPrevented).toBe(false);

    const firstLabel = (c: RecordingContext) => lastFrame(c).calls.find((x) => x.op === "fillText");
    const zoom = new WheelEvent("wheel", { deltaY: -100, ctrlKey: true, clientX: 1000, bubbles: true, cancelable: true });
    const zoomed = await redraw(ctx, () => {
      strip.dispatchEvent(zoom);
    });
    expect(zoom.defaultPrevented).toBe(true);
    // Zoomed 2× at the right edge: the view now shows the second half.
    expect(firstLabel(zoomed)?.args[0]).not.toBe("0:00");

    const scroll = new WheelEvent("wheel", { deltaY: -100_000, bubbles: true, cancelable: true });
    const scrolled = await redraw(ctx, () => {
      strip.dispatchEvent(scroll);
    });
    expect(scroll.defaultPrevented).toBe(true);
    expect(firstLabel(scrolled)?.args[0]).toBe("0:00");

    // At the start, scrolling further back is the page's: not prevented.
    const pastStart = new WheelEvent("wheel", { deltaY: -100, bubbles: true, cancelable: true });
    strip.dispatchEvent(pastStart);
    expect(pastStart.defaultPrevented).toBe(false);
    // Scroll to the end, then past it.
    const toEnd = new WheelEvent("wheel", { deltaY: 100_000, bubbles: true, cancelable: true });
    strip.dispatchEvent(toEnd);
    expect(toEnd.defaultPrevented).toBe(true);
    const pastEnd = new WheelEvent("wheel", { deltaY: 100, bubbles: true, cancelable: true });
    strip.dispatchEvent(pastEnd);
    expect(pastEnd.defaultPrevented).toBe(false);
  });

  it("follows the playhead a page at a time while zoomed and playing, but not while the user drags", async () => {
    const { strip, clock, ctx } = setup();
    await loaded();
    for (let i = 0; i < 3; i += 1) fireEvent.keyDown(strip, { key: "+" }); // 8×: ~1.8 s in view
    await settled();
    const firstLabel = () => lastFrame(ctx()).texts()[0];
    expect(firstLabel()).toBe("0:00.0");

    // Hold the pointer down: no following.
    pointer(strip, "pointerDown", 10);
    act(() => {
      clock.play();
      clock.advance(3000);
    });
    await settled();
    expect(firstLabel()).toBe("0:00.0");
    pointer(strip, "pointerUp", 10); // a click: seeks to ~18 ms

    act(() => {
      clock.play();
    });
    await redraw(ctx, () => {
      clock.advance(3000);
    });
    expect(firstLabel()).not.toBe("0:00.0");
  });

  it("shows the edit (kept ranges end to end) on request: clicks seek edited time, drags select source words", async () => {
    const { store, clock, strip, ctx } = setup();
    await loaded();
    const w = FIXTURE.words;
    act(() => {
      store.cutWords({ start: 0, end: 7 }); // "So, … nervous." gone: the edit starts at word 7
    });
    const toggle = screen.getByRole("button", { name: "Show edit" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    const drawn = await redraw(ctx, () => {
      fireEvent.click(toggle);
    });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    const total = store.getState().timeline.total_ms;
    const cutBand = getComputedStyle(document.documentElement).getPropertyValue("--color-cut-soft").trim() || "#f8e4df";
    expect(drawn.rectsIn(cutBand)).toEqual([]);
    // The ruler ends at the edit's length.
    expect(lastFrame(drawn).texts().at(-1)).toBe(`0:${String(Math.floor(total / 1000)).padStart(2, "0")}`);

    // A click seeks in edited time.
    pointer(strip, "pointerDown", 500);
    pointer(strip, "pointerUp", 500);
    expect(clock.callsOf("seekEdited")).toEqual([["seekEdited", Math.round(total / 2)]]);
    expect(clock.callsOf("seekSource")).toEqual([]);

    // A drag from the edit's start to the middle of word 9 selects words 7 … 9.
    const timeline = store.getState().timeline;
    const exOf = (sourceMs: number) => (timeline.sourceToEdited(sourceMs) / total) * WIDTH;
    pointer(strip, "pointerDown", 0);
    pointer(strip, "pointerMove", exOf((w[9]?.start_ms ?? 0) + 150));
    pointer(strip, "pointerUp", exOf((w[9]?.start_ms ?? 0) + 150));
    expect(store.getState().selection).toEqual({ anchor: 7, focus: 9 });

    await redraw(ctx, () => {
      fireEvent.click(toggle);
    });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
  });

  it("redraws in the new colours when the theme changes", async () => {
    const { strip, ctx } = setup();
    await loaded();
    strip.style.setProperty("--color-accent", "#ff0000");
    const drawn = await redraw(ctx, () => {
      document.documentElement.setAttribute("data-theme", "dark");
    });
    expect(drawn.filledRects.every((r) => r.fillStyle === "#ff0000")).toBe(true);
  });
});
