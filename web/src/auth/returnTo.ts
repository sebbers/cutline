/**
 * Where to go after signing in. The magic link opens in a new tab with only a token, so the
 * page the user wanted is kept in localStorage (per browser, best effort).
 */
const KEY = "cutline.returnTo";

/** Only same-origin paths: "/x" but never "//evil.example" or "/\evil". */
export function safePath(path: string | null | undefined): string {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || path.startsWith("/\\")) {
    return "/";
  }
  return path;
}

export function rememberReturnTo(path: string): void {
  try {
    localStorage.setItem(KEY, safePath(path));
  } catch {
    // Storage blocked: fall back to the projects list.
  }
}

export function takeReturnTo(): string {
  try {
    const path = localStorage.getItem(KEY);
    localStorage.removeItem(KEY);
    return safePath(path);
  } catch {
    return "/";
  }
}
