import { describe, expect, it } from "vitest";

import { buildPeaksBuffer, PEAKS_HEADER_BYTES } from "../testing/peaks";
import { parsePeaks, PeaksError } from "./peaks";

function withLength(buf: ArrayBuffer, byteLength: number): ArrayBuffer {
  const out = new ArrayBuffer(byteLength);
  new Uint8Array(out).set(new Uint8Array(buf, 0, Math.min(byteLength, buf.byteLength)));
  return out;
}

describe("parsePeaks", () => {
  it("reads the header and views the body in place", () => {
    const buf = buildPeaksBuffer({ count: 4, bucket: (i) => [-100 * i, 100 * i + 1] });
    const p = parsePeaks(buf);
    expect(p).toMatchObject({ bucketMs: 10, count: 4, decodedMs: 40 });
    expect([...p.pairs]).toEqual([0, 1, -100, 101, -200, 201, -300, 301]);
    // Zero-copy: a view on the fetched buffer, right after the header.
    expect(p.pairs.buffer).toBe(buf);
    expect(p.pairs.byteOffset).toBe(PEAKS_HEADER_BYTES);
  });

  it("reads the full int16 range", () => {
    const p = parsePeaks(buildPeaksBuffer({ count: 1, bucket: () => [-32768, 32767] }));
    expect([...p.pairs]).toEqual([-32768, 32767]);
  });

  it("accepts an odd number of buckets", () => {
    const p = parsePeaks(buildPeaksBuffer({ count: 7 }));
    expect(p.count).toBe(7);
    expect(p.pairs.length).toBe(14);
  });

  it("accepts an empty file (no audio)", () => {
    const p = parsePeaks(buildPeaksBuffer({ count: 0, decodedMs: 0 }));
    expect(p.count).toBe(0);
    expect(p.pairs.length).toBe(0);
  });

  it("accepts a partial last bucket", () => {
    // 1005 ms of audio: 101 buckets, the last covers 5 ms.
    const p = parsePeaks(buildPeaksBuffer({ count: 101, decodedMs: 1005 }));
    expect(p).toMatchObject({ count: 101, decodedMs: 1005 });
    // The shortest last bucket: one sample past 1000 ms decodes to floor(16001 / 16) = 1000 ms.
    expect(parsePeaks(buildPeaksBuffer({ count: 101, decodedMs: 1000 })).decodedMs).toBe(1000);
  });

  it("rejects a length that doesn't match the buckets", () => {
    expect(() => parsePeaks(buildPeaksBuffer({ count: 101, decodedMs: 1011 }))).toThrow(/doesn't match/);
    expect(() => parsePeaks(buildPeaksBuffer({ count: 101, decodedMs: 990 }))).toThrow(/doesn't match/);
  });

  it("rejects a bad magic", () => {
    expect(() => parsePeaks(buildPeaksBuffer({ magic: "RIFF" }))).toThrow(PeaksError);
    expect(() => parsePeaks(buildPeaksBuffer({ magic: "RIFF" }))).toThrow(/isn't a peaks file/);
  });

  it("rejects an unknown version or sample format", () => {
    expect(() => parsePeaks(buildPeaksBuffer({ version: 2 }))).toThrow(/unknown version \(2\)/);
    expect(() => parsePeaks(buildPeaksBuffer({ version: 0 }))).toThrow(/unknown version/);
    expect(() => parsePeaks(buildPeaksBuffer({ sampleFormat: 2 }))).toThrow(/unknown sample format/);
  });

  it("rejects a zero bucket length", () => {
    expect(() => parsePeaks(buildPeaksBuffer({ count: 2, bucketMs: 0, decodedMs: 0 }))).toThrow(/bucket length/);
  });

  it("rejects a truncated header", () => {
    expect(() => parsePeaks(new ArrayBuffer(0))).toThrow(/too short/);
    expect(() => parsePeaks(withLength(buildPeaksBuffer({ count: 3 }), 15))).toThrow(/too short/);
  });

  it("rejects a truncated body", () => {
    const buf = buildPeaksBuffer({ count: 10 });
    expect(() => parsePeaks(withLength(buf, buf.byteLength - 4))).toThrow(/truncated \(52 of 56 bytes\)/);
    // A torn last pair (odd number of body bytes).
    expect(() => parsePeaks(withLength(buf, buf.byteLength - 1))).toThrow(/truncated/);
  });

  it("rejects bytes after the last bucket", () => {
    const buf = buildPeaksBuffer({ count: 10 });
    expect(() => parsePeaks(withLength(buf, buf.byteLength + 2))).toThrow(/2 bytes after the last bucket/);
  });

  it("rejects a count far beyond the data", () => {
    const buf = buildPeaksBuffer({ count: 2 });
    new DataView(buf).setUint32(8, 0xffffffff, true);
    expect(() => parsePeaks(buf)).toThrow(/truncated/);
  });
});
