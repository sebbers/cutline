/**
 * The waveform's imperative half: it owns the two canvases, the view (zoom and scroll) and
 * the input handling, and draws without React. The component mounts it and renders only
 * the chrome around it (buttons, the pending/error notes).
 *
 * Redraws of the waveform canvas happen only when something it shows changes (peaks,
 * size, view, timeline, selection, theme), coalesced into one per animation frame. The
 * playhead lives on the overlay canvas and is moved from `clock.onFrame` with no
 * allocation and no React render.
 */
import { removedRanges, type Range, type Timeline } from "../../timeline/timeline";
import type { PlaybackClock, PlaybackFrame, Unsubscribe } from "../core/clock";
import { formatTime } from "../core/format";
import type { EditorStore } from "../core/store";
import type { Selection } from "../core/types";
import { drawPlayhead, drawScene, msAtX, NO_PLAYHEAD, type Colors, type Ctx2D } from "./draw";
import type { Pyramid } from "./pyramid";
import { readColors, sameColors, watchTheme } from "./theme";
import {
  clampView,
  fitView,
  isFit,
  MIN_MS_PER_PX,
  pxAtMs,
  revealMs,
  scrollBy,
  zoomAt,
  ZOOM_STEP,
  type View,
} from "./view";
import { selectionSpan, wordsInDrag } from "./words";

/** A press that moves less than this is a click (seek), not a drag (select). */
export const DRAG_THRESHOLD_PX = 4;
/** After a wheel scroll, the view doesn't follow the playhead for this long. */
export const FOLLOW_PAUSE_MS = 1500;
/** Arrow keys move the playhead this far (Shift: 5×), in edited time. */
export const NUDGE_MS = 1000;

export interface ZoomState {
  readonly canZoomIn: boolean;
  readonly canZoomOut: boolean;
}

export interface WaveformElements {
  /** The focusable strip: pointer, wheel and key input. */
  readonly root: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  readonly overlay: HTMLCanvasElement;
}

export interface ControllerOptions {
  /** Schedule a callback before the next paint (requestAnimationFrame by default). */
  schedule?: (callback: () => void) => void;
  now?: () => number;
}

function defaultSchedule(callback: () => void): void {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(callback);
  else setTimeout(callback, 16);
}

export class WaveformController {
  private readonly store: EditorStore;
  private readonly clock: PlaybackClock;
  private readonly schedule: (callback: () => void) => void;
  private readonly now: () => number;

  private els: WaveformElements | null = null;
  private ctx: Ctx2D | null = null;
  private octx: Ctx2D | null = null;

  private width = 0;
  private height = 0;
  private dpr = 1;
  private view: View = { startMs: 0, msPerPx: MIN_MS_PER_PX };
  private fitted = true;

  private pyramid: Pyramid | null = null;
  private timeline: Timeline | null = null;
  private removed: readonly Range[] = [];
  private selection: Selection | null = null;
  private selectionMs: readonly [number, number] | null = null;
  private colors: Colors | null = null;

  /** "Show edit": the x axis is edited time, the kept ranges end to end. */
  private showEdit = false;

  private drawPending = false;
  private sourceMs = 0;
  private editedMs = 0;
  private playheadX = NO_PLAYHEAD;
  private ariaSecond = -1;
  private ariaTotal = -1;

  // Pointer state.
  private pointerId: number | null = null;
  private downX = 0;
  /** The strip's left edge, read once per press (not on every move). */
  private left = 0;
  private downMs = 0;
  private dragging = false;
  private readonly touches = new Map<number, number>();
  private pinch: { dist: number; view: View } | null = null;
  private lastScrollAt = -Infinity;

  private zoomState: ZoomState = { canZoomIn: true, canZoomOut: false };
  private readonly zoomListeners = new Set<() => void>();

  constructor(store: EditorStore, clock: PlaybackClock, options: ControllerOptions = {}) {
    this.store = store;
    this.clock = clock;
    this.schedule = options.schedule ?? defaultSchedule;
    this.now = options.now ?? (() => performance.now());
  }

  // --- lifecycle ---------------------------------------------------------------------------

  /** Start drawing into `els` and listening; returns the teardown. */
  attach(els: WaveformElements): Unsubscribe {
    this.els = els;
    this.width = 0; // measure afresh (and take the contexts) even if remounted at the same size
    this.height = 0;
    this.ariaSecond = -1; // a new strip element to fill
    this.resetPointer();
    this.sourceMs = this.clock.state.sourceMs;
    this.editedMs = this.clock.state.editedMs;
    const offs: Unsubscribe[] = [];

    this.syncStore();
    offs.push(this.store.subscribe(() => {
      this.syncStore();
    }));
    offs.push(this.clock.onFrame(this.onFrame));
    offs.push(this.clock.subscribe(() => {
      this.updateAria();
    }));

    this.colors = readColors(els.root);
    offs.push(watchTheme(() => {
      if (this.els === null) return;
      const next = readColors(this.els.root);
      if (this.colors !== null && sameColors(next, this.colors)) return;
      this.colors = next;
      this.requestDraw();
    }));

    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(() => {
        this.measure();
      });
      observer.observe(els.root);
      offs.push(() => {
        observer.disconnect();
      });
    }
    const onWindowResize = () => {
      this.measure();
    };
    window.addEventListener("resize", onWindowResize);
    offs.push(() => {
      window.removeEventListener("resize", onWindowResize);
    });
    offs.push(this.watchResolution());

    const { root } = els;
    const listen = <K extends keyof HTMLElementEventMap>(
      type: K,
      handler: (e: HTMLElementEventMap[K]) => void,
      opts?: AddEventListenerOptions,
    ) => {
      root.addEventListener(type, handler, opts);
      offs.push(() => {
        root.removeEventListener(type, handler, opts);
      });
    };
    listen("pointerdown", this.onPointerDown);
    listen("pointermove", this.onPointerMove);
    listen("pointerup", this.onPointerUp);
    listen("pointercancel", this.onPointerCancel);
    listen("lostpointercapture", this.onPointerCancel);
    listen("wheel", this.onWheel, { passive: false });
    listen("keydown", this.onKeyDown);

    this.measure();
    this.updateAria();
    this.requestDraw();

    return () => {
      for (const off of offs) off();
      this.resetPointer();
      this.drawPending = false;
      this.els = null;
      this.ctx = null;
      this.octx = null;
    };
  }

  setPyramid(pyramid: Pyramid | null): void {
    if (pyramid === this.pyramid) return;
    this.pyramid = pyramid;
    // A media without a duration takes its length from the peaks.
    this.resetViewIfFit();
    this.requestDraw();
  }

  // --- zoom (buttons, keys) ----------------------------------------------------------------

  getZoomState = (): ZoomState => this.zoomState;

  subscribeZoom = (listener: () => void): Unsubscribe => {
    this.zoomListeners.add(listener);
    return () => {
      this.zoomListeners.delete(listener);
    };
  };

  zoomIn(): void {
    this.zoomBy(ZOOM_STEP, this.zoomAnchor());
  }

  zoomOut(): void {
    this.zoomBy(1 / ZOOM_STEP, this.zoomAnchor());
  }

  fit(): void {
    this.setView(fitView(this.extent(), this.width));
  }

  /** Switch between the source (with cuts shaded) and the edit (kept ranges end to end). */
  setShowEdit(on: boolean): void {
    if (on === this.showEdit) return;
    this.showEdit = on;
    this.fitted = true;
    this.view = fitView(this.extent(), this.width);
    this.ariaSecond = -1;
    this.updateAria();
    this.requestDraw();
  }

  /** The current view (for tests and the component). */
  getView(): View {
    return this.view;
  }

  // --- internals ---------------------------------------------------------------------------

  /**
   * The time span the view covers: the edit's length in the edited view; else the media
   * duration, or the peaks' if it has none.
   */
  private extent(): number {
    if (this.showEdit) return this.store.getState().timeline.total_ms;
    const d = this.store.getState().durationMs;
    return d > 0 ? d : (this.pyramid?.decodedMs ?? 0);
  }

  private zoomBy(factor: number, anchorPx: number): void {
    this.setView(zoomAt(this.view, factor, anchorPx, this.extent(), this.width));
  }

  /** The playhead on the x axis. */
  private playheadMs(): number {
    return this.showEdit ? this.editedMs : this.sourceMs;
  }

  /** A time on the x axis → source time. */
  private toSource(ms: number): number {
    return this.showEdit ? this.store.getState().timeline.editedToSource(Math.round(ms)) : ms;
  }

  /** Zoom around the playhead when it's in view, else around the centre. */
  private zoomAnchor(): number {
    const x = pxAtMs(this.view, this.playheadMs());
    return x >= 0 && x <= this.width ? x : this.width / 2;
  }

  /** Move the view; false if it didn't move (already at that edge or zoom limit). */
  private setView(next: View): boolean {
    const clamped = clampView(next, this.extent(), this.width);
    if (clamped.startMs === this.view.startMs && clamped.msPerPx === this.view.msPerPx) return false;
    this.view = clamped;
    this.fitted = isFit(clamped, this.extent(), this.width);
    this.requestDraw();
    return true;
  }

  private resetPointer(): void {
    this.pointerId = null;
    this.dragging = false;
    this.touches.clear();
    this.pinch = null;
  }

  /**
   * devicePixelRatio changes (browser zoom, a window moved to another screen) don't always
   * resize anything: listen for the current resolution to stop matching, then re-arm.
   */
  private watchResolution(): Unsubscribe {
    if (typeof window.matchMedia !== "function") return () => undefined;
    let query: MediaQueryList | null = null;
    const onChange = () => {
      this.measure();
      arm();
    };
    const arm = () => {
      query?.removeEventListener("change", onChange);
      query = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      query.addEventListener("change", onChange);
    };
    arm();
    return () => {
      query?.removeEventListener("change", onChange);
      query = null;
    };
  }

  private resetViewIfFit(): void {
    const extent = this.extent();
    this.view = this.fitted ? fitView(extent, this.width) : clampView(this.view, extent, this.width);
  }

  private syncStore(): void {
    const s = this.store.getState();
    let changed = false;
    if (s.timeline !== this.timeline) {
      this.timeline = s.timeline;
      this.removed = removedRanges(s.timeline, s.durationMs);
      if (this.showEdit) this.resetViewIfFit(); // the edit's length changed
      this.updateAria();
      changed = true;
    }
    if (s.selection !== this.selection) {
      this.selection = s.selection;
      this.selectionMs = selectionSpan(s.words, s.selection);
      changed = true;
    }
    if (changed) this.requestDraw();
  }

  private measure(): void {
    const els = this.els;
    if (els === null) return;
    const rect = els.root.getBoundingClientRect();
    const dpr = typeof window.devicePixelRatio === "number" && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
    if (rect.width === this.width && rect.height === this.height && dpr === this.dpr) return;
    this.width = rect.width;
    this.height = rect.height;
    this.dpr = dpr;
    if (this.width <= 0 || this.height <= 0) return;
    for (const canvas of [els.canvas, els.overlay]) {
      canvas.width = Math.round(this.width * dpr);
      canvas.height = Math.round(this.height * dpr);
    }
    // Contexts are taken once there is something to draw into (never in a zero-size layout).
    this.ctx ??= els.canvas.getContext("2d");
    this.octx ??= els.overlay.getContext("2d");
    this.resetViewIfFit();
    this.playheadX = NO_PLAYHEAD; // resizing cleared the overlay
    // Resizing a canvas clears it: draw now, in the same task (a ResizeObserver callback runs
    // before paint), so no blank frame shows. A draw already scheduled is now redundant.
    this.drawPending = false;
    this.draw();
  }

  private requestDraw(): void {
    if (this.drawPending) return;
    this.drawPending = true;
    this.schedule(() => {
      if (!this.drawPending) return; // drawn synchronously since (measure) or detached
      this.drawPending = false;
      this.draw();
    });
  }

  /** Draw now (the scheduled redraw). */
  draw(): void {
    this.updateZoomState();
    const { ctx, octx, colors } = this;
    if (ctx === null || colors === null || this.width <= 0) return;
    const timeline = this.store.getState().timeline;
    drawScene(ctx, {
      widthPx: this.width,
      heightPx: this.height,
      dpr: this.dpr,
      view: this.view,
      durationMs: this.extent(),
      pyramid: this.pyramid,
      removed: this.removed,
      selection: this.axisSelection(timeline),
      colors,
      edited: this.showEdit ? timeline : null,
    });
    if (octx !== null) {
      octx.setTransform(1, 0, 0, 1, 0, 0);
      octx.clearRect(0, 0, Math.round(this.width * this.dpr), Math.round(this.height * this.dpr));
      this.playheadX = NO_PLAYHEAD;
      this.movePlayhead();
    }
  }

  private axisSelection(timeline: Timeline): readonly [number, number] | null {
    const span = this.selectionMs;
    if (span === null || !this.showEdit) return span;
    const a = timeline.sourceToEdited(span[0]);
    const b = timeline.sourceToEdited(span[1]);
    return b > a ? [a, b] : null; // all cut: nothing to show in the edit
  }

  private movePlayhead(): void {
    const { octx, colors } = this;
    if (octx === null || colors === null) return;
    const x = pxAtMs(this.view, this.playheadMs());
    if (Math.round(x) === this.playheadX) return;
    this.playheadX = drawPlayhead(octx, this.playheadX, x, this.width, this.height, this.dpr, colors.playhead);
  }

  private readonly onFrame = (frame: PlaybackFrame): void => {
    this.sourceMs = frame.sourceMs;
    this.editedMs = frame.editedMs;
    // Follow the playhead a page at a time while zoomed, unless the user is steering.
    if (!this.fitted && this.width > 0 && !this.userIsInteracting()) {
      const next = revealMs(this.view, this.playheadMs(), this.extent(), this.width);
      if (next !== this.view) {
        this.view = next;
        this.requestDraw(); // the redraw moves the playhead too
        return;
      }
    }
    this.movePlayhead();
  };

  private userIsInteracting(): boolean {
    return this.pointerId !== null || this.pinch !== null || this.now() - this.lastScrollAt < FOLLOW_PAUSE_MS;
  }

  private updateZoomState(): void {
    const canZoomIn = this.width > 0 && this.view.msPerPx > MIN_MS_PER_PX * (1 + 1e-9);
    const canZoomOut = this.width > 0 && !this.fitted;
    if (canZoomIn === this.zoomState.canZoomIn && canZoomOut === this.zoomState.canZoomOut) return;
    this.zoomState = { canZoomIn, canZoomOut };
    for (const l of [...this.zoomListeners]) l();
  }

  /** The strip's slider values: the playhead in whole seconds of the axis shown. */
  private updateAria(): void {
    const root = this.els?.root;
    if (!root) return;
    const { sourceMs, editedMs } = this.clock.state;
    const ms = this.showEdit ? editedMs : sourceMs;
    const second = Math.floor(ms / 1000);
    const total = Math.floor(this.extent() / 1000);
    if (second === this.ariaSecond && total === this.ariaTotal) return;
    this.ariaSecond = second;
    this.ariaTotal = total;
    const which = this.showEdit ? " (showing the edit)" : "";
    root.setAttribute("aria-valuemax", String(total));
    root.setAttribute("aria-valuenow", String(Math.min(second, total)));
    root.setAttribute("aria-valuetext", `Playhead at ${formatTime(ms)} of ${formatTime(this.extent())}${which}`);
  }

  /** Re-read the strip's left edge (once per press or wheel event). */
  private readLeft(): void {
    const root = this.els?.root;
    if (root) this.left = root.getBoundingClientRect().left;
  }

  private xOf(e: { clientX: number }): number {
    return e.clientX - this.left;
  }

  // --- pointer: click seeks, drag selects, two fingers pinch -------------------------------

  private readonly onPointerDown = (e: PointerEvent): void => {
    if (this.width <= 0) return;
    this.readLeft();
    if (e.pointerType === "touch") {
      this.touches.set(e.pointerId, this.xOf(e));
      if (this.touches.size === 2) {
        // A second finger: pinch instead of drag.
        this.pointerId = null;
        this.dragging = false;
        this.pinch = { dist: this.touchSpread(), view: this.view };
        return;
      }
    }
    if (e.button !== 0 || this.pointerId !== null) return;
    this.pointerId = e.pointerId;
    this.downX = this.xOf(e);
    this.downMs = msAtX(this.view, this.downX, this.extent());
    this.dragging = false;
    const root = this.els?.root;
    if (root) {
      root.focus({ preventScroll: true });
      try {
        root.setPointerCapture(e.pointerId);
      } catch {
        // Not supported (or the pointer is gone): moves outside the strip are just missed.
      }
    }
  };

  private touchSpread(): number {
    let lo = Infinity;
    let hi = -Infinity;
    for (const x of this.touches.values()) {
      if (x < lo) lo = x;
      if (x > hi) hi = x;
    }
    return Math.max(1, hi - lo);
  }

  private readonly onPointerMove = (e: PointerEvent): void => {
    if (this.touches.has(e.pointerId)) this.touches.set(e.pointerId, this.xOf(e));
    if (this.pinch !== null) {
      let mid = 0;
      for (const x of this.touches.values()) mid += x / this.touches.size;
      const factor = this.touchSpread() / this.pinch.dist;
      this.setView(zoomAt(this.pinch.view, factor, mid, this.extent(), this.width));
      return;
    }
    if (e.pointerId !== this.pointerId) return;
    const x = this.xOf(e);
    if (!this.dragging && Math.abs(x - this.downX) < DRAG_THRESHOLD_PX) return;
    this.dragging = true;
    const range = wordsInDrag(
      this.store.getState().words,
      this.toSource(this.downMs),
      this.toSource(msAtX(this.view, x, this.extent())),
    );
    if (range !== null) this.store.select(range.anchor, range.focus);
  };

  private readonly onPointerUp = (e: PointerEvent): void => {
    this.touches.delete(e.pointerId);
    if (this.pinch !== null) {
      if (this.touches.size < 2) this.pinch = null;
      return;
    }
    if (e.pointerId !== this.pointerId) return;
    this.pointerId = null;
    if (!this.dragging) {
      const ms = msAtX(this.view, this.xOf(e), this.extent());
      if (this.showEdit) this.clock.seekEdited(ms);
      else this.clock.seekSource(ms);
    }
    this.dragging = false;
  };

  private readonly onPointerCancel = (e: PointerEvent): void => {
    this.touches.delete(e.pointerId);
    if (this.touches.size < 2) this.pinch = null;
    if (e.pointerId === this.pointerId) {
      this.pointerId = null;
      this.dragging = false;
    }
  };

  // --- wheel: Ctrl/Cmd (and trackpad pinch) zooms, otherwise scrolls while zoomed ------------

  private readonly onWheel = (e: WheelEvent): void => {
    if (this.width <= 0) return;
    this.readLeft();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this.width : 1;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const factor = Math.min(2, Math.max(0.5, Math.exp(-e.deltaY * unit * 0.01)));
      this.lastScrollAt = this.now();
      this.zoomBy(factor, this.xOf(e));
      return;
    }
    // Scroll the view; when it can't move (at fit, or at either end) the page scrolls instead.
    const dx = e.deltaX * unit;
    const dy = e.deltaY * unit;
    const delta = e.shiftKey && dx === 0 ? dy : Math.abs(dx) > Math.abs(dy) ? dx : dy;
    if (delta === 0) return;
    if (!this.setView(scrollBy(this.view, delta, this.extent(), this.width))) return;
    e.preventDefault();
    this.lastScrollAt = this.now();
  };

  // --- keys (only while the strip has focus; handled keys don't reach the editor shortcuts) --

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const { editedMs, durationEditedMs } = this.clock.state;
    const step = e.shiftKey ? 5 * NUDGE_MS : NUDGE_MS;
    switch (e.key) {
      // Left/Down and Right/Up, as the slider pattern expects.
      case "ArrowLeft":
      case "ArrowDown":
        this.clock.seekEdited(editedMs - step);
        break;
      case "ArrowRight":
      case "ArrowUp":
        this.clock.seekEdited(editedMs + step);
        break;
      case "Home":
        this.clock.seekEdited(0);
        break;
      case "End":
        this.clock.seekEdited(durationEditedMs);
        break;
      case "+":
      case "=":
        this.zoomIn();
        break;
      case "-":
      case "_":
        this.zoomOut();
        break;
      case "0":
        this.fit();
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  };
}
