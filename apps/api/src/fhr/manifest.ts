import { parse as parseToml } from "smol-toml";

// The FHR manifest is the single source of truth for format→handler resolution
// (#74). ForgeHub itself holds NO per-format knowledge: which extensions are
// diffable, which handler covers them, and where that handler's wasm build and
// renderer bundle live are all read from the manifest we fetch here. "Official"
// is a *trust* designation — we trust exactly this one source — never baked-in
// format logic. To point ForgeHub at a self-hosted/forked registry, override
// FHR_MANIFEST_URL; nothing else in the API needs to change.
const FHR_MANIFEST_URL =
  process.env["FHR_MANIFEST_URL"] ??
  "https://raw.githubusercontent.com/ForgeHubProject/FHR/main/manifest.toml";

// Re-fetch at most this often. Between fetches the parsed manifest is served
// from memory so a hot path (every /filediff, /renderers, /fhr/formats call)
// does not hit GitHub.
const CACHE_TTL_MS = 5 * 60 * 1000;

/** The four lookups ForgeHub derives from the manifest — nothing format-specific. */
export type ParsedManifest = {
  /** lowercased file extension (".gltf") → official handler id ("gltf-scene"). */
  formats: Map<string, string>;
  /** handler id → fhr-wasm-1 module URL (FHR SPEC §7: the contract any language implements). */
  wasmFhr1Urls: Map<string, string>;
  /** handler id → renderer ESM bundle URL. */
  rendererUrls: Map<string, string>;
  /**
   * handler id → content-hash build stamped on the current release (the build
   * the server executes). Compared against a repo's `.forge/handlers` pin so a
   * client tier can surface a mismatch rather than silently render a diff a
   * different build produced (SPEC-RENDERING §4 invariants).
   */
  builds: Map<string, string>;
  /**
   * handler id → the largest file, per side, the handler is given at the
   * reference budget (FHR#74, the manifest's `[limits]`). Absent: the budget.
   */
  maxBytes: Map<string, number>;
};

type CacheEntry = { manifest: ParsedManifest; fetchedAt: number };
let cache: CacheEntry | null = null;
let inflight: Promise<ParsedManifest> | null = null;

/**
 * Project the fhr-official manifest TOML into ForgeHub's three lookups. Shape
 * (see ForgeHubProject/FHR/manifest.toml):
 *   [formats]  ".gltf" = { handler = "gltf-scene", build = "…" }
 *   [assets.handlers."gltf-scene"]  "wasm-fhr1" = "https://…/forge-handler-gltf-scene.fhr1.wasm"
 *   [assets.renderers]  "gltf-scene" = "https://…/renderer-gltf-scene.js"
 *   [limits]  "csv" = { max-bytes = 16777216 }
 * Unknown/extra keys (native binaries, the retired Go-only `wasm` build,
 * metadata) are ignored — ForgeHub only consumes the fhr-wasm-1 module and the
 * renderer bundle.
 */
export function parseManifest(toml: string): ParsedManifest {
  const raw = parseToml(toml) as {
    formats?: Record<string, { handler?: unknown; build?: unknown }>;
    assets?: {
      handlers?: Record<string, Record<string, unknown>>;
      renderers?: Record<string, unknown>;
    };
    limits?: Record<string, Record<string, unknown>>;
  };

  const formats = new Map<string, string>();
  // Backend, wasm and renderer are released together under ONE content-hash
  // build per handler (SPEC-RENDERING §2c), stamped on each [formats] entry.
  const builds = new Map<string, string>();
  for (const [ext, entry] of Object.entries(raw.formats ?? {})) {
    const handler = entry?.handler;
    if (typeof handler === "string") {
      formats.set(ext.toLowerCase(), handler);
      if (typeof entry?.build === "string") builds.set(handler, entry.build);
    }
  }

  const wasmFhr1Urls = new Map<string, string>();
  for (const [id, assets] of Object.entries(raw.assets?.handlers ?? {})) {
    const fhr1 = assets?.["wasm-fhr1"];
    if (typeof fhr1 === "string") wasmFhr1Urls.set(id, fhr1);
  }

  const rendererUrls = new Map<string, string>();
  for (const [id, url] of Object.entries(raw.assets?.renderers ?? {})) {
    if (typeof url === "string") rendererUrls.set(id, url);
  }

  // [limits] "csv" = { max-bytes = 16777216 }: a positive whole number of bytes, or ignored.
  const maxBytes = new Map<string, number>();
  for (const [id, limit] of Object.entries(raw.limits ?? {})) {
    const n = limit?.["max-bytes"];
    const bytes = typeof n === "bigint" ? Number(n) : n;
    if (typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes > 0) maxBytes.set(id, bytes);
  }

  return { formats, wasmFhr1Urls, rendererUrls, builds, maxBytes };
}

/**
 * Return the current manifest, fetching+parsing it if the cache is empty or
 * stale. Fetches are coalesced (a single in-flight request serves all callers).
 *
 * Stale-on-error: if a refresh fails but we have a previously-good manifest, we
 * keep serving it — a GitHub hiccup must never take diffs/renderers down. Only
 * a cold start with an unreachable manifest rejects, so callers can surface a
 * 503 rather than a wrong answer.
 */
async function getManifest(): Promise<ParsedManifest> {
  if (cache && Date.now() - cache.fetchedAt < CACHE_TTL_MS) return cache.manifest;
  if (inflight) return inflight;

  inflight = (async () => {
    try {
      const res = await fetch(FHR_MANIFEST_URL);
      if (!res.ok) throw new Error(`FHR manifest fetch failed: HTTP ${res.status}`);
      const manifest = parseManifest(await res.text());
      cache = { manifest, fetchedAt: Date.now() };
      return manifest;
    } catch (err) {
      if (cache) return cache.manifest; // stale-on-error
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** The official format→handler map (lowercased ext → handler id). */
export async function officialFormats(): Promise<Map<string, string>> {
  return (await getManifest()).formats;
}

/** The fhr-wasm-1 module URL for a handler id, or null if the manifest has none. */
export async function handlerWasmFhr1Url(handlerId: string): Promise<string | null> {
  return (await getManifest()).wasmFhr1Urls.get(handlerId) ?? null;
}

/** The renderer bundle URL for a handler id, or null if the manifest has none. */
export async function rendererUrl(handlerId: string): Promise<string | null> {
  return (await getManifest()).rendererUrls.get(handlerId) ?? null;
}

/** The handler ids the manifest declares a renderer bundle for. */
export async function rendererIds(): Promise<string[]> {
  return [...(await getManifest()).rendererUrls.keys()];
}

/**
 * The content-hash build the manifest currently stamps for a handler id, or
 * null if unstamped. This is the build the server executes; clients compare it
 * against the repo's `.forge/handlers` pin to surface skew.
 */
export async function handlerBuild(handlerId: string): Promise<string | null> {
  return (await getManifest()).builds.get(handlerId) ?? null;
}

/** The largest file the manifest says a handler takes at the reference budget, or null when it says nothing. */
export async function handlerDeclaredMaxBytes(handlerId: string): Promise<number | null> {
  return (await getManifest()).maxBytes.get(handlerId) ?? null;
}

/** Every stamped build, handler id → build (unstamped handlers are absent). */
export async function handlerBuilds(): Promise<Map<string, string>> {
  return (await getManifest()).builds;
}

/** Test hook: install a manifest directly from TOML, bypassing the fetch. */
export function __setManifestForTests(toml: string): void {
  cache = { manifest: parseManifest(toml), fetchedAt: Date.now() };
  inflight = null;
}

/** Test hook: drop the cached manifest so a stubbed fetch is observed. */
export function __resetManifest(): void {
  cache = null;
  inflight = null;
}
