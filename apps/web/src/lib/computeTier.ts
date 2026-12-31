import type { FileDiffMeta } from "../api";

// Compute-tier selection logic for semantic diffs (issue #66 P4,
// SPEC-RENDERING §4–§5). Pure and storage-injectable so tier decisions are
// unit-testable without a DOM. The invariants live here, the chrome in
// computeTierUi.tsx:
//
//   S — Server (default). Canonical; the record for review. Unchanged path.
//   B — Browser. The official handler's wasm build runs in the viewer's
//       browser; downloads both blobs. Viewing convenience only.
//   L — Local. The user's own forge via `forge diff --web`; zero download
//       when the repo is already cloned.

export type ComputeTier = "server" | "browser" | "local";

export const COMPUTE_TIERS: readonly ComputeTier[] = ["server", "browser", "local"];

/** Short pill labels ("Tier S · server" reads as label + description). */
export const TIER_LABELS: Record<ComputeTier, { tier: string; label: string }> = {
  server: { tier: "S", label: "server" },
  browser: { tier: "B", label: "browser" },
  local: { tier: "L", label: "local" },
};

export function isComputeTier(v: unknown): v is ComputeTier {
  return v === "server" || v === "browser" || v === "local";
}

// ─── capability detection (Tier B) ──────────────────────────────────────────────

/**
 * Per-blob ceiling above which Tier B is withheld entirely: the reader's own
 * machine, at their own consent, takes far more than the server's limit (the
 * API's FORGEHUB_HANDLER_MAX_BYTES, 32 MiB by default). browserWasm.ts runs
 * the call in a Worker it terminates on timeout (#177), so a file that is too
 * slow costs the reader a wait, not a frozen tab.
 *
 * 100 MiB per revision is SPEC-RENDERING open question 3's 200 MB combined,
 * now measured (FHR#74): the glTF handler diffs a 100 MB pair in ~2-5 s and
 * ~0.8-1.3 GB of worker memory, inside BROWSER_WASM_TIMEOUT_MS. Above it the
 * card still offers `forge diff --web`, which has no ceiling.
 *
 * It is the ceiling for a handler as costly as glTF's. The server sends each
 * handler's own (FHR#74: less for a handler the manifest gives less), and this
 * one stands in when an older server sends none.
 */
export const TIER_B_MAX_BLOB_BYTES = 100 * 1024 * 1024;

/** Tier-S latency past which the reactive "render on your machine?" nudge shows. */
export const TIER_S_SLOW_MS = 4000;

/** Everything that can legitimately make a file's tier metadata worth asking for. */
export type MetaNeed = {
  /** The file has a semantic handler at all — nothing else applies otherwise. */
  semantic: boolean;
  /** The tier pill is being engaged; its menu discloses per-tier costs. */
  pillEngaged?: boolean;
  /** A client tier (B or L) is selected — it is built out of this metadata. */
  clientTierActive?: boolean;
  /** A Tier-S request passed the threshold; the nudge offers alternatives. */
  serverSlow?: boolean;
  /** The server refused (413) — the offload card needs SHAs immediately, not lazily. */
  oversized?: boolean;
};

/**
 * Whether a file's compute-tier metadata should be requested YET. Default: no.
 *
 * /filediff-meta costs roughly six git subprocess spawns per file, so this is
 * deliberately as lazy as /filediff itself. A commit or PR touching N semantic
 * assets — the exact case 3D formats exist for — must not fire N concurrent
 * requests on page load to populate a quiet pill's dropdown, for rows nobody
 * expanded and menus nobody opened. Only an actual reader pays.
 */
export function needsFileDiffMeta(need: MetaNeed): boolean {
  if (!need.semantic) return false;
  return Boolean(need.pillEngaged || need.clientTierActive || need.serverSlow || need.oversized);
}

/** WebAssembly support probe, parameterized for tests via `scope`. */
export function browserWasmSupported(scope: object = globalThis): boolean {
  const wasm = (scope as { WebAssembly?: { instantiate?: unknown } }).WebAssembly;
  return typeof wasm === "object" && wasm !== null && typeof wasm.instantiate === "function";
}

export type TierBAssessment =
  | { available: true; downloadBytes: number }
  | { available: false; reason: string };

/**
 * Whether Tier B can be offered for this file, and at what honest cost.
 * Capability is detected, never assumed (SPEC-RENDERING §4): the manifest must
 * declare a wasm build, the browser must run wasm, and each blob must be under
 * the ceiling. When unavailable the UI hides/disables the option and shows the
 * reason — it never fails later instead.
 *
 * A null size means the blob is genuinely absent on that side (an added,
 * deleted or renamed file), which is zero bytes to download — the server 404s
 * rather than reporting null for a size it merely failed to read. Both sides
 * null is therefore never a real answer, and is refused rather than disclosed
 * as a free download of nothing.
 */
export function assessBrowserTier(
  meta: FileDiffMeta,
  wasmSupported: boolean = browserWasmSupported(),
): TierBAssessment {
  if (!wasmSupported) {
    return { available: false, reason: "this browser does not support WebAssembly" };
  }
  if (!meta.wasmAvailable) {
    return { available: false, reason: `handler '${meta.handlerId}' publishes no wasm build` };
  }
  if (meta.baseSize === null && meta.headSize === null) {
    return { available: false, reason: "the size of this file's blobs is unknown" };
  }
  const oversized = Math.max(meta.baseSize ?? 0, meta.headSize ?? 0);
  const limit = meta.browserMaxBytes ?? TIER_B_MAX_BLOB_BYTES;
  if (oversized > limit) {
    return {
      available: false,
      reason: `this file is too large to compute in the browser (${formatBytes(oversized)}, limit ${formatBytes(limit)} per revision)`,
    };
  }
  return { available: true, downloadBytes: (meta.baseSize ?? 0) + (meta.headSize ?? 0) };
}

/** "84 MB", "1.2 GB" — for honest download-cost disclosure. */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${round1(n / (1024 * 1024))} MB`;
  return `${round1(n / (1024 * 1024 * 1024))} GB`;
}

function round1(x: number): string {
  const r = Math.round(x * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

/**
 * The honest Tier-B cost line, e.g. "downloads 2 × 84 MB" when the blobs are
 * the same size, "downloads 84 MB + 91 MB" otherwise, "downloads 84 MB" when
 * only one blob exists (added/deleted file).
 */
export function browserDownloadLabel(meta: FileDiffMeta): string {
  const sizes = [meta.baseSize, meta.headSize].filter((s): s is number => s !== null);
  if (sizes.length === 0) return "downloads nothing";
  if (sizes.length === 2 && formatBytes(sizes[0]) === formatBytes(sizes[1])) {
    return `downloads 2 × ${formatBytes(sizes[0])}`;
  }
  return `downloads ${sizes.map(formatBytes).join(" + ")}`;
}

// ─── build pinning (Tiers B/L consistency) ──────────────────────────────────────

export type BuildMismatch = { pinned: string; official: string };

/**
 * Non-null when the repo's `.forge/handlers` lockfile pins a build that differs
 * from the one the manifest currently serves (which is what both the server and
 * the /handlers wasm proxy execute). The UI must surface this loudly — a diff
 * computed by a different build than the repo pinned must never render
 * silently (SPEC-RENDERING §4 invariants). An unpinned repo never mismatches.
 */
export function buildMismatch(meta: FileDiffMeta): BuildMismatch | null {
  if (meta.pinnedBuild === null || meta.officialBuild === null) return null;
  if (meta.pinnedBuild === meta.officialBuild) return null;
  return { pinned: meta.pinnedBuild, official: meta.officialBuild };
}

// ─── Tier L hand-off ────────────────────────────────────────────────────────────

/**
 * The copyable `forge diff --web` command for Tier L (SPEC-RENDERING §5).
 *
 * Revisions come first and the path follows `--`, because that is the only
 * order forge reads: it takes revisions before paths, as git does, and `--`
 * keeps a path that starts with "-" or looks like a revision a path (#357).
 *
 * Only full SHAs are abbreviated: git resolves any unambiguous SHA prefix, but
 * slicing anything else produces a DIFFERENT ref (a "claude/hub-66" that either
 * errors or, worse, resolves), so any other revision is emitted verbatim.
 */
export function forgeDiffCommand(path: string, baseSha: string, headSha: string, embed?: string): string {
  return `forge diff --web${embedFlag(embed)} ${abbreviateRev(baseSha)}..${abbreviateRev(headSha)} -- ${shellPath(path)}`;
}

/**
 * The copyable `forge show --web` command: what one commit changed in one
 * file, compared with its first parent, and with nothing for a root commit
 * (forge 1.1 and later). Same argument order and quoting as forgeDiffCommand.
 */
export function forgeShowCommand(path: string, sha: string, embed?: string): string {
  return `forge show --web${embedFlag(embed)} ${abbreviateRev(sha)} -- ${shellPath(path)}`;
}

/**
 * `--embed <page>`, right after `--web`: a flag has to come before `--`, after
 * which forge reads every word as a path.
 */
function embedFlag(embed: string | undefined): string {
  return embed ? ` --embed ${shellPath(embed)}` : "";
}

/**
 * The Tier L command for a file.
 *
 * An added file needs nothing special: the base has no file at the path, so
 * forge shows everything in it as new. A renamed file is the same, compared at
 * its new path: Tier L shows it as a new file rather than tracing it back to
 * the old one.
 *
 * A root commit has no base revision to name: `forge diff` takes neither the
 * empty tree nor `<sha>^!` as one, and with a single revision it compares that
 * revision against the working tree, which is a different diff. `forge show`
 * compares a root commit with nothing, so every file in it reads as new.
 */
export function forgeCommand(meta: Pick<FileDiffMeta, "path" | "baseSha" | "headSha">, embed?: string): string {
  if (!meta.baseSha) return forgeShowCommand(meta.path, meta.headSha, embed);
  return forgeDiffCommand(meta.path, meta.baseSha, meta.headSha, embed);
}

/**
 * Same, with the diff shown on THIS ForgeHub page instead of forge's own tab
 * (#357): forge's `--embed` takes the page address, opens it with forge's
 * loopback URL in the fragment, and lets only this origin frame it. forge
 * 1.2 and later take the flag; on an older forge the command fails with an
 * unknown-flag error, so the copy stays behind the same version note the
 * panel already makes (BuildMismatchBanner covers the handler, not forge).
 */
export function forgeEmbedCommand(
  meta: Pick<FileDiffMeta, "path" | "baseSha" | "headSha">,
  page: string = `${window.location.origin}${window.location.pathname}`,
): string {
  return forgeCommand(meta, page);
}

/** A path as a POSIX shell reads it: quoted only when it needs it, so the common case stays clean. */
function shellPath(path: string): string {
  return /[\s"'\\$`]/.test(path) ? `"${path.replace(/(["\\$`])/g, "\\$1")}"` : path;
}

/** A full SHA shortened for paste-friendliness; anything else left alone. */
export function abbreviateRev(rev: string): string {
  return /^[0-9a-f]{40}$/.test(rev) ? rev.slice(0, 12) : rev;
}

// ─── sticky preference (per-format + global) ────────────────────────────────────

// localStorage keys. Per-format keys are suffixed with the registry's routing
// key (lowercase extension, no dot — see extensionForFilename).
const GLOBAL_KEY = "fh.computeTier";
const formatKey = (ext: string) => `fh.computeTier.${ext.toLowerCase()}`;

/** The subset of Storage the preference store needs; injectable for tests. */
export type TierStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultStorage(): TierStorage | null {
  // localStorage can throw on access (privacy modes); preferences then simply
  // don't stick, they never break the page.
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function readTier(key: string, storage: TierStorage | null): ComputeTier | null {
  try {
    const v = storage?.getItem(key);
    return isComputeTier(v) ? v : null;
  } catch {
    return null;
  }
}

/** The sticky per-format tier choice, or null if the user never chose one. */
export function getTierPreference(ext: string, storage: TierStorage | null = defaultStorage()): ComputeTier | null {
  return readTier(formatKey(ext), storage);
}

export function setTierPreference(ext: string, tier: ComputeTier, storage: TierStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(formatKey(ext), tier);
  } catch {
    /* preference doesn't stick — non-fatal */
  }
}

export function clearTierPreference(ext: string, storage: TierStorage | null = defaultStorage()): void {
  try {
    storage?.removeItem(formatKey(ext));
  } catch {
    /* non-fatal */
  }
}

/** The global default tier (the settings-page choice), or null if unset. */
export function getGlobalTierPreference(storage: TierStorage | null = defaultStorage()): ComputeTier | null {
  return readTier(GLOBAL_KEY, storage);
}

export function setGlobalTierPreference(tier: ComputeTier | null, storage: TierStorage | null = defaultStorage()): void {
  try {
    if (tier === null) storage?.removeItem(GLOBAL_KEY);
    else storage?.setItem(GLOBAL_KEY, tier);
  } catch {
    /* non-fatal */
  }
}

/**
 * The tier a file of this format starts in: the sticky per-format choice wins,
 * then the global setting, then Tier S — the canonical default. Server compute
 * stays the record for review either way; client tiers are viewing convenience.
 */
export function resolveTierPreference(ext: string, storage: TierStorage | null = defaultStorage()): ComputeTier {
  return getTierPreference(ext, storage) ?? getGlobalTierPreference(storage) ?? "server";
}

/** Enumerable Storage surface, for listing per-format overrides in settings. */
export type EnumerableTierStorage = TierStorage & Pick<Storage, "length" | "key">;

function defaultEnumerableStorage(): EnumerableTierStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Every sticky per-format choice, for the settings page. Sorted by extension. */
export function listTierPreferences(
  storage: EnumerableTierStorage | null = defaultEnumerableStorage(),
): Array<{ ext: string; tier: ComputeTier }> {
  const prefix = `${GLOBAL_KEY}.`;
  const out: Array<{ ext: string; tier: ComputeTier }> = [];
  try {
    for (let i = 0; i < (storage?.length ?? 0); i++) {
      const key = storage!.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      const tier = readTier(key, storage);
      if (tier) out.push({ ext: key.slice(prefix.length), tier });
    }
  } catch {
    /* unenumerable storage — nothing to list */
  }
  return out.sort((a, b) => a.ext.localeCompare(b.ext));
}
