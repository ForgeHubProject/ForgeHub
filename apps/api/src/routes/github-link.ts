import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { publicBase } from "../email-notify.js";
import { findGhost } from "../ghost.js";
import { prisma } from "../prisma.js";
import { canRead, repoAccessInclude } from "../repo-access.js";

// Link a GitHub account (#320) and claim the work imported under it (#324).
// Saves GitHub's number id, never the token.

// ─── Part 1: setup ───────────────────────────────────────────────────────────

const STATE_TTL_MS = 10 * 60_000;
const pending = new Map<string, { userId: string; redirectUri: string; expiresAt: number }>();

const finishBody = z.object({ code: z.string().min(1), state: z.string().min(1) });

const NOT_ON = "Linking a GitHub account isn't turned on for this server";
const TAKEN = "This GitHub account is already linked to another ForgeHub account";

type Link = { githubId: number; login: string; createdAt: Date };

// ─── Part 2: helpers ─────────────────────────────────────────────────────────

export function oauthConfig() {
  const clientId = process.env["FORGEHUB_GITHUB_CLIENT_ID"]?.trim();
  const clientSecret = process.env["FORGEHUB_GITHUB_CLIENT_SECRET"]?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

function publicLink(link: Link) {
  return { githubId: link.githubId, login: link.login, linkedAt: link.createdAt.toISOString() };
}

// ─── Part 3: one-time state ──────────────────────────────────────────────────

function newState(userId: string, redirectUri: string) {
  const now = Date.now();
  for (const [s, p] of pending) if (p.expiresAt <= now) pending.delete(s);
  const state = randomBytes(32).toString("base64url");
  pending.set(state, { userId, redirectUri, expiresAt: now + STATE_TTL_MS });
  return state;
}

function takeState(state: string, userId: string) {
  const p = pending.get(state);
  pending.delete(state);
  return p && p.expiresAt > Date.now() && p.userId === userId ? p : null;
}

// ─── Part 4: GitHub calls ────────────────────────────────────────────────────

async function askGithub(url: string, init: RequestInit = {}): Promise<any> {
  try {
    const res = await fetch(url, {
      ...init,
      headers: { Accept: "application/json", "User-Agent": "ForgeHub", ...init.headers },
      signal: AbortSignal.timeout(15_000),
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

async function exchangeCode(code: string, redirectUri: string, cfg: { clientId: string; clientSecret: string }) {
  const body = await askGithub("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: cfg.clientId, client_secret: cfg.clientSecret, code, redirect_uri: redirectUri }),
  });
  return typeof body?.access_token === "string" ? (body.access_token as string) : null;
}

async function fetchGithubUser(token: string) {
  const body = await askGithub("https://api.github.com/user", { headers: { Authorization: `Bearer ${token}` } });
  if (!Number.isSafeInteger(body?.id) || typeof body?.login !== "string") return null;
  return { id: body.id as number, login: body.login as string };
}

async function saveLink(userId: string, gh: { id: number; login: string }) {
  const taken = await prisma.githubIdentity.findUnique({ where: { githubId: gh.id } });
  if (taken && taken.userId !== userId) return false;
  try {
    return await prisma.githubIdentity.upsert({
      where: { userId },
      create: { userId, githubId: gh.id, login: gh.login },
      update: { githubId: gh.id, login: gh.login },
    });
  } catch (err) {
    if ((err as { code?: string }).code === "P2002") return false;
    throw err;
  }
}

// ─── Part 5: claiming imported work (#324) ───────────────────────────────────

/** What was imported under `githubId` and the ghost still holds, in repositories `userId` can read. */
async function claimable(userId: string, githubId: number) {
  const ghost = await findGhost();
  if (!ghost) return null; // no ghost (or a person holds the name), so nothing was imported
  // `importedAuthor` still set: shown as imported, so nobody has claimed it.
  const mine = { importedAuthorId: githubId, authorId: ghost.id, importedAuthor: { not: null } };
  const repos = await prisma.repo.findMany({
    where: {
      OR: [
        { issues: { some: { OR: [mine, { comments: { some: mine } }] } } },
        { pullRequests: { some: { OR: [mine, { comments: { some: mine } }] } } },
        { releases: { some: mine } },
      ],
    },
    include: repoAccessInclude,
  });
  const repoId = { in: repos.filter((r) => canRead(r, userId)).map((r) => r.id) };
  const select = { id: true, updatedAt: true } as const;
  const [issues, issueComments, pulls, pullComments, releases] = await Promise.all([
    prisma.issue.findMany({ where: { ...mine, repoId }, select }),
    prisma.issueComment.findMany({ where: { ...mine, issue: { repoId } }, select }),
    prisma.pullRequest.findMany({ where: { ...mine, repoId }, select }),
    prisma.pullRequestComment.findMany({ where: { ...mine, pullRequest: { repoId } }, select }),
    prisma.release.findMany({ where: { ...mine, repoId }, select }),
  ]);
  return { issues, issueComments, pulls, pullComments, releases };
}

async function claim(userId: string, githubId: number) {
  const rows = await claimable(userId, githubId);
  if (!rows) return 0;
  // Each row keeps its updatedAt: claiming isn't an edit (as on account deletion, #258).
  const to = (r: { id: string; updatedAt: Date }) =>
    ({ where: { id: r.id }, data: { authorId: userId, importedAuthor: null, updatedAt: r.updatedAt } });
  const ops = [
    ...rows.issues.map((r) => prisma.issue.update(to(r))),
    ...rows.issueComments.map((r) => prisma.issueComment.update(to(r))),
    ...rows.pulls.map((r) => prisma.pullRequest.update(to(r))),
    ...rows.pullComments.map((r) => prisma.pullRequestComment.update(to(r))),
    ...rows.releases.map((r) => prisma.release.update(to(r))),
  ];
  await prisma.$transaction(ops);
  return ops.length;
}

// ─── Part 6: routes ──────────────────────────────────────────────────────────

async function handleStatus(request: FastifyRequest) {
  const userId = request.user.sub;
  const link = await prisma.githubIdentity.findUnique({ where: { userId } });
  return {
    enabled: oauthConfig() !== null,
    link: link ? publicLink(link) : null,
    claimable: link ? Object.values((await claimable(userId, link.githubId)) ?? {}).flat().length : 0,
  };
}

async function handleStart(request: FastifyRequest, reply: FastifyReply) {
  const cfg = oauthConfig();
  if (!cfg) return reply.status(503).send({ error: NOT_ON });

  // Fixed here, never taken from the browser: GitHub must send the code back to us.
  const redirectUri = `${publicBase()}/settings/github`;
  const state = newState(request.user.sub, redirectUri);
  const params = new URLSearchParams({ client_id: cfg.clientId, redirect_uri: redirectUri, state, allow_signup: "false" });
  return { url: `https://github.com/login/oauth/authorize?${params}` };
}

async function handleFinish(request: FastifyRequest, reply: FastifyReply) {
  const cfg = oauthConfig();
  if (!cfg) return reply.status(503).send({ error: NOT_ON });

  const parsed = finishBody.safeParse(request.body);
  if (!parsed.success) return reply.status(400).send({ error: "Invalid body" });

  const started = takeState(parsed.data.state, request.user.sub);
  if (!started) return reply.status(400).send({ error: "This GitHub sign-in expired or wasn't started by you. Try again." });

  const token = await exchangeCode(parsed.data.code, started.redirectUri, cfg);
  const gh = token ? await fetchGithubUser(token) : null;
  if (!gh) return reply.status(502).send({ error: "Couldn't sign in to GitHub. Try again." });

  const link = await saveLink(request.user.sub, gh);
  return link ? publicLink(link) : reply.status(409).send({ error: TAKEN });
}

async function handleUnlink(request: FastifyRequest, reply: FastifyReply) {
  await prisma.githubIdentity.deleteMany({ where: { userId: request.user.sub } });
  return reply.status(204).send();
}

async function handleClaim(request: FastifyRequest, reply: FastifyReply) {
  const userId = request.user.sub;
  const link = await prisma.githubIdentity.findUnique({ where: { userId } });
  if (!link) return reply.status(409).send({ error: "Link your GitHub account first" });
  return { claimed: await claim(userId, link.githubId) };
}

export async function githubLinkRoutes(app: FastifyInstance) {
  const guard = { preHandler: [app.authenticate, app.requireScope("admin")] };
  app.get("/user/github", guard, handleStatus);
  app.post("/user/github/start", guard, handleStart);
  app.post("/user/github/finish", guard, handleFinish);
  app.delete("/user/github", guard, handleUnlink);
  app.post("/user/github/claim", guard, handleClaim);
}
