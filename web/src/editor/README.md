# The editor (Phase 2)

The editor edits media by editing its transcript. This directory holds the shared core
(built first, by the foundation) and three slots that Tracks E, F and G fill in parallel.
Like the rest of Cutline, it is written by coding agents and checked by reviewer agents
and tests.

```
editor/
  EditorPage.tsx       foundation  loads the data, wires the core to the slots, layout, toolbar
  core/                foundation  store, commands, autosave, clock interface, URL refresh, shortcuts
  testing/             foundation  fixtures, fake clock, store factory, peaks builder, backend seeding
  transcript/          Track E     the word list (TranscriptView)
  player/              Track F     the playback clock, the player bar and the video (createPlayerClock, PlayerBar, PlayerVideo)
  waveform/            Track G     the canvas waveform (Waveform)
```

Each slot has a README with its props, what it may use and what it must not touch.
EditorPage imports each slot only through its `index.ts`, so a track can restructure its
directory freely as long as the exports keep their names and props.

## How it fits together

```
          GET /media/{id}/transcript, GET /projects/{id}/edit
                              │
                              ▼
 ┌──────────────── EditorStore (core/store.ts) ────────────────┐
 │ media · transcript/words · cuts (canonical) · timeline       │
 │ cutMask · selection · undo/redo · save state                 │
 └──┬──────────────┬──────────────┬──────────────┬─────────────┘
    │ commands     │ setTimeline   │ subscribe     │ subscribe
    │              ▼               ▼               ▼
 shortcuts    PlaybackClock    Autosave        MediaUrls
 toolbar      (Track F)        PUT /edit       GET /media/{id}
 slots        ▲  │ state,       409 → conflict  before expiry
              │  │ onFrame
   seek/play ─┘  ▼
           TranscriptView (E) · Waveform (G) · PlayerBar/PlayerVideo (F)
```

- **The store** (`core/store.ts`) is the single source of truth for the document. It is
  framework-free; components read it with `useEditorState(store, selector)`.
- **Commands** are the only way to change the cuts. Every command is one undo step, and
  undo/redo cover the cuts only, never the selection.
- **The timeline** is computed only by `computeTimeline` in `web/src/timeline/timeline.ts`,
  once per change of the cuts (it is part of the store state). Nothing in the editor does
  its own timeline maths: map times with `timeline.sourceToEdited` /
  `timeline.editedToSource`, shade cuts with `removedRanges`, and use `placeSource` /
  `placeEdited` (core/clock.ts) to snap a seek.
- **Cuts are canonical**: every command passes the new list through `normalizeCuts`
  (timeline.ts), so the stored list is the smallest one with the same timeline (merged
  spans, no empty or redundant cuts). Equal edits compare equal.
- **The clock** (`core/clock.ts`) is the single source of truth for playback. Track F
  implements it; the store pushes every new timeline into it; E and G only read it and
  call play/pause/seek.
- **Autosave** (`core/autosave.ts`) saves ~800 ms after the last change with
  `base_revision` and `base_transcript_version`, and turns a 409 into a `conflict` state
  ("Load latest" / "Keep mine") instead of overwriting another tab.
- **Media URLs** (`core/mediaUrls.ts`) refetch `GET /media/{id}` before the presigned
  URLs expire and swap them into the store without touching playback.
- **Shortcuts** (`core/shortcuts.ts`) are one registry with scopes; typing in a field
  never triggers editor keys. `?` shows every registered shortcut, then the waveform's
  focus-only keys (`WAVEFORM_SHORTCUTS`, passed to `ShortcutHelp` as `extra`).

## Who owns what

| Thing | Owner | Others may |
|---|---|---|
| Cuts, undo/redo | store commands | call commands; never build cut lists themselves |
| Selection | store | call `select` / `extendSelection` / `moveSelection*` / `clearSelection` |
| Timeline | store (computed), timeline.ts (maths) | read `state.timeline`; never compute their own |
| Playhead, play/pause | the clock (Track F) | read `clock.state`, `onFrame`; call `play`/`pause`/`toggle`/`seek*` |
| `clock.setTimeline` | the store (`attachClock`) | nobody else calls it |
| The media element, Web Audio | Track F, inside `player/` | nobody else creates or touches one |
| Playback URL renewal | `MediaUrls` | Track F calls `getPlaybackUrl()` when its URL fails |
| Saving | autosave | nobody calls the api's `saveEdit` directly |
| Keyboard | the shortcut registry | register bindings through it; no `keydown` listeners on window |
| Peaks file | Track G fetches `state.media.peaks_url` | — |

## The store API

```ts
interface EditorState {
  media: Media;                      // playback_url, peaks_url (refreshed), has_video, duration_ms
  transcript: Transcript;
  words: readonly TranscriptWord[];  // index i is word i
  durationMs: number;                // the duration the timeline uses
  cuts: readonly Cut[];              // canonical WordCut | PauseCut list
  timeline: Timeline;                // computeTimeline(words, durationMs, cuts); new object only when cuts change
  cutMask: Uint8Array;               // cutMask[i] === 1 if a word cut removes word i
  selection: { anchor: number; focus: number } | null;   // word indices, inclusive; focus may be < anchor
  canUndo: boolean;
  canRedo: boolean;
  save: { status: "idle" | "saving" | "saved" | "error" | "conflict"; dirty: boolean;
          revision: number; error: string | null; conflict: Edit | null };
  savedCuts: readonly Cut[];
}

interface EditorStore {
  getState(): EditorState;
  subscribe(listener: () => void): Unsubscribe;
  // Commands (return true if the cuts changed; each is one undo step)
  cutWords(range: { start: number; end: number }): boolean;      // half-open word range
  restoreWords(range: { start: number; end: number }): boolean;  // also drops pause cuts between those words
  toggleCutSelection(): boolean;      // restore if every selected word is cut, else cut
  cutPauses(minGapMs: number): boolean;   // replaces the pause cuts; see core/pauses.ts
  cutPause(gap: number): boolean;      // the whole gap minus the padding next to each word
  restorePause(gap: number): boolean;  // drops that gap's pause cut, even beside a cut word
  cutFillers(fillers?: readonly FillerSpec[]): boolean;   // core/fillers.ts, DEFAULT_FILLERS by default
  restoreAll(): boolean;
  undo(): boolean;
  redo(): boolean;
  // Selection (not undoable)
  select(anchor: number, focus?: number): void;
  extendSelection(focus: number): void;
  moveSelection(delta: number, extend?: boolean): void;
  moveSelectionBySentence(direction: 1 | -1, extend?: boolean): void;
  clearSelection(): void;
  // Inputs
  setMedia(media: Media): void;        // same id only (URL refresh, peaks arriving)
  attachClock(clock: PlaybackClock): Unsubscribe;
  readonly sync: StoreSync;            // autosave only
}
```

React: `useEditorState(store, s => s.cutMask)`. The selector must return a stored value,
not a new object or array (derive with `useMemo` in the component), or React re-renders
in a loop.

## The clock interface

```ts
interface PlaybackClock {
  readonly state: PlaybackState;   // { playing, sourceMs, editedMs, durationEditedMs, ready, error }
  subscribe(listener: () => void): Unsubscribe;          // discrete changes + ≤ 4 Hz while playing
  onFrame(cb: (f: { sourceMs; editedMs; playing }) => void): Unsubscribe;  // rAF while playing, and after seeks
  play(): void; pause(): void; toggle(): void;
  seekSource(ms: number): void;    // inside a cut → snaps forward (placeSource)
  seekEdited(ms: number): void;    // clamped to [0, durationEditedMs]
  setTimeline(timeline: Timeline): void;   // the store calls this; keeps the source position, snapping if now cut
  dispose(): void;
}
```

React: `useClockState(clock)` for coarse state (buttons, the time readout);
`useClockFrame(clock, cb)` for per-frame work (the word highlight, the waveform
playhead), which must update the DOM or canvas directly and never set React state.

The page plays Track F's real clock (`createPlayerClock` from `player/index.ts`);
`services.editor.createClock` overrides it in tests. `core/simulatedClock.ts` is the
reference behaviour and the base of the test fake (`testing/fakeClock.ts`); production
never uses it.

### Storage CORS (production)

The player routes the media through Web Audio, so its elements load with
`crossOrigin="anonymous"`, and a cross-origin response without CORS headers plays as
silence (or fails to load). The production bucket (Tigris/S3) therefore needs a CORS rule
allowing `GET` from the app's origin, with the `Range` request header allowed (media
elements fetch in byte ranges) and `Content-Range`, `Content-Length` and `Accept-Ranges`
exposed. The player logs a hint about bucket CORS to the console from the second load
failure. This is on the Phase 5 deploy list in docs/ROADMAP.md.

## Shortcuts

| Keys | Action |
|---|---|
| Space | play / pause |
| Backspace, Delete | cut the selection |
| Shift+Backspace, Shift+Delete | restore the selection |
| Mod+Z / Shift+Mod+Z (or Mod+Y) | undo / redo |
| J / K / L | back 5 s / pause / forward 5 s (edited time) |
| ← → (Shift extends) | previous / next word |
| ↑ ↓ (Shift extends) | previous / next sentence |
| Escape | clear the selection |
| ? | the shortcut overlay |

Register more with `registry.register({...})` or `useShortcut(registry, {...})`. A
binding registered later wins over an earlier one with the same keys (return `false` from
`run` to pass), so Track E can, for example, make ↑/↓ move by visual line.

## Saving

`createAutosave` (wired by EditorPage) sends `PUT /v1/projects/{id}/edit` with
`{base_revision, base_transcript_version, cuts}` 800 ms after the last change, one
request at a time. Status: `idle` (nothing to save yet), `saving` (waiting or in
flight), `saved`, `error` (retried with backoff for network and 5xx), `conflict` (a 409:
nothing more is saved until the user picks Load latest or Keep mine). It flushes with
`keepalive` on `pagehide` and when the page is hidden, and the browser asks before
unloading while anything is unsaved.

## Testing

`web/src/editor/testing/` has what every track needs:

- `fixtures.ts`: `FIXTURE_SCRIPT` / `FIXTURE` (28 words with punctuation, fillers,
  multi-word fillers, a 1500 ms and a 900 ms pause, lead and tail silence),
  `FIXTURE_FILLERS`, `buildWords(script)`, `fixtureMedia/Transcript/Edit/Project`,
  `presignedUrl`.
- `fakeClock.ts`: `createFakeClock()`: manual time (`play()`, `advance(ms)`), and a
  `calls` log (`clock.callsOf("seekSource")`).
- `storeFactory.ts`: `createTestStore({ cuts?, script?, media? })` → `{ store, clock }`
  with the clock attached.
- `peaks.ts`: `buildPeaksBuffer({ durationMs, bucket })` writes a docs/peaks-format.md file.
- `backend.ts`: `seedEditorProject(fake.reset(), {...})` puts a ready project, its
  transcript, an optional edit and a peaks file into the MSW fake backend
  (`web/src/api/testing/fakeBackend.ts`), which implements GET transcript, GET/PUT edit
  with the C6 revision check and 409, and serves peaks at `media.peaks_url`.
  `fake.saveAsAnotherTab(projectId, cuts)` sets up a conflict.

`EditorPage.test.tsx` shows the whole page under test, with the fake clock injected
through `services.editor.createClock`.
