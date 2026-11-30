/**
 * Test signals for the dev harness, synthesised as 16-bit PCM WAV blobs (no files needed).
 *
 * - "measure": left = 1 kHz sine, right = a position ramp (a sawtooth of period RAMP_PERIOD_S
 *   from -1 to 1), so a tap on each deck can read back exactly which source time is reaching
 *   the audio graph at any audio-clock time.
 * - "listen": a 1 kHz sine on both channels: any gap or click at a join is easy to hear.
 */
export const RAMP_PERIOD_S = 2;

export type SignalKind = "measure" | "listen";

export function synthesizeWav(kind: SignalKind, durationS: number, sampleRate = 48_000): Blob {
  const frames = Math.round(durationS * sampleRate);
  const channels = 2;
  const bytes = 44 + frames * channels * 2;
  const view = new DataView(new ArrayBuffer(bytes));
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, bytes - 8, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, frames * channels * 2, true);
  const toInt = (x: number) => Math.max(-32768, Math.min(32767, Math.round(x * 32767)));
  for (let i = 0; i < frames; i += 1) {
    const t = i / sampleRate;
    const sine = 0.25 * Math.sin(2 * Math.PI * 1000 * t);
    const ramp = ((t % RAMP_PERIOD_S) / RAMP_PERIOD_S) * 2 - 1;
    const right = kind === "measure" ? ramp : sine;
    view.setInt16(44 + i * 4, toInt(sine), true);
    view.setInt16(44 + i * 4 + 2, toInt(right), true);
  }
  return new Blob([view.buffer], { type: "audio/wav" });
}

/** Decode a ramp sample to a source time (ms), choosing the period nearest `nearMs`. */
export function rampToMs(value: number, nearMs: number): number {
  const periodMs = RAMP_PERIOD_S * 1000;
  const within = ((value + 1) / 2) * periodMs;
  const k = Math.round((nearMs - within) / periodMs);
  return within + k * periodMs;
}
