import type { FastifyInstance } from "fastify";
import type { FastifyReply } from "fastify";
import { handlerBuild } from "../fhr/manifest.js";
import { fetchModule, wasmModuleUrl } from "../fhr/wasm-assets.js";

// Same-origin proxy + cache for official FHR handler *wasm builds*, the Tier-B
// (in-browser compute) sibling of the /renderers bundle proxy. The web app
// can't reliably fetch the wasm straight from GitHub releases: the manifest may
// point anywhere (self-hosted registries) without CORS headers, and the browser
// must be able to trust that what it executes is an *official* build. So
// ForgeHub fetches the build once and re-serves it same-origin, typed
// application/wasm (SPEC-RENDERING §4, Tier B).
//
// Trust model is identical to /renderers and the server's own wasm runner:
// ONLY handlers the official manifest declares a wasm build for are served —
// this proxy never fetches a community source. Where the build comes from is
// wasm-assets.ts's choice, shared with the server's runner: the handler's
// fhr-wasm-1 module (FHR SPEC §7). The asset name in the URL stays
// forge-handler-<id>.wasm, whichever file the release names it.
//
// Like /renderers, each cached build is stamped with the manifest build it was
// fetched for and answers only for that build: FHR republishes a rolling release
// at the same URL, so the URL alone cannot tell an old wasm from a new one. The
// web app asks for `/handlers/<build>/<asset>`; the build only busts the
// browser's max-age cache — the server always serves the build its manifest
// names, and a URL naming another build gets it with `no-store`.
const WASM_BASE = process.env["FHR_WASM_BASE"];

// Length-bounded: the id is unauthenticated attacker input and becomes a cache
// key, so it can't be an arbitrarily long string.
const HANDLER_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
// A full wasm asset filename, e.g. "forge-handler-gltf-scene.wasm".
const WASM_ASSET_RE = /^forge-handler-[a-z0-9][a-z0-9-]{0,63}\.wasm$/;
const CACHE_TTL_MS = 60 * 60 * 1000;
// Entries hold whole wasm binaries and are keyed by unauthenticated input, so
// the map is bounded and evicts oldest-first. The official manifest declares a
// handful of handlers; anything beyond that is noise, not working set.
const CACHE_MAX_ENTRIES = 16;

type CacheEntry = { build: string | null; bytes: Buffer | null; fetchedAt: number };
const cache = new Map<string, CacheEntry>();

// Map iteration is insertion-ordered, so the first key is the oldest write.
function cacheStore(handlerId: string, entry: CacheEntry): void {
  cache.delete(handlerId);
  cache.set(handlerId, entry);
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Test-only: drop the in-memory cache so a test's stubbed fetch is observed. */
export function __clearHandlerWasmCache(): void {
  cache.clear();
}

// Map a request segment to a handler id. Two shapes are accepted: a bare
// handler id ("gltf-scene") and the full release filename
// ("forge-handler-gltf-scene.wasm"). Returns null for anything unsafe, so the
// value can never escape the resolved base URL (no dots or slashes get
// through).
function handlerIdOf(raw: string): string | null {
  if (WASM_ASSET_RE.test(raw)) {
    return raw.slice("forge-handler-".length, -".wasm".length);
  }
  if (HANDLER_ID_RE.test(raw)) return raw;
  return null;
}

export async function handlerWasmRoutes(app: FastifyInstance) {
  const serve = async (raw: string, requestedBuild: string | undefined, reply: FastifyReply) => {
    const handlerId = handlerIdOf(raw);
    if (!handlerId) {
      return reply.status(400).send({ error: "invalid handler asset" });
    }

    // The build the manifest names now; none under the self-hosting override
    // (no manifest), where the TTL alone ages a build out.
    let build: string | null = null;
    if (!WASM_BASE) {
      try {
        build = await handlerBuild(handlerId);
      } catch {
        build = null; // manifest unreachable with no cache — handled below as missing
      }
    }

    const hit = cache.get(handlerId);
    let bytes: Buffer | null = null;
    if (hit && hit.build === build && Date.now() - hit.fetchedAt < CACHE_TTL_MS) {
      bytes = hit.bytes;
    } else {
      let url: string | null = null;
      try {
        url = await wasmModuleUrl(handlerId);
      } catch {
        url = null; // manifest unreachable with no cache — treat as missing
      }
      if (url) bytes = await fetchModule(url, fetch);
      cacheStore(handlerId, { build, bytes, fetchedAt: Date.now() });
    }
    if (bytes === null) {
      return reply.status(404).send({ error: `no wasm build for handler '${handlerId}'` });
    }
    // A URL naming a build other than the one served (a tab that read the build
    // before the manifest moved) gets the current wasm, but the browser must not
    // keep it under that build's URL for an hour.
    const mislabeled = requestedBuild !== undefined && build !== null && requestedBuild !== build;
    return reply
      .header("Content-Type", "application/wasm")
      .header("Cache-Control", mislabeled ? "no-store" : "public, max-age=3600")
      .send(bytes);
  };

  app.get("/handlers/:asset", async (request, reply) => {
    const { asset } = request.params as { asset: string };
    return serve(asset, undefined, reply);
  });

  app.get("/handlers/:build/:asset", async (request, reply) => {
    const { build, asset } = request.params as { build: string; asset: string };
    return serve(asset, build, reply);
  });
}
