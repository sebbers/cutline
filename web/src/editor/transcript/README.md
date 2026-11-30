# Track E: the transcript view

**Owns:** everything in `web/src/editor/transcript/`. Replace the placeholder
`TranscriptView.tsx` (search for `PLACEHOLDER`). Read `../README.md` first.

**Delivers (ROADMAP):** a virtualized word list, selection, delete, undo/redo, the filler
and pause shortcuts, follows playback.

## The component EditorPage renders

```ts
// transcript/index.ts must keep exporting this name with these props.
export interface TranscriptViewProps {
  store: EditorStore;          // core/store.ts
  clock: PlaybackClock;        // core/clock.ts (Track F implements it)
  registry: ShortcutRegistry;  // core/shortcuts.ts
}
export function TranscriptView(props: TranscriptViewProps): JSX.Element;
```

It renders inside the `Transcript` region (a padded surface, the main column). The page
scrolls; the player bar is sticky at the bottom.

## What you may use

- Store state: `words`, `cutMask` (1 = cut), `cuts`, `timeline`, `selection`, `durationMs`,
  through `useEditorState(store, selector)`.
- Store commands: `cutWords`, `restoreWords`, `toggleCutSelection`, `cutFillers`,
  `cutPauses`, `undo`, `redo`, and the selection calls `select`, `extendSelection`,
  `moveSelection`, `moveSelectionBySentence`, `clearSelection`.
- Clock: `clock.state` / `useClockState(clock)`, `useClockFrame(clock, cb)` for the
  playing-word highlight (update the DOM directly; don't set React state per frame),
  `clock.seekSource(word.start_ms)` on click, `play`/`pause`/`toggle`.
- `wordIndexAt(words, sourceMs)` (core/words.ts) for the word under the playhead.
- `registry.register` / `useShortcut` for your own keys (e.g. ↑/↓ by visual line, which
  would override the core's sentence moves). The core already binds Space, Backspace,
  Delete, Shift+Backspace, Mod+Z, Shift+Mod+Z, J/K/L, arrows, Escape and `?`.
- `normalizeWordText` / `findFillers` (core/fillers.ts) to mark filler words in the view.
- Design tokens from `web/src/styles/tokens.css` (`--color-cut`, `--color-cut-soft`,
  `--color-accent-soft` for the selection).

## What you must not touch

- Anything outside `transcript/` (ask the foundation to change the core instead).
- The cut list directly: no building `Cut[]`, no `store.sync`. Only commands.
- Timeline maths: no computing kept ranges or source↔edited times yourself.
- Media elements, `window` keydown listeners, or the api.

## Tests

Use `createTestStore()` and `createFakeClock()` from `../testing`; the fixture transcript
has punctuation-attached fillers, multi-word fillers and long pauses.
