/**
 * The editor's built-in shortcuts, registered on the shared registry by EditorPage.
 * Tracks add their own through `registry.register` (they then appear in the `?` overlay).
 */
import { JUMP_MS, type PlaybackClock, type Unsubscribe } from "./clock";
import type { ShortcutRegistry } from "./shortcuts";
import type { EditorStore } from "./store";

export interface EditorShortcutDeps {
  store: EditorStore;
  clock: PlaybackClock;
  registry: ShortcutRegistry;
  /** Opens the `?` overlay. */
  openHelp: () => void;
}

export function registerEditorShortcuts({ store, clock, registry, openHelp }: EditorShortcutDeps): Unsubscribe {
  const hasSelection = () => store.getState().selection !== null;
  const offs = [
    registry.register({
      id: "playback.toggle",
      keys: ["Space"],
      description: "Play or pause",
      group: "Playback",
      repeat: false,
      run: () => {
        clock.toggle();
        return true;
      },
    }),
    registry.register({
      id: "playback.back",
      keys: ["J"],
      description: "Back 5 seconds",
      group: "Playback",
      run: () => {
        clock.seekEdited(clock.state.editedMs - JUMP_MS);
        return true;
      },
    }),
    registry.register({
      id: "playback.pause",
      keys: ["K"],
      description: "Pause",
      group: "Playback",
      run: () => {
        clock.pause();
        return true;
      },
    }),
    registry.register({
      id: "playback.forward",
      keys: ["L"],
      description: "Forward 5 seconds",
      group: "Playback",
      run: () => {
        clock.seekEdited(clock.state.editedMs + JUMP_MS);
        return true;
      },
    }),
    registry.register({
      id: "edit.cut",
      keys: ["Backspace", "Delete"],
      description: "Cut the selected words",
      group: "Editing",
      repeat: false,
      run: () => {
        const selection = store.getState().selection;
        if (selection === null) return false;
        const lo = Math.min(selection.anchor, selection.focus);
        const hi = Math.max(selection.anchor, selection.focus);
        store.cutWords({ start: lo, end: hi + 1 });
        return true;
      },
    }),
    registry.register({
      id: "edit.restore",
      keys: ["Shift+Backspace", "Shift+Delete"],
      description: "Restore the selected words",
      group: "Editing",
      repeat: false,
      run: () => {
        const selection = store.getState().selection;
        if (selection === null) return false;
        const lo = Math.min(selection.anchor, selection.focus);
        const hi = Math.max(selection.anchor, selection.focus);
        store.restoreWords({ start: lo, end: hi + 1 });
        return true;
      },
    }),
    registry.register({
      id: "edit.undo",
      keys: ["Mod+Z"],
      description: "Undo",
      group: "Editing",
      run: () => {
        store.undo();
        return true;
      },
    }),
    registry.register({
      id: "edit.redo",
      keys: ["Shift+Mod+Z", "Mod+Y"],
      description: "Redo",
      group: "Editing",
      run: () => {
        store.redo();
        return true;
      },
    }),
    registry.register({
      id: "selection.previous",
      keys: ["ArrowLeft", "Shift+ArrowLeft"],
      description: "Previous word (Shift extends)",
      group: "Selection",
      run: (e) => {
        store.moveSelection(-1, e.shiftKey);
        return true;
      },
    }),
    registry.register({
      id: "selection.next",
      keys: ["ArrowRight", "Shift+ArrowRight"],
      description: "Next word (Shift extends)",
      group: "Selection",
      run: (e) => {
        store.moveSelection(1, e.shiftKey);
        return true;
      },
    }),
    registry.register({
      id: "selection.previousSentence",
      keys: ["ArrowUp", "Shift+ArrowUp"],
      description: "Previous sentence (Shift extends)",
      group: "Selection",
      run: (e) => {
        store.moveSelectionBySentence(-1, e.shiftKey);
        return true;
      },
    }),
    registry.register({
      id: "selection.nextSentence",
      keys: ["ArrowDown", "Shift+ArrowDown"],
      description: "Next sentence (Shift extends)",
      group: "Selection",
      run: (e) => {
        store.moveSelectionBySentence(1, e.shiftKey);
        return true;
      },
    }),
    registry.register({
      id: "selection.clear",
      keys: ["Escape"],
      description: "Clear the selection",
      group: "Selection",
      run: () => {
        if (!hasSelection()) return false;
        store.clearSelection();
        return true;
      },
    }),
    registry.register({
      id: "help.open",
      keys: ["?"],
      description: "Show keyboard shortcuts",
      group: "Help",
      run: () => {
        openHelp();
        return true;
      },
    }),
  ];
  return () => {
    for (const off of offs) off();
  };
}
