import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../prisma.js";

/**
 * Link a GitHub account (issue #320), mounted under `/user/github`.
 *
 * The person proves which GitHub account is theirs by signing in to GitHub (OAuth).
 * We keep GitHub's numeric user id, never the login: a login can be renamed and
 * later taken by someone else. GitHub's access token is used once and thrown away.
 *
 * The flow:
 *   1. POST /user/github/start   gives a GitHub sign-in URL with a one-time `state`.
 *   2. GitHub sends the browser back to the web app at /settings/github?code=…&state=…
 *   3. POST /user/github/finish  swaps the code on the server, reads the id, saves the link.
 *
 * Step 3 runs as the signed-in person, and the `state` must have been made for that
 * same person. So a sign-in URL started by someone else can't link their ForgeHub
 * account to your GitHub account.
 *
 * Off unless FORGEHUB_GITHUB_CLIENT_ID and FORGEHUB_GITHUB_CLIENT_SECRET are set.
 */

/** How long a person has to finish signing in to GitHub. */
const STATE_TTL_MS = 10 * 60_000;

type PendingLink = { userId: string; redirectUri: string; expiresAt: number };

// One-time states waiting for GitHub to send the person back. Kept in memory:
// a restart only means the person clicks "Link" again.
const pending = new Map<string, PendingLink>();

const startBodySchema = z.object({ redirectUri: z.string().url() });
const finishBodySchema = z.object({ code: z.string().min(1), state: z.string().min(1) });

type GithubLinkRow = { githubId: number; login: string; createdAt: Date };

function publicLink(link: GithubLinkRow) {
  return { githubId: link.githubId, login: link.login, linkedAt: link.createdAt.toISOString() };
}

/** The OAuth app's id and secret, or null when linking is turned off. */
function oauthConfig(): { clientId: string; clientSecret: string } | null {
  const clientId = process.env["FORGEHUB_GITHUB_CLIENT_ID"]?.trim();
  const clientSecret = process.env["FORGEHUB_GITHUB_CLIENT_SECRET"]?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

/**
 * GitHub may only send the person back to the web app's own settings page.
 * (GitHub also checks the address against the OAuth app's list of redirect URIs.)
 */
function isAllowedRedirect(uri: string): boolean {
  const url = new URL(uri);
  const httpish = url.protocol === "https:" || url.protocol === "http:";
  return httpish && url.pathname === "/settings/github" && !url.search && !url.hash;
}

/** Drop states nobody came back for. */
function forgetExpired(now: number) {
  for (const [state, link] of pending) {
    if (link.expiresAt <= now) pending.delete(state);
  }
}

/** Make a one-time state for this person and remember it. */
function newState(userId: string, redirectUri: string): string {
  const now = Date.now();
  forgetExpired(now);
  const state = randomBytes(32).toString("base64url");
  pending.set(state, { userId, redirectUri, expiresAt: now + STATE_TTL_MS });
  return state;
}

/** Use up a state. Returns it only if it exists, hasn't expired and was made for this person. */
function takeState(state: string, userId: string): PendingLink | null {
  const link = pending.get(state);
  pending.delete(state); // one use only, whatever happens next
  if (!link || link.expiresAt <= Date.now() || link.userId !== userId) return null;
  return link;
}

/** The GitHub page that asks the person to let ForgeHub see who they are. No scope = public profile only. */
function githubSignInUrl(clientId: string, redirectUri: string, state: string): string {
  const params = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, state, allow_signup: "false" });
  return `https://github.com/login/oauth/authorize?${params}`;
}

/** Swap GitHub's one-time code for an access token. Server side only: the secret never leaves here. */
async function exchangeCode(
  code: string,
  redirectUri: string,
  config: { clientId: string; clientSecret: string },
): Promise<string | null> {
  try {
    const res = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "ForgeHub" },
      body: JSON.stringify({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        redirect_uri: redirectUri,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    // GitHub answers a bad or used code with 200 and an `error` field, so check for the token itself.
    const body = (await res.json().catch(() => null)) as { access_token?: unknown } | null;
    return typeof body?.access_token === "string" ? body.access_token : null;
  } catch {
    return null;
  }
}

/** Ask GitHub whose token this is: their numeric id and current login. */
async function fetchGithubUser(accessToken: string): Promise<{ id: number; login: string } | null> {
  try {
    const res = await fetch("https://api.github.com/user", {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": "ForgeHub",
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { id?: unknown; login?: unknown } | null;
    if (typeof body?.id !== "number" || !Number.isSafeInteger(body.id) || typeof body.login !== "string") return null;
    return { id: body.id, login: body.login };
  } catch {
    return null;
  }
}

/** True when Prisma refused a write for breaking a unique rule (here: a GitHub id linked twice). */
function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "P2002";
}

export async function githubLinkRoutes(app: FastifyInstance) {
  // Same rule as SSH keys and tokens: a session always passes, a PAT needs `admin`.
  const admin = app.requireScope("admin");
  const guard = { preHandler: [app.authenticate, admin] };

  // GET /user/github — is linking on, and which GitHub account is linked (if any)
  app.get("/user/github", guard, async (request) => {
    const link = await prisma.githubIdentity.findUnique({ where: { userId: request.user.sub } });
    return { enabled: oauthConfig() !== null, link: link ? publicLink(link) : null };
  });

  // POST /user/github/start — the GitHub sign-in URL to send the browser to
  app.post("/user/github/start", guard, async (request, reply) => {
    const config = oauthConfig();
    if (!config) return reply.status(503).send({ error: "Linking a GitHub account isn't turned on for this server" });

    const parsed = startBodySchema.safeParse(request.body);
    if (!parsed.success || !isAllowedRedirect(parsed.data.redirectUri)) {
      return reply.status(400).send({ error: "Invalid redirect URI" });
    }

    const state = newState(request.user.sub, parsed.data.redirectUri);
    return { url: githubSignInUrl(config.clientId, parsed.data.redirectUri, state) };
  });

  // POST /user/github/finish — GitHub sent the person back: check, swap, save
  app.post("/user/github/finish", guard, async (request, reply) => {
    const config = oauthConfig();
    if (!config) return reply.status(503).send({ error: "Linking a GitHub account isn't turned on for this server" });

    const parsed = finishBodySchema.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: "Invalid body" });

    const userId = request.user.sub;
    const started = takeState(parsed.data.state, userId);
    if (!started) {
      return reply.status(400).send({ error: "This GitHub sign-in expired or wasn't started by you. Try again." });
    }

    const accessToken = await exchangeCode(parsed.data.code, started.redirectUri, config);
    if (!accessToken) return reply.status(502).send({ error: "GitHub didn't accept the sign-in. Try again." });

    // The token is used for this one question and then dropped: nothing is stored.
    const github = await fetchGithubUser(accessToken);
    if (!github) return reply.status(502).send({ error: "Couldn't read your GitHub account. Try again." });

    // One ForgeHub account per GitHub account.
    const taken = await prisma.githubIdentity.findUnique({ where: { githubId: github.id } });
    if (taken && taken.userId !== userId) {
      return reply.status(409).send({ error: "This GitHub account is already linked to another ForgeHub account" });
    }

    try {
      const link = await prisma.githubIdentity.upsert({
        where: { userId },
        create: { userId, githubId: github.id, login: github.login },
        update: { githubId: github.id, login: github.login },
      });
      return publicLink(link);
    } catch (err) {
      // Two people finishing with the same GitHub account at the same moment.
      if (isUniqueViolation(err)) {
        return reply.status(409).send({ error: "This GitHub account is already linked to another ForgeHub account" });
      }
      throw err;
    }
  });

  // DELETE /user/github — unlink (fine to call when nothing is linked)
  app.delete("/user/github", guard, async (request, reply) => {
    await prisma.githubIdentity.deleteMany({ where: { userId: request.user.sub } });
    return reply.status(204).send();
  });
}
