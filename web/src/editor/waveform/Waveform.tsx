/**
 * The waveform (Track G): the media's peaks on canvas in source time, cut regions shaded,
 * the selection as a band, a ruler, and the playhead. Click seeks, drag selects words,
 * Ctrl/Cmd + wheel or pinch zooms at the cursor, wheel scrolls while zoomed.
 *
 * React renders only the chrome (zoom buttons, the pending/error note). Drawing, input and
 * the playhead live in WaveformController, so playback never re-renders this component.
 * See ./README.md.
 */
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type { PlaybackClock } from "../core/clock";
import { useEditorState } from "../core/hooks";
import type { EditorStore } from "../core/store";
import { formatCombo } from "../core/shortcuts";
import { WaveformController } from "./controller";
import { WAVEFORM_SHORTCUTS } from "./shortcuts";
import { usePeaks } from "./usePeaks";
import styles from "./Waveform.module.css";

/** The strip's description after the position: what the mouse and the keys do. */
const HINT = [
  "Click to move the playhead; drag to select words.",
  ...WAVEFORM_SHORTCUTS.map((s) => `${s.keys.map((k) => formatCombo(k, false)).join(" or ")}: ${s.description}.`),
].join(" ");

export interface WaveformProps {
  store: EditorStore;
  clock: PlaybackClock;
}

export function Waveform({ store, clock }: WaveformProps) {
  const peaksUrl = useEditorState(store, (s) => s.media.peaks_url ?? null);
  const peaks = usePeaks(peaksUrl);
  const controller = useMemo(() => new WaveformController(store, clock), [store, clock]);
  const zoom = useSyncExternalStore(controller.subscribeZoom, controller.getZoomState, controller.getZoomState);

  const [showEdit, setShowEdit] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const position = useRef<HTMLSpanElement>(null);
  const id = useId();

  useEffect(() => {
    if (!root.current || !canvas.current || !overlay.current) return;
    return controller.attach({
      root: root.current,
      canvas: canvas.current,
      overlay: overlay.current,
      position: position.current,
    });
  }, [controller]);

  useEffect(() => {
    controller.setShowEdit(showEdit);
  }, [controller, showEdit]);

  const pyramid = peaks.status === "ready" ? peaks.pyramid : null;
  useEffect(() => {
    controller.setPyramid(pyramid);
  }, [controller, pyramid]);

  return (
    <div className={styles.wrap} data-waveform={peaks.status}>
      <div className={styles.bar}>
        <span className={`muted ${styles.status}`} role="status" aria-live="polite">
          {peaks.status === "pending" && "Preparing the waveform…"}
          {peaks.status === "loading" && "Loading the waveform…"}
        </span>
        {peaks.status === "error" && (
          <span className={styles.error} role="alert">
            {peaks.message}{" "}
            <button type="button" className="btn btn-ghost btn-sm" onClick={peaks.retry}>
              Retry
            </button>
          </span>
        )}
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          aria-pressed={showEdit}
          title="Show the edit: the kept parts end to end"
          onClick={() => {
            setShowEdit((on) => !on);
          }}
        >
          Show edit
        </button>
        <div className={styles.zoom} role="group" aria-label="Waveform zoom">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label="Zoom out"
            title="Zoom out (−)"
            disabled={!zoom.canZoomOut}
            onClick={() => {
              controller.zoomOut();
            }}
          >
            −
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label="Zoom in"
            title="Zoom in (+)"
            disabled={!zoom.canZoomIn}
            onClick={() => {
              controller.zoomIn();
            }}
          >
            +
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            title="Show the whole media (0)"
            disabled={!zoom.canZoomOut}
            onClick={() => {
              controller.fit();
            }}
          >
            Fit
          </button>
        </div>
      </div>
      <div
        ref={root}
        className={styles.strip}
        role="group"
        aria-roledescription="waveform"
        tabIndex={0}
        aria-label="Waveform"
        aria-describedby={`${id}-position ${id}-hint`}
        data-pending={peaks.status === "ready" ? undefined : ""}
      >
        <canvas ref={canvas} className={styles.canvas} aria-hidden="true" />
        <canvas ref={overlay} className={styles.canvas} aria-hidden="true" />
      </div>
      {/* The controller writes the playhead position here (about once a second, not per frame). */}
      <span ref={position} id={`${id}-position`} className="visually-hidden" />
      <span id={`${id}-hint`} className="visually-hidden">
        {HINT}
      </span>
    </div>
  );
}
