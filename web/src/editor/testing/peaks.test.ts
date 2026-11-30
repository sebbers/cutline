import { describe, expect, it } from "vitest";

import { buildPeaksBuffer, PEAKS_HEADER_BYTES } from "./peaks";

/** The reader from docs/peaks-format.md, verbatim. */
function parsePeaks(buf: ArrayBuffer) {
  const v = new DataView(buf);
  const magic = String.fromCharCode(v.getUint8(0), v.getUint8(1), v.getUint8(2), v.getUint8(3));
  if (magic !== "CLPK" || v.getUint8(4) !== 1 || v.getUint8(5) !== 1) throw new Error("bad peaks file");
  const bucketMs = v.getUint16(6, true);
  const count = v.getUint32(8, true);
  const decodedMs = v.getUint32(12, true);
  const pairs = new Int16Array(buf, 16, count * 2);
  return { bucketMs, count, decodedMs, pairs };
}

describe("buildPeaksBuffer", () => {
  it("writes a file the documented reader accepts", () => {
    const buf = buildPeaksBuffer({ durationMs: 1005, bucket: (i) => [i, -i] });
    expect(buf.byteLength).toBe(PEAKS_HEADER_BYTES + 4 * 101);
    const p = parsePeaks(buf);
    expect(p).toMatchObject({ bucketMs: 10, count: 101, decodedMs: 1010 });
    expect([...p.pairs.subarray(0, 6)]).toEqual([0, 0, -1, 1, -2, 2]); // min <= max
  });

  it("defaults to a waveform with silent stretches", () => {
    const p = parsePeaks(buildPeaksBuffer({ count: 400 }));
    expect([p.pairs[0], p.pairs[1]]).toEqual([0, 0]);
    expect(Math.max(...p.pairs)).toBeGreaterThan(10_000);
  });

  it("can build broken files for error paths", () => {
    expect(() => parsePeaks(buildPeaksBuffer({ magic: "NOPE" }))).toThrow();
    expect(() => parsePeaks(buildPeaksBuffer({ version: 2 }))).toThrow();
    expect(() => parsePeaks(buildPeaksBuffer({ sampleFormat: 2 }))).toThrow();
  });
});
