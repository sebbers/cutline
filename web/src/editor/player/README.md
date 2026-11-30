# Track F: the player

**Owns:** everything in `web/src/editor/player/`: the real clock (`createPlayerClock`),
`PlayerBar` and `PlayerVideo`. Written by coding agents, checked by tests and reviewers.
Read `../README.md` first.

**Delivers (ROADMAP):** the media element plus Web Audio scheduling for seamless cut
playback (C9: the next range is scheduled ahead of time, never by seeking on
`timeupdate`, with an automated test of the scheduling logic), and the mapping between
source and edited time (through the Timeline only).

## The exports EditorPage uses

```ts
// player/index.ts must keep exporting these names with these signatures.
export interface PlayerClockOptions {
  media: Media;                           // at mount; later URL refreshes arrive via store.getState().media
  timeline: Timeline;                     // at mount; later ones arrive via clock.setTimeline
  getPlaybackUrl: () => Promise<string>;  // a freshly signed URL, for when the current one fails
}
export function createPlayerClock(options: PlayerClockOptions): PlaybackClock;

export interface PlayerBarProps { store: EditorStore; clock: PlaybackClock }
export function PlayerBar(props: PlayerBarProps): JSX.Element;   // the sticky bar at the bottom

export type PreviewAspect = "16:9" | "9:16";
export interface PlayerVideoProps { store: EditorStore; clock: PlaybackClock; aspect: PreviewAspect }
export function PlayerVideo(props: PlayerVideoProps): JSX.Element;  // above the transcript when media.has_video
```

EditorPage calls `createPlayerClock` once per editor mount (inside an effect), attaches it
to the store (`store.attachClock(clock)`, which calls `setTimeline` now and on every
change of the cuts) and calls `clock.dispose()` on unmount. The same clock object is
passed to `PlayerBar` and `PlayerVideo`, so you may give it a richer type inside
`player/` (e.g. a method the video component uses to adopt the `<video>` element) as long
as it satisfies `PlaybackClock`. Tests inject a fake through
`services.editor.createClock`.

## The contract you implement

`PlaybackClock` in `core/clock.ts`, documented line by line there. In short:

- `state` is an immutable snapshot, replaced only on change; `subscribe` fires on
  discrete changes and at most ~4 Hz while playing; `onFrame` fires every animation
  frame while playing and once after each seek or timeline change.
- `seekSource` snaps out of cuts with `placeSource(timeline, ms)`; `seekEdited` clamps
  with `placeEdited`. `setTimeline` keeps the source position (snapping if it is now cut)
  and reschedules if playing.
- `ready` once the media can play; `error` holds a user-facing message.
- `core/simulatedClock.ts` is the reference behaviour; its tests are a good start for yours.

## URLs

`playback_url` is presigned and expires. `MediaUrls` refreshes it in the background and
puts the new one in `store.getState().media`; **do not** reload the element on every
refresh (that would interrupt playback). When the element fails to load (e.g. 403 after
expiry), call `getPlaybackUrl()`, set the new URL, and restore the position.

## How it plays the edit (C9)

```
 store ──setTimeline──▶ PlayerClock (playerClock.ts) ──every ~10 ms──▶ decide() (scheduler.ts, pure)
                          │  deck 0: <audio|video> ─ MediaElementSource ─ Gain ─┐
                          │  deck 1: <audio|video> ─ MediaElementSource ─ Gain ─┼─ master Gain ─▶ speakers
                          └─ rAF: onFrame / ≤4 Hz subscribe                     ┘
```

- **Two decks, ping-pong.** The active deck plays kept range i. The standby is pre-seeked
  shortly before range i+1 (the *preroll point*, 250 ms before, less when the active range
  is short), paused at gain 0. It is started muted so that it reaches the start of range
  i+1 exactly when the active deck reaches the end of range i: the clock learns how long
  `play()` takes to get an element moving (first measurement, then a running average) and
  starts the preroll on a precise timer.
- **The join.** 40 ms before the boundary the switch is committed on the AudioContext clock:
  a 10 ms equal-power crossfade (`setValueCurveAtTime`, cos/sin) centred on the boundary.
  If the standby is predicted a little late the fade-in waits for it (a few ms of dip,
  never cut audio from the old deck); a little early, the crossfade moves halfway between
  the two so each side loses half the error. Both sides of a join are mid-gap silence by
  construction (docs/timeline.md), so a few ms either way is inaudible.
- **Fallback: the jump.** When a crossfade can't be prepared (the standby is still busy or
  seeking, a kept range is shorter than ~100 ms, or the standby is far off), the active deck
  fades out over 8 ms ending at the boundary, seeks, and fades back in. The same path serves
  user seeks while playing and edits that cut the playing position.
- **Never `timeupdate`.** The lookahead loop reads `currentTime` from both decks every 10 ms;
  nothing is driven by media events except loading, seeking and errors.
- **Edits while playing.** `setTimeline` re-locates the active deck on the new kept ranges;
  a committed crossfade that hasn't started is cancelled (one that is mid-fade finishes
  first); the standby is re-pointed if the next range moved; a cut playing position jumps.
- **Video.** Both decks are `<video>`; `PlayerVideo` stacks them and shows the active one
  (opacity, so the hidden one keeps decoding). The swap happens on the joining deck's first
  frame at or after the join (`requestVideoFrameCallback`), or at the swap tick without it.
- **URLs.** On a media error (403 after expiry shows up as a network or "unsupported" error)
  the clock asks `getPlaybackUrl()`, reloads both decks, restores the position and resumes.
  More than three failures in a minute, or a URL that can't be renewed, sets `state.error`.
- **Autoplay.** The AudioContext is created and resumed in the first `play()` (a user
  gesture), and the standby element is played and paused once inside it (iOS).
- **Rate nudging** (slowing or speeding the muted standby to correct its arrival) exists in
  the scheduler but is **off** by default: in Chrome `currentTime` drifts while the rate is
  not 1 and jumps when it changes back, so it made the joins worse.

Files: `scheduler.ts` (pure decisions, exhaustively tested), `playerClock.ts` (the state
machine), `env.ts` (the browser seam), `softGain.ts` (element-volume fallback without Web
Audio), `testing/fakeEnv.ts` (deterministic fake media, Web Audio, timers),
`PlayerBar.tsx`, `PlayerVideo.tsx`, `dev/` (the harness below).

## The dev harness (manual QA for C9)

`dev/harness.html` is served by the Vite dev server only (it is not a build input):
open `http://localhost:5173/src/editor/player/dev/harness.html`.

- *measure*: a synthesised stereo WAV (1 kHz sine left, a position ramp right). An
  AudioWorklet taps each deck before its gain and reads back which source time reaches the
  graph at each fade centre, so every join is measured where it is heard. Every join is
  logged to the page and the console (`[player-harness]`).
- *listen*: a 1 kHz sine on both channels: listen for clicks or gaps at the joins.
- *file*: a clip from `dev/make-clips.sh` (ffmpeg: `sine.wav`, `clicks.wav`, `tone.mp4` with
  video), written to `dev/clips/` (git-ignored).
- `?auto=1&preset=many%20short&signal=measure&rate=1` plays at once (with autoplay allowed);
  `dev/run-headless.mjs` runs that in headless Chrome through playwright-core and prints a
  table of joins (see the script's header for the two environment variables).

Measured in headless Chrome 159 (macOS, 48 kHz, rate 1), three runs of three presets, 38
crossfades a run: mean audible join error 1.1–1.9 ms, max 4.4 ms. A 60 ms kept range is
too short to prepare a crossfade for and takes the jump fallback. At 0.75–2× Chrome's
time-stretching makes the element clocks less exact (errors up to ~15 ms, sometimes a short
dip at a join).

## What you must not touch

- Anything outside `player/`. The clock interface itself is the foundation's: ask before
  changing it, because Tracks E and G depend on it.
- Timeline maths: use the `Timeline` you are given and `placeSource` / `placeEdited`.
- The cuts (read `store.getState().timeline` if you need it; never change cuts).
- Keyboard listeners on `window` (Space and J/K/L already go to the clock through the
  registry).
