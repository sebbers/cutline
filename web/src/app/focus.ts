/**
 * Ref callback that focuses an element when it mounts (pair with tabIndex={-1} on
 * non-interactive elements). Stable, so React calls it only on mount and unmount.
 */
export function focusOnMount(element: HTMLElement | null): void {
  element?.focus({ preventScroll: false });
}
