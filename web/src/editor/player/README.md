# Track F: the player

**Owns:** everything in `web/src/editor/player/`. Replace the placeholders
`createPlayerClock.ts`, `PlayerBar.tsx` and `PlayerVideo.tsx` (search for `PLACEHOLDER`).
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

## What you must not touch

- Anything outside `player/`. The clock interface itself is the foundation's: ask before
  changing it, because Tracks E and G depend on it.
- Timeline maths: use the `Timeline` you are given and `placeSource` / `placeEdited`.
- The cuts (read `store.getState().timeline` if you need it; never change cuts).
- Keyboard listeners on `window` (Space and J/K/L already go to the clock through the
  registry).
