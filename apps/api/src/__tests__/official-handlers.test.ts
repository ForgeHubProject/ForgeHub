import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  officialHandlerId,
  officialWasmDiff,
  officialWasmDiffOutcome,
  __resetOfficialHandlers,
  type OfficialHandlerDeps,
} from "../fhr/official-handlers.js";
import { DEFAULT_HANDLER_MAX_BYTES } from "../fhr/limits.js";
import { WasmBusyError, WasmTimeoutError } from "../fhr/wasm-runtime.js";
import { __setManifestForTests, __resetManifest } from "../fhr/manifest.js";
import type { StructuredDiff } from "../fhr/structured-diff.js";

// A stubbed manifest so no test touches the network. The wasm URL ends with the
// canonical `forge-handler-<id>.wasm` name the wasm fetch is asserted against.
const MANIFEST = `
[formats]
".gltf" = { handler = "gltf-scene", build = "e520cc6" }
".glb"  = { handler = "gltf-scene", build = "e520cc6" }

[assets.handlers."gltf-scene"]
"wasm-fhr1" = "https://example.test/fhr/forge-handler-gltf-scene.fhr1.wasm"

[assets.renderers]
"gltf-scene" = "https://example.test/fhr/renderer-gltf-scene.js"
`;

const gltfExts = new Set([".gltf", ".glb"]);
const sampleDiff: StructuredDiff = { version: "1.0", format: "gltf-scene", changes: [{ path: "n", kind: "modified" }] };

function deps(over: Partial<OfficialHandlerDeps> = {}): OfficialHandlerDeps {
  return {
    fetchImpl: vi.fn(async () => new Response(new ArrayBuffer(8), { status: 200 })) as unknown as typeof fetch,
    instantiate: vi.fn(async () => ({ diff: async () => sampleDiff })),
    ...over,
  };
}

beforeEach(() => {
  __resetOfficialHandlers();
  __setManifestForTests(MANIFEST);
});
afterEach(() => __resetManifest());

describe("officialWasmDiffOutcome", () => {
  const throwing = (err: Error) =>
    deps({ instantiate: vi.fn(async () => ({ diff: async () => { throw err; } })) });

  it("says a side is too large, with its size and the limit, without loading the handler", async () => {
    const before = process.env["FORGEHUB_HANDLER_MAX_BYTES"];
    process.env["FORGEHUB_HANDLER_MAX_BYTES"] = "1000";
    try {
      const d = deps();
      const res = await officialWasmDiffOutcome("model.gltf", gltfExts, Buffer.alloc(10), Buffer.alloc(1001), d);
      expect(res).toEqual({ kind: "too-large", size: 1001, limit: 1000 });
      expect(d.instantiate).not.toHaveBeenCalled();
    } finally {
      if (before === undefined) delete process.env["FORGEHUB_HANDLER_MAX_BYTES"];
      else process.env["FORGEHUB_HANDLER_MAX_BYTES"] = before;
    }
  });

  it("says the handler timed out, and how long it was given", async () => {
    const d = throwing(new WasmTimeoutError("gltf-scene", 5000, "diff"));
    const res = await officialWasmDiffOutcome("model.gltf", gltfExts, Buffer.from("a"), Buffer.from("b"), d);
    expect(res).toEqual({ kind: "timed-out", timeoutMs: 5000 });
  });

  it("says the handler is busy when too much is waiting for it", async () => {
    const d = throwing(new WasmBusyError("gltf-scene"));
    const res = await officialWasmDiffOutcome("model.gltf", gltfExts, Buffer.from("a"), Buffer.from("b"), d);
    expect(res).toEqual({ kind: "busy" });
  });

  it("is unavailable when the handler refuses the input", async () => {
    const d = throwing(new Error("bad gltf"));
    const res = await officialWasmDiffOutcome("model.gltf", gltfExts, Buffer.from("a"), Buffer.from("b"), d);
    expect(res).toEqual({ kind: "unavailable" });
  });
});

describe("officialHandlerId", () => {
  it("maps official glTF extensions, case-insensitively", async () => {
    expect(await officialHandlerId(".gltf")).toBe("gltf-scene");
    expect(await officialHandlerId(".GLB")).toBe("gltf-scene");
  });
  it("returns null for anything not in the official set", async () => {
    expect(await officialHandlerId(".png")).toBeNull();
    expect(await officialHandlerId(".step")).toBeNull();
  });
});

describe("officialWasmDiff", () => {
  it("computes via the official wasm handler when everything resolves", async () => {
    const d = deps();
    const res = await officialWasmDiff("scene/model.gltf", gltfExts, Buffer.from("a"), Buffer.from("b"), d);
    expect(res).toEqual({ diff: sampleDiff, handlerId: "gltf-scene" });
    // fetched the official wasm asset from the manifest, not a community source
    expect(d.fetchImpl).toHaveBeenCalledWith(expect.stringContaining("/forge-handler-gltf-scene.fhr1.wasm"));
  });

  it("returns null (→ 503, no fallback) when the extension is not opted in", async () => {
    const res = await officialWasmDiff("model.gltf", new Set([".txt"]), Buffer.from("a"), Buffer.from("b"), deps());
    expect(res).toBeNull();
  });

  it("returns null for a non-official extension", async () => {
    const res = await officialWasmDiff("model.step", new Set([".step"]), Buffer.from("a"), Buffer.from("b"), deps());
    expect(res).toBeNull();
  });

  it("skips wasm for blobs over the handler limit (DoS guard)", async () => {
    const big = Buffer.alloc(DEFAULT_HANDLER_MAX_BYTES + 1);
    const d = deps();
    const res = await officialWasmDiff("model.gltf", gltfExts, big, Buffer.from("b"), d);
    expect(res).toBeNull();
    expect(d.instantiate).not.toHaveBeenCalled();
  });

  it("returns null when the official wasm asset is missing", async () => {
    const d = deps({ fetchImpl: vi.fn(async () => new Response("nope", { status: 404 })) as unknown as typeof fetch });
    const res = await officialWasmDiff("model.gltf", gltfExts, Buffer.from("a"), Buffer.from("b"), d);
    expect(res).toBeNull();
  });

  it("returns null (no fallback) when the wasm handler throws on the input", async () => {
    const d = deps({ instantiate: vi.fn(async () => ({ diff: async () => { throw new Error("bad gltf"); } })) });
    const res = await officialWasmDiff("model.gltf", gltfExts, Buffer.from("a"), Buffer.from("b"), d);
    expect(res).toBeNull();
  });

  it("memoizes the handler instance across calls", async () => {
    const d = deps();
    await officialWasmDiff("a.gltf", gltfExts, Buffer.from("a"), Buffer.from("b"), d);
    await officialWasmDiff("b.gltf", gltfExts, Buffer.from("c"), Buffer.from("d"), d);
    expect(d.instantiate).toHaveBeenCalledTimes(1);
  });

  it("loads the new build when the manifest names one, and retires the old instance", async () => {
    // FHR republishes the wasm at the SAME URL; only the manifest's build says
    // it changed. Keyed by handler id alone, the first build ran until restart.
    const retired: string[] = [];
    let loads = 0;
    const d = deps({
      instantiate: vi.fn(async () => {
        const name = `build-${++loads}`;
        return {
          diff: async () => ({ ...sampleDiff, changes: [{ path: name, kind: "modified" as const }] }),
          retire: () => retired.push(name),
        };
      }),
    });

    const before = await officialWasmDiff("a.gltf", gltfExts, Buffer.from("a"), Buffer.from("b"), d);
    expect(before?.diff.changes[0]?.path).toBe("build-1");

    __setManifestForTests(MANIFEST.replaceAll('build = "e520cc6"', 'build = "6b5162d"'));
    const after = await officialWasmDiff("a.gltf", gltfExts, Buffer.from("a"), Buffer.from("b"), d);
    expect(after?.diff.changes[0]?.path).toBe("build-2");
    expect(d.fetchImpl).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(retired).toEqual(["build-1"]));

    // Same build again: the new instance is reused, nothing else retires.
    await officialWasmDiff("b.gltf", gltfExts, Buffer.from("c"), Buffer.from("d"), d);
    expect(d.instantiate).toHaveBeenCalledTimes(2);
    expect(retired).toEqual(["build-1"]);
  });
});
