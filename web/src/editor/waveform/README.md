# Track G: the waveform

**Owns:** everything in `web/src/editor/waveform/`. Read `../README.md` first. Like the
rest of Cutline, it is written by coding agents and checked by reviewer agents and tests.

**Delivers (ROADMAP):** canvas peaks with zoom and scroll, cut regions shaded, click to
seek, drag to select.

## The component EditorPage renders

```ts
// waveform/index.ts must keep exporting this name with these props.
export interface WaveformProps {
  store: EditorStore;     // core/store.ts
  clock: PlaybackClock;   // core/clock.ts (Track F implements it)
}
export function Waveform(props: WaveformProps): JSX.Element;
```

It renders in the `Waveform` region, full width above the transcript.

## What you may use

- `state.media.peaks_url` (fetch the peaks file, docs/peaks-format.md). It may be null at
  first (peaks can finish after "ready"): show a placeholder; `MediaUrls` polls and the
  store updates `media` when it arrives. It is presigned and refreshed in the background;
  you only need to fetch it once per media (and again if the fetch fails).
- `state.timeline`, `state.durationMs`, and `removedRanges(timeline, durationMs)`
  (timeline.ts) for the shaded cut regions. The waveform is drawn in source time.
- `state.words` with `wordIndexAt` / `wordIndexAtOrBefore` (core/words.ts) to map a drag
  to a word range, then `store.select(anchor, focus)`.
- `clock.seekSource(ms)` on click; `useClockFrame(clock, cb)` for the playhead (draw on
  the canvas directly; don't set React state per frame).
- Design tokens (`--color-cut`, `--color-cut-soft`, `--color-accent`).

## What you must not touch

- Anything outside `waveform/`.
- The cuts: the waveform only selects; cutting goes through the store commands
  (Backspace on the selection already works).
- Timeline maths of your own: use `removedRanges` and the Timeline's mapping functions.
- Media elements, `window` keydown listeners (register through the registry if you need
  keys, e.g. zoom), or the api.

## How it works

| File | What |
|---|---|
| `peaks.ts` | `parsePeaks`: validates magic, version, sample format, bucket length, body length against `count` (both ways) and `decoded_ms` against the buckets; the body is an `Int16Array` view on the fetched buffer (no copy). |
| `pyramid.ts` | `buildPyramid`: min/max levels at 2× steps (level 0 is the file's array); `rangeMinMax`: exact min/max of any bucket range in O(log range), no allocation. |
| `view.ts` | The window `{ startMs, msPerPx }`: px↔ms, fit, clamp, zoom anchored at a pixel, scroll, page-turn to reveal the playhead. Closest zoom 1 ms/px; farthest is fit. |
| `words.ts` | `wordsInDrag` (a dragged span → the words it overlaps, anchor on the side the drag started; null inside one gap) and `selectionSpan`. |
| `ruler.ts` | Tick spacing that keeps labels ≥ 72 px apart, from 100 ms to hours, with minor ticks. |
| `draw.ts` | `drawScene` against a minimal 2D context: cut bands (tint, hatch, solid end lines), peaks per device-pixel column (kept in `--color-accent`, cut ones in `--color-text-subtle`), the selection band, the ruler. `drawPlayhead` for the overlay canvas. |
| `shortcuts.ts` | `WAVEFORM_SHORTCUTS`: the strip's keys in the registry's format, for the `?` overlay and the strip's hint. |
| `controller.ts` | `WaveformController`: owns both canvases, the view and the input; subscribes to the store, the clock and the theme; coalesces redraws into one per animation frame. |
| `usePeaks.ts` | Fetches `peaks_url` once per object path (a refreshed signature doesn't refetch); after a failure, the next URL from the store is tried; Retry tries the current one. |
| `Waveform.tsx` | The React chrome: the pending/error note, "Show edit", zoom buttons, and the accessible description. |

- **Redraws** happen only when the peaks, size, devicePixelRatio, view, timeline,
  selection or theme change. The playhead is on a second canvas, moved from
  `clock.onFrame` (clear the old 8 px strip, draw the new line): no React render, no
  waveform redraw, no allocation per frame.
- **A draw** costs about `width × dpr × log(buckets per column)`, whatever the zoom or the
  media length. `perf.test.ts` counts the pyramid reads of a full-width draw for 36k, 360k
  and 3.6M buckets (it fails for an O(buckets) query). A resize draws in the same task, so a
  resized canvas never shows blank; devicePixelRatio changes are caught with a
  `matchMedia` resolution query.
- **Input**: click seeks (`seekSource`; `seekEdited` in the edit view); a press that moves
  4 px or more is a drag and selects words live (`store.select`), never seeks. Ctrl/Cmd +
  wheel (trackpad pinch) and two-finger touch pinch zoom at the cursor; the wheel scrolls
  horizontally while zoomed, and is left to the page whenever the view can't move (at fit,
  or at either end). Lost pointer capture ends a press like `pointercancel`. Keys, only while the strip
  has focus (an element listener, not `window`; handled keys are `preventDefault`ed so the
  editor shortcuts skip them): ←/↓ and →/↑ move the playhead 1 s of edited time (Shift: 5 s),
  Home/End, `+`/`=` and `-` zoom, `0` fits. Space still reaches play/pause.
- **Following**: while zoomed, a frame whose playhead is out of view turns the page,
  unless a pointer is down or the user scrolled or zoomed in the last 1.5 s.
- **Show edit** draws the edit instead of the source: the x axis is edited time, each
  column combines only the kept audio under it (split at the joins by the timeline
  module's `editedSourcePieces`), and joins are hairlines. Clicks seek edited time; drags map back
  with `timeline.editedToSource`.
- **Theme**: colours are read from the tokens on the strip's computed style and re-read
  when the OS scheme or `<html data-theme|class|style>` changes.
- **Contrast** (WCAG 1.4.11, 3:1 for non-text marks), on the strip's
  `--color-surface-sunken`:

  | Mark | Light | Dark |
  |---|---|---|
  | Kept peaks (`--color-accent`) vs the strip | 5.41 | 7.54 |
  | Cut peaks (`--color-text-subtle`) vs the cut band | 4.65 | 4.82 |
  | Cut end lines, hatch, joins (`--color-cut`, α 1) vs the cut band | 4.00 | 5.26 |
  | The same vs the strip | 4.15 | 6.58 |
  | Cut band (`--color-cut-soft`) vs the strip | 1.04 | 1.25 |

  The cut band itself is only a tint; cut regions are identified by the hatch and their end
  lines (3:1 or more) and the grey peaks, not by hue.
- **Accessibility**: the strip is a focusable horizontal `slider` named "Waveform" over the
  playhead: `aria-valuemin` 0, `aria-valuemax` the length shown in whole seconds,
  `aria-valuenow` the playhead's second and `aria-valuetext` "Playhead at 0:05 of 0:14"
  (plus "(showing the edit)" in the edit view), written to the DOM when the second or the
  length changes. Its keys fit the slider pattern: ←/↓ and →/↑ step 1 s (Shift: 5 s),
  Home/End go to the ends. Its description is the hint, which lists `WAVEFORM_SHORTCUTS`.

## Tests

`buildPeaksBuffer({ durationMs, bucket })` from `../testing` writes a valid (or, with
`magic` / `version` overrides, a broken) peaks file; `seedEditorProject` serves one at the
fixture media's `peaks_url` in the MSW fake backend.

`testing/recordingContext.ts` is a 2D context that records draw calls; `Waveform.test.tsx`
stubs the strip's size, `PointerEvent` and `getContext` (jsdom has none of them).
