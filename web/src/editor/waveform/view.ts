/**
 * The visible window of the waveform: pure functions over `{ startMs, msPerPx }`.
 * Positions are CSS pixels from the left edge of the strip; times are source ms.
 */

export interface View {
  /** Source time at the left edge. */
  readonly startMs: number;
  /** Source ms per CSS pixel. */
  readonly msPerPx: number;
}

/** The closest zoom: 1 ms per pixel (a 10 ms bucket is 10 px wide). */
export const MIN_MS_PER_PX = 1;
/** Zoom in/out buttons and keys. */
export const ZOOM_STEP = 2;

export function msAtPx(view: View, px: number): number {
  return view.startMs + px * view.msPerPx;
}

export function pxAtMs(view: View, ms: number): number {
  return (ms - view.startMs) / view.msPerPx;
}

/** The ms per px that shows `durationMs` in `widthPx` (the farthest zoom). */
export function fitMsPerPx(durationMs: number, widthPx: number): number {
  if (widthPx <= 0 || durationMs <= 0) return MIN_MS_PER_PX;
  return Math.max(MIN_MS_PER_PX, durationMs / widthPx);
}

export function fitView(durationMs: number, widthPx: number): View {
  return { startMs: 0, msPerPx: fitMsPerPx(durationMs, widthPx) };
}

/** Keep the zoom within `[MIN_MS_PER_PX, fit]` and the window within the media. */
export function clampView(view: View, durationMs: number, widthPx: number): View {
  const fit = fitMsPerPx(durationMs, widthPx);
  const msPerPx = Math.min(fit, Math.max(MIN_MS_PER_PX, view.msPerPx));
  const maxStart = Math.max(0, durationMs - widthPx * msPerPx);
  const startMs = Math.min(maxStart, Math.max(0, view.startMs));
  return startMs === view.startMs && msPerPx === view.msPerPx ? view : { startMs, msPerPx };
}

/** True when the whole media is in view. */
export function isFit(view: View, durationMs: number, widthPx: number): boolean {
  return view.msPerPx >= fitMsPerPx(durationMs, widthPx) * (1 - 1e-9);
}

/**
 * Zoom by `factor` (> 1 zooms in) keeping the time under `anchorPx` where it is, then clamp.
 */
export function zoomAt(view: View, factor: number, anchorPx: number, durationMs: number, widthPx: number): View {
  if (!(factor > 0)) return view;
  const anchorMs = msAtPx(view, anchorPx);
  const fit = fitMsPerPx(durationMs, widthPx);
  const msPerPx = Math.min(fit, Math.max(MIN_MS_PER_PX, view.msPerPx / factor));
  return clampView({ startMs: anchorMs - anchorPx * msPerPx, msPerPx }, durationMs, widthPx);
}

/** Scroll by `deltaPx` (positive moves later in time), then clamp. */
export function scrollBy(view: View, deltaPx: number, durationMs: number, widthPx: number): View {
  return clampView({ startMs: view.startMs + deltaPx * view.msPerPx, msPerPx: view.msPerPx }, durationMs, widthPx);
}

/**
 * Where to scroll so `ms` is visible: the same view if it already is; else a page turn
 * that puts `ms` a little in from the left edge (playback runs left to right).
 */
export function revealMs(view: View, ms: number, durationMs: number, widthPx: number, leadFraction = 0.05): View {
  const x = pxAtMs(view, ms);
  if (x >= 0 && x < widthPx) return view;
  return clampView({ startMs: ms - leadFraction * widthPx * view.msPerPx, msPerPx: view.msPerPx }, durationMs, widthPx);
}

/** How far in the view is zoomed, as a multiple of fit ("1×" is the whole media). */
export function zoomFactor(view: View, durationMs: number, widthPx: number): number {
  return fitMsPerPx(durationMs, widthPx) / view.msPerPx;
}
