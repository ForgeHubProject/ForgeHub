import { describe, it, expect } from "vitest";
import { ifRangeHolds, parseRange } from "../http-range.js";

describe("parseRange", () => {
  it("reads one range, and leaves the rest to a whole answer", () => {
    expect(parseRange(undefined, 100)).toBeNull();
    expect(parseRange("bytes=0-0", 100)).toEqual({ start: 0, end: 0 });
    expect(parseRange("bytes=90-200", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-500", 100)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=0-1,5-6", 100)).toBeNull();
    expect(parseRange("items=0-1", 100)).toBeNull();
    expect(parseRange("bytes=100-", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=9-3", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", 100)).toBe("unsatisfiable");
  });

  it("finds nothing to serve in an empty file", () => {
    expect(parseRange("bytes=0-", 0)).toBe("unsatisfiable");
    expect(parseRange("bytes=-5", 0)).toBe("unsatisfiable");
  });
});

describe("ifRangeHolds", () => {
  const etag = '"3f786850e387550fdab836ed7e6dc881de23001b"';

  it("lets a range through with no If-Range, or with the file's own ETag", () => {
    expect(ifRangeHolds(undefined, etag)).toBe(true);
    expect(ifRangeHolds(etag, etag)).toBe(true);
    expect(ifRangeHolds(` ${etag} `, etag)).toBe(true);
  });

  it("asks for the whole file when the ETag is another one, weak, or a date", () => {
    expect(ifRangeHolds('"0000000000000000000000000000000000000000"', etag)).toBe(false);
    expect(ifRangeHolds(`W/${etag}`, etag)).toBe(false);
    expect(ifRangeHolds("Wed, 21 Oct 2026 07:28:00 GMT", etag)).toBe(false);
    expect(ifRangeHolds("", etag)).toBe(false);
  });
});
