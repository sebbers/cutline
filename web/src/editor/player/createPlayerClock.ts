/**
 * The editor's playback clock: two media elements through Web Audio, playing the kept ranges
 * back to back with a crossfade at every join (C9). See ./playerClock.ts and ./README.md.
 */
import type { Media } from "../../api/types";
import type { Timeline } from "../../timeline/timeline";
import type { PlaybackClock } from "../core/clock";
import { browserEnv, type PlayerEnv } from "./env";
import { PlayerClock, type BoundaryEvent, type PlayerConfig, type PlayerControls } from "./playerClock";

export interface PlayerClockOptions {
  /** The media at mount. Later URL refreshes arrive through the store (`state.media`). */
  media: Media;
  /** The timeline at mount; the store pushes later ones with `setTimeline`. */
  timeline: Timeline;
  /** A freshly signed playback URL, for when the current one fails (expired). */
  getPlaybackUrl: () => Promise<string>;
  /** Tests and the dev harness only: the browser seam, tuning, and a log of every join. */
  env?: PlayerEnv;
  config?: Partial<PlayerConfig>;
  onBoundary?: (event: BoundaryEvent) => void;
}

export function createPlayerClock(options: PlayerClockOptions): PlaybackClock & PlayerControls {
  const { media } = options;
  return new PlayerClock({
    url: media.playback_url ?? null,
    hasVideo: media.has_video === true,
    durationMs: media.duration_ms ?? null,
    timeline: options.timeline,
    getPlaybackUrl: options.getPlaybackUrl,
    env: options.env ?? browserEnv(),
    ...(options.config === undefined ? {} : { config: options.config }),
    ...(options.onBoundary === undefined ? {} : { onBoundary: options.onBoundary }),
  });
}

/** The player's extra controls (rate, volume, original, video elements), if `clock` is the real player. */
export function getPlayerControls(clock: PlaybackClock): PlayerControls | null {
  return clock instanceof PlayerClock ? clock : null;
}
