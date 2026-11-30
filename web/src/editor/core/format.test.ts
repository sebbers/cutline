import { describe, expect, it } from "vitest";

import { formatSeconds, formatTime } from "./format";

describe("formatTime", () => {
  it("rounds down to the second, with hours from an hour", () => {
    expect(formatTime(0)).toBe("0:00");
    expect(formatTime(999)).toBe("0:00");
    expect(formatTime(61_999)).toBe("1:01");
    expect(formatTime(3_723_000)).toBe("1:02:03");
    expect(formatTime(-500)).toBe("0:00");
  });

  it("adds tenths, rounded down to the tenth", () => {
    expect(formatTime(0, { tenths: true })).toBe("0:00.0");
    expect(formatTime(61_500, { tenths: true })).toBe("1:01.5");
    expect(formatTime(61_599.9, { tenths: true })).toBe("1:01.5");
    expect(formatTime(59_999, { tenths: true })).toBe("0:59.9");
    expect(formatTime(3_723_400, { tenths: true })).toBe("1:02:03.4");
    expect(formatTime(-1, { tenths: true })).toBe("0:00.0");
    expect(formatTime(61_500, { tenths: false })).toBe("1:01");
  });
});

describe("formatSeconds", () => {
  it("gives one decimal", () => {
    expect(formatSeconds(2_449)).toBe("2.4 s");
  });
});
