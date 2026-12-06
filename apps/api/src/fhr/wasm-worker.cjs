"use strict";
// Worker that runs one official FHR wasm handler, isolated from the API's main
// event loop (SPEC-RENDERING §7d hardening). A synchronous wasm call can't be
// interrupted from JS, so it runs here where a hang blocks only this worker —
// which the main thread terminates on timeout. Plain CJS so it runs directly
// under both tsx (dev) and node (prod) with no TypeScript loader in the worker.
//
// The module is an fhr-wasm-1 handler (FHR SPEC §7), the contract any language
// implements, hosted by fhr-wasm1.cjs with a sandboxed WASI. FHR's older
// Go-only GOOS=js builds are retired (FHR#126): one is refused at start.
const { parentPort, workerData } = require("node:worker_threads");
const { isFhr1, instantiateFhr1, HandlerError } = require("./fhr-wasm1.cjs");

/** An fhr-wasm-1 module, wrapped as the calls the message handling below makes. */
async function fhr1Api(module) {
  const call = await instantiateFhr1(module, (line) => parentPort.postMessage({ type: "log", line }));
  // JSON-string answers, {"error": …} for a refusal.
  const json = (fn) => {
    try {
      return JSON.stringify(fn());
    } catch (e) {
      if (e instanceof HandlerError) return JSON.stringify({ error: e.message });
      throw e;
    }
  };
  // Object answers carrying a file: {…, blob} or {error}.
  const withBlob = (fn) => {
    try {
      const { result, blobs } = fn();
      return { ...(result || {}), blob: blobs[0] };
    } catch (e) {
      if (e instanceof HandlerError) return { error: e.message };
      throw e;
    }
  };
  return {
    memoryBytes: call.memoryBytes,
    info: () => json(() => call("info").result),
    diff: (base, head) => json(() => call("diff", [base, head]).result),
    // The merged blob comes back raw (no base64), beside the conflicts JSON.
    merge: (base, ours, theirs) => {
      try {
        const { result, blobs } = call("merge", [base, ours, theirs]);
        return { raw: JSON.stringify(result || {}), bytes: blobs[0] };
      } catch (e) {
        if (e instanceof HandlerError) return { raw: JSON.stringify({ error: e.message }) };
        throw e;
      }
    },
    preview: (blob) => withBlob(() => call("preview", [blob])),
    import: (blob) => withBlob(() => call("import", [blob])),
    export: (blob, format) => withBlob(() => call("export", [blob], format ? { format } : {})),
  };
}

/** Post the bytes without copying them: a preview or a merge can be as large as the model. */
function postBytes(msg, bytes) {
  // A view into a larger buffer can't be transferred alone; copy it out first.
  const own = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
  parentPort.postMessage({ ...msg, bytes: own }, [own.buffer]);
}

/**
 * The handler's memory after a call. A wasm module's memory never shrinks, so
 * one large file leaves it at that size; the runtime reads this to decide
 * whether to replace the worker and give the memory back.
 */
function memoryOf(api) {
  try {
    return api && typeof api.memoryBytes === "function" ? api.memoryBytes() : undefined;
  } catch {
    return undefined;
  }
}

(async () => {
  try {
    const { bytes } = workerData;
    const module = await WebAssembly.compile(bytes);
    if (!isFhr1(module)) throw new Error("not an fhr-wasm-1 module (FHR SPEC §7)");
    const api = await fhr1Api(module);

    // Whether the handler says it can merge (its `info` capabilities, FHR
    // SPEC §7). A build that predates the declaration says nothing, which is
    // not a yes: the merge path treats it as unable to merge.
    let semanticMerge = false;
    // The optional preview call (FHR SPEC §7): present only on handlers that
    // declare one, and its media type is the handler's own `info` answer.
    let previewType = null;
    // The optional import/export calls (FHR SPEC §7): the 3D family's
    // transcoding through glTF. Offered only when the build has the call AND
    // declares it, so neither a stale declaration nor a stray function makes
    // a handler look able to convert.
    let canImport = false;
    let canExport = false;
    let formats = [];
    try {
      const info = JSON.parse(api.info());
      semanticMerge = info.capabilities?.semanticMerge === true;
      if (typeof api.preview === "function") previewType = info.preview || null;
      canImport = typeof api.import === "function" && info.capabilities?.import === true;
      canExport = typeof api.export === "function" && info.capabilities?.export === true;
      formats = Array.isArray(info.formats) ? info.formats : [];
    } catch {
      semanticMerge = false;
      previewType = null;
      canImport = false;
      canExport = false;
      formats = [];
    }

    parentPort.on("message", (msg) => {
      if (!msg) return;
      try {
        if (msg.type === "diff") {
          // Uint8Arrays in, JSON string out.
          const raw = api.diff(msg.base, msg.head);
          parentPort.postMessage({ type: "result", id: msg.id, memoryBytes: memoryOf(api), raw });
        } else if (msg.type === "merge") {
          const { raw, bytes } = api.merge(msg.base, msg.ours, msg.theirs);
          if (bytes) postBytes({ type: "result", id: msg.id, memoryBytes: memoryOf(api), raw }, bytes);
          else parentPort.postMessage({ type: "result", id: msg.id, memoryBytes: memoryOf(api), raw });
        } else if (msg.type === "preview") {
          if (!previewType) throw new Error("handler has no preview");
          // Uint8Array in; {mediaType, blob: Uint8Array} or {error} out.
          const out = api.preview(msg.blob);
          if (out.error) throw new Error(out.error);
          postBytes({ type: "result", id: msg.id, memoryBytes: memoryOf(api), mediaType: out.mediaType }, out.blob);
        } else if (msg.type === "import") {
          if (!canImport) throw new Error("handler cannot import");
          // Uint8Array in; {mediaType, blob: Uint8Array (a GLB)} or {error} out.
          const out = api.import(msg.blob);
          if (out.error) throw new Error(out.error);
          postBytes({ type: "result", id: msg.id, memoryBytes: memoryOf(api), mediaType: out.mediaType }, out.blob);
        } else if (msg.type === "export") {
          if (!canExport) throw new Error("handler cannot export");
          // A GLB Uint8Array and the target extension in; {blob: Uint8Array} or {error} out.
          const out = api.export(msg.blob, msg.format);
          if (out.error) throw new Error(out.error);
          postBytes({ type: "result", id: msg.id, memoryBytes: memoryOf(api) }, out.blob);
        }
      } catch (e) {
        // A trap means the module crashed mid-call and its memory is in an
        // unknown state: say so, and the runtime drops this worker, so the
        // next call starts a fresh instance.
        const crashed = e instanceof WebAssembly.RuntimeError;
        parentPort.postMessage({ type: "result", id: msg.id, memoryBytes: memoryOf(api), error: String((e && e.message) || e), crashed });
      }
    });

    parentPort.postMessage({ type: "ready", semanticMerge, previewType, canImport, canExport, formats });
  } catch (e) {
    parentPort.postMessage({ type: "init-error", error: String((e && e.message) || e) });
  }
})();
