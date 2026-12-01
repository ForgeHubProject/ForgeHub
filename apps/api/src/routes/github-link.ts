import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { prisma } from "../prisma.js";

// Link a GitHub account (#320). Saves GitHub's number id, never the token.

// ─── Part 1: setup ───────────────────────────────────────────────────────────

const STATE_TTL_MS = 10 * 60_000;
const pending = new Map<string, { userId: string; redirectUri: string; expiresAt: number }>();

const startBody = z.object({ redirectUri: z.string().url() });
const finishBody = z.object({ code: z.string().min(1), state: z.string().min(1) });

const NOT_ON = "Linking a GitHub account isn't turned on for this server";
const TAKEN = "This GitHub account is already linked to another ForgeHub account";

type Link = { githubId: number; login: string; createdAt: Date };

// ─── Part 2: helpers ─────────────────────────────────────────────────────────

function oauthConfig() {
  const clientId = process.env["FORGEHUB_GITHUB_CLIENT_ID"]?.trim();
  const clientSecret = process.env["FORGEHUB_GITHUB_CLIENT_SECRET"]?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

function publicLink(link: Link) {
  return { githubId: link.githubId, login: link.login, linkedAt: link.createdAt.toISOString() };
}

function isAllowedRedirect(uri: string) {
  const url = new URL(uri);
  return /^https?:$/.test(url.protocol) && url.pathname === "/settings/github" && !url.search && !url.hash;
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

// ─── Part 5: routes ──────────────────────────────────────────────────────────

async function handleStatus(request: FastifyRequest) {
  const link = await prisma.githubIdentity.findUnique({ where: { userId: request.user.sub } });
  return { enabled: oauthConfig() !== null, link: link ? publicLink(link) : null };
}

async function handleStart(request: FastifyRequest, reply: FastifyReply) {
  const cfg = oauthConfig();
  if (!cfg) return reply.status(503).send({ error: NOT_ON });

  const parsed = startBody.safeParse(request.body);
  if (!parsed.success || !isAllowedRedirect(parsed.data.redirectUri)) {
    return reply.status(400).send({ error: "Invalid redirect URI" });
  }

  const { redirectUri } = parsed.data;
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

export async function githubLinkRoutes(app: FastifyInstance) {
  const guard = { preHandler: [app.authenticate, app.requireScope("admin")] };
  app.get("/user/github", guard, handleStatus);
  app.post("/user/github/start", guard, handleStart);
  app.post("/user/github/finish", guard, handleFinish);
  app.delete("/user/github", guard, handleUnlink);
}
