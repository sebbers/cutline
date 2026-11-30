/**
 * Test signals for the dev harness, synthesised as 32-bit float WAV blobs (no files needed).
 *
 * - "measure": left = 1 kHz sine, right = a position ramp over the whole clip, from
 *   RAMP_FLOOR at 0 to 1 at the end. A tap can read back exactly which source time a sample
 *   came from (float precision: well under a microsecond), and the ramp never crosses zero,
 *   so a tap after the gain can divide out the gain.
 * - "listen": a 1 kHz sine on both channels: any gap or click at a join is easy to hear.
 */
export type SignalKind = "measure" | "listen";

export const RAMP_FLOOR = 0.1;

export function synthesizeWav(kind: SignalKind, durationS: number, sampleRate = 48_000): Blob {
  const frames = Math.round(durationS * sampleRate);
  const channels = 2;
  const bytes = 44 + frames * channels * 4;
  const view = new DataView(new ArrayBuffer(bytes));
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, bytes - 8, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 3, true); // IEEE float
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 4, true);
  view.setUint16(32, channels * 4, true);
  view.setUint16(34, 32, true);
  ascii(36, "data");
  view.setUint32(40, frames * channels * 4, true);
  for (let i = 0; i < frames; i += 1) {
    const t = i / sampleRate;
    const sine = 0.25 * Math.sin(2 * Math.PI * 1000 * t);
    const ramp = RAMP_FLOOR + (1 - RAMP_FLOOR) * (t / durationS);
    view.setFloat32(44 + i * 8, sine, true);
    view.setFloat32(44 + i * 8 + 4, kind === "measure" ? ramp : sine, true);
  }
  return new Blob([view.buffer], { type: "audio/wav" });
}

/** The source time (ms) a ramp sample came from. */
export function rampToMs(value: number, durationMs: number): number {
  return ((value - RAMP_FLOOR) / (1 - RAMP_FLOOR)) * durationMs;
}
