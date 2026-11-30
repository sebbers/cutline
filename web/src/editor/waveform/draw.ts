/**
 * Drawing the waveform canvas, as functions of a scene and a minimal 2D context, so tests
 * can run them against a recording context.
 *
 * Layers, bottom to top: cut bands, the peaks (kept in the accent colour, cut ones
 * desaturated), the selection band, the ruler. The playhead is on its own canvas
 * (`drawPlayhead`), so moving it never redraws this one.
 *
 * Peaks are drawn per device pixel column. Each column's min/max comes from the pyramid
 * in O(log span), so a draw costs about `width × dpr × log(buckets per column)` whatever
 * the zoom and the length of the media.
 */
import type { Range } from "../../timeline/timeline";
import { rangeMinMax, type Pyramid } from "./pyramid";
import { rulerTicks } from "./ruler";
import { msAtPx, pxAtMs, type View } from "./view";

/** The ruler band at the top of the canvas, in CSS px. */
export const RULER_PX = 18;

export interface Colors {
  /** Kept peaks. */
  readonly accent: string;
  /** Peaks inside a cut (desaturated). */
  readonly cutWave: string;
  /** The band behind a cut. */
  readonly cutBand: string;
  /** The edges of a cut band. */
  readonly cutEdge: string;
  readonly selection: string;
  readonly rulerText: string;
  readonly tick: string;
  readonly baseline: string;
  readonly playhead: string;
  /** A CSS font family for the ruler labels. */
  readonly fontFamily: string;
}

/** The subset of CanvasRenderingContext2D the waveform uses. */
export type Ctx2D = Pick<
  CanvasRenderingContext2D,
  "setTransform" | "clearRect" | "fillRect" | "beginPath" | "rect" | "fill" | "fillText"
> & {
  fillStyle: CanvasRenderingContext2D["fillStyle"];
  globalAlpha: number;
  font: string;
  textBaseline: CanvasTextBaseline;
  textAlign: CanvasTextAlign;
};

export interface Scene {
  /** CSS px. */
  readonly widthPx: number;
  readonly heightPx: number;
  readonly dpr: number;
  readonly view: View;
  /** The end of the media (the view never goes past it). */
  readonly durationMs: number;
  /** Null while the peaks are pending or failed: everything but the peaks is drawn. */
  readonly pyramid: Pyramid | null;
  /** Removed source spans, sorted (removedRanges). */
  readonly removed: readonly Range[];
  /** The selected words' span on the axis (source ms, or edited ms with `edited`), or null. */
  readonly selection: readonly [number, number] | null;
  readonly colors: Colors;
  /**
   * Draw the edit instead of the source: the x axis is edited time and the kept ranges sit
   * end to end (`removed` is then ignored; each join gets a hairline). From the Timeline.
   */
  readonly edited?: EditedAxis | null;
}

/** The kept source ranges and their edited start times (`timeline.kept`, `timeline.offsets`). */
export interface EditedAxis {
  readonly kept: readonly Range[];
  readonly offsets: readonly number[];
}

/** A horizontal span in CSS px, clipped to the canvas. */
export interface Span {
  readonly x: number;
  readonly w: number;
}

/** Where `[startMs, endMs)` lands on a canvas `widthPx` wide, or null if it's out of view. */
export function spanPx(view: View, widthPx: number, startMs: number, endMs: number): Span | null {
  const x0 = Math.max(0, pxAtMs(view, startMs));
  const x1 = Math.min(widthPx, pxAtMs(view, endMs));
  return x1 > x0 ? { x: x0, w: x1 - x0 } : null;
}

/** The visible cut bands. */
export function cutSpans(view: View, widthPx: number, removed: readonly Range[]): Span[] {
  const out: Span[] = [];
  for (const [s, e] of removed) {
    const span = spanPx(view, widthPx, s, e);
    if (span !== null) out.push(span);
  }
  return out;
}

/** The peak magnitude the drawing scales to: the file's loudest sample, at least -30 dBFS. */
export function peakScale(pyramid: Pyramid): number {
  const top = pyramid.levels[pyramid.levels.length - 1];
  if (top === undefined || top.length < 2) return 32768;
  return Math.max(1024, Math.abs(top[0] as number), Math.abs(top[1] as number));
}

const scratch = new Int16Array(2);

/** `kind[c]` of columnPeaks: kept audio, cut audio, or no audio under the column. */
export const COL_KEPT = 0;
export const COL_CUT = 1;
export const COL_EMPTY = 2;

/**
 * Fill `out` (2 entries per column: min, max) with the peaks of `cols` columns of
 * `msPerCol` source ms each from `startMs`, and `kind[c]` with COL_CUT where the column's
 * centre is in a removed span, COL_EMPTY where there is no audio. Returns the number of
 * columns that have audio.
 */
export function columnPeaks(
  pyramid: Pyramid,
  startMs: number,
  msPerCol: number,
  cols: number,
  removed: readonly Range[],
  out: Int16Array,
  kind: Uint8Array,
): number {
  const { bucketMs } = pyramid;
  let r = 0;
  let withData = 0;
  for (let c = 0; c < cols; c += 1) {
    const ms0 = startMs + c * msPerCol;
    const ms1 = ms0 + msPerCol;
    const centre = ms0 + msPerCol / 2;
    while (r < removed.length && (removed[r] as Range)[1] <= centre) r += 1;
    const i0 = Math.floor(ms0 / bucketMs);
    let i1 = Math.floor(ms1 / bucketMs);
    if (i1 <= i0) i1 = i0 + 1;
    if (rangeMinMax(pyramid, i0, i1, scratch)) {
      out[2 * c] = scratch[0] as number;
      out[2 * c + 1] = scratch[1] as number;
      kind[c] = r < removed.length && (removed[r] as Range)[0] <= centre ? COL_CUT : COL_KEPT;
      withData += 1;
    } else {
      out[2 * c] = 0;
      out[2 * c + 1] = 0;
      kind[c] = COL_EMPTY;
    }
  }
  return withData;
}

/**
 * columnPeaks for the edited axis: column c covers edited ms `[startMs + c·msPerCol, +msPerCol)`,
 * which may span joins; its peaks combine only the kept source audio under it, never the cut
 * audio between two kept ranges. No column is COL_CUT.
 */
export function columnPeaksEdited(
  pyramid: Pyramid,
  axis: EditedAxis,
  startMs: number,
  msPerCol: number,
  cols: number,
  out: Int16Array,
  kind: Uint8Array,
): number {
  const { bucketMs } = pyramid;
  const { kept, offsets } = axis;
  let k = 0;
  let withData = 0;
  for (let c = 0; c < cols; c += 1) {
    const e0 = startMs + c * msPerCol;
    const e1 = e0 + msPerCol;
    // Skip the kept ranges that end at or before this column.
    while (k < kept.length) {
      const range = kept[k] as Range;
      if ((offsets[k] as number) + (range[1] - range[0]) > e0) break;
      k += 1;
    }
    let min = 32767;
    let max = -32768;
    let any = false;
    for (let j = k; j < kept.length && (offsets[j] as number) < e1; j += 1) {
      const [s, e] = kept[j] as Range;
      const off = offsets[j] as number;
      const from = s + Math.max(0, e0 - off);
      const to = s + Math.min(e - s, e1 - off);
      const i0 = Math.floor(from / bucketMs);
      let i1 = Math.floor(to / bucketMs);
      if (i1 <= i0) i1 = i0 + 1;
      if (rangeMinMax(pyramid, i0, i1, scratch)) {
        any = true;
        if ((scratch[0] as number) < min) min = scratch[0] as number;
        if ((scratch[1] as number) > max) max = scratch[1] as number;
      }
    }
    if (any) {
      out[2 * c] = min;
      out[2 * c + 1] = max;
      kind[c] = COL_KEPT;
      withData += 1;
    } else {
      out[2 * c] = 0;
      out[2 * c + 1] = 0;
      kind[c] = COL_EMPTY;
    }
  }
  return withData;
}

// Column buffers, reused across draws (grown when the canvas gets wider).
let colPeaks = new Int16Array(0);
let colCut = new Uint8Array(0);

function drawPeaks(ctx: Ctx2D, scene: Scene, pyramid: Pyramid): void {
  const { dpr, view, removed, colors } = scene;
  const cols = Math.round(scene.widthPx * dpr);
  if (colPeaks.length < 2 * cols) {
    colPeaks = new Int16Array(2 * cols);
    colCut = new Uint8Array(cols);
  }
  const msPerCol = view.msPerPx / dpr;
  if (scene.edited) columnPeaksEdited(pyramid, scene.edited, view.startMs, msPerCol, cols, colPeaks, colCut);
  else columnPeaks(pyramid, view.startMs, msPerCol, cols, removed, colPeaks, colCut);

  const top = RULER_PX * dpr;
  const height = (scene.heightPx - RULER_PX) * dpr;
  const mid = top + height / 2;
  const half = Math.max(1, height / 2 - dpr);
  const scale = half / peakScale(pyramid);
  const minBar = Math.max(1, Math.round(dpr));

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  for (let pass = 0; pass < 2; pass += 1) {
    const wantCut = pass === 1 ? COL_CUT : COL_KEPT;
    ctx.beginPath();
    for (let c = 0; c < cols; c += 1) {
      if (colCut[c] !== wantCut) continue;
      const yTop = Math.floor(mid - (colPeaks[2 * c + 1] as number) * scale);
      const yBottom = Math.ceil(mid - (colPeaks[2 * c] as number) * scale);
      ctx.rect(c, yTop, 1, Math.max(minBar, yBottom - yTop));
    }
    ctx.fillStyle = wantCut === COL_CUT ? colors.cutWave : colors.accent;
    ctx.globalAlpha = wantCut === COL_CUT ? 0.55 : 1;
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

function drawRuler(ctx: Ctx2D, scene: Scene): void {
  const { widthPx, view, colors, durationMs } = scene;
  ctx.fillStyle = colors.baseline;
  ctx.fillRect(0, RULER_PX - 1, widthPx, 1);
  ctx.font = `10px ${colors.fontFamily}`;
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  for (const tick of rulerTicks(view, widthPx, durationMs)) {
    const x = Math.round(tick.px);
    if (tick.label === null) {
      ctx.fillStyle = colors.tick;
      ctx.fillRect(x, RULER_PX - 4, 1, 3);
    } else {
      ctx.fillStyle = colors.tick;
      ctx.fillRect(x, RULER_PX - 8, 1, 7);
      ctx.fillStyle = colors.rulerText;
      ctx.fillText(tick.label, x + 3, 2);
    }
  }
}

/** Draw the whole waveform canvas (which is `widthPx × dpr` by `heightPx × dpr` device px). */
export function drawScene(ctx: Ctx2D, scene: Scene): void {
  const { widthPx, heightPx, dpr, view, colors } = scene;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.clearRect(0, 0, Math.round(widthPx * dpr), Math.round(heightPx * dpr));
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const waveTop = RULER_PX;
  const waveHeight = heightPx - RULER_PX;

  // Cut bands, with a hairline at each edge. In the edited view there are no cuts to show,
  // only joins: a hairline where two kept ranges meet.
  const cuts = scene.edited ? [] : cutSpans(view, widthPx, scene.removed);
  ctx.fillStyle = colors.cutBand;
  for (const s of cuts) ctx.fillRect(s.x, waveTop, s.w, waveHeight);
  ctx.fillStyle = colors.cutEdge;
  ctx.globalAlpha = 0.5;
  for (const s of cuts) {
    ctx.fillRect(s.x, waveTop, 1, waveHeight);
    ctx.fillRect(s.x + s.w - 1, waveTop, 1, waveHeight);
  }
  if (scene.edited) {
    for (let k = 1; k < scene.edited.offsets.length; k += 1) {
      const x = pxAtMs(view, scene.edited.offsets[k] as number);
      if (x >= 0 && x <= widthPx) ctx.fillRect(Math.round(x), waveTop, 1, waveHeight);
    }
  }
  ctx.globalAlpha = 1;

  // The centre line, then the peaks over it.
  const end = Math.min(widthPx, pxAtMs(view, scene.durationMs));
  ctx.fillStyle = colors.baseline;
  ctx.fillRect(0, Math.round(waveTop + waveHeight / 2), Math.max(0, end), 1);
  if (scene.pyramid !== null) {
    drawPeaks(ctx, scene, scene.pyramid);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  // The selection band, over everything but the ruler labels.
  if (scene.selection !== null) {
    const span = spanPx(view, widthPx, scene.selection[0], scene.selection[1]);
    if (span !== null) {
      ctx.fillStyle = colors.selection;
      ctx.globalAlpha = 0.16;
      ctx.fillRect(span.x, 0, span.w, heightPx);
      ctx.globalAlpha = 0.8;
      ctx.fillRect(span.x, 0, 1, heightPx);
      ctx.fillRect(span.x + span.w - 1, 0, 1, heightPx);
      ctx.globalAlpha = 1;
    }
  }

  drawRuler(ctx, scene);
}

/** `drawPlayhead`'s "nothing drawn" position. */
export const NO_PLAYHEAD = -100;

/**
 * Move the playhead on its own canvas: clear the old line, draw the new one. Allocates
 * nothing. `x` is CSS px; `prevX` is what the previous call returned (NO_PLAYHEAD at
 * first). Returns the x drawn, or NO_PLAYHEAD when it's out of view.
 */
export function drawPlayhead(
  ctx: Ctx2D,
  prevX: number,
  x: number,
  widthPx: number,
  heightPx: number,
  dpr: number,
  color: string,
): number {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (prevX > NO_PLAYHEAD) ctx.clearRect(prevX - 4, 0, 8, heightPx);
  if (x < -3 || x > widthPx + 3) return NO_PLAYHEAD;
  const px = Math.round(x);
  ctx.fillStyle = color;
  ctx.globalAlpha = 1;
  ctx.fillRect(px - 1, 0, 2, heightPx);
  // A small cap on the ruler, so it reads as a handle.
  ctx.fillRect(px - 3, 0, 6, 3);
  return px;
}

/** The source time under CSS px `x`, rounded and clamped to the media. */
export function msAtX(view: View, x: number, durationMs: number): number {
  return Math.min(durationMs, Math.max(0, Math.round(msAtPx(view, x))));
}
