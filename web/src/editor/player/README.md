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

- **The rule above all: no deck is ever heard inside a cut** (C9's worst failure is a cut
  word heard). Every fade lies inside kept audio. The active deck's fade-out *ends* a guard
  (2 ms) before the end of its kept range, and it stays armed on the AudioContext clock:
  it is re-planned on every 10 ms tick and whenever the range, position or rate changes. A
  stalled main thread therefore gives a short silence, never cut audio. The joining deck's
  fade-in *starts* a guard after it reaches its range start.
  `playerInvariant.test.ts` checks this every millisecond over randomised runs.
- **Two decks, ping-pong.** The active deck plays kept range i. The standby is pre-seeked
  shortly before range i+1 (the *preroll point*: 250 ms before, less when the active range
  is short), paused and silent. It is started muted so that it reaches the start of range
  i+1 when the active deck reaches the end of range i. The clock learns how long `play()`
  takes to get an element moving (the median of the last five measurements; an
  implausibly slow first one, a cold start, is ignored) and starts the preroll on a
  precise timer. A standby that is well off (8 ms or more) is re-prepared while a preroll
  still fits.
- **The join.** 25 ms before the boundary the fade-in is committed. Fades are 6 ms,
  equal-power shaped, built from linear ramps (`gainPlan.ts`), so they can be re-planned at
  any moment, which `setValueCurveAtTime` doesn't allow. On time, the join is a dip of about
  6 + 4 + 6 ms; a late standby adds a short silence; an early one briefly overlaps two
  pieces of kept audio. No kept audio is skipped, and both sides of a join are mid-gap
  silence by construction (docs/timeline.md).
- **Fallback: the jump.** When a join can't be prepared (the standby is still busy or
  seeking, a kept range is very short, or the standby is far off), the same fade-out runs,
  then the active deck seeks and fades back in. The same path serves seeks during playback,
  and edits that cut the playing position (with a 2 ms fade: that audio is already cut).
- **Never `timeupdate`.** The lookahead loop reads `currentTime` from both decks every 10 ms;
  nothing is driven by media events except loading, seeking, buffering, the end and errors.
- **Edits and rate changes while playing.** `setTimeline` drops a committed join that was
  planned on the old ranges, re-aims a jump, re-arms the fade-out for the new range end,
  and jumps out of a now-cut position. `setRate` re-times every planned fade for the new rate.
- **Buffering.** `waiting` (or `stalled` without data) on the active deck shows "Buffering…"
  and lets the standby go, so it can't run ahead. The scheduler resumes when the deck moves.
- **Video.** Both decks are `<video>`. `PlayerVideo` stacks them and shows the active one
  (opacity, so the hidden one keeps decoding). The swap happens on the joining deck's first
  frame at or after the join (`requestVideoFrameCallback`), or at the swap tick without it.
- **URLs.** On a media error (a 403 after expiry shows up as a network or "unsupported"
  error), the clock asks `getPlaybackUrl()`, reloads both decks, restores the position and
  resumes, backing off 0 s / 1 s / 3 s between attempts. From the second failure it logs a
  hint about bucket CORS. More than three failures in a minute, or a URL that can't be
  renewed, sets `state.error`.
- **Autoplay and the AudioContext.** The AudioContext is created and resumed in the first
  `play()` (a user gesture), and the standby element is played and paused once inside it
  (iOS). If the browser refuses `play()` (NotAllowedError), playback stops with a message,
  and the next `play()` clears it. If the context is suspended or "interrupted" (iOS),
  playback stops; `play()` waits for it to run again.
- **Rate nudging** (slowing or speeding the muted standby to correct its arrival) exists in
  the scheduler but is **off** by default: in Chrome, `currentTime` drifts while the rate is
  not 1 and jumps when it changes back, so it made the joins worse.

Files:
- `scheduler.ts`: the pure decisions, exhaustively tested.
- `playerClock.ts`: the state machine.
- `gainPlan.ts`: per-deck gain automation.
- `env.ts`: the browser seam.
- `softGain.ts`: the element-volume fallback without Web Audio.
- `testing/fakeEnv.ts`: deterministic fakes of the media, Web Audio, timers and stalls.
- `PlayerBar.tsx`, `PlayerVideo.tsx`.
- `dev/`: the harness below.

## The dev harness (manual QA for C9)

`dev/harness.html` is served by the Vite dev server only (it is not a build input). Open
`http://localhost:5173/src/editor/player/dev/harness.html`.

- **measure**: a synthesised float WAV with a 1 kHz sine on the left and a position ramp on
  the right. An AudioWorklet taps each deck before and after its gain, and reads back the
  source time and gain of every sample.
  - **Cut audio heard**: any sample from inside a cut played above 0.01 gain. It is reported
    per join and in total (in red), and logged to the console as `CUT AUDIO HEARD`. It
    should always read "none". "Play original" turns the check off, since it plays the cuts
    on purpose.
  - The page also shows where each deck was when its fade-out ended (`graph out`, must be
    ≤ 0) and when its fade-in began (`graph in`, must be ≥ 0).
  - "Cut 300 ms just ahead" makes an edit during playback.
- **listen**: a 1 kHz sine on both channels. Listen for clicks or gaps at the joins.
- **file**: a clip from `dev/make-clips.sh` (ffmpeg writes `sine.wav`, `clicks.wav`, and
  `tone.mp4` with video) into `dev/clips/` (git-ignored).
- **Automatic run**: `?auto=1&preset=many%20short&signal=measure&rate=1` plays at once
  (with autoplay allowed). `dev/run-headless.mjs` runs that in headless Chrome through an
  existing playwright-core install and prints the joins and any cut audio heard.

Earlier measurements (before the fades were moved inside kept audio) are superseded. This
version has not yet been measured in a real browser.

## What you must not touch

- Anything outside `player/`. The clock interface itself is the foundation's: ask before
  changing it, because Tracks E and G depend on it.
- Timeline maths: use the `Timeline` you are given and `placeSource` / `placeEdited`.
- The cuts (read `store.getState().timeline` if you need it; never change cuts).
- Keyboard listeners on `window` (Space and J/K/L already go to the clock through the
  registry).
