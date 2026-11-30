export interface FormatTimeOptions {
  /** Add tenths of a second: "m:ss.d" (e.g. ruler labels less than a second apart). */
  tenths?: boolean;
}

/**
 * "m:ss", or "h:mm:ss" from an hour, rounded down to the second (a playhead never runs
 * ahead). With `tenths`, "m:ss.d" / "h:mm:ss.d", rounded down to the tenth.
 */
export function formatTime(ms: number, options: FormatTimeOptions = {}): string {
  const tenthsTotal = Math.max(0, Math.floor(ms / 100));
  const total = Math.floor(tenthsTotal / 10);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const whole = `${h > 0 ? `${h}:${String(m).padStart(2, "0")}` : String(m)}:${String(s).padStart(2, "0")}`;
  return options.tenths === true ? `${whole}.${tenthsTotal % 10}` : whole;
}

/** A length in seconds with one decimal, e.g. "2.4 s". */
export function formatSeconds(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)} s`;
}
