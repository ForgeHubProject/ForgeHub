import { handlerWasmFhr1Url } from "./manifest.js";

// Where an official handler's wasm build lives: its fhr-wasm-1 module (FHR
// SPEC §7), the contract any language implements. Both the server's own runner
// (official-handlers.ts) and the browser's copy (routes/handler-wasm.ts) ask
// here, so they always run the same build.
//
// FHR_WASM_BASE is the self-hosting override: the module follows the release
// layout under it.

/** A handler's fhr-wasm-1 module URL, or null when it has none. */
export async function wasmModuleUrl(handlerId: string): Promise<string | null> {
  const base = process.env["FHR_WASM_BASE"];
  if (base) return `${base}/forge-handler-${handlerId}.fhr1.wasm`;
  return handlerWasmFhr1Url(handlerId);
}

/** Download a module; null when it isn't there (or the fetch fails). */
export async function fetchModule(url: string, fetchImpl: typeof fetch): Promise<Buffer | null> {
  try {
    const res = await fetchImpl(url);
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  } catch {
    return null;
  }
}
