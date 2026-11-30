/**
 * Build a peaks file (docs/peaks-format.md, version 1) in memory, for waveform tests and
 * the fake backend's peaks route.
 */
export interface PeaksSpec {
  /** Number of buckets. Defaults to ceil(durationMs / bucketMs). */
  count?: number;
  durationMs?: number;
  bucketMs?: number;
  /** Header decoded_ms. Defaults to count * bucketMs. */
  decodedMs?: number;
  /** min/max of bucket i, on the int16 scale. Default: a slow sine with silence every 2 s. */
  bucket?: (i: number) => readonly [number, number];
  /** Override header fields to build broken files. */
  magic?: string;
  version?: number;
  sampleFormat?: number;
}

export const PEAKS_HEADER_BYTES = 16;

function defaultBucket(i: number): readonly [number, number] {
  if (i % 200 < 20) return [0, 0]; // 200 ms of digital silence every 2 s
  const amp = Math.round(20000 * Math.abs(Math.sin(i / 15)));
  return [-amp, amp];
}

export function buildPeaksBuffer(spec: PeaksSpec = {}): ArrayBuffer {
  const bucketMs = spec.bucketMs ?? 10;
  const count = spec.count ?? Math.ceil((spec.durationMs ?? 10_000) / bucketMs);
  const decodedMs = spec.decodedMs ?? count * bucketMs;
  const bucket = spec.bucket ?? defaultBucket;
  const buf = new ArrayBuffer(PEAKS_HEADER_BYTES + 4 * count);
  const v = new DataView(buf);
  const magic = spec.magic ?? "CLPK";
  for (let i = 0; i < 4; i += 1) v.setUint8(i, magic.charCodeAt(i));
  v.setUint8(4, spec.version ?? 1);
  v.setUint8(5, spec.sampleFormat ?? 1);
  v.setUint16(6, bucketMs, true);
  v.setUint32(8, count, true);
  v.setUint32(12, decodedMs, true);
  for (let i = 0; i < count; i += 1) {
    const [min, max] = bucket(i);
    v.setInt16(PEAKS_HEADER_BYTES + 4 * i, Math.min(min, max), true);
    v.setInt16(PEAKS_HEADER_BYTES + 4 * i + 2, Math.max(min, max), true);
  }
  return buf;
}
