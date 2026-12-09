import { extname } from "node:path";
import type { FastifyInstance } from "fastify";
import { canRead, resolveRepo } from "../repo-access.js";
import { lfsMissingBody, readStatBytes, statFile } from "../lfs/files.js";
import { handlerBuild } from "../fhr/manifest.js";
import { ByteCache, ifNoneMatchHits } from "../fhr/byte-cache.js";
import {
  officialHandlerId,
  officialPreviewType,
  officialWasmPreview,
} from "../fhr/official-handlers.js";
import { handlerMaxBytes } from "../fhr/limits.js";

// A handler's preview of one file at a commit (FHR SPEC §7 `preview`): what a
// renderer draws for a format the browser cannot draw from its own bytes. The
// obj handler answers with a GLB whose node names are the names its diff's
// paths use, so the gltf-scene viewport can mount an OBJ file unchanged.
//
// A preview is derived data. It is computed on demand by the same official wasm
// build that computes the diff, never stored in the repository, and cached here
// only as a bounded in-memory LRU. Its identity is (blob oid, handler, handler
// build): the ETag says exactly that, so revalidation is a 304 that runs no
// wasm, and a handler release — which can change the bytes at the same URL —
// is a new ETag rather than a stale `immutable` copy.
type CachedPreview = { bytes: Buffer; mediaType: string };

export async function previewRoutes(app: FastifyInstance) {
  app.get(
    "/repos/:handle/:name/preview",
    { preHandler: [app.optionalAuthenticate] },
    async (request, reply) => {
      const { handle, name } = request.params as { handle: string; name: string };
      const { path: filePath, sha } = request.query as { path?: string; sha?: string };
      const userId = (request as { user?: { sub: string } }).user?.sub;

      if (!filePath || !sha) {
        return reply.status(400).send({ error: "'path' and 'sha' query params are required" });
      }
      const repo = await resolveRepo(handle, name);
      if (!repo || !canRead(repo, userId)) return reply.status(404).send({ error: "Repository not found" });
      const storageKey = repo.storageKey;
      if (!storageKey) return reply.status(404).send({ error: "Repository has no storage" });

      // A file kept in Git LFS is read as its object, not its pointer (#305).
      const files = { id: repo.id, storageKey };
      const stat = await statFile(files, sha, filePath);
      switch (stat.kind) {
        case "missing":
        case "not-blob":
          return reply.status(404).send({ error: "File not found at this commit" });
        case "lfs-missing":
          return reply.status(404).send(lfsMissingBody(stat, filePath));
        case "invalid":
          return reply.status(400).send({ error: "Invalid 'path' or 'sha'" });
        case "error":
          return reply.status(500).send({ error: "Failed to read file content at this commit" });
      }

      let handlerId: string | null;
      let previewType: string | null;
      try {
        handlerId = await officialHandlerId(extname(filePath).toLowerCase());
        previewType = handlerId ? await officialPreviewType(filePath) : null;
      } catch {
        return reply.status(503).send({ error: "Official FHR handler unavailable" });
      }
      // No official handler, or one that draws from the file's own bytes: there
      // is nothing to convert. `code` lets a client remember that per handler
      // instead of asking again for every file.
      if (!handlerId || !previewType) {
        return reply.status(404).send({ error: "No preview for this file", code: "no-preview", handlerId });
      }
      // The handler takes whole buffers (FHR #74), so this route is capped where
      // every wasm call is. 413 names the real reason and the real size.
      if (stat.size > handlerMaxBytes()) {
        return reply.status(413).send({
          error: "File too large to preview",
          path: filePath,
          size: stat.size,
          limit: handlerMaxBytes(),
        });
      }

      const build = (await handlerBuild(handlerId).catch(() => null)) ?? "unpinned";
      const etag = `"${stat.oid}.${handlerId}.${build}"`;
      // Revalidate rather than `immutable`: the handler build is not in the URL.
      const cacheControl = `${repo.visibility === "PUBLIC" ? "public" : "private"}, no-cache`;
      if (ifNoneMatchHits(request.headers["if-none-match"], etag)) {
        return reply.status(304).header("ETag", etag).header("Cache-Control", cacheControl).send();
      }

      let hit = previewCache.get(etag);
      if (!hit) {
        const read = await readStatBytes(files, stat);
        if (read.kind !== "ok") {
          return reply.status(500).send({ error: "Failed to read file content at this commit" });
        }
        const result = await officialWasmPreview(filePath, read.buf);
        switch (result.kind) {
          case "none":
            return reply.status(404).send({ error: "No preview for this file", code: "no-preview", handlerId });
          case "too-large":
            return reply.status(413).send({ error: "File too large to preview", path: filePath, limit: result.limit });
          case "failed":
            // The handler refused the file — malformed input, not a server fault.
            return reply.status(422).send({ error: "The handler could not preview this file", message: result.message });
        }
        hit = { bytes: Buffer.from(result.bytes), mediaType: result.mediaType };
        previewCache.set(etag, hit);
      }

      return reply
        .header("Content-Type", hit.mediaType)
        .header("ETag", etag)
        .header("Cache-Control", cacheControl)
        .header("X-Content-Type-Options", "nosniff")
        .send(hit.bytes);
    },
  );
}

const previewCache = new ByteCache<CachedPreview>(
  Number(process.env["FORGEHUB_PREVIEW_CACHE_BYTES"] ?? 64 * 1024 * 1024),
);

/** Test hook: forget computed previews. */
export function __clearPreviewCache(): void {
  previewCache.clear();
}
