/**
 * PLACEHOLDER: Track F replaces this with the real clock (media element + Web Audio
 * scheduling, C9). See ./README.md. Until then the page plays a simulated clock: time moves,
 * the transcript highlights and the waveform playhead moves, but there is no sound.
 */
import type { Media } from "../../api/types";
import type { Timeline } from "../../timeline/timeline";
import type { PlaybackClock } from "../core/clock";
import { SimulatedClock } from "../core/simulatedClock";

export interface PlayerClockOptions {
  /** The media at mount. Later URL refreshes arrive through the store (`state.media`). */
  media: Media;
  /** The timeline at mount; the store pushes later ones with `setTimeline`. */
  timeline: Timeline;
  /** A freshly signed playback URL, for when the current one fails (expired). */
  getPlaybackUrl: () => Promise<string>;
}

export function createPlayerClock(options: PlayerClockOptions): PlaybackClock {
  return new SimulatedClock({ timeline: options.timeline, realtime: true });
}
