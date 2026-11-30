/**
 * Where to go after signing in. The magic link opens in a new tab with only a token, so the
 * page the user wanted is kept in localStorage (per browser, best effort).
 */
const KEY = "cutline.returnTo";

// Control characters (browsers strip tab/newline from URLs, so "/\t/evil.com" becomes
// "//evil.com") and backslashes (treated as "/" in http URLs) are refused outright.
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f\\]/;

/**
 * A same-origin path to navigate to, or "/". The candidate is resolved against this origin
 * exactly as the browser would, and kept only if it stays on it.
 */
export function safePath(path: string | null | undefined, origin: string = window.location.origin): string {
  if (typeof path !== "string" || !path.startsWith("/") || UNSAFE.test(path)) return "/";
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return "/";
  }
  // "/%2F%2Fevil.com" or "/%5Cevil.com" would turn hostile if anything decoded it later.
  if (decoded.startsWith("//") || UNSAFE.test(decoded)) return "/";
  let url: URL;
  try {
    url = new URL(path, origin);
  } catch {
    return "/";
  }
  if (url.origin !== new URL(origin).origin) return "/";
  return url.pathname + url.search + url.hash;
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
