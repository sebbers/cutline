import { describe, expect, it } from "vitest";

import { safePath } from "./returnTo";

const ORIGIN = "https://cutline.test";
const check = (path: string | null | undefined) => safePath(path, ORIGIN);

describe("safePath", () => {
  it("keeps same-origin paths with their query and hash", () => {
    expect(check("/")).toBe("/");
    expect(check("/projects/1")).toBe("/projects/1");
    expect(check("/projects/1?tab=a#x")).toBe("/projects/1?tab=a#x");
    expect(check("/a/../projects/2")).toBe("/projects/2");
  });

  it.each([
    null,
    undefined,
    "",
    "projects/1",
    "//evil.example",
    "///evil.example",
    "/\\evil.example",
    "\\\\evil.example",
    "/\t/evil.example",
    "/\n/evil.example",
    "/\r/evil.example",
    "/\u0000/evil.example",
    "/ /evil.example\u007f",
    "https://evil.example",
    "javascript:alert(1)",
    "/javascript:alert(1)\\",
    "%2F%2Fevil.example",
    "/%2F%2Fevil.example",
    "/%2fevil.example/..",
    "/%5Cevil.example",
    "/%09/evil.example",
    "/%0A/evil.example",
    "/%E0%A4%A",
  ])("refuses %j", (input) => {
    expect(check(input)).toBe("/");
  });

  it("never returns anything that leaves the origin", () => {
    for (const input of ["/x", "/@evil.example", "/.evil.example", "/;evil.example"]) {
      expect(new URL(check(input), ORIGIN).origin).toBe(ORIGIN);
    }
  });
});
