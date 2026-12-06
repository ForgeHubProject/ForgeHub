import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_HANDLER_MAX_BYTES, formatSize, handlerMaxBytes } from "../fhr/limits.js";

const ENV = "FORGEHUB_HANDLER_MAX_BYTES";
const before = process.env[ENV];
afterEach(() => {
  if (before === undefined) delete process.env[ENV];
  else process.env[ENV] = before;
  vi.restoreAllMocks();
});

describe("handlerMaxBytes (FHR#74)", () => {
  it("is 32 MiB unless the server sets another", () => {
    delete process.env[ENV];
    expect(handlerMaxBytes()).toBe(32 * 1024 * 1024);
    expect(DEFAULT_HANDLER_MAX_BYTES).toBe(32 * 1024 * 1024);
    process.env[ENV] = "  ";
    expect(handlerMaxBytes()).toBe(DEFAULT_HANDLER_MAX_BYTES);
  });

  it("follows FORGEHUB_HANDLER_MAX_BYTES, read on every call", () => {
    process.env[ENV] = String(100 * 1024 * 1024);
    expect(handlerMaxBytes()).toBe(100 * 1024 * 1024);
    process.env[ENV] = "1";
    expect(handlerMaxBytes()).toBe(1);
  });

  it("ignores a value that isn't a whole number above 0, and says so", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const bad of ["0", "-5", "32MB", "1.5", "NaN"]) {
      process.env[ENV] = bad;
      expect(handlerMaxBytes()).toBe(DEFAULT_HANDLER_MAX_BYTES);
    }
    expect(warn).toHaveBeenCalled();
    expect(String(warn.mock.calls[0]![0])).toContain(ENV);
  });
});

describe("formatSize", () => {
  it("reads as a person writes a size", () => {
    expect(formatSize(512)).toBe("512 bytes");
    expect(formatSize(1024)).toBe("1 KB");
    expect(formatSize(32 * 1024 * 1024)).toBe("32 MB");
    expect(formatSize(1.5 * 1024 * 1024)).toBe("1.5 MB");
    expect(formatSize(3 * 1024 ** 3)).toBe("3 GB");
  });
});
