import { extname } from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";
import { canRead, resolveRepo } from "../repo-access.js";
import { git, formatsAtCommit } from "../git-utils.js";
import { lfsMissingBody, openFileStream, readFileBytes, statFile, type FileRead } from "../lfs/files.js";
import { rawblobMaxBytes, RAWBLOB_SHARED_MAX_AGE_SECONDS } from "../rawblob-limits.js";
import { ifRangeHolds, parseRange } from "../http-range.js";
import { officialHandlerId, officialWasmDiffOutcome } from "../fhr/official-handlers.js";
import { fileMaxBytes, formatSize } from "../fhr/limits.js";

// Semantic diff for a single file across one commit, computed on demand from
// the two git blobs. This is the bridge that lets the commit/PR file views show
// a format-aware diff (e.g. a glTF scene change tree) where a text patch would
// be meaningless — rendered by the FHR renderer bundle (SPEC-RENDERING §4).
export async function fileDiffRoutes(app: FastifyInstance) {
  app.get(
    "/repos/:handle/:name/filediff",
    { preHandler: [app.optionalAuthenticate] },
    async (request, reply) => {
      const { handle, name } = request.params as { handle: string; name: string };
      const { path: filePath, sha, base, basePath } = request.query as {
        path?: string;
        sha?: string;
        base?: string;
        basePath?: string;
      };
      const userId = (request as { user?: { sub: string } }).user?.sub;

      if (!filePath || !sha) {
        return reply.status(400).send({ error: "'path' and 'sha' query params are required" });
      }

      const repo = await resolveRepo(handle, name);
      if (!repo || !canRead(repo, userId)) return reply.status(404).send({ error: "Repository not found" });
      const storageKey = repo.storageKey;
      if (!storageKey) return reply.status(404).send({ error: "Repository has no storage" });

      // FHR's manifest is the single source of truth for what is semantically
      // diffable: a file qualifies iff the manifest maps its extension to an
      // official handler AND the repo's .forge/formats at this commit has it in
      // effect: listed, or no list at all, and not ignored (formatsInEffect).
      // ForgeHub holds no format knowledge or handlers of its own (#74). A community
      // (non-official) extension resolves to null here and is never run
      // server-side; that path belongs to the consented client sandbox (#70).
      const { active: activeExts, ignored } = await formatsAtCommit(storageKey, sha);
      const ext = extname(filePath).toLowerCase();
      let handlerId: string | null;
      try {
        handlerId = await officialHandlerId(ext);
      } catch {
        // Manifest unreachable with no cached copy — can't authorize a diff.
        return reply.status(503).send({ error: "Official FHR handler unavailable and no local fallback" });
      }
      if (!handlerId || ignored.has(ext)) {
        // Genuinely unsupported (no official handler exists for this extension
        // at all, nothing to opt into) or deliberately ignored by the repo
        // (`forge formats ignore`, which silences the nudge): the honest 404
        // stands and the client falls back to its raw/text diff.
        return reply.status(404).send({ error: "No semantic handler for this file" });
      }
      if (!activeExts.has(ext)) {
        // Fixable: an official handler exists, the repo just hasn't opted the
        // extension into .forge/formats at this commit. Not an error — answer
        // 200 with a structured call-to-action payload the web view renders as
        // "run this to enable it" instead of a dead-end (#73). The hint lists
        // both verbs: `add` opts in, `ignore` records a deliberate opt-out and
        // silences the nudge (forge#31).
        return {
          status: "format-not-enabled",
          path: filePath,
          ext,
          message: `Format ${ext} is not added to this repo's .forge/formats.`,
          hint: [`forge formats add ${ext}`, `forge formats ignore ${ext}`],
        };
      }

      // Base defaults to the commit's first parent; absent (root commit or an
      // added file) means an empty base blob.
      let baseSha = base;
      if (!baseSha) {
        try {
          baseSha = await git(storageKey, ["rev-parse", `${sha}^`]);
        } catch {
          baseSha = undefined;
        }
      }

      // A file kept in Git LFS is diffed as the object its pointer names (#305).
      const files = { id: repo.id, storageKey };
      const absent: FileRead = { kind: "missing" };
      // Read up to what the file's handler takes (FHR#74): no further.
      const limit = await fileMaxBytes(filePath);
      const [baseRead, headRead] = await Promise.all([
        // basePath is where the file lived before a rename; it defaults to `path`.
        baseSha ? readFileBytes(files, baseSha, basePath || filePath, limit) : Promise.resolve(absent),
        readFileBytes(files, sha, filePath, limit),
      ]);

      // Order matters, and it runs most-fundamental-first: a request that was
      // never well-formed cannot also be "too large", and a git that blew up
      // never established a size to compare. Answering 413 to a malformed
      // request whose *other* side happens to be over the cap would report a
      // limit as the reason a typo failed.
      //
      // A malformed request (a NUL in the path) is the client's, not ours.
      if (headRead.kind === "invalid" || baseRead.kind === "invalid") {
        return reply.status(400).send({ error: "Invalid 'path' or 'sha'" });
      }
      if (headRead.kind === "error" || baseRead.kind === "error") {
        return reply.status(500).send({ error: "Failed to read file content at this commit" });
      }
      // A pointer whose object was never uploaded here: the file exists, but
      // there is nothing to diff it with, and the pointer text isn't the file.
      const lfsMissing = [headRead, baseRead].find((r) => r.kind === "lfs-missing");
      if (lfsMissing?.kind === "lfs-missing") {
        return reply.status(404).send(lfsMissingBody(lfsMissing, filePath));
      }
      // The semantic engine is wasm and takes whole buffers, so this route is
      // genuinely capped — but a file over the cap is present, and saying
      // "File not found at this commit" about it is a lie (#157). 413 names the
      // real reason and carries the real size, so the client can say something
      // true and a bug report can quote a number.
      const oversized = [headRead, baseRead].find((r) => r.kind === "too-large");
      if (oversized?.kind === "too-large") return tooLarge(reply, filePath, oversized.size, limit);
      // A tree at the head path is not a file, and this route has known that
      // since the pre-flight — it just used to throw the answer away. Left
      // alone, a directory falls through as an empty head blob and the diff
      // reports the file as DELETED: a second untrue statement assembled out of
      // the same information /rawblob already answers honestly with a 404.
      if (headRead.kind === "not-blob") {
        return reply.status(404).send({ error: "Path is not a file at this commit", path: filePath });
      }
      // A tree at the *base* path where head is a real file is not a lie: the
      // file genuinely did not exist at that path before, so an empty base — an
      // "added" diff — is the honest reading, same as a missing base.
      //
      // Only a genuinely absent path reaches the 404 now. An added file still
      // has a missing base and diffs against empty bytes, exactly as before.
      if (headRead.kind !== "ok" && baseRead.kind !== "ok") {
        return reply.status(404).send({ error: "File not found at this commit" });
      }

      const baseBlob = baseRead.kind === "ok" ? baseRead.buf : Buffer.alloc(0);
      const headBlob = headRead.kind === "ok" ? headRead.buf : Buffer.alloc(0);

      // The official FHR wasm handler (resolved from the manifest) is the only
      // engine — the exact binary forge runs, so ForgeHub's diff matches the
      // CLI's (closes the producer/consumer drift in #59). ForgeHub has no
      // handler of its own to fall back on (#74): when the official wasm
      // handler can't run (release unreachable or the input is rejected), we
      // return 503.
      // The base/head commit SHAs are returned so a client renderer (e.g. the 3D
      // scene) can fetch the raw blobs via /rawblob to build geometry.
      const shas = { baseSha: baseSha ?? null, headSha: sha };
      try {
        const official = await officialWasmDiffOutcome(filePath, activeExts, baseBlob, headBlob);
        if (official.kind === "too-large") return tooLarge(reply, filePath, official.size, official.limit);
        if (official.kind === "timed-out") {
          // Too heavy for the server to finish in time: the same answer as too
          // large, so the file view offers to compute it on the reader's machine.
          return reply.status(413).send({
            error: `The server stopped this diff after ${Math.round(official.timeoutMs / 100) / 10} s`,
            reason: "timed-out",
            path: filePath,
            timeoutMs: official.timeoutMs,
          });
        }
        if (official.kind === "busy") {
          return reply
            .status(503)
            .header("Retry-After", "5")
            .send({ error: "The server is busy diffing other files like this one; try again in a moment", reason: "busy" });
        }
        if (official.kind !== "ok") {
          return reply.status(503).send({ error: "Official FHR handler unavailable and no local fallback" });
        }
        return {
          ...official.diff,
          handlerId: official.handlerId,
          path: filePath,
          engine: "wasm",
          ...shas,
          // The handler's preview media type (FHR SPEC §7), when it has one:
          // the client fetches /preview for each side to draw instead of the
          // raw blobs.
          ...(official.preview ? { preview: official.preview } : {}),
        };
      } catch (e) {
        return reply.status(500).send({ error: `diff failed: ${String(e)}` });
      }
    },
  );

  // Raw file bytes at a commit, as application/octet-stream — used by client
  // renderers that need the actual file (the gltf-scene 3D viewport fetches the
  // head blob to build its mesh), and by anyone who just wants the file.
  // Binary-safe, unlike the utf-8 /blob endpoints.
  //
  // There is deliberately NO size limit here by default. A contributor who can
  // push an arbitrarily large file has to be able to fetch it back; someone who
  // commits a huge asset is accepting the cost of their own connection, not
  // asking the server to decide for them. That is affordable because the
  // response is streamed straight off `git cat-file blob`: memory is
  // O(highWaterMark) per request rather than O(filesize), so there is no
  // resource for a ceiling to protect. (An operator may still opt into one —
  // see rawblob-limits.ts — but nothing is imposed on them.)
  //
  // The shape is decide-then-pump: one `cat-file --batch-check` pre-flight
  // settles 400/404/413/304/416 and yields the exact size *before a single
  // header is written*, then git's stdout is piped to the socket. Past that point the
  // only way to signal failure is to abort the connection, so nothing below the
  // pre-flight is allowed to be a judgement call.
  //
  // HEAD is registered explicitly rather than via Fastify's exposeHeadRoute,
  // which would run this handler in full and throw a spawned git child away.
  app.route({
    method: ["GET", "HEAD"],
    url: "/repos/:handle/:name/rawblob",
    exposeHeadRoute: false,
    preHandler: [app.optionalAuthenticate],
    handler: async (request, reply) => {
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

      // Everything that can refuse the request happens here, while the headers
      // are still writable. Past this point the only way to signal failure is to
      // abort the socket, so nothing below is allowed to be a judgement call.
      // A file kept in Git LFS is served as its object, not its pointer (#305).
      const files = { id: repo.id, storageKey };
      const stat = await statFile(files, sha, filePath);
      switch (stat.kind) {
        case "missing":
        // A tree/tag/commit at that path is not file bytes, and this route only
        // hands over file bytes. (It used to answer a directory with 200 and a
        // pretty-printed tree listing, because `git show <sha>:<dir>` exits 0.)
        case "not-blob":
          return reply.status(404).send({ error: "File not found at this commit" });
        case "lfs-missing":
          return reply.status(404).send(lfsMissingBody(stat, filePath));
        case "invalid":
          // The request itself can't be formed — a NUL in the path. That is the
          // caller's bug, and 400 says so rather than blaming the repository.
          return reply.status(400).send({ error: "Invalid 'path' or 'sha'" });
        case "error":
          return reply.status(500).send({ error: "Failed to read file content at this commit" });
      }

      // There is no size limit by default. An operator may opt into one; when
      // they haven't, this branch does not exist.
      const maxBytes = rawblobMaxBytes();
      if (maxBytes !== null && stat.size > maxBytes) {
        return reply.status(413).send({
          error: "File too large to serve",
          path: filePath,
          size: stat.size,
          limit: maxBytes,
        });
      }

      // The blob oid is a perfect strong validator and costs nothing — it is
      // already in hand from the pre-flight. (For a file in Git LFS it's the
      // object's SHA-256, which is just as good.) (@fastify/etag would hash the body
      // instead, which on a multi-gigabyte blob is exactly the O(filesize) work
      // streaming exists to avoid.) The same unchanged file at many commits
      // shares one ETag, so a client re-fetching it across revisions gets 304s
      // from different URLs.
      const etag = `"${stat.oid}"`;
      const isPublic = repo.visibility === "PUBLIC";
      const cacheControl = `${isPublic ? "public" : "private"}, ${
        // `immutable` is only truthful when the URL pins content. This route
        // resolves `sha` through git, so it also accepts a branch or tag name,
        // for which the same URL yields different bytes over time — those get
        // revalidation instead. (There is no separate ref-name variant of this
        // route; the two cases are the same URL shape, told apart here.)
        isCommitPinned(sha)
          ? // A commit-pinned URL's *bytes* never change, so a year and
            // `immutable` are honest — but the repo's *visibility* can change,
            // and a public→private flip must not leave a CDN serving the old
            // bytes for a year with revalidation suppressed. `s-maxage` bounds
            // only the shared copy; the browser cache that already has the
            // bytes keeps the full year. Private repos never reach a shared
            // cache in the first place, so they don't need it.
            `max-age=31536000${isPublic ? `, s-maxage=${RAWBLOB_SHARED_MAX_AGE_SECONDS}` : ""}, immutable`
          : "no-cache"
      }`;

      // Answered from the pre-flight alone: a validated 304 must not cost a git
      // child, which is the entire point of using the oid as the validator.
      if (ifNoneMatchHits(request.headers["if-none-match"], etag)) {
        return reply.status(304).header("ETag", etag).header("Cache-Control", cacheControl).send();
      }

      // A file kept in Git LFS can be read from any offset, so it answers a
      // `Range` (a resumed download, a reader that wants one part). A file kept
      // in git can't: git stores a blob compressed, and the only way to byte N
      // is through every byte before it. Serving its ranges would let a client
      // make the server read a whole file (about 0.6 s a GiB) for each few bytes
      // it asks for, so those stay whole, and say so with `Accept-Ranges: none`.
      // A HEAD answers which kind of file it is; a range is defined for GET only.
      const rangeable = stat.lfs;
      const range =
        rangeable && request.method === "GET" && ifRangeHolds(request.headers["if-range"], etag)
          ? parseRange(request.headers.range, stat.size)
          : null;
      if (range === "unsatisfiable") {
        return reply
          .status(416)
          .header("Content-Range", `bytes */${stat.size}`)
          .header("Accept-Ranges", "bytes")
          .header("ETag", etag)
          .send({ error: "The requested range is outside the file", size: stat.size });
      }

      const sendHeaders = () => {
        if (range) reply.status(206).header("Content-Range", `bytes ${range.start}-${range.end}/${stat.size}`);
        return reply
          .header("Content-Type", "application/octet-stream")
          // Content-Length comes from the pre-flight, not from a buffer:
          // Fastify only computes it for Buffers, and without it the response
          // goes chunked and a client cannot tell a truncated download from a
          // complete one, or show progress. On a very large file that is the
          // whole difference between "downloading" and "hung".
          .header("Content-Length", String(range ? range.end - range.start + 1 : stat.size))
          .header("ETag", etag)
          .header("Cache-Control", cacheControl)
          // `none` for a file kept in git (see above) stops download managers
          // from attempting resumes that would silently restart.
          .header("Accept-Ranges", rangeable ? "bytes" : "none")
          .header("X-Content-Type-Options", "nosniff");
      };

      // The whole HEAD answer is already in hand. Returning here is what keeps
      // a HEAD from spawning a git child only to throw its output away.
      if (request.method === "HEAD") return sendHeaders().send();

      // Nothing below counts, paces, times or bounds this transfer, and nothing
      // is allowed to: a download that is making progress is never interrupted
      // *by this process*, however slow it is and however large the blob,
      // because there is no mechanism here that could interrupt it. (The proxy
      // in front is not equally free of them — nginx's `send_timeout` imposes a
      // sub-KiB/s rate floor, documented in apps/web/nginx.conf. That is not a
      // reason to add anything here.) In particular this code MUST NOT
      // call `socket.setTimeout`. Doing so cancels the `keepAliveTimeout` that
      // Node arms from its own `finish` handler and leaks the connection reaper
      // API-wide; and a socket idle timer cannot distinguish a slow reader from
      // a stalled one anyway, because under backpressure it is reset on write
      // dispatch rather than on bytes leaving the host. `rawblob-limits.ts`
      // records both findings and what bounds the route instead (nginx's
      // per-client `limit_conn`, Node's own connection reaping, TCP
      // backpressure).
      //
      // If git dies mid-stream its stdout just EOFs, so Fastify ends the body
      // short of the Content-Length above and the socket then sits there,
      // looking like a download still in flight, until an unrelated keep-alive
      // timeout reaps it (72s under Fastify's default). Content-Length is what
      // makes the truncation *detectable*; cutting the connection is what makes
      // it detectable NOW instead of a minute and a bit later.
      //
      // It has to be the SOCKET, not `reply.raw`. Node detaches the socket from
      // the response the instant a body is ended — short or not — after which
      // `reply.raw.destroy()` finds `res.socket === null` and does nothing at
      // all. That is the very same lose-the-race-with-EOF bug as destroying
      // git's stdout, one layer up, and a fast consumer loses it every time.
      // Capturing the socket up front sidesteps the whole lifecycle question.
      //
      // NB: this is an abort, not a size or time limit. Nothing here reacts to
      // how big the blob is or how long the transfer takes — only to git itself
      // failing. A slow client stays served for as long as it keeps reading.
      const socket = reply.raw.socket;
      const file = openFileStream(files, stat, () => {
        // A HEAD cannot reach this line any more — it is answered above without
        // ever spawning a child. The guard stays because the failure it names is
        // real and cheap to keep out: a HEAD finishes long before a large blob
        // has drained, so the kill-on-close below lands on a still-running child
        // and reports a failure here, where tearing down the connection would
        // kill a perfectly good keep-alive socket. Measured over one reused
        // socket, every second HEAD came back ECONNRESET without it.
        if (request.method === "HEAD") return;
        // On a GET, `cat-file blob` exits 0 only after handing over the whole
        // object, so a failure means the body on the wire is short and this
        // connection has nothing left to say. (The success path cannot reach
        // here: the child is already gone with status 0 by the time Fastify
        // finishes the body, so killing it on close is a no-op.)
        reply.raw.destroy();
        socket?.destroy();
      }, range ?? undefined);
      // Fastify destroys the payload on disconnect and git dies on EPIPE, but
      // killing explicitly is deterministic and cheap — with no size ceiling, an
      // abandoned multi-gigabyte download must not leave a git process pinned.
      // This fires on normal completion too, where it is a no-op on an already
      // exited child.
      reply.raw.once("close", () => file.stop());
      sendHeaders();
      return reply.send(file.stream);
    },
  });
}

/** Does `sha` name an immutable object id (rather than a branch/tag that moves)? */
function isCommitPinned(sha: string): boolean {
  return /^[0-9a-f]{40}$|^[0-9a-f]{64}$/i.test(sha);
}

/**
 * RFC 9110 If-None-Match: a comma-separated list, `*`, or weak (`W/"…"`) forms.
 * Comparison is weak, which is what a conditional GET calls for.
 */
function ifNoneMatchHits(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  const strip = (v: string) => v.trim().replace(/^W\//, "");
  return raw.split(",").some((candidate) => {
    const value = strip(candidate);
    return value === "*" || value === etag;
  });
}

/**
 * 413 for a file over the handler limit (fhr/limits.ts): its real size and the
 * limit, so the reader is told something true and a bug report can quote both.
 */
function tooLarge(reply: FastifyReply, path: string, size: number, limit: number) {
  return reply.status(413).send({
    error: `The server diffs files up to ${formatSize(limit)}, and this one is ${formatSize(size)}`,
    reason: "too-large",
    path,
    size,
    limit,
  });
}
