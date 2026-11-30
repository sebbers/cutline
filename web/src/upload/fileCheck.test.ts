import { describe, expect, it } from "vitest";

import { MAX_UPLOAD_BYTES, checkFile, extensionOf, formatBytes } from "./fileCheck";

describe("checkFile", () => {
  it("accepts the supported types by mime", () => {
    for (const [name, type] of [
      ["a.mp4", "video/mp4"],
      ["a.mov", "video/quicktime"],
      ["a.m4a", "audio/x-m4a"],
      ["a.mp3", "audio/mpeg"],
      ["a.wav", "audio/wav"],
    ] as const) {
      expect(checkFile({ name, type, size: 10 })).toEqual({ ok: true, mime: type });
    }
  });

  it("falls back to the extension when the browser gives no usable type", () => {
    expect(checkFile({ name: "Memo.M4A", type: "", size: 10 })).toEqual({ ok: true, mime: "audio/mp4" });
    expect(checkFile({ name: "clip.mov", type: "application/octet-stream", size: 10 })).toEqual({
      ok: true,
      mime: "video/quicktime",
    });
  });

  it("rejects other types", () => {
    expect(checkFile({ name: "notes.pdf", type: "application/pdf", size: 10 }).ok).toBe(false);
    expect(checkFile({ name: "song.flac", type: "audio/flac", size: 10 }).ok).toBe(false);
  });

  it("rejects empty and oversized files, and accepts exactly the limit", () => {
    expect(checkFile({ name: "a.mp3", type: "audio/mpeg", size: 0 }).ok).toBe(false);
    expect(checkFile({ name: "a.mp3", type: "audio/mpeg", size: MAX_UPLOAD_BYTES }).ok).toBe(true);
    expect(checkFile({ name: "a.mp3", type: "audio/mpeg", size: MAX_UPLOAD_BYTES + 1 }).ok).toBe(false);
  });
});

describe("helpers", () => {
  it("extensionOf", () => {
    expect(extensionOf("a.b.MP4")).toBe("mp4");
    expect(extensionOf("noext")).toBe("");
  });

  it("formatBytes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2 KB");
    expect(formatBytes(3.5 * 1024 * 1024)).toBe("3.5 MB");
    expect(formatBytes(500 * 1024 * 1024)).toBe("500 MB");
  });
});
