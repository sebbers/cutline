/**
 * React bindings for the store and the clock. Components re-render only when what they
 * select changes.
 */
import { useEffect, useRef, useSyncExternalStore } from "react";

import type { PlaybackClock, PlaybackFrame, PlaybackState } from "./clock";
import type { ShortcutRegistry, Shortcut } from "./shortcuts";
import type { EditorState, EditorStore } from "./store";

/**
 * Read part of the editor state. The selector must return a stored value (a field, or the
 * state itself), not build a new object each call, or React re-renders forever. Derive in
 * the component (useMemo) instead.
 */
export function useEditorState<T>(store: EditorStore, selector: (state: EditorState) => T): T {
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getState()),
  );
}

/** The clock's coarse state (play/pause, seeks, ~4 Hz while playing). */
export function useClockState(clock: PlaybackClock): PlaybackState {
  return useSyncExternalStore(
    (listener) => clock.subscribe(listener),
    () => clock.state,
    () => clock.state,
  );
}

/**
 * Run `callback` on every playback frame without re-rendering. The latest callback is
 * always used, so it may close over props freely.
 */
export function useClockFrame(clock: PlaybackClock, callback: (frame: PlaybackFrame) => void): void {
  const ref = useRef(callback);
  useEffect(() => {
    ref.current = callback;
  });
  useEffect(
    () =>
      clock.onFrame((frame) => {
        ref.current(frame);
      }),
    [clock],
  );
}

/** Register a shortcut for as long as the component is mounted. */
export function useShortcut(registry: ShortcutRegistry, shortcut: Shortcut): void {
  const ref = useRef(shortcut);
  useEffect(() => {
    ref.current = shortcut;
  });
  const { id, keys, description, group, scope, allowInInputs, repeat } = shortcut;
  const keyList = keys.join("|");
  useEffect(
    () =>
      registry.register({
        id,
        keys: keyList.split("|"),
        description,
        group,
        ...(scope === undefined ? {} : { scope }),
        ...(allowInInputs === undefined ? {} : { allowInInputs }),
        ...(repeat === undefined ? {} : { repeat }),
        run: (event) => ref.current.run(event),
      }),
    [registry, id, keyList, description, group, scope, allowInInputs, repeat],
  );
}

/** The registry's bindings and active scope, for the help overlay. */
export function useShortcutList(registry: ShortcutRegistry): readonly Shortcut[] {
  return useSyncExternalStore(
    (listener) => registry.subscribe(listener),
    () => registry.list(),
    () => registry.list(),
  );
}
