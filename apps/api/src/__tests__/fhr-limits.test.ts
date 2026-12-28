import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BROWSER_MAX_BYTES, DEFAULT_HANDLER_MAX_BYTES, browserMaxBytesFor, fileMaxBytes, formatSize, handlerMaxBytes, handlerMaxBytesFor,
} from "../fhr/limits.js";
import { __resetManifest, __setManifestForTests, parseManifest } from "../fhr/manifest.js";

const ENV = "FORGEHUB_HANDLER_MAX_BYTES";
const before = process.env[ENV];
afterEach(() => {
  if (before === undefined) delete process.env[ENV];
  else process.env[ENV] = before;
  vi.restoreAllMocks();
  __resetManifest();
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

const MiB = 1024 * 1024;
const MANIFEST = `
[formats]
".png"  = { handler = "png", build = "b1" }
".json" = { handler = "json", build = "b1" }
".glb"  = { handler = "gltf-scene", build = "b1" }

[limits]
"png"  = { max-bytes = ${128 * MiB} }
"json" = { max-bytes = ${4 * MiB} }
"bad"  = { max-bytes = -1 }
"text" = { max-bytes = "4 MiB" }
`;

describe("per-handler limits from the manifest (FHR#74)", () => {
  it("reads [limits], ignoring a figure that isn't a whole number of bytes above 0", () => {
    const m = parseManifest(MANIFEST);
    expect([...m.maxBytes]).toEqual([["png", 128 * MiB], ["json", 4 * MiB]]);
    expect(parseManifest('[formats]\n".glb" = { handler = "gltf-scene" }\n').maxBytes.size).toBe(0);
  });

  it("gives each handler its manifest figure, and one with none the server's limit", async () => {
    delete process.env[ENV];
    __setManifestForTests(MANIFEST);
    expect(await handlerMaxBytesFor("png")).toBe(128 * MiB);
    expect(await handlerMaxBytesFor("json")).toBe(4 * MiB);
    expect(await handlerMaxBytesFor("gltf-scene")).toBe(32 * MiB);
    expect(await handlerMaxBytesFor(null)).toBe(32 * MiB);
    expect(await fileMaxBytes("data/big.JSON")).toBe(4 * MiB);
    expect(await fileMaxBytes("art/photo.png")).toBe(128 * MiB);
    expect(await fileMaxBytes("README")).toBe(32 * MiB);
  });

  it("scales every figure by the server's own setting", async () => {
    __setManifestForTests(MANIFEST);
    process.env[ENV] = String(16 * MiB);
    expect(await handlerMaxBytesFor("png")).toBe(64 * MiB);
    expect(await handlerMaxBytesFor("json")).toBe(2 * MiB);
    expect(await handlerMaxBytesFor("gltf-scene")).toBe(16 * MiB);
  });

  it("falls back to the server's limit when the manifest can't be had", async () => {
    __resetManifest();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 503 })));
    try {
      expect(await handlerMaxBytesFor("json")).toBe(DEFAULT_HANDLER_MAX_BYTES);
      expect(await fileMaxBytes("a.json")).toBe(DEFAULT_HANDLER_MAX_BYTES);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("gives the browser tier 100 MiB, or proportionally less to a handler the manifest gives less", async () => {
    __setManifestForTests(MANIFEST);
    expect(await browserMaxBytesFor("png")).toBe(BROWSER_MAX_BYTES);
    expect(await browserMaxBytesFor("gltf-scene")).toBe(BROWSER_MAX_BYTES);
    expect(await browserMaxBytesFor("json")).toBe(12.5 * MiB);
  });
});
