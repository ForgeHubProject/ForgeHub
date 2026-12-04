import type { FastifyInstance } from "fastify";
import { canRead, resolveRepo } from "../repo-access.js";
import { defaultBranch, getCommit, getCommitDiff, listCommits, listTree, readFileAtBranch } from "../git-utils.js";
import { readStatBytes, statFile } from "../lfs/files.js";

type LfsFacts = { oid: string; size: number; stored: boolean };
type FileText = { content: string; lfs: LfsFacts | null } | { tooLarge: number } | null;

/**
 * A file's text at `ref`, or null when there is none. A file kept in Git LFS
 * is its object's text when this server has the object (#305); without it, the
 * pointer, with `lfs.stored` false so a reader can tell.
 */
async function fileText(repo: { id: string; storageKey: string }, ref: string, filePath: string): Promise<FileText> {
  const stat = await statFile(repo, ref, filePath);
  if (stat.kind === "blob" && stat.lfs) {
    const read = await readStatBytes(repo, stat);
    if (read.kind === "too-large") return { tooLarge: read.size };
    if (read.kind !== "ok") return null;
    // Trimmed, as git() trims every other file's text.
    return { content: read.buf.toString("utf8").trim(), lfs: { oid: stat.oid, size: stat.size, stored: true } };
  }
  const content = await readFileAtBranch(repo.storageKey, ref, filePath);
  if (content === null) return null;
  const lfs = stat.kind === "lfs-missing" ? { oid: stat.oid, size: stat.size, stored: false } : null;
  return { content, lfs };
}

// Checked in priority order: prefer .md > .txt > .rst > .adoc > bare README
const README_NAMES = ["readme.md", "readme.txt", "readme.rst", "readme.adoc", "readme"];

function findReadmeEntry(entries: Array<{ name: string; path: string; type: string }>) {
  for (const target of README_NAMES) {
    const entry = entries.find((e) => e.type === "blob" && e.name.toLowerCase() === target);
    if (entry) return entry;
  }
  return null;
}

export async function commitRoutes(app: FastifyInstance) {
  // GET /repos/:handle/:name/commits?branch=X&path=Y&page=N&per_page=N
  app.get("/repos/:handle/:name/commits", { preHandler: [app.optionalAuthenticate] }, async (request, reply) => {
    const { handle, name } = request.params as { handle: string; name: string };
    const userId = (request as { user?: { sub: string } }).user?.sub;
    const repo = await resolveRepo(handle, name);
    if (!repo || !canRead(repo, userId)) return reply.status(404).send({ error: "Not found" });
    if (!repo.storageKey) return reply.send({ commits: [], branch: "main", path: null, page: 1, perPage: 20 });

    const { branch: branchQ, ref: refQ, path: pathQ, page: pageQ, per_page: perPageQ, author, since, until } =
      request.query as Record<string, string | undefined>;
    const ref = branchQ ?? refQ ?? await defaultBranch(repo.storageKey);
    const page = Math.max(1, parseInt(pageQ ?? "1", 10) || 1);
    const perPage = Math.min(100, Math.max(1, parseInt(perPageQ ?? "20", 10) || 20));
    // Optional per-path history (issue #109): only commits touching this file/dir.
    // Taken verbatim, like the tree/blob handlers below — a pathspec means the
    // same thing on every route here. An absent or empty `?path=` is no filter.
    const path = pathQ || undefined;

    // Filters (#256): `?author=` (name or email) and `?since=` / `?until=` (YYYY-MM-DD).
    const commits = await listCommits(repo.storageKey, ref, { page, perPage, path, author, since, until });
    return { commits, branch: ref, path: path ?? null, page, perPage };
  });

  // GET /repos/:handle/:name/commits/:sha
  app.get("/repos/:handle/:name/commits/:sha", { preHandler: [app.optionalAuthenticate] }, async (request, reply) => {
    const { handle, name, sha } = request.params as { handle: string; name: string; sha: string };
    const userId = (request as { user?: { sub: string } }).user?.sub;
    const repo = await resolveRepo(handle, name);
    if (!repo || !canRead(repo, userId)) return reply.status(404).send({ error: "Not found" });
    if (!repo.storageKey) return reply.status(404).send({ error: "No git storage" });

    const commit = await getCommit(repo.storageKey, sha);
    if (!commit) return reply.status(404).send({ error: "Commit not found" });
    return commit;
  });

  // GET /repos/:handle/:name/commits/:sha/diff
  app.get("/repos/:handle/:name/commits/:sha/diff", { preHandler: [app.optionalAuthenticate] }, async (request, reply) => {
    const { handle, name, sha } = request.params as { handle: string; name: string; sha: string };
    const userId = (request as { user?: { sub: string } }).user?.sub;
    const repo = await resolveRepo(handle, name);
    if (!repo || !canRead(repo, userId)) return reply.status(404).send({ error: "Not found" });
    if (!repo.storageKey) return reply.status(404).send({ error: "No git storage" });

    const files = await getCommitDiff(repo.storageKey, sha);
    return { files };
  });

  async function withReadme(storageKey: string, ref: string, dirPath: string, entries: Awaited<ReturnType<typeof listTree>>) {
    const readmeEntry = findReadmeEntry(entries);
    if (!readmeEntry) return null;
    const content = await readFileAtBranch(storageKey, ref, readmeEntry.path);
    if (content === null) return null;
    return { path: readmeEntry.path, name: readmeEntry.name, ref, content };
  }

  // GET /repos/:handle/:name/tree?ref=X&path=Y  (query-param; handles slashed branch names)
  app.get("/repos/:handle/:name/tree", { preHandler: [app.optionalAuthenticate] }, async (request, reply) => {
    const { handle, name } = request.params as { handle: string; name: string };
    const userId = (request as { user?: { sub: string } }).user?.sub;
    const repo = await resolveRepo(handle, name);
    if (!repo || !canRead(repo, userId)) return reply.status(404).send({ error: "Not found" });
    if (!repo.storageKey) return reply.status(404).send({ error: "No git storage" });

    const { ref: refQ, path: pathQ } = request.query as { ref?: string; path?: string };
    const ref = refQ ?? await defaultBranch(repo.storageKey);
    const treePath = pathQ ?? "";

    const entries = await listTree(repo.storageKey, ref, treePath);
    if (entries.length === 0) {
      return reply.status(404).send({ error: treePath ? "Path not found or empty directory" : "Ref not found or empty tree" });
    }
    const readme = await withReadme(repo.storageKey, ref, treePath, entries);
    return { ref, path: treePath, entries, readme };
  });

  // GET /repos/:handle/:name/tree/:ref  (root listing)
  app.get("/repos/:handle/:name/tree/:ref", { preHandler: [app.optionalAuthenticate] }, async (request, reply) => {
    const { handle, name, ref } = request.params as { handle: string; name: string; ref: string };
    const userId = (request as { user?: { sub: string } }).user?.sub;
    const repo = await resolveRepo(handle, name);
    if (!repo || !canRead(repo, userId)) return reply.status(404).send({ error: "Not found" });
    if (!repo.storageKey) return reply.status(404).send({ error: "No git storage" });

    const entries = await listTree(repo.storageKey, ref, "");
    if (entries.length === 0) {
      return reply.status(404).send({ error: "Ref not found or empty tree" });
    }
    const readme = await withReadme(repo.storageKey, ref, "", entries);
    return { ref, path: "", entries, readme };
  });

  // GET /repos/:handle/:name/tree/:ref/*  (subdirectory listing)
  app.get("/repos/:handle/:name/tree/:ref/*", { preHandler: [app.optionalAuthenticate] }, async (request, reply) => {
    const { handle, name, ref } = request.params as { handle: string; name: string; ref: string };
    const treePath = (request.params as Record<string, string>)["*"] ?? "";
    const userId = (request as { user?: { sub: string } }).user?.sub;
    const repo = await resolveRepo(handle, name);
    if (!repo || !canRead(repo, userId)) return reply.status(404).send({ error: "Not found" });
    if (!repo.storageKey) return reply.status(404).send({ error: "No git storage" });

    const entries = await listTree(repo.storageKey, ref, treePath);
    if (entries.length === 0) return reply.status(404).send({ error: "Path not found or empty directory" });
    const readme = await withReadme(repo.storageKey, ref, treePath, entries);
    return { ref, path: treePath, entries, readme };
  });

  // GET /repos/:handle/:name/readme?ref=X&path=Y
  // Scans the directory at `path` (default: root) for a README file and returns its content.
  app.get("/repos/:handle/:name/readme", { preHandler: [app.optionalAuthenticate] }, async (request, reply) => {
    const { handle, name } = request.params as { handle: string; name: string };
    const userId = (request as { user?: { sub: string } }).user?.sub;
    const repo = await resolveRepo(handle, name);
    if (!repo || !canRead(repo, userId)) return reply.status(404).send({ error: "Not found" });
    if (!repo.storageKey) return reply.status(404).send({ error: "No git storage" });

    const { ref: refQ, path: pathQ } = request.query as { ref?: string; path?: string };
    const ref = refQ ?? await defaultBranch(repo.storageKey);
    const dirPath = pathQ ?? "";

    const entries = await listTree(repo.storageKey, ref, dirPath);
    const readmeEntry = findReadmeEntry(entries);
    if (!readmeEntry) return reply.status(404).send({ error: "No README found" });

    const content = await readFileAtBranch(repo.storageKey, ref, readmeEntry.path);
    if (content === null) return reply.status(404).send({ error: "README could not be read" });

    return { path: readmeEntry.path, name: readmeEntry.name, ref, content };
  });

  // GET /repos/:handle/:name/blob?path=X&ref=Y  (JSON, used by BlobViewer)
  app.get("/repos/:handle/:name/blob", { preHandler: [app.optionalAuthenticate] }, async (request, reply) => {
    const { handle, name } = request.params as { handle: string; name: string };
    const { path: filePath, ref: refQ } = request.query as { path?: string; ref?: string };
    const userId = (request as { user?: { sub: string } }).user?.sub;
    const repo = await resolveRepo(handle, name);
    if (!repo || !canRead(repo, userId)) return reply.status(404).send({ error: "Not found" });
    if (!repo.storageKey || !filePath) return reply.status(404).send({ error: "Missing path" });

    const ref = refQ ?? await defaultBranch(repo.storageKey);
    const text = await fileText({ id: repo.id, storageKey: repo.storageKey }, ref, filePath);
    if (text === null) return reply.status(404).send({ error: "File not found" });
    if ("tooLarge" in text) return reply.status(413).send({ error: "File too large to show", path: filePath, size: text.tooLarge });
    return { path: filePath, ref, content: text.content, encoding: "utf-8", ...(text.lfs ? { lfs: text.lfs } : {}) };
  });

  // GET /repos/:handle/:name/blob/:ref/*  (path-param variant, returns raw text/plain)
  app.get("/repos/:handle/:name/blob/:ref/*", { preHandler: [app.optionalAuthenticate] }, async (request, reply) => {
    const { handle, name, ref } = request.params as { handle: string; name: string; ref: string };
    const filePath = (request.params as Record<string, string>)["*"] ?? "";
    const userId = (request as { user?: { sub: string } }).user?.sub;
    const repo = await resolveRepo(handle, name);
    if (!repo || !canRead(repo, userId)) return reply.status(404).send({ error: "Not found" });
    if (!repo.storageKey || !filePath) return reply.status(404).send({ error: "Missing path" });

    const text = await fileText({ id: repo.id, storageKey: repo.storageKey }, ref, filePath);
    if (text === null) return reply.status(404).send({ error: "File not found" });
    if ("tooLarge" in text) return reply.status(413).send({ error: "File too large to show", path: filePath, size: text.tooLarge });
    return reply.type("text/plain").send(text.content);
  });
}
