import { spawn } from "node:child_process";
import bcrypt from "bcryptjs";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { bareRepoPathFromKey } from "../git-storage.js";
import { prisma } from "../prisma.js";
import { hashToken } from "../tokens.js";
import { sessionActive } from "../session-service.js";
import { FULL_SCOPES, hasScope, parseScopes, type PatScope } from "../scopes.js";
import { preparePushProtection, pusherEnv, runPostReceiveEffects, snapshotHeadShas } from "../git-push-shared.js";
import { canRead, canWrite, redirectedRepoId, repoAccessInclude, repoByOwningHandleWhere } from "../repo-access.js";

/**
 * The authenticated actor plus the scopes their credential carries. Session/JWT
 * and interactive-password auth are unscoped (full power); a Personal Access
 * Token carries exactly the scopes it was minted with, so a push can require
 * `repo:write` (issue #87).
 */
export type ActorAuth = { userId: string; scopes: PatScope[] };

type GitService = "git-upload-pack" | "git-receive-pack";

function pktLine(data: string): string {
  const len = Buffer.byteLength(data) + 4;
  return `${len.toString(16).padStart(4, "0")}${data}`;
}

export function parseRepoNameWithGitSuffix(rawRepo: string): string | null {
  const repo = rawRepo.toLowerCase();
  if (!repo.endsWith(".git")) {
    return null;
  }
  return repo.slice(0, -4);
}

/**
 * The actor a session JWT names; undefined once that session is revoked (signed
 * out, or a password change, #258); null when `token` isn't a JWT at all.
 */
async function jwtActor(app: FastifyInstance, token: string): Promise<ActorAuth | undefined | null> {
  let payload: { sub?: string; sid?: string };
  try {
    payload = await app.jwt.verify<{ sub?: string; sid?: string }>(token);
  } catch {
    return null;
  }
  if (!payload.sub || (payload.sid && !(await sessionActive(payload.sid)))) return undefined;
  return { userId: payload.sub, scopes: [...FULL_SCOPES] };
}

export async function resolveActorFromAuthHeader(
  app: FastifyInstance,
  request: FastifyRequest,
): Promise<ActorAuth | undefined> {
  const header = request.headers.authorization;
  if (!header) return undefined;

  if (header.startsWith("Bearer ")) {
    const token = header.slice("Bearer ".length).trim();
    if (!token) return undefined;
    return (await jwtActor(app, token)) ?? undefined;
  }

  if (header.startsWith("Basic ")) {
    const encoded = header.slice("Basic ".length).trim();
    if (!encoded) return undefined;
    try {
      const decoded = Buffer.from(encoded, "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      if (sep < 0) return undefined;
      const username = decoded.slice(0, sep).trim();
      const password = decoded.slice(sep + 1).trim();
      if (!password) return undefined;

      // Accept JWT token as password (for scripted/CI usage) — unscoped/full.
      const viaJwt = await jwtActor(app, password);
      if (viaJwt !== null) return viaJwt;

      // Accept a Personal Access Token as password (scoped, named, revocable — see /auth/tokens)
      const pat = await prisma.personalAccessToken.findUnique({ where: { tokenHash: hashToken(password) } });
      if (pat) {
        if (pat.expiresAt && pat.expiresAt.getTime() < Date.now()) return undefined;
        prisma.personalAccessToken.update({ where: { id: pat.id }, data: { lastUsedAt: new Date() } }).catch(() => {});
        return { userId: pat.userId, scopes: parseScopes(pat.scopes) };
      }

      // Accept handle-or-email + ForgeHub password (for interactive git prompts) — full.
      // Not for a two-factor account (#258): a password alone isn't enough, so git
      // takes a token instead, like GitHub.
      const user = await prisma.user.findFirst({
        where: { OR: [{ handle: username.toLowerCase() }, { email: username.toLowerCase() }] },
        select: { id: true, passwordHash: true, totpEnabledAt: true },
      });
      if (user && await bcrypt.compare(password, user.passwordHash) && !user.totpEnabledAt) {
        return { userId: user.id, scopes: [...FULL_SCOPES] };
      }
    } catch { /* ignore */ }
  }

  return undefined;
}

function pipeGitService(
  reply: FastifyReply,
  request: FastifyRequest,
  service: GitService,
  repoPath: string,
  advertiseRefs: boolean,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = [
      service.replace("git-", ""),
      "--stateless-rpc",
      ...(advertiseRefs ? ["--advertise-refs"] : []),
      repoPath,
    ];
    const child = spawn("git", args, { stdio: ["pipe", "pipe", "pipe"], ...(env ? { env } : {}) });

    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    reply.raw.statusCode = 200;
    reply.raw.setHeader("Cache-Control", "no-cache");
    reply.raw.setHeader(
      "Content-Type",
      advertiseRefs ? `application/x-${service}-advertisement` : `application/x-${service}-result`,
    );

    if (advertiseRefs) {
      reply.raw.write(pktLine(`# service=${service}\n`));
      reply.raw.write("0000");
    }

    child.stdout.pipe(reply.raw, { end: true });

    if (advertiseRefs) {
      request.raw.resume();
    } else {
      const bodyStream = (request.body as NodeJS.ReadableStream | undefined) ?? request.raw;
      bodyStream.pipe(child.stdin);
    }

    child.on("error", (err) => {
      reject(err);
    });

    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(stderr || `git ${service} exited with ${code}`));
        return;
      }
      resolve();
    });
  });
}

export async function gitHttpRoutes(app: FastifyInstance) {
  app.addContentTypeParser(/^application\/x-git-.*$/, (request, payload, done) => {
    done(null, payload);
  });

  app.get("/git/:handle/:repo/info/refs", async (request, reply) => {
    const query = request.query as { service?: string };
    const service = query.service as GitService | undefined;
    if (service !== "git-upload-pack" && service !== "git-receive-pack") {
      return reply.status(400).send({ error: "Invalid service query parameter" });
    }

    const { handle: handleRaw, repo: repoRaw } = request.params as { handle: string; repo: string };
    const repoName = parseRepoNameWithGitSuffix(repoRaw);
    if (!repoName) {
      return reply.status(404).send({ error: "Repository not found" });
    }

    const repo = await findRepoForGit(handleRaw, repoName);
    if (!repo || !repo.storageKey) {
      return reply.status(404).send({ error: "Repository not found" });
    }

    const actor = await resolveActorFromAuthHeader(app, request);
    const actorId = actor?.userId;
    const read = canRead(repo, actorId);
    // A push needs both repo-role write AND (for PAT credentials) the repo:write scope.
    const write = canWrite(repo, actorId) && (!actor || hasScope(actor.scopes, "repo:write"));

    if (service === "git-receive-pack" && !write) {
      // 401 + WWW-Authenticate so git knows to prompt for credentials.
      // Without this, git just prints "403" and never asks for a password.
      if (!actorId) {
        reply.header("WWW-Authenticate", 'Basic realm="ForgeHub"');
        return reply.status(401).send({ error: "Authentication required" });
      }
      // Authenticated but the token lacks repo:write → scope error, not a role error.
      if (canWrite(repo, actorId) && actor && !hasScope(actor.scopes, "repo:write")) {
        return reply.status(403).send({ error: "Token is missing the 'repo:write' scope" });
      }
      return reply.status(403).send({ error: "Write access denied" });
    }
    if (service === "git-upload-pack" && !read) {
      if (!actorId) {
        reply.header("WWW-Authenticate", 'Basic realm="ForgeHub"');
        return reply.status(401).send({ error: "Authentication required" });
      }
      return reply.status(404).send({ error: "Repository not found" });
    }

    const repoPath = bareRepoPathFromKey(repo.storageKey);
    await pipeGitService(reply, request, service, repoPath, true);
    return reply;
  });

  app.post("/git/:handle/:repo/git-upload-pack", async (request, reply) => {
    const { handle: handleRaw, repo: repoRaw } = request.params as { handle: string; repo: string };
    const repoName = parseRepoNameWithGitSuffix(repoRaw);
    if (!repoName) {
      return reply.status(404).send({ error: "Repository not found" });
    }

    const repo = await findRepoForGit(handleRaw, repoName);
    if (!repo || !repo.storageKey) {
      return reply.status(404).send({ error: "Repository not found" });
    }

    const actor = await resolveActorFromAuthHeader(app, request);
    if (!canRead(repo, actor?.userId)) {
      return reply.status(404).send({ error: "Repository not found" });
    }

    const repoPath = bareRepoPathFromKey(repo.storageKey);
    await pipeGitService(reply, request, "git-upload-pack", repoPath, false);
    return reply;
  });

  app.post("/git/:handle/:repo/git-receive-pack", async (request, reply) => {
    const { handle: handleRaw, repo: repoRaw } = request.params as { handle: string; repo: string };
    const repoName = parseRepoNameWithGitSuffix(repoRaw);
    if (!repoName) {
      return reply.status(404).send({ error: "Repository not found" });
    }

    const repo = await findRepoForGit(handleRaw, repoName);
    if (!repo || !repo.storageKey) {
      return reply.status(404).send({ error: "Repository not found" });
    }

    const actor = await resolveActorFromAuthHeader(app, request);
    if (!actor) {
      reply.header("WWW-Authenticate", 'Basic realm="ForgeHub"');
      return reply.status(401).send({ error: "Authentication required" });
    }
    const actorId = actor.userId;
    if (!canWrite(repo, actorId)) {
      return reply.status(403).send({ error: "Write access denied" });
    }
    // PAT credentials must carry the repo:write scope to push (issue #87).
    if (!hasScope(actor.scopes, "repo:write")) {
      return reply.status(403).send({ error: "Token is missing the 'repo:write' scope" });
    }

    const repoPath = bareRepoPathFromKey(repo.storageKey);

    // Branch protection (issue #85): make sure the pre-receive hook is installed
    // (backfills repos predating the feature) and refresh its rules file from the
    // DB so it enforces the current policy. The hook rejects protected-branch
    // violations BEFORE the pack is accepted (pre-receive); server-side merges push
    // through local git with FORGEHUB_INTERNAL_PUSH=1 and bypass it. Shared with the
    // SSH transport (issue #116) so both write paths enforce identically.
    await preparePushProtection(app, repo.id, repo.storageKey, repoPath);

    // Snapshot all branch SHAs before the push, run receive-pack, then fire the
    // shared post-receive side effects (ingestion + webhooks + CI). Both effects
    // are identical to the SSH transport's, so a push is indistinguishable
    // downstream regardless of transport.
    const shasBefore = await snapshotHeadShas(repoPath);

    // The pre-receive hook lets the pusher change the paths they hold Git LFS locks on.
    await pipeGitService(reply, request, "git-receive-pack", repoPath, false, pusherEnv(actorId));

    await runPostReceiveEffects(app, { id: repo.id, storageKey: repo.storageKey }, actorId, repoPath, shasBefore);

    return reply;
  });
}

/** The repository a git URL names, following a rename's redirect (#256) so old clones keep working. */
export async function findRepoForGit(handle: string, name: string) {
  const repo = await prisma.repo.findFirst({ where: repoByOwningHandleWhere(handle, name), include: repoAccessInclude });
  if (repo) return repo;
  const id = await redirectedRepoId(handle, name);
  return id ? prisma.repo.findFirst({ where: { id }, include: repoAccessInclude }) : null;
}
