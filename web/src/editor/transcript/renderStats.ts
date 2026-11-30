/**
 * Render counters for the performance tests ("editing one word re-renders one block").
 * Counting is free; nothing in the app reads them.
 */
const stats = { blocks: 0 };

export function countBlockRender(): void {
  stats.blocks += 1;
}

export function blockRenders(): number {
  return stats.blocks;
}
