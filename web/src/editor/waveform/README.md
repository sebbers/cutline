# Track G: the waveform

**Owns:** everything in `web/src/editor/waveform/`. Replace the placeholder
`Waveform.tsx` (search for `PLACEHOLDER`). Read `../README.md` first.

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

## Tests

`buildPeaksBuffer({ durationMs, bucket })` from `../testing` writes a valid (or, with
`magic` / `version` overrides, a broken) peaks file; `seedEditorProject` serves one at the
fixture media's `peaks_url` in the MSW fake backend.
