/**
 * Block windowing: which paragraph blocks are near the viewport, so only those (plus the
 * ones holding the selection focus or the playhead) mount their words.
 *
 * Every block keeps a wrapper element (`[data-block]`) that an IntersectionObserver watches
 * with a generous margin. An unmounted block's wrapper keeps the height it had when it last
 * left the window (or an estimate from its character count and the container's width), so
 * the scrollbar stays put. Measured heights belong to one container width: a resize clears
 * them, and so does `resetHeights()` (the hide-cut toggle changes every block's height).
 * Without IntersectionObserver (jsdom), the first INITIAL_BLOCKS stay mounted.
 */
import { useCallback, useEffect, useState, type RefObject } from "react";

export const INITIAL_BLOCKS = 8;
/** How far beyond the viewport blocks stay mounted. */
export const MOUNT_MARGIN = "1500px 0px";

interface WindowState {
  readonly visible: ReadonlySet<number>;
  /** Last measured height (px) of blocks that left the window, at `width`. */
  readonly heights: ReadonlyMap<number, number>;
  /** The container's content width (px), 0 until measured. */
  readonly width: number;
  /** The container's font size (px), 0 until measured. */
  readonly fontPx: number;
}

export interface Windowing extends WindowState {
  resetHeights: () => void;
}

const NO_HEIGHTS: ReadonlyMap<number, number> = new Map();

function initial(count: number): WindowState {
  const visible = new Set<number>();
  for (let k = 0; k < Math.min(count, INITIAL_BLOCKS); k += 1) visible.add(k);
  return { visible, heights: NO_HEIGHTS, width: 0, fontPx: 0 };
}

export function useVisibleBlocks(rootRef: RefObject<HTMLElement | null>, blockCount: number): Windowing {
  const [state, setState] = useState(() => initial(blockCount));

  useEffect(() => {
    const root = rootRef.current;
    if (root === null || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        setState((prev) => {
          let visible: Set<number> | null = null;
          let heights: Map<number, number> | null = null;
          for (const entry of entries) {
            const k = Number((entry.target as HTMLElement).dataset.block);
            if (entry.isIntersecting) {
              if (!prev.visible.has(k)) (visible ??= new Set(prev.visible)).add(k);
              continue;
            }
            const h = entry.boundingClientRect.height;
            if (h > 0 && prev.heights.get(k) !== h) (heights ??= new Map(prev.heights)).set(k, h);
            if (prev.visible.has(k)) (visible ??= new Set(prev.visible)).delete(k);
          }
          if (visible === null && heights === null) return prev;
          return { ...prev, visible: visible ?? prev.visible, heights: heights ?? prev.heights };
        });
      },
      { rootMargin: MOUNT_MARGIN },
    );
    for (const el of root.querySelectorAll("[data-block]")) io.observe(el);
    return () => {
      io.disconnect();
    };
  }, [rootRef, blockCount]);

  // Track the container width; a new width invalidates every measured height.
  useEffect(() => {
    const root = rootRef.current;
    if (root === null || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry === undefined) return;
      const width = Math.round(entry.contentRect.width);
      const fontPx = parseFloat(getComputedStyle(root).fontSize) || 0;
      setState((prev) =>
        prev.width === width && prev.fontPx === fontPx ? prev : { ...prev, width, fontPx, heights: NO_HEIGHTS },
      );
    });
    ro.observe(root);
    return () => {
      ro.disconnect();
    };
  }, [rootRef]);

  const resetHeights = useCallback(() => {
    setState((prev) => (prev.heights.size === 0 ? prev : { ...prev, heights: NO_HEIGHTS }));
  }, []);

  return { ...state, resetHeights };
}
