import type { DiffChange } from "../types";
import { HandlerError, instantiateFhr1, isFhr1 } from "./fhrWasm1";

// The pure wasm-instantiation logic shared by both places it can run: directly
// (tests, and previously the main thread) and inside browserWasmWorker.ts
// (issue #177 — the worker port). Nothing here knows about Worker/postMessage.
// The /handlers proxy serves the handler's fhr-wasm-1 module (FHR SPEC §7, any
// language; fhrWasm1.ts hosts it). FHR's older Go-only GOOS=js builds are
// retired (FHR#126): one is refused here, as the API's wasm-worker.cjs refuses
// it server-side.

/** The structured diff a wasm handler produces — same wire shape the server returns. */
export type BrowserStructuredDiff = { version: string; format: string; changes: DiffChange[] };

/** What a handler's optional preview call answers (FHR SPEC §7). */
export type WasmPreviewResult = { mediaType?: string; blob?: Uint8Array; error?: string };

/**
 * A loaded handler: bytes in, raw JSON string out — plus, on handlers that
 * declare one, `preview`, which answers an object carrying the bytes.
 */
export type BrowserWasmHandler = {
  diff(base: Uint8Array, head: Uint8Array): string;
  info?(): string;
  preview?(blob: Uint8Array): WasmPreviewResult;
};

/** The handler's preview media type, or null when it has no preview call. */
export function previewTypeOf(handler: BrowserWasmHandler): string | null {
  if (typeof handler.preview !== "function") return null;
  try {
    return (JSON.parse(handler.info?.() ?? "{}") as { preview?: string }).preview ?? null;
  } catch {
    return null;
  }
}

/**
 * Instantiate an fhr-wasm-1 module (FHR SPEC §7) as a BrowserWasmHandler:
 * JSON-string answers, {"error": …} for a refusal. Rejects anything else.
 */
export async function instantiateHandler(bytes: ArrayBuffer, handlerId: string): Promise<BrowserWasmHandler> {
  const module = await WebAssembly.compile(bytes);
  if (!isFhr1(module)) throw new Error(`wasm ${handlerId}: not an fhr-wasm-1 module (FHR SPEC §7)`);
  const call = await instantiateFhr1(module, (line) => console.warn(`[wasm ${handlerId}] ${line}`));
  const json = (fn: () => unknown): string => {
    try {
      return JSON.stringify(fn());
    } catch (e) {
      if (e instanceof HandlerError) return JSON.stringify({ error: e.message });
      throw e;
    }
  };
  const handler: BrowserWasmHandler = {
    diff: (base, head) => json(() => call("diff", [base, head]).result),
    info: () => json(() => call("info").result),
  };
  // Only a handler that declares a preview gets the call.
  if ((JSON.parse(handler.info!()) as { preview?: string }).preview) {
    handler.preview = (blob) => {
      try {
        const { result, blobs } = call("preview", [blob]);
        return { mediaType: (result as { mediaType?: string } | undefined)?.mediaType, blob: blobs[0] };
      } catch (e) {
        if (e instanceof HandlerError) return { error: e.message };
        throw e;
      }
    };
  }
  return handler;
}

/** Parse a wasm handler's JSON diff output — same contract as the server runtime. */
export function parseDiffOutput(raw: string, handlerId: string): BrowserStructuredDiff {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`wasm ${handlerId}: unparseable diff output`);
  }
  const obj = parsed as { error?: string; format?: string; changes?: DiffChange[] };
  if (obj.error) throw new Error(`wasm ${handlerId}: ${obj.error}`);
  return { version: "1.0", format: obj.format ?? handlerId, changes: obj.changes ?? [] };
}
