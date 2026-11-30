# Track E: the transcript view

**Owns:** everything in `web/src/editor/transcript/`. Read `../README.md` first.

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

## How it is built

| File | What |
|---|---|
| `TranscriptView.tsx` | The root: store/clock wiring, mouse and keyboard, follow playback, announcements |
| `Paragraph.tsx` | One memoized paragraph block (words, pause markers, ⋯ runs) |
| `layout.ts` | Paragraph blocks, pause markers and filler marks; computed once per transcript |
| `useVisibleBlocks.ts` | IntersectionObserver windowing of blocks |
| `MiniToolbar.tsx` | Cut / Restore / Play from here over the selection |
| `pauseCommands.ts` | Toggling one pause (see "Core change requests") |
| `lineMove.ts` | ↑/↓ by visual line |

### Paragraphs

A new paragraph starts before a word when the silence before it is at least 1.5 s, when
the speaker changes, at a sentence end once the paragraph has 60 words, or at 150 words
whatever the punctuation. Gaps of 0.5 s or more between words get an inline marker with
their length ("1.2s"); gap lengths come from the timeline module's `gapBounds`. Filler
words come from core `findFillers` and get a soft underline highlight.

### Rendering and performance

- **Blocks, windowed.** Each paragraph is a block with a wrapper that is always in the DOM.
  An IntersectionObserver (1500 px margin) decides which blocks mount their words; the
  rest are empty wrappers that keep the height they had when they left (or an estimate
  from their character count), so the scrollbar doesn't jump. The blocks holding the
  selection focus and the playhead are always mounted. Without IntersectionObserver
  (jsdom) the first 8 blocks mount. Measured heights belong to one container width
  (a ResizeObserver clears them on resize, and the hide-cut toggle clears them too);
  estimates use the measured width and font size. A 9,000-word transcript is ~150 blocks.
- **One edit, one block.** `Paragraph` is `memo` with a comparator that looks only at its
  own slice of the cut mask, the pause cuts, the selection (clipped to the block) and the
  expanded ⋯ runs. Events are delegated to the root, so blocks take no handler props.
- **Playhead.** `useClockFrame` toggles a `data-playing` attribute on the word's element,
  which is cached in a ref (looked up only when the word changes, or after a commit
  that remounted its block). No React state changes per frame; the only render is when the playhead
  enters a block that isn't mounted (once per block).

### Selection: own pointer handling, not native text selection

The transcript sets `user-select: none` and handles the mouse itself: mousedown on a word
selects it (Shift extends), moving with the button down extends to the word under the
pointer, a click without a drag seeks to the word (`clock.seekSource(word.start_ms)`),
and a double-click selects the sentence. This was chosen over mapping the native
`Selection` because native ranges break across unmounted blocks, inline markers and
hidden cut words, and snapping them to whole words fights the browser. The cost: no
native copy of transcript text.

### Keyboard

The core's bindings (←/→ by word, Backspace/Delete cut, Shift+Backspace restore, Space,
J/K/L, Escape, undo/redo) work as they are. The view adds:

| Keys | Action |
|---|---|
| ↑ ↓ (Shift extends) | the word on the line above/below, by layout; falls back to the core's sentence move when there is no layout or the target line isn't mounted |
| Alt+↑ Alt+↓ (Shift extends) | previous / next sentence (always) |
| Enter | play from the selection |
| P | cut or restore the pause after the selected word |

### Follow playback

While playing, the current word is kept between 80 px from the top and 180 px from the
bottom of the viewport (the player bar is sticky there); when it leaves, it scrolls to
the centre (`.word` has matching `scroll-margin`s). A scroll the view didn't make, of the
page or of a container holding the transcript (not, say, the waveform), or a selection change that isn't a plain click
(drag, Shift-click, keyboard), turns following off and shows **Follow playback**, which
turns it back on. Starting playback again also resumes following. Scrolling while paused
changes nothing.

### Hide cut words

The **Hide cut words** toggle collapses each run of cut words to a ⋯ marker; clicking it
shows that run. The view remembers every word of an opened run, so cutting a word next to
it doesn't close it again. A run the selection touches is always shown, so keyboard moves never land
on a hidden word.

### Accessibility

- The words are a `listbox` named "Transcript" (`aria-multiselectable`), focusable with
  Tab, using `aria-activedescendant` for the selection focus; each word is an `option`
  with `aria-selected`, `aria-posinset`/`aria-setsize` (the list is windowed) and
  visually hidden notes: "(cut)", "(filler)", "(after a 1.5 s pause, cut)".
- Pause and ⋯ markers are `aria-hidden` mouse affordances; P and the selection give the
  keyboard the same actions. A visually hidden description lists the keys.
- A polite `status` region announces range selections ("3 words selected") and edits
  made from the transcript ("2 words cut", "Pause restored"), debounced so arrow-key
  repeats don't flood it.
- The listbox and the focus word have visible focus rings, also when keys follow a mouse
  focus (a `data-keyboard` attribute set on keydown, cleared on mousedown).
- P always answers: it toggles the pause after the selection, or the status says why it
  can't ("No pause after the selection", "Restore the neighbouring word first to restore
  this pause"). A pause marker that can't be toggled is styled as disabled with the same
  reason as its tooltip; markers and P share `pauseActionFor`.
- A selection change cancels any pending announcement, so a range the user has already
  left is never read out.

### Contrast (light / dark, WCAG)

| Element | Colours | Ratio |
|---|---|---|
| Cut word | cut on surface | 4.81 / 6.01 |
| Selected cut word | cut-hover on accent-soft | 5.37 / 5.94 |
| Cut pause, ⋯ marker | cut-hover on cut-soft | 5.20 / 6.49 |
| Kept pause marker | text-subtle on surface | 5.61 / 5.50 |
| Selection cue (underline) | accent on surface / on accent-soft | 6.28 / 6.89, 5.38 / 5.52 |
| Selected text | text on accent-soft | 14.5 / 11.6 |
| Playing word | text on 28 % accent tint | 11.1 / 8.63 |
| Focus ring | focus on surface / on accent-soft | 5.09 / 7.23, 4.36 / 5.80 |

## Core change requests

1. **`cutPause(gap)` and `restorePause(gap)`** on the store: cut or restore the pause in
   one gap, as one undo step (cut it like `cutPauses` would at the default threshold).
   Until then `pauseCommands.ts` restores a cut pause with `restoreWords` over its two
   neighbours (exact when neither is cut), and a kept pause marker can't be cut (its
   tooltip points at "Remove pauses"). The view picks the commands up automatically once
   the store has them.
