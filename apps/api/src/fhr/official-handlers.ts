import { extname } from "node:path";
import type { StructuredDiff } from "../handlers/types.js";
import {
  instantiateWasmHandler,
  WasmBusyError,
  WasmTimeoutError,
  type WasmConflict,
  type WasmHandler,
} from "./wasm-runtime.js";
import { formatSize, handlerMaxBytes } from "./limits.js";
import { handlerBuild, officialFormats } from "./manifest.js";
import { fetchCandidate, wasmCandidates, type WasmCandidate } from "./wasm-assets.js";

// Official FHR format→handler resolution. The manifest (manifest.ts) is the
// single source of truth: this module holds NO hardcoded extension or handler
// knowledge. The server runs a handler ONLY when the manifest maps the file's
// extension to it — it never consults a repo's `.forge/handlers` source URLs or
// a machine's `~/.forge/sources.list`. Running a community handler a repo
// points at would be executing untrusted code on the server on behalf of every
// viewer — so ForgeHub is "forge as a client," pinned to the official registry.

// How large a file a handler is given is limits.ts's handlerMaxBytes(): the
// same number the routes read blobs up to, so a file over it is refused once,
// with its size, and never read only to be turned away here.

/** The official handler id for an extension, or null. Manifest-driven. */
export async function officialHandlerId(ext: string): Promise<string | null> {
  return (await officialFormats()).get(ext.toLowerCase()) ?? null;
}

export type OfficialHandlerDeps = {
  instantiate: typeof instantiateWasmHandler;
  fetchImpl: typeof fetch;
};

const defaultDeps: OfficialHandlerDeps = {
  instantiate: instantiateWasmHandler,
  fetchImpl: (...args: Parameters<typeof fetch>) => fetch(...args),
};

// One instance per handler, stamped with the manifest build it was loaded for.
// FHR republishes a rolling release at the same wasm URL, so the build is what
// tells a new handler from the old one: when the manifest names a new build the
// next call loads it and the old instance retires. Keyed by handler id alone,
// the server ran the first build it ever loaded until the process restarted.
// A test-installed handler answers for whatever build the manifest names.
const ANY_BUILD = Symbol("any build");
type InstanceEntry = { build: string | null | typeof ANY_BUILD; handler: Promise<WasmHandler | null> };
const instanceCache = new Map<string, InstanceEntry>();

/** Test hook: drop memoized handler instances. */
export function __resetOfficialHandlers(): void {
  instanceCache.clear();
}

/**
 * Test hook: stand a handler in for the official build of `handlerId`, so the
 * merge path can be exercised without fetching a wasm release. The manifest
 * must still map an extension to the id (and give it a wasm URL).
 */
export function __setOfficialHandlerForTests(handlerId: string, handler: WasmHandler): void {
  instanceCache.set(handlerId, { build: ANY_BUILD, handler: Promise.resolve(handler) });
}

function loadWasmHandler(
  handlerId: string,
  candidates: WasmCandidate[],
  build: string | null,
  deps: OfficialHandlerDeps,
): Promise<WasmHandler | null> {
  const cached = instanceCache.get(handlerId);
  if (cached && (cached.build === build || cached.build === ANY_BUILD)) return cached.handler;

  // The manifest moved on: the old build finishes what it is running, then stops.
  cached?.handler.then((h) => h?.retire?.()).catch(() => {});

  // The first build that downloads and starts: the fhr-wasm-1 module, else the
  // Go build (wasm-assets.ts). A module that will not start falls through too.
  const handler = (async () => {
    let lastError: unknown = null;
    for (const candidate of candidates) {
      const bytes = await fetchCandidate(candidate, deps.fetchImpl);
      if (!bytes) continue;
      try {
        return await deps.instantiate(bytes, handlerId);
      } catch (e) {
        lastError = e;
      }
    }
    if (lastError) throw lastError;
    return null;
  })();
  const entry: InstanceEntry = { build, handler };
  instanceCache.set(handlerId, entry);
  // Don't memoize failures — allow a later retry after a transient error. Only
  // this entry's own failure clears it, never a newer build's entry.
  const forget = () => {
    if (instanceCache.get(handlerId) === entry) instanceCache.delete(handlerId);
  };
  handler.then((h) => { if (!h) forget(); }).catch(forget);
  return handler;
}

export type OfficialDiffResult = {
  diff: StructuredDiff;
  handlerId: string;
  /** The handler's preview media type, when it has one (FHR SPEC §7). */
  preview?: string;
};

/**
 * Resolve and load the official wasm handler for a file, or null when none can
 * run: not official, not opted in (when `activeExts` is given — viewing is not
 * scoped to opted-in formats, diffing and merging are), the manifest or the
 * wasm build unreachable, or the build refusing to start.
 */
async function officialHandlerFor(
  filePath: string,
  activeExts: Set<string> | null,
  deps: OfficialHandlerDeps,
): Promise<{ handlerId: string; handler: WasmHandler } | null> {
  const ext = extname(filePath).toLowerCase();
  if (activeExts && !activeExts.has(ext)) return null;

  let handlerId: string | null;
  let candidates: WasmCandidate[];
  let build: string | null;
  try {
    handlerId = await officialHandlerId(ext);
    if (!handlerId) return null;
    candidates = await wasmCandidates(handlerId);
    build = await handlerBuild(handlerId);
  } catch {
    // Manifest unreachable with no cached copy — treat as unavailable.
    return null;
  }
  if (!candidates.length) return null;

  try {
    const handler = await loadWasmHandler(handlerId, candidates, build, deps);
    return handler ? { handlerId, handler } : null;
  } catch {
    return null;
  }
}

/** Why a semantic diff did or didn't come back. */
export type OfficialDiffOutcome =
  | ({ kind: "ok" } & OfficialDiffResult)
  /** No official handler can run it: not opted in, not official, the build unreachable, or it refused the input. */
  | { kind: "unavailable" }
  /** A side is over handlerMaxBytes(). */
  | { kind: "too-large"; size: number; limit: number }
  /** The handler ran past its timeout. */
  | { kind: "timed-out"; timeoutMs: number }
  /** Too much is already waiting for this handler; nothing ran. */
  | { kind: "busy" };

/**
 * Compute a diff for a file using the official wasm handler the manifest maps
 * its extension to, saying why when it can't. There is no built-in fallback on
 * this path (#74). Scoped to the repo's opted-in extensions.
 */
export async function officialWasmDiffOutcome(
  filePath: string,
  activeExts: Set<string>,
  base: Buffer,
  head: Buffer,
  deps: OfficialHandlerDeps = defaultDeps,
): Promise<OfficialDiffOutcome> {
  const limit = handlerMaxBytes();
  const size = Math.max(base.length, head.length);
  if (size > limit) return { kind: "too-large", size, limit };
  const official = await officialHandlerFor(filePath, activeExts, deps);
  if (!official) return { kind: "unavailable" };

  try {
    const diff = await official.handler.diff(base, head);
    const preview = official.handler.previewType ?? undefined;
    return { kind: "ok", diff, handlerId: official.handlerId, ...(preview ? { preview } : {}) };
  } catch (e) {
    if (e instanceof WasmTimeoutError) return { kind: "timed-out", timeoutMs: e.timeoutMs };
    if (e instanceof WasmBusyError) return { kind: "busy" };
    // Malformed input the wasm rejects — unavailable, no local fallback (#74).
    return { kind: "unavailable" };
  }
}

/**
 * officialWasmDiffOutcome for callers that only need the diff: null whenever
 * there is none, whatever the reason.
 */
export async function officialWasmDiff(
  filePath: string,
  activeExts: Set<string>,
  base: Buffer,
  head: Buffer,
  deps: OfficialHandlerDeps = defaultDeps,
): Promise<OfficialDiffResult | null> {
  const outcome = await officialWasmDiffOutcome(filePath, activeExts, base, head, deps);
  if (outcome.kind !== "ok") return null;
  const { diff, handlerId, preview } = outcome;
  return { diff, handlerId, ...(preview ? { preview } : {}) };
}

// ── merge ─────────────────────────────────────────────────────────────────────
//
// FHR owns what a format's merge is, the same way it owns its diff: a PR merge
// on the server runs the official handler's merge — the build forge runs
// locally as a git merge driver — not a ForgeHub reimplementation (#74).

/**
 * The opted-in extensions whose official handler declares a semantic merge —
 * the files a PR merge must never hand to git's line merge. Loads each
 * handler (once per process) to read its declaration.
 */
export async function officialMergingExtensions(
  activeExts: Set<string>,
  deps: OfficialHandlerDeps = defaultDeps,
): Promise<string[]> {
  const out: string[] = [];
  for (const ext of activeExts) {
    const official = await officialHandlerFor(`file${ext}`, activeExts, deps);
    if (official?.handler.semanticMerge && official.handler.merge) out.push(ext);
  }
  return out.sort();
}

export type OfficialMergeResult =
  | { kind: "merged"; blob: Buffer; conflicts: WasmConflict[]; handlerId: string }
  /** No official handler that merges this file, a side over the wasm cap, or
   *  the handler failed (malformed input, refusal). The file stays conflicted. */
  | { kind: "unavailable"; reason: string };

/** Three-way merge of one file by its official handler. */
export async function officialWasmMerge(
  filePath: string,
  activeExts: Set<string>,
  base: Buffer,
  ours: Buffer,
  theirs: Buffer,
  deps: OfficialHandlerDeps = defaultDeps,
): Promise<OfficialMergeResult> {
  const limit = handlerMaxBytes();
  if ([base, ours, theirs].some((b) => b.length > limit)) {
    return { kind: "unavailable", reason: `a side is over the ${formatSize(limit)} handler limit` };
  }
  const official = await officialHandlerFor(filePath, activeExts, deps);
  if (!official?.handler.semanticMerge || !official.handler.merge) {
    return { kind: "unavailable", reason: "no official handler that merges this format" };
  }
  try {
    const { blob, conflicts } = await official.handler.merge(base, ours, theirs);
    return { kind: "merged", blob, conflicts, handlerId: official.handlerId };
  } catch (e) {
    return { kind: "unavailable", reason: e instanceof Error ? e.message : String(e) };
  }
}

// ── preview ───────────────────────────────────────────────────────────────────

export type OfficialPreviewResult =
  | { kind: "ok"; bytes: Uint8Array; mediaType: string; handlerId: string }
  /** No official handler for the file, or it has no preview call. */
  | { kind: "none" }
  | { kind: "too-large"; limit: number }
  /** The handler exists and has a preview, but could not produce one. */
  | { kind: "failed"; message: string };

/**
 * The preview media type of the official handler for a file, or null when it
 * has none (or there is no official handler). Loads the handler — once per
 * process — so a caller can refuse before reading any blob.
 */
export async function officialPreviewType(
  filePath: string,
  deps: OfficialHandlerDeps = defaultDeps,
): Promise<string | null> {
  const official = await officialHandlerFor(filePath, null, deps);
  return official?.handler.previewType ?? null;
}

/**
 * The official handler's preview of one blob (FHR SPEC §7) — for a format the
 * browser cannot draw from its own bytes, what a renderer draws instead.
 *
 * Unlike a diff this is not scoped to the repo's opted-in formats: viewing a
 * file is not diffing it, and the blob view already mounts renderers for every
 * manifest-mapped file. It is the same official, manifest-resolved handler
 * either way — never a community one.
 */
export async function officialWasmPreview(
  filePath: string,
  blob: Buffer,
  deps: OfficialHandlerDeps = defaultDeps,
): Promise<OfficialPreviewResult> {
  const official = await officialHandlerFor(filePath, null, deps);
  if (!official?.handler.previewType || !official.handler.preview) return { kind: "none" };
  if (blob.length > handlerMaxBytes()) return { kind: "too-large", limit: handlerMaxBytes() };
  try {
    const { bytes, mediaType } = await official.handler.preview(blob);
    return { kind: "ok", bytes, mediaType, handlerId: official.handlerId };
  } catch (e) {
    return { kind: "failed", message: e instanceof Error ? e.message : String(e) };
  }
}

// ── convert ───────────────────────────────────────────────────────────────────
//
// Transcoding pivots through glTF (FHR SPEC §7): the source format's official
// handler imports the file to a GLB, the target format's official handler
// exports it. Each handler is the manifest-resolved official build — never a
// community one — and the whole conversion is bounded like every wasm call.

export type OfficialConvertResult =
  | { kind: "ok"; bytes: Uint8Array; from: string; to: string }
  /** No official handler reads the source's format (or it cannot import). */
  | { kind: "no-source"; ext: string }
  /** No official handler writes the target format (or it cannot export). */
  | { kind: "no-target"; ext: string }
  | { kind: "too-large"; limit: number }
  /** A handler exists but refused: malformed input, or what the target cannot hold. */
  | { kind: "failed"; stage: "import" | "export"; message: string };

/** Normalise "obj", "OBJ" and ".obj" to ".obj". */
export function normalizeExt(ext: string): string {
  const e = ext.trim().toLowerCase();
  return e && !e.startsWith(".") ? `.${e}` : e;
}

/**
 * Convert one blob, the content of `srcPath`, to the format of `dstExt`.
 * Not scoped to a repo's opted-in formats: converting a file is not diffing it,
 * the same way viewing is not (see officialWasmPreview).
 */
export async function officialWasmConvert(
  srcPath: string,
  dstExt: string,
  blob: Buffer,
  deps: OfficialHandlerDeps = defaultDeps,
): Promise<OfficialConvertResult> {
  const to = normalizeExt(dstExt);
  const src = await officialHandlerFor(srcPath, null, deps);
  if (!src?.handler.canImport || !src.handler.import) {
    return { kind: "no-source", ext: extname(srcPath).toLowerCase() };
  }
  const dst = await officialHandlerFor(`file${to}`, null, deps);
  if (!dst?.handler.canExport || !dst.handler.export) return { kind: "no-target", ext: to };
  if (blob.length > handlerMaxBytes()) return { kind: "too-large", limit: handlerMaxBytes() };

  let glb: Uint8Array;
  try {
    glb = (await src.handler.import(blob)).bytes;
  } catch (e) {
    return { kind: "failed", stage: "import", message: e instanceof Error ? e.message : String(e) };
  }
  // The intermediate GLB can be larger than the source (STL welds, OBJ indexes),
  // so the target is held to the same cap rather than trusted.
  if (glb.length > handlerMaxBytes()) return { kind: "too-large", limit: handlerMaxBytes() };
  try {
    const bytes = await dst.handler.export(Buffer.from(glb), to);
    return { kind: "ok", bytes, from: src.handlerId, to: dst.handlerId };
  } catch (e) {
    return { kind: "failed", stage: "export", message: e instanceof Error ? e.message : String(e) };
  }
}

export type ConvertFormat = { ext: string; handlerId: string; canImport: boolean; canExport: boolean };

/**
 * Every manifest format whose official handler can import or export, for a
 * client that offers "convert to…". Loads each handler once per process.
 */
export async function officialConvertFormats(deps: OfficialHandlerDeps = defaultDeps): Promise<ConvertFormat[]> {
  const out: ConvertFormat[] = [];
  for (const [ext, handlerId] of await officialFormats()) {
    const official = await officialHandlerFor(`file${ext}`, null, deps);
    const h = official?.handler;
    if (!h || (!h.canImport && !h.canExport)) continue;
    out.push({ ext, handlerId, canImport: h.canImport === true, canExport: h.canExport === true });
  }
  return out.sort((a, b) => a.ext.localeCompare(b.ext));
}
