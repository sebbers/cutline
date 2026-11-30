/**
 * The editor's document store: media, transcript, the cuts, the derived timeline, the
 * selection, undo/redo and the save state. Framework-free (React reads it through
 * `useEditorState`), so tests drive it directly.
 *
 * Rules:
 * - The commands below are the only way to change the cuts. Everything else is read-only.
 * - Every command is one undo step; a command that changes nothing adds no step.
 *   Undo and redo cover the cuts only, never the selection.
 * - Cuts are kept canonical (`normalizeCuts` from the timeline module), so equal edits have
 *   equal cut lists and the stored list stays small.
 * - The timeline is computed only by `computeTimeline`, once per change of the cuts, and
 *   pushed to an attached playback clock.
 * - `getState()` returns an immutable snapshot that is replaced on every change, so it is a
 *   valid `useSyncExternalStore` snapshot, and unchanged fields keep their identity.
 */
import type { Edit, Media, Transcript, TranscriptWord } from "../../api/types";
import { computeTimeline, gapBounds, normalizeCuts, type Timeline } from "../../timeline/timeline";
import type { PlaybackClock, Unsubscribe } from "./clock";
import { DEFAULT_FILLERS, findFillers, type FillerSpec } from "./fillers";
import { findPauseCuts } from "./pauses";
import type { Cut, Selection, WordRange } from "./types";

export type SaveStatus = "idle" | "saving" | "saved" | "error" | "conflict";

export interface SaveState {
  /**
   * - `idle`: nothing saved in this session and nothing to save.
   * - `saving`: a change is waiting for the debounce or a request is in flight.
   * - `saved`: the server has the local cuts.
   * - `error`: the last save failed (`error` says why); it retries.
   * - `conflict`: another tab saved first; `conflict` holds the server's edit and nothing
   *   is saved until the user picks "Load latest" or "Keep mine".
   */
  readonly status: SaveStatus;
  /** The local cuts differ from the server's revision `revision`. */
  readonly dirty: boolean;
  /** The server revision the next save is based on (`base_revision`). */
  readonly revision: number;
  readonly error: string | null;
  readonly conflict: Edit | null;
}

export interface EditorState {
  readonly media: Media;
  readonly transcript: Transcript;
  /** `transcript.words`, indexed by word index. */
  readonly words: readonly TranscriptWord[];
  /** The media duration the timeline uses. */
  readonly durationMs: number;
  /** The current cuts, canonical. */
  readonly cuts: readonly Cut[];
  /** Derived from `cuts` by computeTimeline; a new object only when the cuts change. */
  readonly timeline: Timeline;
  /** Per word index: 1 if a word cut removes the word, else 0. Derived with `timeline`. */
  readonly cutMask: Uint8Array;
  readonly selection: Selection | null;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly save: SaveState;
  /** The canonical cuts of server revision `save.revision`. */
  readonly savedCuts: readonly Cut[];
}

export interface EditorDoc {
  media: Media;
  transcript: Transcript;
  /** The edit as GET /edit returned it (revision 0 before the first save). */
  edit: Edit;
}

/** The parts of the store only the autosave controller uses. */
export interface StoreSync {
  /** The server now has `sentCuts` as revision `edit.revision`. */
  markSaved: (edit: Edit, sentCuts: readonly Cut[]) => void;
  setSave: (patch: Partial<Pick<SaveState, "status" | "error" | "conflict">>) => void;
  /** Replace the local cuts with the server's edit ("Load latest"). One undo step. */
  loadServerEdit: (edit: Edit) => void;
  /** Base the next save on `revision` ("Keep mine"). */
  rebase: (revision: number) => void;
}

export interface EditorStore {
  getState: () => EditorState;
  /** Called after every change. Returns an unsubscribe function. */
  subscribe: (listener: () => void) => Unsubscribe;

  // --- Commands: the only way to change the cuts. Each returns true if the cuts changed.
  /** Cut words `[range.start, range.end)`. */
  cutWords: (range: WordRange) => boolean;
  /** Un-cut words `[start, end)`, and the pause cuts in the gaps between them. */
  restoreWords: (range: WordRange) => boolean;
  /** Restore the selection if every selected word is cut, else cut it. */
  toggleCutSelection: () => boolean;
  /**
   * Shorten every pause longer than `minGapMs` (see pauses.ts). Replaces the existing pause
   * cuts, so changing the threshold and running it again does what it says.
   */
  cutPauses: (minGapMs: number) => boolean;
  /**
   * Cut the whole pause in gap `gap` (0..n; see `gapBounds`) except the timeline padding
   * next to each word, replacing any shorter pause cut there. False when the gap has no
   * room past the padding or is already cut that far.
   */
  cutPause: (gap: number) => boolean;
  /** Remove the pause cut in gap `gap`, whatever the neighbouring words are. */
  restorePause: (gap: number) => boolean;
  /** Cut every filler (fillers.ts; DEFAULT_FILLERS unless given). */
  cutFillers: (fillers?: readonly FillerSpec[]) => boolean;
  /** Remove every cut. */
  restoreAll: () => boolean;
  undo: () => boolean;
  redo: () => boolean;

  // --- Selection (not undoable)
  /** Select words `anchor..focus` (inclusive, either order). `focus` defaults to `anchor`. */
  select: (anchor: number, focus?: number) => void;
  /** Keep the anchor and move the focus (shift+click, drag). */
  extendSelection: (focus: number) => void;
  /** Move the focus by `delta` words; with `extend`, keep the anchor. */
  moveSelection: (delta: number, extend?: boolean) => void;
  /** Move the focus to the start of the next (+1) or previous (-1) sentence. */
  moveSelectionBySentence: (direction: 1 | -1, extend?: boolean) => void;
  clearSelection: () => void;

  // --- Other inputs
  /** New media snapshot for the same id (refreshed presigned URLs, peaks arriving). */
  setMedia: (media: Media) => void;
  /** Push the timeline into `clock` now and after every change of the cuts. */
  attachClock: (clock: PlaybackClock) => Unsubscribe;

  /** For the autosave controller only. */
  readonly sync: StoreSync;
}

const HISTORY_LIMIT = 500;

/** Inclusive selection → half-open word range. */
export function selectionRange(selection: Selection): WordRange {
  return {
    start: Math.min(selection.anchor, selection.focus),
    end: Math.max(selection.anchor, selection.focus) + 1,
  };
}

export function sameCuts(a: readonly Cut[], b: readonly Cut[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i] as Cut;
    if (x.kind === "words") return y.kind === "words" && x.start_word === y.start_word && x.end_word === y.end_word;
    return y.kind === "pause" && x.gap === y.gap && x.start_ms === y.start_ms && x.end_ms === y.end_ms;
  });
}

function mediaDuration(media: Media, words: readonly TranscriptWord[]): number {
  const lastEnd = words.length > 0 ? (words[words.length - 1] as TranscriptWord).end_ms : 0;
  return Math.max(media.duration_ms ?? 0, lastEnd);
}

function buildMask(cuts: readonly Cut[], n: number): Uint8Array {
  const mask = new Uint8Array(n);
  for (const c of cuts) if (c.kind === "words") mask.fill(1, c.start_word, c.end_word);
  return mask;
}

const SENTENCE_END = /[.?!…]["'”’)\]]*$/u;

export function createEditorStore(doc: EditorDoc): EditorStore {
  const words = doc.transcript.words;
  const n = words.length;
  const durationMs = mediaDuration(doc.media, words);
  const canonical = (cuts: readonly Cut[]): Cut[] => normalizeCuts({ words, duration_ms: durationMs, cuts });

  const initialCuts = canonical(doc.edit.cuts);
  let past: (readonly Cut[])[] = [];
  let future: (readonly Cut[])[] = [];
  let state: EditorState = {
    media: doc.media,
    transcript: doc.transcript,
    words,
    durationMs,
    cuts: initialCuts,
    timeline: computeTimeline({ words, duration_ms: durationMs, cuts: initialCuts }),
    cutMask: buildMask(initialCuts, n),
    selection: null,
    canUndo: false,
    canRedo: false,
    savedCuts: initialCuts,
    save: { status: "idle", dirty: false, revision: doc.edit.revision, error: null, conflict: null },
  };

  const listeners = new Set<() => void>();
  const clocks = new Set<PlaybackClock>();

  function set(patch: Partial<EditorState>): void {
    const timelineChanged = patch.timeline !== undefined && patch.timeline !== state.timeline;
    state = { ...state, ...patch };
    if (timelineChanged) for (const clock of clocks) clock.setTimeline(state.timeline);
    for (const listener of [...listeners]) listener();
  }

  /** Swap in new cuts (already canonical), recomputing everything derived from them. */
  function applyCuts(cuts: readonly Cut[], extra: Partial<EditorState> = {}): void {
    const savedCuts = extra.savedCuts ?? state.savedCuts;
    const dirty = !sameCuts(cuts, savedCuts);
    const saveBase = extra.save ?? state.save;
    set({
      ...extra,
      cuts,
      timeline: computeTimeline({ words, duration_ms: durationMs, cuts }),
      cutMask: buildMask(cuts, n),
      canUndo: past.length > 0,
      canRedo: future.length > 0,
      // The autosave controller turns `dirty` into a status; the store only tracks it.
      save: { ...saveBase, dirty },
    });
  }

  /** Record one undo step and apply. False (and no step) when nothing changes. */
  function commit(next: readonly Cut[], extra: Partial<EditorState> = {}): boolean {
    const cuts = canonical(next);
    if (sameCuts(cuts, state.cuts) && extra.savedCuts === undefined) return false;
    if (!sameCuts(cuts, state.cuts)) {
      past = [...past, state.cuts].slice(-HISTORY_LIMIT);
      future = [];
    }
    applyCuts(cuts, extra);
    return true;
  }

  const clampWord = (i: number): number => Math.min(Math.max(Math.trunc(i), 0), n - 1);
  const wordCuts = (): Cut[] => state.cuts.filter((c) => c.kind === "words");

  function cut({ start, end }: WordRange): boolean {
    return start < end && commit([...state.cuts, { kind: "words", start_word: start, end_word: end }]);
  }

  function restore(range: WordRange): boolean {
    const { start, end } = range;
    if (!(start < end)) return false;
    const next: Cut[] = [];
    for (const c of state.cuts) {
      if (c.kind === "words") {
        if (c.start_word < Math.min(c.end_word, start)) {
          next.push({ kind: "words", start_word: c.start_word, end_word: Math.min(c.end_word, start) });
        }
        if (Math.max(c.start_word, end) < c.end_word) {
          next.push({ kind: "words", start_word: Math.max(c.start_word, end), end_word: c.end_word });
        }
      } else if (!(start < c.gap && c.gap < end)) {
        next.push(c);
      }
    }
    return commit(next);
  }

  function setSelection(selection: Selection | null): void {
    const same =
      selection === state.selection ||
      (selection !== null &&
        state.selection !== null &&
        selection.anchor === state.selection.anchor &&
        selection.focus === state.selection.focus);
    if (!same) set({ selection });
  }

  function sentenceStart(from: number, direction: 1 | -1): number {
    const isStart = (i: number): boolean => i === 0 || SENTENCE_END.test((words[i - 1] as TranscriptWord).text.trim());
    let i = from + direction;
    while (i > 0 && i < n && !isStart(i)) i += direction;
    return clampWord(i);
  }

  const sync: StoreSync = {
    markSaved(edit, sentCuts) {
      const savedCuts = canonical(sentCuts);
      const dirty = !sameCuts(state.cuts, savedCuts);
      set({
        savedCuts,
        save: { status: dirty ? "saving" : "saved", dirty, revision: edit.revision, error: null, conflict: null },
      });
    },
    setSave(patch) {
      set({ save: { ...state.save, ...patch } });
    },
    loadServerEdit(edit) {
      const cuts = canonical(edit.cuts);
      const save: SaveState = { status: "saved", dirty: false, revision: edit.revision, error: null, conflict: null };
      commit(cuts, { savedCuts: cuts, save });
    },
    rebase(revision) {
      set({ save: { ...state.save, revision, conflict: null, status: "saving", dirty: true, error: null } });
    },
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    cutWords: cut,
    restoreWords: restore,
    toggleCutSelection() {
      if (state.selection === null) return false;
      const range = selectionRange(state.selection);
      const allCut = state.cutMask.subarray(range.start, range.end).every((v) => v === 1);
      return allCut ? restore(range) : cut(range);
    },
    cutPauses(minGapMs) {
      return commit([...wordCuts(), ...findPauseCuts(words, durationMs, minGapMs)]);
    },
    cutPause(gap) {
      // No words, no pauses (as cutPauses); gaps outside 0..n don't exist.
      if (n === 0 || !Number.isInteger(gap) || gap < 0 || gap > n) return false;
      const [start, end] = gapBounds(words, durationMs, gap);
      // The full gap; canonical() clamps it to the gap's padded interior (docs/timeline.md)
      // and merges it with any shorter pause cut already there.
      return commit([...state.cuts, { kind: "pause", gap, start_ms: start, end_ms: end }]);
    },
    restorePause(gap) {
      const next = state.cuts.filter((c) => !(c.kind === "pause" && c.gap === gap));
      return next.length !== state.cuts.length && commit(next);
    },
    cutFillers(fillers = DEFAULT_FILLERS) {
      const found = findFillers(words, fillers).map(
        (m): Cut => ({ kind: "words", start_word: m.start, end_word: m.end }),
      );
      return found.length > 0 && commit([...state.cuts, ...found]);
    },
    restoreAll() {
      return commit([]);
    },
    undo() {
      const previous = past[past.length - 1];
      if (previous === undefined) return false;
      past = past.slice(0, -1);
      future = [...future, state.cuts];
      applyCuts(previous);
      return true;
    },
    redo() {
      const next = future[future.length - 1];
      if (next === undefined) return false;
      future = future.slice(0, -1);
      past = [...past, state.cuts];
      applyCuts(next);
      return true;
    },

    select(anchor, focus = anchor) {
      if (n === 0) return;
      setSelection({ anchor: clampWord(anchor), focus: clampWord(focus) });
    },
    extendSelection(focus) {
      if (n === 0) return;
      const anchor = state.selection?.anchor ?? clampWord(focus);
      setSelection({ anchor, focus: clampWord(focus) });
    },
    moveSelection(delta, extend = false) {
      if (n === 0) return;
      const current = state.selection;
      if (current === null) {
        const i = delta < 0 ? n - 1 : 0;
        setSelection({ anchor: i, focus: i });
        return;
      }
      const focus = clampWord(current.focus + delta);
      setSelection(extend ? { anchor: current.anchor, focus } : { anchor: focus, focus });
    },
    moveSelectionBySentence(direction, extend = false) {
      if (n === 0) return;
      const current = state.selection;
      const focus = current === null ? (direction < 0 ? n - 1 : 0) : sentenceStart(current.focus, direction);
      setSelection(extend && current !== null ? { anchor: current.anchor, focus } : { anchor: focus, focus });
    },
    clearSelection() {
      setSelection(null);
    },

    setMedia(media) {
      if (media.id !== state.media.id) throw new Error("setMedia: a different media item needs a new store");
      if (media !== state.media) set({ media });
    },
    attachClock(clock) {
      clocks.add(clock);
      clock.setTimeline(state.timeline);
      return () => {
        clocks.delete(clock);
      };
    },

    sync,
  };
}
