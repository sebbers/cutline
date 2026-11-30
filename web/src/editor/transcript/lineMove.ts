/**
 * Visual-line moves for ↑/↓: the word on the next (or previous) rendered line nearest to a
 * goal x. Reads layout from the DOM, so it returns null whenever it can't be sure (no layout,
 * as in jsdom; the target line not mounted; the first or last line), and the caller then
 * lets the core's sentence move handle the key.
 */
export function lineTarget(root: HTMLElement, focusEl: HTMLElement, direction: 1 | -1, goalX: number): number | null {
  const all = Array.from(root.querySelectorAll<HTMLElement>("[data-word]"));
  const at = all.indexOf(focusEl);
  if (at < 0) return null;
  const from = focusEl.getBoundingClientRect();
  if (from.height === 0) return null;
  let lineTop: number | null = null;
  let best: HTMLElement | null = null;
  let bestDist = Infinity;
  for (let k = at + direction; k >= 0 && k < all.length; k += direction) {
    const el = all[k] as HTMLElement;
    const r = el.getBoundingClientRect();
    if (r.height === 0) continue;
    if (lineTop === null) {
      const otherLine = direction > 0 ? r.top >= from.bottom - 1 : r.bottom <= from.top + 1;
      if (!otherLine) continue;
      lineTop = r.top;
    } else if (Math.abs(r.top - lineTop) > r.height / 2) {
      break;
    }
    const dist = Math.abs((r.left + r.right) / 2 - goalX);
    if (dist < bestDist) {
      best = el;
      bestDist = dist;
    }
  }
  return best === null ? null : Number(best.dataset.word);
}

export function centerX(el: HTMLElement): number {
  const r = el.getBoundingClientRect();
  return (r.left + r.right) / 2;
}
