/**
 * The video frame for media with video. The player clock owns two <video> elements (one per
 * deck); this component adopts them into the page, stacked, and shows the one the clock
 * says is visible. The swap is done by writing to the DOM from the clock's listener (it
 * fires on the frame of the join), not through a React render.
 *
 * 16:9 shows the whole frame; 9:16 is a centre-crop preview (object-fit: cover).
 */
import { useEffect, useRef } from "react";

import type { PlaybackClock } from "../core/clock";
import type { EditorStore } from "../core/store";
import { getPlayerControls } from "./createPlayerClock";
import styles from "./PlayerVideo.module.css";

export type PreviewAspect = "16:9" | "9:16";

export interface PlayerVideoProps {
  store: EditorStore;
  clock: PlaybackClock;
  aspect: PreviewAspect;
}

export function PlayerVideo({ clock, aspect }: PlayerVideoProps) {
  const frame = useRef<HTMLDivElement>(null);
  const controls = getPlayerControls(clock);

  useEffect(() => {
    const container = frame.current;
    if (container === null || controls === null) return;
    const videos = controls.elements.filter((el): el is HTMLVideoElement => el instanceof HTMLVideoElement);
    for (const [i, video] of videos.entries()) {
      video.className = styles.video ?? "";
      video.dataset.deck = String(i);
      video.setAttribute("aria-hidden", "true");
      video.disablePictureInPicture = true;
      container.append(video);
    }
    const show = () => {
      const visible = String(controls.controls.visibleDeck);
      for (const video of videos) video.dataset.visible = String(video.dataset.deck === visible);
    };
    show();
    const off = controls.subscribeControls(show);
    return () => {
      off();
      for (const video of videos) video.remove();
    };
  }, [controls]);

  return (
    <div
      ref={frame}
      className={styles.frame}
      data-aspect={aspect}
      data-player="video"
      {...(controls === null ? { "data-placeholder": "video" } : {})}
      role="img"
      aria-label={aspect === "9:16" ? "Video preview, 9:16 centre crop" : "Video preview"}
    >
      {controls === null && <span className="muted">Video preview ({aspect})</span>}
    </div>
  );
}
