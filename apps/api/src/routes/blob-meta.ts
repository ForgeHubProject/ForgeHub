import type { FastifyInstance } from "fastify";
import { extname } from "node:path";
import { activeFormatsAtCommit, defaultBranch, resolveRefSha } from "../git-utils.js";
import { headBytes, statFile } from "../lfs/files.js";
import { officialHandlerId } from "../fhr/official-handlers.js";
import { canRead, resolveRepo } from "../repo-access.js";

/** Bytes inspected for a NUL, as git does when it decides a file is binary. */
const BINARY_SNIFF = 8000;

export async function blobMetaRoutes(app: FastifyInstance) {
  // GET /repos/:handle/:name/blob-meta?ref=&path=  — what the file page's
  // header says about any file (#225), without downloading it: its size (from
  // the tree, so a 3D model's is known too), whether it's binary (git's test,
  // first 8000 bytes), and, when FHR's manifest has a handler for its
  // extension, which one and whether this repo has semantic diffs on for it
  // (its .forge/formats at that commit). A file kept in Git LFS is described as
  // its object, with `lfs` saying so and whether this server has the object.
  app.get("/repos/:handle/:name/blob-meta", { preHandler: [app.optionalAuthenticate] }, async (request, reply) => {
    const { handle, name } = request.params as { handle: string; name: string };
    const { ref: refQ, path } = request.query as { ref?: string; path?: string };
    const userId = (request as { user?: { sub: string } }).user?.sub;
    if (!path) return reply.status(400).send({ error: "'path' is required" });

    const repo = await resolveRepo(handle, name);
    if (!repo || !canRead(repo, userId)) return reply.status(404).send({ error: "Not found" });
    const storageKey = repo.storageKey;
    if (!storageKey) return reply.status(404).send({ error: "No git storage" });

    const ref = refQ ?? (await defaultBranch(storageKey));
    if (!ref || ref.startsWith("-")) return reply.status(404).send({ error: "Ref not found" });
    const sha = await resolveRefSha(storageKey, ref);
    if (!sha) return reply.status(404).send({ error: "Ref not found" });
    const stat = await statFile({ id: repo.id, storageKey }, sha, path);
    if (stat.kind === "error") return reply.status(500).send({ error: "Failed to read the file at this commit" });
    if (stat.kind !== "blob" && stat.kind !== "lfs-missing") return reply.status(404).send({ error: "File not found" });
    const lfs = stat.kind === "lfs-missing"
      ? { oid: stat.oid, size: stat.size, stored: false }
      : stat.lfs ? { oid: stat.oid, size: stat.size, stored: true } : null;

    const ext = extname(path).toLowerCase();
    let handlerId: string | null = null;
    try {
      handlerId = ext ? await officialHandlerId(ext) : null;
    } catch {
      handlerId = null; // manifest unreachable: the size still stands
    }
    const [semanticDiffs, binary] = await Promise.all([
      handlerId ? activeFormatsAtCommit(storageKey, sha).then((s) => s.has(ext)) : Promise.resolve(false),
      // Whether the file has a source view: a text file with a renderer gets
      // Preview | Code | Blame on its page (FHR#112). git's test: a NUL in the
      // first 8000 bytes. Unknown for an LFS object that isn't here; the page
      // says it's missing instead.
      stat.kind === "blob" ? headBytes({ id: repo.id, storageKey }, stat, BINARY_SNIFF).then((b) => b.includes(0)) : Promise.resolve(false),
    ]);
    return { ref, sha, path, size: stat.size, binary, lfs, format: handlerId ? { ext, handlerId, semanticDiffs } : null };
  });
}
