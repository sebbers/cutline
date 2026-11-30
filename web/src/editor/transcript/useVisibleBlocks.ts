/**
 * Block windowing: which paragraph blocks are near the viewport, so only those (plus the
 * ones holding the selection focus or the playhead) mount their words.
 *
 * Every block keeps a wrapper element (`[data-block]`) that an IntersectionObserver watches
 * with a generous margin. An unmounted block's wrapper keeps the height it had when it last
 * left the window (or an estimate from its character count), so the scrollbar stays put.
 * Without IntersectionObserver (jsdom), the first INITIAL_BLOCKS stay mounted.
 */
import { useEffect, useState, type RefObject } from "react";

export const INITIAL_BLOCKS = 8;
/** How far beyond the viewport blocks stay mounted. */
export const MOUNT_MARGIN = "1500px 0px";

export interface Windowing {
  readonly visible: ReadonlySet<number>;
  /** Last measured height (px) of blocks that left the window. */
  readonly heights: ReadonlyMap<number, number>;
}

function initial(count: number): Windowing {
  const visible = new Set<number>();
  for (let k = 0; k < Math.min(count, INITIAL_BLOCKS); k += 1) visible.add(k);
  return { visible, heights: new Map() };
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
          return { visible: visible ?? prev.visible, heights: heights ?? prev.heights };
        });
      },
      { rootMargin: MOUNT_MARGIN },
    );
    for (const el of root.querySelectorAll("[data-block]")) io.observe(el);
    return () => {
      io.disconnect();
    };
  }, [rootRef, blockCount]);

  return state;
}
