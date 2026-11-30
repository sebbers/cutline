/**
 * PLACEHOLDER: Track F replaces this file. See ./README.md. The video frame for media with
 * video, at 16:9 or (Phase 3) a 9:16 crop preview.
 */
import type { PlaybackClock } from "../core/clock";
import type { EditorStore } from "../core/store";
import styles from "./PlayerVideo.module.css";

export type PreviewAspect = "16:9" | "9:16";

export interface PlayerVideoProps {
  store: EditorStore;
  clock: PlaybackClock;
  aspect: PreviewAspect;
}

export function PlayerVideo({ aspect }: PlayerVideoProps) {
  return (
    <div className={styles.frame} data-aspect={aspect} data-placeholder="video">
      <span className="muted">Video preview ({aspect})</span>
    </div>
  );
}
