import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { canAdmin, canRead, canWrite, resolveRepo, type RepoAccessInput } from "../repo-access.js";
import { hasScope } from "../scopes.js";
import { lfsEnabled } from "../lfs/settings.js";
import {
  createLfsLock,
  findLfsLock,
  listLfsLocks,
  lockJson,
  lockPath,
  pageSize,
  releaseLfsLock,
  type LockRow,
} from "../lfs/locks.js";
import { lfsMayRead, lfsUploadRefusal, type LfsActor } from "../lfs/access.js";
import { lfsSshActor, lfsSshSignInFromHeader } from "../lfs/ssh.js";
import { resolveActorFromAuthHeader, type ActorAuth } from "./git-http.js";
import {
  LFS_JSON, SSH_SIGN_IN_REFUSED, askForCredentials, repoFor, sendError, turnedOff, type GitRepo, type RepoParams,
} from "./lfs.js";

/**
 * Git LFS locks (#305), for the git-lfs client and for the website.
 *
 *   POST /git/<o>/<r>.git/info/lfs/locks              lock a path
 *   GET  /git/<o>/<r>.git/info/lfs/locks              list locks (?path, ?id, ?cursor, ?limit)
 *   POST /git/<o>/<r>.git/info/lfs/locks/verify       before a push: my locks and everyone else's
 *   POST /git/<o>/<r>.git/info/lfs/locks/<id>/unlock  let go of one (force: someone else's, admins only)
 *
 *   GET    /repos/:handle/:name/lfs/locks             the same, for the file page and settings
 *   POST   /repos/:handle/:name/lfs/locks
 *   DELETE /repos/:handle/:name/lfs/locks/:id
 *
 * The client signs in as it does for the batch API: git's credentials over
 * HTTPS, or over SSH the sign-in git-lfs-authenticate gave it (an upload one to
 * change locks). Locking and unlocking take write access, as a push does; anyone
 * who can read the repository sees its locks. A deploy key holds none: it may
 * list them and, if it can push, verify (all of them are someone else's).
 * What a lock stops is in lfs/locks.ts.
 *
 * Spec: https://github.com/git-lfs/git-lfs/blob/main/docs/api/locking.md
 */

type LockParams = RepoParams & { id: string };

/** Why `actor` may not lock or unlock in `repo`, or null when they may. */
function lockRefusal(repo: RepoAccessInput, userId: string, scopes?: ActorAuth["scopes"]): string | null {
  if (repo.archivedAt) return "This repository is archived and read-only.";
  if (!canWrite(repo, userId)) return "Write access denied";
  if (scopes && !hasScope(scopes, "repo:write")) return "Token is missing the 'repo:write' scope";
  return null;
}

/** Unlocking someone else's lock: only with force, and only for an admin. */
function unlockRefusal(repo: RepoAccessInput, userId: string, lock: LockRow, force: boolean): string | null {
  if (lock.ownerId === userId) return null;
  if (!force) {
    return `This lock is held by @${lock.owner.handle}. A repository admin can unlock it anyway with --force.`;
  }
  if (!canAdmin(repo, userId)) return "Only a repository admin can unlock a file someone else has locked.";
  return null;
}

function sendLfs(reply: FastifyReply, status: number, body: unknown) {
  return reply.status(status).header("Content-Type", LFS_JSON).send(JSON.stringify(body));
}

/** Who is looking: whether they may lock (write access) and unlock anyone's (admin). */
type Viewer = { userId?: string; canLock: boolean; canUnlockAny: boolean };

function viewerOf(repo: RepoAccessInput, userId: string | undefined): Viewer {
  const canLock = !!userId && canWrite(repo, userId);
  return { userId, canLock, canUnlockAny: canLock && canAdmin(repo, userId) };
}

/** A lock as the website shows it to `viewer`. */
function webLock(lock: LockRow, viewer: Viewer) {
  const mine = !!viewer.userId && lock.ownerId === viewer.userId;
  return {
    id: lock.id,
    path: lock.path,
    lockedAt: lock.lockedAt.toISOString(),
    owner: { id: lock.ownerId, handle: lock.owner.handle },
    mine,
    canUnlock: viewer.canLock && (mine || viewer.canUnlockAny),
  };
}

const alreadyLocked = (lock: LockRow) => `${lock.path} is already locked by @${lock.owner.handle}.`;

export async function lfsLockRoutes(app: FastifyInstance) {
  app.addContentTypeParser(LFS_JSON, { parseAs: "string" }, (_request, body, done) => {
    try {
      done(null, JSON.parse(body as string));
    } catch (err) {
      Object.assign(err as Error, { statusCode: 400 });
      done(err as Error, undefined);
    }
  });

  /**
   * Who a client call comes from: git's credentials over HTTPS, or over SSH the
   * sign-in git-lfs-authenticate gave (`upload`: one that may change things).
   */
  const clientActor = async (
    repo: GitRepo,
    request: FastifyRequest,
    reply: FastifyReply,
    upload: boolean,
  ): Promise<{ actor?: LfsActor } | { sent: FastifyReply }> => {
    const signIn = lfsSshSignInFromHeader(request.headers.authorization);
    if (signIn === undefined) return { actor: await resolveActorFromAuthHeader(app, request) };
    if (!signIn || signIn.repoId !== repo.id || (upload && signIn.operation !== "upload")) {
      return { sent: sendError(reply, 403, SSH_SIGN_IN_REFUSED) };
    }
    const viaKey = await lfsSshActor(signIn);
    if (!viaKey) return { sent: sendError(reply, 403, "The SSH key this sign-in was made with has been removed.") };
    return { actor: viaKey };
  };

  /**
   * The repository and who may change its locks (a person who can push, or for
   * verify a deploy key that can), or the reply already sent when there's none.
   */
  const writer = async (params: RepoParams, request: FastifyRequest, reply: FastifyReply) => {
    if (!lfsEnabled()) return { sent: turnedOff(reply) };
    const repo = await repoFor(params);
    if (!repo) return { sent: sendError(reply, 404, "Repository not found") };
    const got = await clientActor(repo, request, reply, true);
    if ("sent" in got) return got;
    const actor = got.actor;
    if (!actor) return { sent: askForCredentials(reply) };
    if (!(await lfsMayRead(repo, actor))) return { sent: sendError(reply, 404, "Repository not found") };
    const refused = await lfsUploadRefusal(repo, actor);
    if (refused) return { sent: sendError(reply, 403, refused) };
    return { repo, actor };
  };
  const NO_DEPLOY_KEYS = "A deploy key can't lock or unlock files: a lock belongs to a person.";

  app.post<{ Params: RepoParams }>("/git/:handle/:repo/info/lfs/locks", async (request, reply) => {
    const who = await writer(request.params, request, reply);
    if ("sent" in who) return who.sent;
    const userId = who.actor.userId;
    if (!userId) return sendError(reply, 403, NO_DEPLOY_KEYS);
    const path = lockPath((request.body as { path?: unknown } | undefined)?.path);
    if (!path) return sendError(reply, 422, "path must name a file from the repository's root.");
    const result = await createLfsLock(who.repo.id, userId, path);
    if ("existing" in result) {
      return sendLfs(reply, 409, { lock: lockJson(result.existing), message: alreadyLocked(result.existing) });
    }
    return sendLfs(reply, 201, { lock: lockJson(result.created) });
  });

  app.get<{ Params: RepoParams; Querystring: Record<string, string | undefined> }>(
    "/git/:handle/:repo/info/lfs/locks",
    async (request, reply) => {
      if (!lfsEnabled()) return turnedOff(reply);
      const repo = await repoFor(request.params);
      if (!repo) return sendError(reply, 404, "Repository not found");
      const got = await clientActor(repo, request, reply, false);
      if ("sent" in got) return got.sent;
      if (!(await lfsMayRead(repo, got.actor ?? {}))) {
        return got.actor ? sendError(reply, 404, "Repository not found") : askForCredentials(reply);
      }
      const { path, id, cursor, limit: rawLimit } = request.query;
      const limit = pageSize(rawLimit);
      if (limit === null) return sendError(reply, 422, "limit must be a whole number above 0.");
      const page = await listLfsLocks(repo.id, {
        path: path === undefined ? undefined : (lockPath(path) ?? path),
        id,
        cursor,
        limit,
      });
      return sendLfs(reply, 200, {
        locks: page.locks.map(lockJson),
        ...(page.nextCursor ? { next_cursor: page.nextCursor } : {}),
      });
    },
  );

  app.post<{ Params: RepoParams }>("/git/:handle/:repo/info/lfs/locks/verify", async (request, reply) => {
    const who = await writer(request.params, request, reply);
    if ("sent" in who) return who.sent;
    const body = (request.body ?? {}) as { cursor?: unknown; limit?: unknown };
    const limit = pageSize(body.limit);
    if (limit === null) return sendError(reply, 422, "limit must be a whole number above 0.");
    const page = await listLfsLocks(who.repo.id, {
      cursor: typeof body.cursor === "string" ? body.cursor : undefined,
      limit,
    });
    const mine = (lock: LockRow) => lock.ownerId === who.actor.userId;
    return sendLfs(reply, 200, {
      ours: page.locks.filter(mine).map(lockJson),
      theirs: page.locks.filter((l) => !mine(l)).map(lockJson),
      ...(page.nextCursor ? { next_cursor: page.nextCursor } : {}),
    });
  });

  app.post<{ Params: LockParams }>("/git/:handle/:repo/info/lfs/locks/:id/unlock", async (request, reply) => {
    const who = await writer(request.params, request, reply);
    if ("sent" in who) return who.sent;
    const userId = who.actor.userId;
    if (!userId) return sendError(reply, 403, NO_DEPLOY_KEYS);
    const lock = await findLfsLock(who.repo.id, request.params.id);
    if (!lock) return sendError(reply, 404, "Lock not found");
    const force = (request.body as { force?: unknown } | undefined)?.force === true;
    const refused = unlockRefusal(who.repo, userId, lock, force);
    if (refused) return sendError(reply, 403, refused);
    await releaseLfsLock(lock.id);
    return sendLfs(reply, 200, { lock: lockJson(lock) });
  });

  // ── the website ──────────────────────────────────────────────────────────────

  const write = app.requireScope("repo:write");
  type WebParams = { handle: string; name: string };
  const offForWeb = (reply: FastifyReply) =>
    reply.status(404).send({ error: "Git LFS is turned off on this server", lfsOff: true });

  app.get<{ Params: WebParams; Querystring: Record<string, string | undefined> }>(
    "/repos/:handle/:name/lfs/locks",
    { preHandler: [app.optionalAuthenticate] },
    async (request, reply) => {
      if (!lfsEnabled()) return offForWeb(reply);
      const repo = await resolveRepo(request.params.handle, request.params.name);
      const userId = request.user?.sub;
      if (!repo || !canRead(repo, userId)) return reply.status(404).send({ error: "Not found" });
      const limit = pageSize(request.query.limit);
      if (limit === null) return reply.status(400).send({ error: "limit must be a whole number above 0" });
      const path = request.query.path;
      const page = await listLfsLocks(repo.id, {
        path: path === undefined ? undefined : (lockPath(path) ?? path),
        cursor: request.query.cursor,
        limit,
      });
      const viewer = viewerOf(repo, userId);
      return {
        locks: page.locks.map((l) => webLock(l, viewer)),
        nextCursor: page.nextCursor ?? null,
        canLock: viewer.canLock,
        canUnlockAny: viewer.canUnlockAny,
      };
    },
  );

  app.post<{ Params: WebParams }>(
    "/repos/:handle/:name/lfs/locks",
    { preHandler: [app.authenticate, write] },
    async (request, reply) => {
      if (!lfsEnabled()) return offForWeb(reply);
      const repo = await resolveRepo(request.params.handle, request.params.name);
      const userId = request.user.sub;
      if (!repo || !canRead(repo, userId)) return reply.status(404).send({ error: "Not found" });
      const refused = lockRefusal(repo, userId);
      if (refused) return reply.status(403).send({ error: refused });
      const path = lockPath((request.body as { path?: unknown } | undefined)?.path);
      if (!path) return reply.status(400).send({ error: "path must name a file from the repository's root" });
      const result = await createLfsLock(repo.id, userId, path);
      if ("existing" in result) {
        return reply.status(409).send({ error: alreadyLocked(result.existing), lock: webLock(result.existing, viewerOf(repo, userId)) });
      }
      return reply.status(201).send({ lock: webLock(result.created, viewerOf(repo, userId)) });
    },
  );

  app.delete<{ Params: WebParams & { id: string } }>(
    "/repos/:handle/:name/lfs/locks/:id",
    { preHandler: [app.authenticate, write] },
    async (request, reply) => {
      if (!lfsEnabled()) return offForWeb(reply);
      const repo = await resolveRepo(request.params.handle, request.params.name);
      const userId = request.user.sub;
      if (!repo || !canRead(repo, userId)) return reply.status(404).send({ error: "Not found" });
      const refused = lockRefusal(repo, userId);
      if (refused) return reply.status(403).send({ error: refused });
      const lock = await findLfsLock(repo.id, request.params.id);
      if (!lock) return reply.status(404).send({ error: "Lock not found" });
      // The website asks before it unlocks someone else's file: that's the force.
      const notAllowed = unlockRefusal(repo, userId, lock, true);
      if (notAllowed) return reply.status(403).send({ error: notAllowed });
      await releaseLfsLock(lock.id);
      return { lock: webLock(lock, viewerOf(repo, userId)) };
    },
  );
}
