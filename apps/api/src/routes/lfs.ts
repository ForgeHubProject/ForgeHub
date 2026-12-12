import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply } from "fastify";
import { prisma } from "../prisma.js";
import { canAdmin, canRead, canWrite, resolveRepo } from "../repo-access.js";
import { hasScope } from "../scopes.js";
import { siteOrigin } from "../site-origin.js";
import { LfsContentMismatch, isLfsOid, openLfsObject, writeLfsObject } from "../git-storage.js";
import { heldLfsSize } from "../lfs/pointers.js";
import { formatBytes, lfsEnabled, lfsLimitsFor } from "../lfs/settings.js";
import { overQuota, ownerLfsBytes, repoLfsUsage, type LfsOwner } from "../lfs/usage.js";
import { claimLfsObject } from "../lfs/sweep.js";
import { LFS_LINK_SECONDS, lfsLinkFromHeader, signLfsLink, type LfsLink, type LfsLinkAction } from "../lfs/links.js";
import { lfsMayRead, lfsUploadRefusal, type LfsActor } from "../lfs/access.js";
import { lfsSshActor, lfsSshSignInFromHeader } from "../lfs/ssh.js";
import { findRepoForGit, parseRepoNameWithGitSuffix, resolveActorFromAuthHeader } from "./git-http.js";

/**
 * Git LFS over HTTPS (#305): the batch API and the basic transfer, at
 * `/git/<owner>/<repo>.git/info/lfs`, where `git lfs` looks for it beside a
 * remote with no configuration.
 *
 *   POST objects/batch   which objects to move, and a link for each one
 *   PUT  objects/<oid>   upload one object, through its link
 *   GET  objects/<oid>   download one object, through its link
 *   POST verify          after an upload: is the object there now?
 *
 * and, for the repository's settings page, `GET /repos/<owner>/<repo>/lfs`:
 * what it stores, and what its owner stores against their cap.
 *
 * The batch call signs in as git does (password, session token or personal
 * access token), or with what git-lfs-authenticate handed out over SSH
 * (lfs/ssh.ts), and is checked as a clone or a push would be. Each object then
 * travels on its own short-lived link (lfs/links.ts), not the person's
 * credentials. A repository reaches only the objects it links (RepoLfsObject):
 * an upload is asked for again even when the server already holds the bytes for
 * another repository, or knowing a file's hash would be enough to read it out of
 * someone else's private repository.
 *
 * Spec: https://github.com/git-lfs/git-lfs/blob/main/docs/api/batch.md
 */

export const LFS_JSON = "application/vnd.git-lfs+json";

/** git-lfs asks about 100 objects at a time; far more than this isn't a client at work. */
export const MAX_BATCH_OBJECTS = 1000;

const LINK_REFUSED = "This object link isn't valid or has expired. Run the git command again.";
export const SSH_SIGN_IN_REFUSED = "This SSH sign-in isn't valid for this repository, or has expired. Run the git command again.";

export type RepoParams = { handle: string; repo: string };
type ObjectParams = RepoParams & { oid: string };
export type GitRepo = NonNullable<Awaited<ReturnType<typeof findRepoForGit>>>;

type Action = { href: string; header: Record<string, string>; expires_in: number };
type ObjectAnswer = {
  oid: string;
  size: unknown;
  authenticated?: true;
  actions?: Record<string, Action>;
  error?: { code: number; message: string };
};

export function sendError(reply: FastifyReply, status: number, message: string) {
  return reply.status(status).header("Content-Type", LFS_JSON).send(JSON.stringify({ message }));
}

export function askForCredentials(reply: FastifyReply) {
  reply.header("LFS-Authenticate", 'Basic realm="ForgeHub"');
  reply.header("WWW-Authenticate", 'Basic realm="ForgeHub"');
  return sendError(reply, 401, "Authentication required");
}

export const turnedOff = (reply: FastifyReply) => sendError(reply, 501, "Git LFS is turned off on this server.");

export async function repoFor(params: RepoParams): Promise<GitRepo | null> {
  const name = parseRepoNameWithGitSuffix(params.repo);
  if (!name) return null;
  const repo = await findRepoForGit(params.handle, name);
  return repo?.storageKey ? repo : null;
}

/** Who a link was signed for. */
const linkActor = (link: LfsLink): LfsActor => ({ userId: link.userId, deployKeyId: link.deployKeyId });

/** The link a request carries for `action` on `oid`, or null. */
function linkFor(authorization: string | undefined, action: LfsLinkAction, oid: unknown): LfsLink | null {
  const link = lfsLinkFromHeader(authorization);
  return link && link.action === action && link.oid === oid ? link : null;
}

/** Records that `repoId` holds the object: the row for its bytes, and the repository's link to them. */
async function linkObject(repoId: string, oid: string, size: number): Promise<void> {
  // Two pushes of the same file can race to create a row; the loser's work is already done.
  const exists = (err: unknown) => {
    if ((err as { code?: string }).code !== "P2002") throw err;
  };
  await prisma.lfsObject
    .upsert({ where: { oid }, create: { oid, size: BigInt(size) }, update: { orphanedAt: null } })
    .catch(exists);
  await prisma.repoLfsObject
    .upsert({ where: { repoId_oid: { repoId, oid } }, create: { repoId, oid }, update: {} })
    .catch(exists);
}

/** What storing these would take the owner over their cap, as each object's refusal. */
async function quotaRefusals(
  owner: LfsOwner,
  quotaBytes: number | null,
  wanted: { oid: string; size: number }[],
): Promise<Map<string, string>> {
  const refusals = new Map<string, string>();
  if (quotaBytes === null || wanted.length === 0) return refusals;
  const { used, over } = await overQuota(owner, quotaBytes, wanted);
  for (const oid of over) {
    refusals.set(
      oid,
      `This would take the repository owner's Git LFS storage over its limit of ${formatBytes(quotaBytes)} ` +
        `(${formatBytes(used)} used).`,
    );
  }
  return refusals;
}

/**
 * A single `bytes=` range, which git-lfs sends to resume a download. null means
 * the whole object: no range, or one this doesn't serve (several at once).
 */
export function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | "unsatisfiable" | null {
  const m = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start: number;
  let end: number;
  if (m[1] === "") {
    // The last N bytes.
    const n = Number(m[2]);
    if (n === 0) return "unsatisfiable";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return "unsatisfiable";
  return { start, end };
}

export async function lfsRoutes(app: FastifyInstance) {
  app.addContentTypeParser(LFS_JSON, { parseAs: "string" }, (_request, body, done) => {
    try {
      done(null, JSON.parse(body as string));
    } catch (err) {
      Object.assign(err as Error, { statusCode: 400 });
      done(err as Error, undefined);
    }
  });
  // An upload is the object's raw bytes, streamed to disk as they arrive. git-lfs
  // labels them with whatever type it guesses from the file, or with none.
  app.addContentTypeParser("*", (_request, payload, done) => done(null, payload));

  app.post<{ Params: RepoParams }>("/git/:handle/:repo/info/lfs/objects/batch", async (request, reply) => {
    if (!lfsEnabled()) return turnedOff(reply);
    const repo = await repoFor(request.params);
    if (!repo) return sendError(reply, 404, "Repository not found");

    const body = (request.body ?? {}) as { operation?: unknown; objects?: unknown; hash_algo?: unknown };
    const { operation, objects, hash_algo: hashAlgo } = body;
    if (operation !== "download" && operation !== "upload") {
      return sendError(reply, 422, 'operation must be "download" or "upload".');
    }
    if (!Array.isArray(objects)) return sendError(reply, 422, "objects must be a list.");
    if (hashAlgo !== undefined && hashAlgo !== "sha256") {
      return sendError(reply, 409, `This server stores objects by sha256, not ${String(hashAlgo)}.`);
    }
    if (objects.length > MAX_BATCH_OBJECTS) {
      return sendError(reply, 413, `Ask about at most ${MAX_BATCH_OBJECTS} objects at a time.`);
    }

    // Over SSH, git-lfs-authenticate's sign-in; over HTTPS, git's own credentials.
    let actor: LfsActor | undefined;
    const signIn = lfsSshSignInFromHeader(request.headers.authorization);
    if (signIn !== undefined) {
      if (!signIn || signIn.repoId !== repo.id || (operation === "upload" && signIn.operation !== "upload")) {
        return sendError(reply, 403, SSH_SIGN_IN_REFUSED);
      }
      const viaKey = await lfsSshActor(signIn);
      if (!viaKey) return sendError(reply, 403, "The SSH key this sign-in was made with has been removed.");
      actor = viaKey;
    } else {
      actor = await resolveActorFromAuthHeader(app, request);
    }
    if (!(await lfsMayRead(repo, actor ?? {}))) {
      return actor ? sendError(reply, 404, "Repository not found") : askForCredentials(reply);
    }
    if (operation === "upload") {
      if (!actor && !repo.archivedAt) return askForCredentials(reply);
      const refused = await lfsUploadRefusal(repo, actor ?? {});
      if (refused) return sendError(reply, 403, refused);
    }
    const who = { userId: actor?.userId, deployKeyId: actor?.deployKeyId };

    const limits = lfsLimitsFor(repo);
    const base =
      `${siteOrigin(request)}/git/${encodeURIComponent(request.params.handle)}/` +
      `${encodeURIComponent(request.params.repo)}/info/lfs`;
    const action = (link: Omit<LfsLink, "exp">, href: string): Action => ({
      href,
      header: { Authorization: `Bearer ${signLfsLink(link)}` },
      expires_in: LFS_LINK_SECONDS,
    });

    type Checked = { oid: string; size: number; held: number | null } | ObjectAnswer;
    const check = async (item: unknown): Promise<Checked> => {
      const { oid, size } = (item ?? {}) as { oid?: unknown; size?: unknown };
      if (typeof oid !== "string" || !isLfsOid(oid)) {
        return { oid: String(oid), size, error: { code: 422, message: "An object id is a SHA-256 in lowercase hex." } };
      }
      if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
        return { oid, size, error: { code: 422, message: "An object's size is a whole number of bytes." } };
      }
      return { oid, size, held: await heldLfsSize(repo.id, oid) };
    };
    const checked = await Promise.all(objects.map(check));
    // The uploads this batch would add to the owner's storage, in the order asked.
    const refusals =
      operation === "upload"
        ? await quotaRefusals(
            repo,
            limits.quotaBytes,
            checked.flatMap((c) =>
              "held" in c && c.held !== c.size && c.size <= limits.maxObjectBytes ? [{ oid: c.oid, size: c.size }] : [],
            ),
          )
        : new Map<string, string>();

    const answer = (c: Checked): ObjectAnswer => {
      if (!("held" in c)) return c;
      const { oid, size, held } = c;
      if (operation === "download") {
        if (held === null) return { oid, size, error: { code: 404, message: "Object does not exist" } };
        const link = { repoId: repo.id, oid, action: "download" as const, size: held, ...who };
        return { oid, size: held, authenticated: true, actions: { download: action(link, `${base}/objects/${oid}`) } };
      }
      if (held === size) return { oid, size }; // already here: nothing to send
      if (size > limits.maxObjectBytes) {
        const message = `${formatBytes(size)} is over this server's limit of ${formatBytes(limits.maxObjectBytes)} per file.`;
        return { oid, size, error: { code: 422, message } };
      }
      const refused = refusals.get(oid);
      if (refused) return { oid, size, error: { code: 507, message: refused } };
      const link = { repoId: repo.id, oid, action: "upload" as const, size, ...who };
      return {
        oid,
        size,
        authenticated: true,
        actions: { upload: action(link, `${base}/objects/${oid}`), verify: action(link, `${base}/verify`) },
      };
    };

    const answers = checked.map(answer);
    reply.header("Content-Type", LFS_JSON);
    return reply.send(JSON.stringify({ transfer: "basic", objects: answers, hash_algo: "sha256" }));
  });

  app.put<{ Params: ObjectParams }>("/git/:handle/:repo/info/lfs/objects/:oid", async (request, reply) => {
    if (!lfsEnabled()) return turnedOff(reply);
    const link = linkFor(request.headers.authorization, "upload", request.params.oid);
    if (!link) return sendError(reply, 403, LINK_REFUSED);
    const repo = await repoFor(request.params);
    if (!repo || repo.id !== link.repoId) return sendError(reply, 404, "Repository not found");
    // The link was signed for someone who could write; they may not any more.
    const refused = await lfsUploadRefusal(repo, linkActor(link));
    if (refused) return sendError(reply, 403, refused);
    const { maxObjectBytes, quotaBytes } = lfsLimitsFor(repo);
    if (link.size > maxObjectBytes) {
      return sendError(reply, 413, `This server's limit is ${formatBytes(maxObjectBytes)} per file.`);
    }
    // Checked again here: another push may have used the room since the batch.
    const overCap = (await quotaRefusals(repo, quotaBytes, [{ oid: link.oid, size: link.size }])).get(link.oid);
    if (overCap) return sendError(reply, 507, overCap);
    // git-lfs always sends the length, as S3 requires of an upload; with it the
    // HTTP parser itself stops a body at that many bytes.
    const declared = request.headers["content-length"];
    if (declared === undefined) return sendError(reply, 411, "An upload must give its length (Content-Length).");
    if (Number(declared) !== link.size) {
      return sendError(reply, 422, `The upload is ${declared} bytes, not the ${link.size} it was sent as.`);
    }

    const body = (request.body as Readable | undefined) ?? Readable.from([]);
    await claimLfsObject(link.oid);
    try {
      await writeLfsObject(link.oid, link.size, body);
    } catch (err) {
      if (err instanceof LfsContentMismatch) return sendError(reply, 422, err.message);
      throw err;
    }
    await linkObject(repo.id, link.oid, link.size);
    return reply.status(200).send();
  });

  app.get<{ Params: ObjectParams }>("/git/:handle/:repo/info/lfs/objects/:oid", async (request, reply) => {
    if (!lfsEnabled()) return turnedOff(reply);
    const link = linkFor(request.headers.authorization, "download", request.params.oid);
    if (!link) return sendError(reply, 403, LINK_REFUSED);
    const repo = await repoFor(request.params);
    if (!repo || repo.id !== link.repoId || !(await lfsMayRead(repo, linkActor(link)))) {
      return sendError(reply, 404, "Repository not found");
    }
    const size = await heldLfsSize(repo.id, link.oid);
    if (size === null) return sendError(reply, 404, "Object does not exist");

    reply.header("Content-Type", "application/octet-stream").header("Accept-Ranges", "bytes");
    const range = parseRange(request.headers.range, size);
    if (range === "unsatisfiable") {
      return reply.status(416).header("Content-Range", `bytes */${size}`).send();
    }
    if (range) {
      reply.status(206).header("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
      reply.header("Content-Length", range.end - range.start + 1);
      return reply.send(openLfsObject(link.oid, range));
    }
    reply.header("Content-Length", size);
    return reply.send(openLfsObject(link.oid));
  });

  app.post<{ Params: RepoParams }>("/git/:handle/:repo/info/lfs/verify", async (request, reply) => {
    if (!lfsEnabled()) return turnedOff(reply);
    const { oid, size } = (request.body ?? {}) as { oid?: unknown; size?: unknown };
    const link = linkFor(request.headers.authorization, "upload", oid);
    if (!link) return sendError(reply, 403, LINK_REFUSED);
    const repo = await repoFor(request.params);
    if (!repo || repo.id !== link.repoId) return sendError(reply, 404, "Repository not found");
    const held = await heldLfsSize(repo.id, link.oid);
    if (held === null) return sendError(reply, 404, "Object does not exist");
    if (held !== size) return sendError(reply, 422, `The stored object is ${held} bytes, not ${String(size)}.`);
    reply.header("Content-Type", LFS_JSON);
    return reply.send("{}");
  });

  // What the repository stores in Git LFS, and its owner against their cap: for its settings page.
  app.get<{ Params: { handle: string; name: string } }>(
    "/repos/:handle/:name/lfs",
    { preHandler: [app.authenticate] },
    async (request, reply) => {
      const repo = await resolveRepo(request.params.handle, request.params.name);
      if (!repo || !canRead(repo, request.user.sub)) return reply.status(404).send({ error: "Not found" });
      if (!canAdmin(repo, request.user.sub)) {
        return reply.status(403).send({ error: "Only the repository's admins can see its storage" });
      }
      const limits = lfsLimitsFor(repo);
      const [usage, ownerBytes] = await Promise.all([repoLfsUsage(repo.id), ownerLfsBytes(repo)]);
      return {
        enabled: lfsEnabled(),
        repo: usage,
        owner: { bytes: ownerBytes, quotaBytes: limits.quotaBytes },
        maxObjectBytes: limits.maxObjectBytes,
      };
    },
  );
}
