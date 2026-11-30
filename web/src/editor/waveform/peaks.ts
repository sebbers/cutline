/**
 * The peaks file reader (docs/peaks-format.md, version 1).
 *
 * The body is viewed in place as an Int16Array (no copy): the header is 16 bytes, so the
 * body is 2-byte aligned, and every browser platform is little-endian, as the file is.
 */

export const PEAKS_MAGIC = "CLPK";
export const PEAKS_VERSION = 1;
/** Sample format 1: int16 min/max pairs (the only one defined). */
export const PEAKS_FORMAT_INT16 = 1;
export const PEAKS_HEADER_BYTES = 16;

export interface Peaks {
  /** Source ms per bucket (10 in version 1). */
  readonly bucketMs: number;
  /** Number of buckets. */
  readonly count: number;
  /** Length of the decoded audio in ms. The last bucket may cover less than `bucketMs`. */
  readonly decodedMs: number;
  /** `pairs[2i]` is the min and `pairs[2i + 1]` the max of bucket i, on the int16 scale. */
  readonly pairs: Int16Array;
}

/** A peaks file we can't read. The message is safe to show to the user. */
export class PeaksError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PeaksError";
  }
}

/** Parse a peaks file. Throws PeaksError on anything that isn't a valid version 1 file. */
export function parsePeaks(buf: ArrayBuffer): Peaks {
  if (buf.byteLength < PEAKS_HEADER_BYTES) {
    throw new PeaksError(`The waveform data is too short (${buf.byteLength} bytes).`);
  }
  const v = new DataView(buf);
  const magic = String.fromCharCode(v.getUint8(0), v.getUint8(1), v.getUint8(2), v.getUint8(3));
  if (magic !== PEAKS_MAGIC) throw new PeaksError("The waveform data isn't a peaks file.");
  const version = v.getUint8(4);
  if (version !== PEAKS_VERSION) throw new PeaksError(`The waveform data has an unknown version (${version}).`);
  const format = v.getUint8(5);
  if (format !== PEAKS_FORMAT_INT16) throw new PeaksError(`The waveform data has an unknown sample format (${format}).`);
  const bucketMs = v.getUint16(6, true);
  if (bucketMs === 0) throw new PeaksError("The waveform data has a bucket length of 0.");
  const count = v.getUint32(8, true);
  const decodedMs = v.getUint32(12, true);

  const expected = PEAKS_HEADER_BYTES + 4 * count;
  if (buf.byteLength < expected) {
    throw new PeaksError(`The waveform data is truncated (${buf.byteLength} of ${expected} bytes).`);
  }
  if (buf.byteLength > expected) {
    throw new PeaksError(`The waveform data has ${buf.byteLength - expected} bytes after the last bucket.`);
  }
  // Every bucket but the last is full; the last covers at least one sample (count = ceil(samples / 160),
  // decoded_ms = floor(samples / 16)), so decoded_ms is within the last bucket's span.
  if (decodedMs > count * bucketMs || (count > 0 && decodedMs < (count - 1) * bucketMs)) {
    throw new PeaksError(`The waveform data's length (${decodedMs} ms) doesn't match its ${count} buckets.`);
  }

  return { bucketMs, count, decodedMs, pairs: new Int16Array(buf, PEAKS_HEADER_BYTES, count * 2) };
}
