import { describe, expect, it } from "vitest";

import { buildPeaksBuffer } from "../testing/peaks";
import { parsePeaks } from "./peaks";
import { buildPyramid, rangeMinMax, type Pyramid } from "./pyramid";

/** A seeded PRNG (mulberry32), so failures reproduce. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomPyramid(count: number, seed: number): Pyramid {
  const r = rng(seed);
  const buf = buildPeaksBuffer({
    count,
    bucket: () => {
      const a = Math.floor(r() * 65536) - 32768;
      const b = Math.floor(r() * 65536) - 32768;
      return [Math.min(a, b), Math.max(a, b)];
    },
  });
  return buildPyramid(parsePeaks(buf));
}

function bruteMinMax(pairs: Int16Array, from: number, to: number): [number, number] {
  let min = 32767;
  let max = -32768;
  for (let i = from; i < to; i += 1) {
    min = Math.min(min, pairs[2 * i] as number);
    max = Math.max(max, pairs[2 * i + 1] as number);
  }
  return [min, max];
}

describe("buildPyramid", () => {
  it("keeps the file's pairs as level 0 (no copy)", () => {
    const peaks = parsePeaks(buildPeaksBuffer({ count: 10 }));
    expect(buildPyramid(peaks).levels[0]).toBe(peaks.pairs);
  });

  it.each([1, 2, 3, 7, 8, 9, 100, 1023, 1025])("halves down to one pair (%i buckets)", (count) => {
    const p = randomPyramid(count, count);
    let n = count;
    for (const level of p.levels) {
      expect(level.length).toBe(2 * n);
      n = Math.ceil(n / 2);
    }
    expect(p.levels[p.levels.length - 1]?.length).toBe(2);
  });

  it("has an empty level 0 and nothing else for no buckets", () => {
    const p = buildPyramid(parsePeaks(buildPeaksBuffer({ count: 0, decodedMs: 0 })));
    expect(p.levels.length).toBe(1);
    expect(rangeMinMax(p, 0, 10, [0, 0])).toBe(false);
  });

  it.each([1, 2, 5, 64, 333, 1000, 4097])("matches brute force at every level (%i buckets)", (count) => {
    const p = randomPyramid(count, 7 * count + 1);
    const pairs = p.levels[0] as Int16Array;
    p.levels.forEach((level, k) => {
      const size = 2 ** k;
      for (let j = 0; j < level.length / 2; j += 1) {
        const [min, max] = bruteMinMax(pairs, j * size, Math.min(count, (j + 1) * size));
        expect([level[2 * j], level[2 * j + 1]]).toEqual([min, max]);
      }
    });
  });
});

describe("rangeMinMax", () => {
  it("matches brute force on random ranges", () => {
    const count = 5003;
    const p = randomPyramid(count, 42);
    const pairs = p.levels[0] as Int16Array;
    const r = rng(9);
    const out = new Int16Array(2);
    for (let t = 0; t < 2000; t += 1) {
      const a = Math.floor(r() * count);
      const b = a + 1 + Math.floor(r() * (count - a));
      expect(rangeMinMax(p, a, b, out)).toBe(true);
      expect([out[0], out[1]]).toEqual(bruteMinMax(pairs, a, b));
    }
  });

  it("clamps to the file and rejects empty ranges", () => {
    const p = randomPyramid(10, 3);
    const pairs = p.levels[0] as Int16Array;
    const out = [0, 0];
    expect(rangeMinMax(p, -5, 100, out)).toBe(true);
    expect(out).toEqual(bruteMinMax(pairs, 0, 10));
    expect(rangeMinMax(p, 4, 4, out)).toBe(false);
    expect(rangeMinMax(p, 10, 20, out)).toBe(false);
    expect(rangeMinMax(p, 6, 3, out)).toBe(false);
  });

  it("covers fractional bounds outward", () => {
    const p = randomPyramid(10, 4);
    const out = [0, 0];
    rangeMinMax(p, 2.5, 4.2, out);
    expect(out).toEqual(bruteMinMax(p.levels[0] as Int16Array, 2, 5));
  });
});
