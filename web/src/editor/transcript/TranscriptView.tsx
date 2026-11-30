/**
 * Track E: the transcript view. See ./README.md for the design (paragraphs, selection,
 * windowing, follow-playback, accessibility).
 *
 * Re-render budget:
 * - The root re-renders on store changes it reads (words, cuts, selection) and on its own UI
 *   state; each paragraph is memoized on its own slice, so one edit re-renders one block.
 * - The playhead highlight is a `data-playing` attribute toggled from `clock.onFrame`;
 *   React state changes only when the playhead enters a block that isn't mounted.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";

import type { TranscriptWord } from "../../api/types";
import type { PlaybackClock } from "../core/clock";
import { useClockFrame, useEditorState, useShortcut } from "../core/hooks";
import type { ShortcutRegistry } from "../core/shortcuts";
import type { EditorStore } from "../core/store";
import { wordIndexAt } from "../core/words";
import { buildLayout, sentenceAt } from "./layout";
import { centerX, lineTarget } from "./lineMove";
import { MiniToolbar } from "./MiniToolbar";
import { hasPauseCommands, pauseAction, pauseBlockedReason, pauseCutGaps, togglePause } from "./pauseCommands";
import { Paragraph } from "./Paragraph";
import styles from "./TranscriptView.module.css";
import { useVisibleBlocks } from "./useVisibleBlocks";

export interface TranscriptViewProps {
  store: EditorStore;
  clock: PlaybackClock;
  /** For Track E's own shortcuts (line-wise arrows, Enter, P). */
  registry: ShortcutRegistry;
}

/** The current word is kept between these margins (px) of the viewport; the player bar sits at the bottom. */
const FOLLOW_TOP_PX = 80;
const FOLLOW_BOTTOM_PX = 180;
/** Scroll events this soon after our own scroll are ours, not the user's. */
const PROGRAMMATIC_SCROLL_MS = 250;
export const ANNOUNCE_DELAY_MS = 450;
/** Height estimate of an unmounted block: its characters at ~0.5 em each, at the transcript's line height. */
const EST_CHAR_EM = 0.5;
const EST_LINE_EM = 1.8;
const FALLBACK_CHARS_PER_LINE = 70;

function estimateHeight(chars: number, width: number, fontPx: number): string {
  if (width <= 0 || fontPx <= 0) return `${Math.max(1, Math.ceil(chars / FALLBACK_CHARS_PER_LINE)) * EST_LINE_EM}em`;
  const perLine = Math.max(10, Math.floor(width / (fontPx * EST_CHAR_EM)));
  return `${Math.round(Math.max(1, Math.ceil(chars / perLine)) * EST_LINE_EM * fontPx)}px`;
}
const EMPTY: ReadonlySet<number> = new Set();

function scrollIntoViewSafe(el: Element, block: ScrollLogicalPosition): void {
  // jsdom has no scrollIntoView.
  if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block, inline: "nearest" });
}

function countOnes(mask: Uint8Array): number {
  let k = 0;
  for (const v of mask) k += v;
  return k;
}

function wordAt(target: EventTarget | null): number | null {
  if (!(target instanceof Element)) return null;
  const el = target.closest<HTMLElement>("[data-word]");
  return el === null ? null : Number(el.dataset.word);
}

export function TranscriptView({ store, clock, registry }: TranscriptViewProps) {
  const words = useEditorState(store, (s) => s.words);
  const durationMs = useEditorState(store, (s) => s.durationMs);
  const cutMask = useEditorState(store, (s) => s.cutMask);
  const cuts = useEditorState(store, (s) => s.cuts);
  const selection = useEditorState(store, (s) => s.selection);
  const subscribeClock = useCallback((listener: () => void) => clock.subscribe(listener), [clock]);
  const playingSnapshot = useCallback(() => clock.state.playing, [clock]);
  const playing = useSyncExternalStore(subscribeClock, playingSnapshot, playingSnapshot);

  const layout = useMemo(() => buildLayout(words, durationMs), [words, durationMs]);
  const pauseCut = useMemo(() => pauseCutGaps(cuts), [cuts]);
  const canCutPause = hasPauseCommands(store);

  const idBase = useId();
  const wordId = useCallback((i: number) => `${idBase}w${i}`, [idBase]);
  const byId = useCallback((i: number) => (i < 0 ? null : document.getElementById(wordId(i))), [wordId]);

  const [hideCut, setHideCut] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(EMPTY);
  const [dragging, setDragging] = useState(false);
  const [following, setFollowingState] = useState(true);
  const [playBlock, setPlayBlock] = useState(-1);

  const listRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const liveRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const activeRef = useRef(-1);
  /** The element of the playing word, cached so frames don't look it up. */
  const activeElRef = useRef<HTMLElement | null>(null);
  const wasPlayingRef = useRef(false);
  const playBlockRef = useRef(-1);
  const programmaticUntil = useRef(0);
  const clickSelect = useRef(false);
  const drag = useRef<{ last: number; moved: boolean } | null>(null);
  const goal = useRef<{ focus: number; x: number } | null>(null);
  const announceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const setFollowing = useCallback((v: boolean) => {
    followRef.current = v;
    setFollowingState(v);
  }, []);

  const windowing = useVisibleBlocks(listRef, layout.blocks.length);

  const lo = selection === null ? -1 : Math.min(selection.anchor, selection.focus);
  const hi = selection === null ? -1 : Math.max(selection.anchor, selection.focus);
  const focus = selection?.focus ?? -1;
  const focusBlock = focus >= 0 ? (layout.blockOf[focus] ?? -1) : -1;

  // --- Scrolling ------------------------------------------------------------------------

  const scrollTo = useCallback((el: Element, block: ScrollLogicalPosition) => {
    programmaticUntil.current = performance.now() + PROGRAMMATIC_SCROLL_MS;
    scrollIntoViewSafe(el, block);
  }, []);

  /** Keep the playing word inside the comfortable band of the viewport. */
  const keepInView = useCallback(
    (el: Element) => {
      const r = el.getBoundingClientRect();
      if (r.top < FOLLOW_TOP_PX || r.bottom > window.innerHeight - FOLLOW_BOTTOM_PX) scrollTo(el, "center");
    },
    [scrollTo],
  );

  // The user scrolling while playing stops follow mode; "Follow playback" brings it back.
  useEffect(() => {
    const onScroll = (e: Event) => {
      if (performance.now() < programmaticUntil.current) return;
      // Only the page's scroll, or a scroll container holding the transcript, counts.
      const t = e.target;
      // (A non-Node target is the window itself.)
      const ours =
        !(t instanceof Node) ||
        t === document ||
        t === document.documentElement ||
        t === document.body ||
        (listRef.current !== null && t.contains(listRef.current));
      if (!ours) return;
      if (clock.state.playing && followRef.current) setFollowing(false);
    };
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll, { capture: true });
    };
  }, [clock, setFollowing]);

  // --- The playhead highlight (no React render per frame) --------------------------------

  const setActive = useCallback(
    (i: number) => {
      if (i === activeRef.current) return;
      activeElRef.current?.removeAttribute("data-playing");
      const el = byId(i);
      el?.setAttribute("data-playing", "");
      activeElRef.current = el;
      activeRef.current = i;
    },
    [byId],
  );

  useClockFrame(clock, ({ sourceMs, playing: isPlaying }) => {
    // Starting playback again resumes following.
    const started = isPlaying && !wasPlayingRef.current;
    if (started && !followRef.current) setFollowing(true);
    wasPlayingRef.current = isPlaying;
    const i = wordIndexAt(words, sourceMs);
    const changed = i !== activeRef.current;
    if (changed) setActive(i);
    if (i < 0 || !isPlaying || !followRef.current || drag.current !== null) return;
    const el = activeElRef.current;
    if (el !== null) {
      if (changed || started) keepInView(el);
      return;
    }
    // Not mounted: mount its block (one render per block); the layout effect below scrolls.
    const b = layout.blockOf[i] ?? -1;
    if (b !== playBlockRef.current) {
      playBlockRef.current = b;
      setPlayBlock(b);
    }
  });

  // After any commit, re-resolve the playing word's element if its block (un)mounted.
  useLayoutEffect(() => {
    const cached = activeElRef.current;
    if (cached?.isConnected === true) return;
    const el = byId(activeRef.current);
    el?.setAttribute("data-playing", "");
    activeElRef.current = el;
  });
  // Follow into a block that was just mounted for the playhead.
  useLayoutEffect(() => {
    if (playBlock < 0 || !followRef.current) return;
    const el = activeElRef.current;
    if (el !== null) keepInView(el);
  }, [playBlock, keepInView]);

  // The selection focus stays visible (keyboard moves, selections made elsewhere).
  useLayoutEffect(() => {
    const el = byId(focus);
    if (el !== null && drag.current === null) scrollTo(el, "nearest");
  }, [focus, byId, scrollTo]);

  // --- Announcements, and follow-off when the user selects while playing ------------------

  const announce = useCallback((message: string) => {
    if (announceTimer.current !== null) clearTimeout(announceTimer.current);
    announceTimer.current = setTimeout(() => {
      if (liveRef.current) liveRef.current.textContent = message;
    }, ANNOUNCE_DELAY_MS);
  }, []);
  useEffect(
    () => () => {
      if (announceTimer.current !== null) clearTimeout(announceTimer.current);
    },
    [],
  );

  useEffect(() => {
    let last = store.getState();
    return store.subscribe(() => {
      const s = store.getState();
      const prev = last;
      last = s;
      // Only announce what the user did here; the page toolbar announces its own actions.
      const inside = viewRef.current?.contains(document.activeElement) === true;
      if (s.selection !== prev.selection) {
        // A newer selection makes any pending announcement stale.
        if (announceTimer.current !== null) clearTimeout(announceTimer.current);
        announceTimer.current = null;
        if (s.selection !== null) {
          if (!clickSelect.current && clock.state.playing && followRef.current) setFollowing(false);
          const count = Math.abs(s.selection.anchor - s.selection.focus) + 1;
          if (count > 1 && inside) announce(`${count} words selected`);
        }
      }
      if (inside && s.cuts !== prev.cuts) {
        const delta = countOnes(s.cutMask) - countOnes(prev.cutMask);
        const k = Math.abs(delta);
        const pauses = pauseCutGaps(s.cuts).size - pauseCutGaps(prev.cuts).size;
        if (delta !== 0) announce(`${k} ${k === 1 ? "word" : "words"} ${delta > 0 ? "cut" : "restored"}`);
        else if (pauses !== 0) announce(pauses > 0 ? "Pause cut" : "Pause restored");
      }
    });
  }, [store, clock, announce, setFollowing]);

  // --- Mouse (delegated; we own selection instead of mapping native text selection) -------

  useEffect(() => {
    if (!dragging) return;
    const end = () => {
      setDragging(false);
      // Keep `drag` until the click that follows this mouseup has seen it.
      setTimeout(() => {
        drag.current = null;
      }, 0);
    };
    document.addEventListener("mouseup", end);
    return () => {
      document.removeEventListener("mouseup", end);
    };
  }, [dragging]);

  const onMouseDown = (e: ReactMouseEvent) => {
    if (e.button !== 0) return;
    const i = wordAt(e.target);
    if (i === null) return;
    e.preventDefault(); // no native text selection
    listRef.current?.removeAttribute("data-keyboard");
    listRef.current?.focus({ preventScroll: true });
    if (e.detail >= 2) return; // the dblclick handler selects the sentence
    if (e.shiftKey && store.getState().selection !== null) {
      store.extendSelection(i);
    } else {
      clickSelect.current = true;
      store.select(i);
      clickSelect.current = false;
    }
    drag.current = { last: i, moved: false };
    setDragging(true);
  };

  const onMouseMove = (e: ReactMouseEvent) => {
    const d = drag.current;
    if (d === null || !dragging || e.buttons === 0) return;
    const i = wordAt(e.target);
    if (i === null || i === d.last) return;
    d.last = i;
    d.moved = true;
    store.extendSelection(i);
  };

  const onClick = (e: ReactMouseEvent) => {
    const target = e.target instanceof Element ? e.target : null;
    const pause = target?.closest<HTMLElement>("[data-pause]");
    if (pause) {
      togglePause(store, Number(pause.dataset.pause));
      return;
    }
    const run = target?.closest<HTMLElement>("[data-run]");
    if (run) {
      // Remember every word of the run, so the run stays open when a cut next to it moves its start.
      const from = Number(run.dataset.run);
      const to = Number(run.dataset.runEnd);
      setExpanded((prev) => {
        const next = new Set(prev);
        for (let k = from; k < to; k += 1) next.add(k);
        return next;
      });
      return;
    }
    const i = wordAt(target);
    // e.detail >= 2: the second click of a double-click; the first already sought.
    if (i === null || e.shiftKey || e.detail >= 2 || drag.current?.moved === true) return;
    clock.seekSource((words[i] as TranscriptWord).start_ms);
  };

  const onDoubleClick = (e: ReactMouseEvent) => {
    const i = wordAt(e.target);
    if (i === null) return;
    const { start, end } = sentenceAt(words, i);
    clickSelect.current = true;
    store.select(start, end - 1);
    clickSelect.current = false;
  };

  // --- Keyboard (through the shared registry) ----------------------------------------------

  const lineMove = (direction: 1 | -1, extend: boolean): boolean => {
    const root = listRef.current;
    const current = store.getState().selection;
    if (root === null || current === null) return false;
    const el = byId(current.focus);
    if (el === null) return false;
    const x = goal.current?.focus === current.focus ? goal.current.x : centerX(el);
    const target = lineTarget(root, el, direction, x);
    if (target === null) return false; // the core's sentence move handles it
    if (extend) store.extendSelection(target);
    else store.select(target);
    goal.current = { focus: target, x };
    return true;
  };

  useShortcut(registry, {
    id: "transcript.lineUp",
    keys: ["ArrowUp", "Shift+ArrowUp"],
    description: "Word on the line above (Shift extends)",
    group: "Selection",
    run: (e) => lineMove(-1, e.shiftKey),
  });
  useShortcut(registry, {
    id: "transcript.lineDown",
    keys: ["ArrowDown", "Shift+ArrowDown"],
    description: "Word on the line below (Shift extends)",
    group: "Selection",
    run: (e) => lineMove(1, e.shiftKey),
  });
  useShortcut(registry, {
    id: "transcript.sentenceUp",
    keys: ["Alt+ArrowUp", "Shift+Alt+ArrowUp"],
    description: "Previous sentence (Shift extends)",
    group: "Selection",
    run: (e) => {
      store.moveSelectionBySentence(-1, e.shiftKey);
      return true;
    },
  });
  useShortcut(registry, {
    id: "transcript.sentenceDown",
    keys: ["Alt+ArrowDown", "Shift+Alt+ArrowDown"],
    description: "Next sentence (Shift extends)",
    group: "Selection",
    run: (e) => {
      store.moveSelectionBySentence(1, e.shiftKey);
      return true;
    },
  });
  useShortcut(registry, {
    id: "transcript.playFromSelection",
    keys: ["Enter"],
    description: "Play from the selection",
    group: "Playback",
    repeat: false,
    run: () => {
      const s = store.getState().selection;
      if (s === null) return false;
      clock.seekSource((words[Math.min(s.anchor, s.focus)] as TranscriptWord).start_ms);
      clock.play();
      return true;
    },
  });
  useShortcut(registry, {
    id: "transcript.togglePause",
    keys: ["P"],
    description: "Cut or restore the pause after the selected word",
    group: "Editing",
    repeat: false,
    run: () => {
      const state = store.getState();
      const s = state.selection;
      if (s === null) return false;
      const gap = Math.max(s.anchor, s.focus) + 1;
      if (gap >= words.length || (layout.pauseMs[gap] ?? 0) === 0) {
        announce("No pause after the selection");
        return true;
      }
      if (pauseAction(store, gap) === null) {
        announce(pauseBlockedReason(gap, state.cutMask, pauseCutGaps(state.cuts)));
        return true;
      }
      togglePause(store, gap);
      return true;
    },
  });

  // --- Render -------------------------------------------------------------------------------

  if (words.length === 0) {
    return <p className="muted">This recording has no words in its transcript.</p>;
  }

  return (
    <div ref={viewRef} className={styles.view}>
      <div className={styles.bar}>
        <button
          type="button"
          className={styles.barButton}
          aria-pressed={hideCut}
          onClick={() => {
            setHideCut((v) => !v);
            setExpanded(EMPTY);
            windowing.resetHeights();
          }}
        >
          Hide cut words
        </button>
        {!following && (
          <button
            type="button"
            className={styles.followButton}
            onClick={() => {
              setFollowing(true);
              const i = activeRef.current >= 0 ? activeRef.current : wordIndexAt(words, clock.state.sourceMs);
              const el = byId(i);
              if (el !== null) scrollTo(el, "center");
              else if (i >= 0) {
                playBlockRef.current = layout.blockOf[i] ?? -1;
                setPlayBlock(playBlockRef.current);
              }
            }}
          >
            Follow playback
          </button>
        )}
        {playing && following && (
          <span className={styles.barHint} aria-hidden="true">
            Following playback
          </span>
        )}
      </div>

      <div className={styles.body}>
        <div
          ref={listRef}
          className={styles.transcript}
          role="listbox"
          aria-label="Transcript"
          aria-multiselectable="true"
          aria-activedescendant={focus >= 0 ? wordId(focus) : undefined}
          aria-describedby={`${idBase}help`}
          tabIndex={0}
          data-hide-cut={hideCut ? "" : undefined}
          onKeyDown={(e) => {
            e.currentTarget.setAttribute("data-keyboard", "");
          }}
          onMouseDown={onMouseDown}
          onMouseMove={onMouseMove}
          onClick={onClick}
          onDoubleClick={onDoubleClick}
        >
          {layout.blocks.map((block) => {
            const mounted = windowing.visible.has(block.index) || block.index === focusBlock || block.index === playBlock;
            if (!mounted) {
              const h = windowing.heights.get(block.index);
              return (
                <div
                  key={block.index}
                  role="none"
                  data-block={block.index}
                  data-unmounted=""
                  className={styles.block}
                  style={{ height: h === undefined ? estimateHeight(block.chars, windowing.width, windowing.fontPx) : `${h}px` }}
                />
              );
            }
            const sLo = lo !== -1 && lo < block.end && hi >= block.start ? Math.max(lo, block.start) : -1;
            const sHi = sLo === -1 ? -1 : Math.min(hi, block.end - 1);
            return (
              <div key={block.index} role="none" data-block={block.index} className={styles.block}>
                <Paragraph
                  block={block}
                  words={words}
                  layout={layout}
                  cutMask={cutMask}
                  pauseCut={pauseCut}
                  selLo={sLo}
                  selHi={sHi}
                  focus={block.index === focusBlock ? focus : -1}
                  hideCut={hideCut}
                  expanded={expanded}
                  canCutPause={canCutPause}
                  wordId={wordId}
                />
              </div>
            );
          })}
        </div>
        {selection !== null && !dragging && (
          <MiniToolbar store={store} clock={clock} words={words} cutMask={cutMask} lo={lo} hi={hi} focus={focus} wordId={wordId} />
        )}
      </div>

      <p id={`${idBase}help`} className="visually-hidden">
        Arrow keys move between words and Shift extends the selection. Backspace cuts, Shift+Backspace restores, Enter plays
        from the selection, and P cuts or restores the pause after the word.
      </p>
      <div ref={liveRef} className="visually-hidden" role="status" aria-live="polite" />
    </div>
  );
}
