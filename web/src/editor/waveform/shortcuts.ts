/**
 * The keys the waveform strip handles while it has focus, in the shortcut registry's
 * format (core/shortcuts.ts), for the `?` overlay. The strip handles them itself (an element
 * listener in controller.ts), so they are not registered; the overlay can list them as is.
 */
import type { Shortcut } from "../core/shortcuts";

export type WaveformShortcut = Pick<Shortcut, "id" | "keys" | "description" | "group">;

const GROUP = "Waveform (when focused)";

export const WAVEFORM_SHORTCUTS: readonly WaveformShortcut[] = [
  { id: "waveform.back", keys: ["ArrowLeft", "ArrowDown", "Shift+ArrowLeft", "Shift+ArrowDown"], description: "Playhead back 1 s (Shift: 5 s)", group: GROUP },
  { id: "waveform.forward", keys: ["ArrowRight", "ArrowUp", "Shift+ArrowRight", "Shift+ArrowUp"], description: "Playhead forward 1 s (Shift: 5 s)", group: GROUP },
  { id: "waveform.start", keys: ["Home"], description: "Playhead to the start", group: GROUP },
  { id: "waveform.end", keys: ["End"], description: "Playhead to the end", group: GROUP },
  { id: "waveform.zoomIn", keys: ["Plus", "="], description: "Zoom in", group: GROUP },
  { id: "waveform.zoomOut", keys: ["-"], description: "Zoom out", group: GROUP },
  { id: "waveform.fit", keys: ["0"], description: "Show the whole media", group: GROUP },
];
