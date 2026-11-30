/**
 * The editor core: the public API the tracks build on. See web/src/editor/README.md.
 */
export { createAutosave, AUTOSAVE_DEBOUNCE_MS, type Autosave, type AutosaveOptions, type SaveEdit } from "./autosave";
export { JUMP_MS, placeEdited, placeSource, type PlaybackClock, type PlaybackFrame, type PlaybackState, type Unsubscribe } from "./clock";
export { registerEditorShortcuts } from "./editorShortcuts";
export { DEFAULT_FILLERS, findFillers, normalizeWordText, type FillerContext, type FillerMatch, type FillerRule, type FillerSpec } from "./fillers";
export { formatSeconds, formatTime } from "./format";
export { useClockFrame, useClockState, useEditorState, useShortcut, useShortcutList } from "./hooks";
export { createMediaUrls, presignedWindow, refreshDelay, type MediaUrls } from "./mediaUrls";
export { findPauseCuts } from "./pauses";
export { createShortcutRegistry, EDITOR_SCOPE, GLOBAL_SCOPE, isTypingTarget, type Shortcut, type ShortcutRegistry } from "./shortcuts";
export { ShortcutHelp } from "./ShortcutHelp";
export { SimulatedClock } from "./simulatedClock";
export { createEditorStore, sameCuts, selectionRange, type EditorDoc, type EditorState, type EditorStore, type SaveState, type SaveStatus } from "./store";
export type { Cut, Selection, WordRange } from "./types";
export { wordIndexAt, wordIndexAtOrBefore } from "./words";
