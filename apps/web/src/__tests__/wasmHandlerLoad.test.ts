/**
 * The pure wasm-instantiation logic browserWasmWorker.ts runs: an fhr-wasm-1
 * module (FHR SPEC §7) hosted for real, the refusal of anything else (such as a
 * retired Go GOOS=js build), and the diff output's parsing.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { instantiateHandler, parseDiffOutput } from "../lib/wasmHandlerLoad";

const RAW_DIFF = JSON.stringify({
  format: "gltf-scene",
  changes: [{ path: "nodes/0", kind: "modified", label: "Cube" }],
});

describe("parseDiffOutput (same contract as the server runtime)", () => {
  it("wraps changes with the wire version and defaults format to the handler id", () => {
    expect(parseDiffOutput('{"changes":[]}', "gltf-scene")).toEqual({
      version: "1.0",
      format: "gltf-scene",
      changes: [],
    });
  });

  it("prefers the handler's own format name", () => {
    expect(parseDiffOutput(RAW_DIFF, "other").format).toBe("gltf-scene");
  });

  it("defaults missing changes to an empty list", () => {
    expect(parseDiffOutput("{}", "gltf-scene").changes).toEqual([]);
  });

  it("throws on unparseable output", () => {
    expect(() => parseDiffOutput("not json", "gltf-scene")).toThrow("unparseable");
  });

  it("throws on an error payload", () => {
    expect(() => parseDiffOutput('{"error":"boom"}', "gltf-scene")).toThrow("boom");
  });
});

// fhr-wasm-1 (FHR SPEC §7) for real: test-data/fhr-wasm-1/fixture.wasm is a
// small Rust handler (answers are fixed functions of input lengths; it writes
// to stderr and draws randomness through the sandboxed WASI).
describe("instantiateHandler with an fhr-wasm-1 module", () => {
  const fixture = readFileSync(new URL("../../../../test-data/fhr-wasm-1/fixture.wasm", import.meta.url));
  const bytes = () => fixture.buffer.slice(fixture.byteOffset, fixture.byteOffset + fixture.byteLength) as ArrayBuffer;
  const enc = (s: string) => new TextEncoder().encode(s);

  it("answers diff and info as JSON strings", async () => {
    const h = await instantiateHandler(bytes(), "fixture");
    expect(parseDiffOutput(h.diff(enc("abc"), enc("abcdef")), "fixture")).toEqual({
      version: "1.0",
      format: "fixture",
      changes: [{ path: "bytes", kind: "modified", label: "bytes", before: "3", after: "6" }],
    });
    expect(JSON.parse(h.info!())).toMatchObject({ id: "fixture", preview: "model/gltf-binary" });
  });

  it("previews with the bytes intact", async () => {
    const h = await instantiateHandler(bytes(), "fixture");
    const out = h.preview!(new Uint8Array([1, 2, 3]));
    expect(out.mediaType).toBe("model/gltf-binary");
    expect([...out.blob!]).toEqual([3, 2, 1]);
  });

  it("lets a crash surface as a wasm trap, which the worker flags so the module is dropped", async () => {
    const h = await instantiateHandler(bytes(), "fixture");
    expect(() => h.diff(enc("x"), enc("trap"))).toThrow(WebAssembly.RuntimeError);
  });
});

describe("instantiateHandler with anything else", () => {
  it("refuses a module that isn't fhr-wasm-1, such as a retired Go GOOS=js build", async () => {
    // A minimal module exporting only its memory, as "mem" the way Go's runtime
    // does: no fhr_alloc / fhr_free / fhr_call.
    const memoryOnly = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 0, 1, 7, 7, 1, 3, 109, 101, 109, 2, 0]);
    await expect(instantiateHandler(memoryOnly.buffer, "go-only")).rejects.toThrow(
      "wasm go-only: not an fhr-wasm-1 module",
    );
  });

  it("propagates a compile failure (bad wasm bytes)", async () => {
    await expect(instantiateHandler(new ArrayBuffer(8), "broken")).rejects.toThrow(WebAssembly.CompileError);
  });
});
